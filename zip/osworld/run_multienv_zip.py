#!/usr/bin/env python3
"""Parallel OSWorld 2.1 runner for Zip's strict GUI-only agent (`ZipOSWorldAgent`).

Runs directly against an `xlang-ai/OSWorld-V2@osworld-v2.1` checkout via `--osworld_dir`
(or from inside the OSWorld-V2 directory). Enforces strict GUI-only mode:
  - observation_type = "screenshot"
  - action_space = "pyautogui"
  - require_a11y_tree = False
"""

from __future__ import annotations

import argparse
import datetime
import json
import logging
import os
import signal
import sys
import time
from multiprocessing import Manager, Process, current_process
from pathlib import Path
from typing import Any

# Pin native BLAS/OpenMP/ONNX thread pools before worker processes import numpy/RapidOCR
# so parallel Docker KVM VMs + host OCR never oversubscribe CPU cores.
for _thr_var in ("OMP_NUM_THREADS", "OPENBLAS_NUM_THREADS", "MKL_NUM_THREADS", "NUMEXPR_NUM_THREADS"):
    os.environ.setdefault(_thr_var, "1")

# Ensure this `zip/osworld` package is importable regardless of cwd
_ZIP_PARENT = str(Path(__file__).resolve().parents[1])
if _ZIP_PARENT not in sys.path:
    sys.path.insert(0, _ZIP_PARENT)

from osworld.agent import (  # noqa: E402
    DEFAULT_DEEPSEEK_BASE_URL,
    DEFAULT_FIREWORKS_BASE_URL,
    DEFAULT_FIREWORKS_MODEL,
    QuotaExhaustedError,
    ZipOSWorldAgent,
)

active_environments: list[Any] = []
processes: list[Process] = []
is_terminating = False


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Run Zip strict GUI-only agent on OSWorld 2.1"
    )
    parser.add_argument(
        "--osworld_dir",
        type=str,
        default=".",
        help="Path to the xlang-ai/OSWorld-V2 checkout (default: current directory).",
    )
    parser.add_argument(
        "--provider_name",
        type=str,
        default="docker",
        choices=["docker", "aws", "vmware", "virtualbox", "azure"],
    )
    parser.add_argument("--path_to_vm", type=str, default=None)
    parser.add_argument("--region", type=str, default="us-east-1")
    parser.add_argument("--headless", action="store_true", default=True)
    parser.add_argument("--no_headless", dest="headless", action="store_false")
    parser.add_argument("--client_password", type=str, default="osworld-public-evaluation")
    parser.add_argument("--screen_width", type=int, default=1920)
    parser.add_argument("--screen_height", type=int, default=1080)
    parser.add_argument("--sleep_after_execution", type=float, default=0.15)
    parser.add_argument("--max_steps", type=int, default=500)
    parser.add_argument(
        "--checkpoint_eval_mode",
        choices=["off", "inline"],
        default="inline",
    )
    parser.add_argument("--checkpoint_steps", type=str, default="150,300")
    parser.add_argument("--enable_vnc", action="store_true", default=False)
    parser.add_argument("--enable_recording", action="store_true", default=False)
    parser.add_argument("--save_model_eval_raw_info", action="store_true", default=True)

    # Docker resource tuning (6G / 4 vCPU / >=48G disk avoids guest OOM, ext4 remount-ro, and screenshot timeouts)
    parser.add_argument("--docker_ram_size", type=str, default="6G")
    parser.add_argument("--docker_cpu_cores", type=str, default="4")
    parser.add_argument("--docker_disk_size", type=str, default="48G")

    # Task selection
    parser.add_argument("--eval_version", choices=["v1", "v2"], default="v2")
    parser.add_argument("--test_config_base_dir", type=str, default="evaluation_examples")
    parser.add_argument(
        "--test_all_meta_path",
        type=str,
        default="evaluation_examples/test_v2_offline_no_internet.json",
        help="Default: official 82-task offline subset.",
    )
    parser.add_argument("--domain", type=str, default="all")
    parser.add_argument(
        "--task_ids",
        type=str,
        default="",
        help="Optional comma-separated task IDs for a pilot run, e.g. '001,002,003,004,005'.",
    )
    parser.add_argument(
        "--limit",
        type=int,
        default=0,
        help="Optional cap on number of unfinished tasks to run (0 = all).",
    )

    # Model / Zip harness config
    parser.add_argument(
        "--api_provider",
        choices=["fireworks", "deepseek", "custom"],
        default="fireworks",
    )
    parser.add_argument("--base_url", type=str, default="")
    parser.add_argument("--model", type=str, default="")
    parser.add_argument(
        "--base_reasoning_effort",
        choices=["smart", "none", "low", "medium", "high"],
        default="smart",
    )
    parser.add_argument("--max_tokens", type=int, default=4096)
    parser.add_argument("--temperature", type=float, default=0.0)
    parser.add_argument("--ocr_backend", choices=["auto", "rapidocr", "tesseract", "none"], default="auto")
    parser.add_argument("--full_max_dim", type=int, default=1920)
    parser.add_argument("--jpeg_quality", type=int, default=76)
    parser.add_argument("--enable_delta_vision", action="store_true", default=False)
    parser.add_argument("--enable_speculative_branching", action="store_true", default=False)
    parser.add_argument("--disable_macro_planner", action="store_true", default=False)
    parser.add_argument("--disable_verify_before_done", action="store_true", default=False)

    # Parallelism & output
    parser.add_argument("--num_envs", type=int, default=4)
    parser.add_argument("--result_dir", type=str, default="./results/osworld_v2/zip_gui")
    parser.add_argument(
        "--log_level",
        choices=["DEBUG", "INFO", "WARNING", "ERROR"],
        default="INFO",
    )

    args = parser.parse_args(argv)
    # Fixed strict GUI-only settings
    args.action_space = "pyautogui"
    args.observation_type = "screenshot"

    if not args.base_url:
        if args.api_provider == "deepseek":
            args.base_url = DEFAULT_DEEPSEEK_BASE_URL
        else:
            args.base_url = DEFAULT_FIREWORKS_BASE_URL
    if not args.model:
        if args.api_provider == "deepseek":
            args.model = "deepseek-v4-flash-vision-exp"
        else:
            args.model = DEFAULT_FIREWORKS_MODEL
    return args


def _safe_model_slug(model: str) -> str:
    return model.replace("/", "__").replace(":", "_")


def _load_meta_tasks(args: argparse.Namespace) -> dict[str, list[str]]:
    with open(args.test_all_meta_path, "r", encoding="utf-8") as f:
        meta = json.load(f)

    if args.task_ids.strip():
        wanted = [t.strip() for t in args.task_ids.split(",") if t.strip()]
        wanted_set = set(wanted)
        filtered: dict[str, list[str]] = {}
        for domain, ids in meta.items():
            matched = [tid for tid in ids if tid in wanted_set]
            if matched:
                filtered[domain] = matched
        if not filtered:
            raise SystemExit(f"None of --task_ids={wanted} were found in {args.test_all_meta_path}")
        meta = filtered
    elif args.domain != "all":
        meta = {args.domain: meta[args.domain]}

    return meta


def _filter_unfinished(
    meta: dict[str, list[str]],
    result_root: str,
    limit: int = 0,
) -> list[tuple[str, str]]:
    pending: list[tuple[str, str]] = []
    for domain, ids in meta.items():
        for tid in ids:
            res_file = os.path.join(result_root, domain, tid, "result.txt")
            if os.path.exists(res_file):
                continue
            pending.append((domain, tid))
            if limit > 0 and len(pending) >= limit:
                return pending
    return pending


def _summarize_results(meta: dict[str, list[str]], result_root: str) -> dict[str, Any]:
    scores: list[float] = []
    binary_passes = 0
    per_task: dict[str, float] = {}
    total_prompt = 0
    total_cached = 0
    total_completion = 0
    total_steps = 0

    for domain, ids in meta.items():
        for tid in ids:
            task_dir = os.path.join(result_root, domain, tid)
            res_file = os.path.join(task_dir, "result.txt")
            if not os.path.exists(res_file):
                continue
            try:
                with open(res_file, "r", encoding="utf-8") as f:
                    val = float(f.read().strip())
            except Exception:
                val = 0.0
            scores.append(val)
            per_task[f"{domain}/{tid}"] = val
            if val >= 0.999:
                binary_passes += 1
            usage_file = os.path.join(task_dir, "zip_usage.json")
            if os.path.exists(usage_file):
                try:
                    with open(usage_file, "r", encoding="utf-8") as f:
                        u = json.load(f)
                    total_prompt += int(u.get("prompt_tokens", 0))
                    total_cached += int(u.get("cached_tokens", 0))
                    total_completion += int(u.get("completion_tokens", 0))
                    total_steps += int(u.get("env_steps", 0))
                except Exception:
                    pass

    completed = len(scores)
    return {
        "completed": completed,
        "total_selected": sum(len(v) for v in meta.values()),
        "partial_score_pct": round((sum(scores) / completed) * 100.0, 2) if completed else 0.0,
        "binary_pass_count": binary_passes,
        "binary_pass_pct": round((binary_passes / completed) * 100.0, 2) if completed else 0.0,
        "avg_steps": round(total_steps / completed, 1) if completed else 0.0,
        "prompt_tokens": total_prompt,
        "cached_tokens": total_cached,
        "cache_hit_pct": round((total_cached / total_prompt) * 100.0, 1) if total_prompt else 0.0,
        "completion_tokens": total_completion,
        "per_task": per_task,
    }


def _write_diagnostic_report(
    meta: dict[str, list[str]],
    result_root: str,
    summary: dict[str, Any],
) -> str:
    """Write a concise, paste-ready forensic report of every task run in this batch."""
    lines: list[str] = [
        "# Zip OSWorld 2.1 Forensic Batch Report",
        "",
        f"- Completed: **{summary['completed']}/{summary['total_selected']}**",
        f"- Partial score: **{summary['partial_score_pct']:.2f}%** | Strict binary pass: **{summary['binary_pass_count']}/{summary['completed']} ({summary['binary_pass_pct']:.2f}%)**",
        f"- Avg steps: **{summary['avg_steps']}** | Prompt cache hit: **{summary['cache_hit_pct']:.1f}%** | Tokens: prompt={summary['prompt_tokens']}, cached={summary['cached_tokens']}, completion={summary['completion_tokens']}",
        "",
    ]
    for domain, ids in meta.items():
        for tid in ids:
            task_dir = os.path.join(result_root, domain, tid)
            if not os.path.isdir(task_dir):
                continue
            lines.append(f"## Task `{domain}/{tid}`")
            res_txt = os.path.join(task_dir, "result.txt")
            res_json = os.path.join(task_dir, "result.json")
            err_txt = os.path.join(task_dir, "error.txt")
            usage_json = os.path.join(task_dir, "zip_usage.json")
            trace_jsonl = os.path.join(task_dir, "zip_trace.jsonl")

            if os.path.exists(res_txt):
                lines.append(f"- **Score (`result.txt`):** `{Path(res_txt).read_text(encoding='utf-8').strip()}`")
            else:
                lines.append("- **Score (`result.txt`):** MISSING (did not reach evaluation)")
            if os.path.exists(res_json):
                raw_j = Path(res_json).read_text(encoding="utf-8", errors="replace").strip()
                lines.append(f"- **Evaluator detail (`result.json`):** `{raw_j[:600]}`")
            if os.path.exists(usage_json):
                lines.append(f"- **Usage (`zip_usage.json`):** `{Path(usage_json).read_text(encoding='utf-8').strip()}`")
            if os.path.exists(err_txt):
                err_body = Path(err_txt).read_text(encoding="utf-8", errors="replace").strip()
                lines.append("- **Exception (`error.txt`):**")
                lines.append("```text")
                lines.append(err_body[:2500])
                lines.append("```")
            if os.path.exists(trace_jsonl):
                raw_lines = [
                    ln for ln in Path(trace_jsonl).read_text(encoding="utf-8", errors="replace").splitlines() if ln.strip()
                ]
                err_events = [ln for ln in raw_lines if '"had_error": true' in ln or '"has_stagnation_note": true' in ln or '"subturn_exhausted"' in ln]
                lines.append(f"- **Trace events:** {len(raw_lines)} total, {len(err_events)} warning/stagnation/error events")
                if err_events:
                    lines.append("- **Sample warnings/errors (first 5):**")
                    lines.append("```jsonl")
                    lines.extend(err_events[:5])
                    lines.append("```")
                lines.append("- **Tail trace (last 8 events):**")
                lines.append("```jsonl")
                lines.extend(raw_lines[-8:])
                lines.append("```")
            lines.append("")

    report_path = os.path.join(result_root, "zip_diagnostic_report.md")
    with open(report_path, "w", encoding="utf-8") as f:
        f.write("\n".join(lines))
    return report_path


def _parse_gb(val: str) -> int:
    s = str(val or "").strip().upper().rstrip("B")
    if s.endswith("G"):
        s = s[:-1]
    try:
        return int(float(s))
    except ValueError:
        return 0


class _ResilientEnvWrapper:
    """Transparent proxy around DesktopEnv that retries transient `screenshot=None` timeouts.

    Heavy guest compute (video decode, ML training, large LibreOffice exports) can briefly starve
    the guest VM's HTTP screenshot endpoint (`read timeout=10`), causing OSWorld's
    `lib_run_single.py` to crash fatally with `TypeError: a bytes-like object is required, not
    'NoneType'`. Retrying `_get_obs()` with short backoff recovers cleanly without modifying
    OSWorld-V2 or leaking any non-GUI observations.
    """

    def __init__(
        self,
        env: Any,
        *,
        logger: logging.Logger,
        max_retries: int = 6,
        retry_sleep_s: float = 3.0,
        max_consecutive_dead_steps: int = 3,
    ) -> None:
        self._env = env
        self._logger = logger
        self._max_retries = max_retries
        self._retry_sleep_s = retry_sleep_s
        self._max_consecutive_dead_steps = max(1, int(max_consecutive_dead_steps))
        self._last_good_screenshot: bytes | None = None
        self._consecutive_dead_steps: int = 0

    def _ensure_screenshot(self, obs: Any, phase: str) -> Any:
        if not isinstance(obs, dict):
            return obs
        if isinstance(obs.get("screenshot"), (bytes, bytearray)) and obs["screenshot"]:
            self._last_good_screenshot = bytes(obs["screenshot"])
            self._consecutive_dead_steps = 0
            return obs
        for attempt in range(1, self._max_retries + 1):
            self._logger.warning(
                "Transient missing screenshot on %s (attempt %d/%d); retrying _get_obs in %.1fs...",
                phase,
                attempt,
                self._max_retries,
                self._retry_sleep_s,
            )
            time.sleep(self._retry_sleep_s)
            try:
                refreshed = self._env._get_obs()
            except Exception as exc:
                self._logger.warning("Retry _get_obs failed (%s)", exc)
                continue
            if isinstance(refreshed, dict) and isinstance(refreshed.get("screenshot"), (bytes, bytearray)) and refreshed["screenshot"]:
                self._last_good_screenshot = bytes(refreshed["screenshot"])
                self._consecutive_dead_steps = 0
                return refreshed
        self._consecutive_dead_steps += 1
        if self._consecutive_dead_steps >= self._max_consecutive_dead_steps:
            raise RuntimeError(
                f"Guest display permanently unreachable: screenshot remained None for "
                f"{self._consecutive_dead_steps} consecutive {phase} calls."
            )
        if self._last_good_screenshot is not None:
            self._logger.error(
                "Screenshot remained None after %d retries on %s (dead streak %d/%d); reusing last valid frame.",
                self._max_retries,
                phase,
                self._consecutive_dead_steps,
                self._max_consecutive_dead_steps,
            )
            patched = dict(obs)
            patched["screenshot"] = self._last_good_screenshot
            return patched
        return obs

    def reset(self, *args: Any, **kwargs: Any) -> Any:
        self._last_good_screenshot = None
        self._consecutive_dead_steps = 0
        obs = self._env.reset(*args, **kwargs)
        return self._ensure_screenshot(obs, "reset")

    def step(self, *args: Any, **kwargs: Any) -> Any:
        out = self._env.step(*args, **kwargs)
        if isinstance(out, tuple) and len(out) >= 1:
            obs = self._ensure_screenshot(out[0], "step")
            return (obs, *out[1:])
        return out

    def __getattr__(self, name: str) -> Any:
        return getattr(self._env, name)


def _install_docker_resource_patch(args: argparse.Namespace) -> None:
    """Apply RAM/CPU/disk overrides before DesktopEnv.__init__ starts the Docker VM.

    Never shrinks DISK_SIZE below any per-task or provider minimum already configured,
    and ensures OSWorld-V2's native `prepare_volume`/`finalize_volume` actually expand
    the guest ext4 root partition when `--docker_disk_size > 32G` so heavy ML/video/venv
    tasks never hit `0 avail -> ext4 remount-ro`.
    """
    from desktop_env.providers.docker.provider import DockerProvider

    if getattr(DockerProvider.__init__, "_zip_patched", False):
        return
    orig_init = DockerProvider.__init__
    req_disk = _parse_gb(args.docker_disk_size)

    def _patched_init(self: Any, region: str) -> None:
        orig_init(self, region)
        self.environment["RAM_SIZE"] = args.docker_ram_size
        self.environment["CPU_CORES"] = args.docker_cpu_cores
        cur_disk = _parse_gb(self.environment.get("DISK_SIZE", "32G"))
        if req_disk > cur_disk:
            self.environment["DISK_SIZE"] = f"{req_disk}G"

    _patched_init._zip_patched = True  # type: ignore[attr-defined]
    DockerProvider.__init__ = _patched_init  # type: ignore[method-assign]

    if req_disk > 32:
        orig_prepare = getattr(DockerProvider, "prepare_volume", None)
        if callable(orig_prepare) and not getattr(orig_prepare, "_zip_patched", False):
            def _patched_prepare(self: Any, path_to_vm: str, volume_size: Any, os_type: str) -> Any:
                eff = volume_size
                try:
                    cur = int(volume_size) if volume_size is not None else 0
                except (TypeError, ValueError):
                    cur = 0
                if cur < req_disk:
                    eff = req_disk
                return orig_prepare(self, path_to_vm, eff, os_type)

            _patched_prepare._zip_patched = True  # type: ignore[attr-defined]
            DockerProvider.prepare_volume = _patched_prepare  # type: ignore[method-assign]

        orig_finalize = getattr(DockerProvider, "finalize_volume", None)
        if callable(orig_finalize) and not getattr(orig_finalize, "_zip_patched", False):
            def _patched_finalize(
                self: Any,
                path_to_vm: str,
                volume_size: Any,
                os_type: str,
                controller: Any,
                setup_controller: Any,
                client_password: str,
            ) -> Any:
                eff = volume_size
                try:
                    cur = int(volume_size) if volume_size is not None else 0
                except (TypeError, ValueError):
                    cur = 0
                if cur < req_disk:
                    eff = req_disk
                return orig_finalize(
                    self, path_to_vm, eff, os_type, controller, setup_controller, client_password
                )

            _patched_finalize._zip_patched = True  # type: ignore[attr-defined]
            DockerProvider.finalize_volume = _patched_finalize  # type: ignore[method-assign]


def _worker_loop(
    task_queue: Any,
    args: argparse.Namespace,
    result_root: str,
    shared_scores: Any,
) -> None:
    os.chdir(args.osworld_dir)
    if args.osworld_dir not in sys.path:
        sys.path.insert(0, args.osworld_dir)

    import lib_run_single
    from desktop_env.desktop_env import DesktopEnv
    from task_loader import load_task_config, resolve_task_json_path

    worker_log = logging.getLogger(f"zip.worker.{current_process().name}")
    env = None
    try:
        snapshot_name = None
        if args.provider_name == "aws":
            from desktop_env.providers.aws.manager import IMAGE_ID_MAP

            screen_size = (args.screen_width, args.screen_height)
            snapshot_name = IMAGE_ID_MAP[args.region].get(
                screen_size, IMAGE_ID_MAP[args.region][(1920, 1080)]
            )
        elif args.provider_name == "docker":
            _install_docker_resource_patch(args)

        import inspect

        env_kwargs: dict[str, Any] = dict(
            path_to_vm=args.path_to_vm,
            action_space="pyautogui",
            provider_name=args.provider_name,
            region=args.region,
            snapshot_name=snapshot_name,
            screen_size=(args.screen_width, args.screen_height),
            headless=args.headless,
            os_type="Ubuntu",
            require_a11y_tree=False,
            enable_proxy=True,
            client_password=args.client_password,
            force_disable_vnc=not args.enable_vnc,
            force_disable_recording=not args.enable_recording,
        )
        req_disk = _parse_gb(args.docker_disk_size)
        if req_disk > 32 and "volume_size" in inspect.signature(DesktopEnv.__init__).parameters:
            env_kwargs["volume_size"] = req_disk

        raw_env = DesktopEnv(**env_kwargs)
        env = _ResilientEnvWrapper(raw_env, logger=worker_log)
        active_environments.append(raw_env)

        agent = ZipOSWorldAgent(
            model=args.model,
            base_url=args.base_url,
            screen_width=args.screen_width,
            screen_height=args.screen_height,
            base_reasoning_effort=args.base_reasoning_effort,
            max_tokens=args.max_tokens,
            temperature=args.temperature,
            max_steps=args.max_steps,
            enable_macro_planner=not args.disable_macro_planner,
            enable_verify_before_done=not args.disable_verify_before_done,
            enable_delta_vision=args.enable_delta_vision,
            enable_speculative_branching=args.enable_speculative_branching,
            ocr_backend=args.ocr_backend,
            full_max_dim=args.full_max_dim,
            full_jpeg_quality=args.jpeg_quality,
        )

        while True:
            try:
                domain, example_id = task_queue.get(timeout=3)
            except Exception:
                break

            example_result_dir = os.path.join(result_root, domain, example_id)
            os.makedirs(example_result_dir, exist_ok=True)
            trace_file = os.path.join(example_result_dir, "zip_trace.jsonl")
            if os.path.exists(trace_file):
                os.remove(trace_file)
            stale_err = os.path.join(example_result_dir, "error.txt")
            if os.path.exists(stale_err):
                os.remove(stale_err)
            agent.reset(runtime_logger=worker_log)
            agent.trace_path = trace_file
            t0 = time.perf_counter()
            quota_hit = False

            try:
                config_file = resolve_task_json_path(
                    task_id=example_id,
                    base_dir=args.test_config_base_dir,
                    domain=domain,
                    eval_version=args.eval_version,
                )
                example = load_task_config(
                    config_file,
                    task_id=example_id,
                    base_dir=args.test_config_base_dir,
                    domain=domain,
                    eval_version=args.eval_version,
                )
                worker_log.info(
                    "[%s] Starting %s/%s: %s",
                    current_process().name,
                    domain,
                    example_id,
                    example["instruction"][:120],
                )
                lib_run_single.run_single_example(
                    agent,
                    env,
                    example,
                    args.max_steps,
                    example["instruction"],
                    args,
                    example_result_dir,
                    shared_scores,
                )
            except QuotaExhaustedError as exc:
                quota_hit = True
                worker_log.error(
                    "[%s] Stopping worker cleanly on API usage cap during %s/%s (queued tasks preserved for resume): %s",
                    current_process().name,
                    domain,
                    example_id,
                    exc,
                )
                with open(os.path.join(example_result_dir, "error.txt"), "w", encoding="utf-8") as f:
                    f.write(f"{exc}\n")
                # Drain remaining queue items cleanly so sibling workers also exit instead of thrashing 429s
                while True:
                    try:
                        task_queue.get_nowait()
                    except Exception:
                        break
            except Exception as exc:
                import traceback

                worker_log.error(
                    "[%s] Task %s/%s failed with exception: %s\n%s",
                    current_process().name,
                    domain,
                    example_id,
                    exc,
                    traceback.format_exc(),
                )
                with open(os.path.join(example_result_dir, "error.txt"), "w", encoding="utf-8") as f:
                    f.write(f"{exc}\n\n{traceback.format_exc()}")
            finally:
                if not quota_hit:
                    usage = agent.usage_summary()
                    usage["wall_seconds"] = round(time.perf_counter() - t0, 2)
                    with open(
                        os.path.join(example_result_dir, "zip_usage.json"),
                        "w",
                        encoding="utf-8",
                    ) as f:
                        json.dump(usage, f, indent=2)
            if quota_hit:
                break
    finally:
        if env is not None:
            try:
                env.close()
            except Exception as exc:
                worker_log.warning("Error closing env: %s", exc)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    osworld_dir = os.path.abspath(args.osworld_dir)
    args.osworld_dir = osworld_dir
    os.chdir(osworld_dir)
    if osworld_dir not in sys.path:
        sys.path.insert(0, osworld_dir)

    if os.path.exists(".env"):
        try:
            from dotenv import load_dotenv

            load_dotenv()
        except Exception:
            pass

    os.makedirs("logs", exist_ok=True)
    ts = datetime.datetime.now().strftime("%Y%m%d@%H%M%S")
    logging.basicConfig(
        level=getattr(logging, args.log_level),
        format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
        handlers=[
            logging.StreamHandler(sys.stdout),
            logging.FileHandler(os.path.join("logs", f"zip-osworld-{ts}.log"), encoding="utf-8"),
        ],
    )
    log = logging.getLogger("zip.runner")

    result_root = os.path.join(
        os.path.abspath(args.result_dir),
        args.action_space,
        args.observation_type,
        _safe_model_slug(args.model),
    )
    os.makedirs(result_root, exist_ok=True)
    with open(os.path.join(result_root, "args.json"), "w", encoding="utf-8") as f:
        json.dump(vars(args), f, indent=2)

    meta = _load_meta_tasks(args)
    pending = _filter_unfinished(meta, result_root, limit=args.limit)
    log.info(
        "Zip Strict GUI-Only OSWorld 2.1 | model=%s | provider=%s | pending=%d / total=%d | num_envs=%d | max_steps=%d",
        args.model,
        args.provider_name,
        len(pending),
        sum(len(v) for v in meta.values()),
        args.num_envs,
        args.max_steps,
    )
    if not pending:
        summary = _summarize_results(meta, result_root)
        log.info("All selected tasks already completed: %s", json.dumps(summary, indent=2))
        return 0

    def _handle_sig(signum: int, _frame: Any) -> None:
        global is_terminating
        if is_terminating:
            return
        is_terminating = True
        log.warning("Received signal %d; stopping worker processes...", signum)
        for p in processes:
            if p.is_alive():
                p.terminate()
        sys.exit(1)

    signal.signal(signal.SIGINT, _handle_sig)
    signal.signal(signal.SIGTERM, _handle_sig)

    with Manager() as manager:
        task_queue = manager.Queue()
        shared_scores = manager.list()
        for item in pending:
            task_queue.put(item)

        worker_count = max(1, min(args.num_envs, len(pending)))
        for idx in range(worker_count):
            p = Process(
                target=_worker_loop,
                args=(task_queue, args, result_root, shared_scores),
                name=f"ZipEnv-{idx + 1}",
            )
            p.daemon = False
            p.start()
            processes.append(p)

        for p in processes:
            p.join()

    summary = _summarize_results(meta, result_root)
    summary_path = os.path.join(result_root, "zip_summary.json")
    with open(summary_path, "w", encoding="utf-8") as f:
        json.dump(summary, f, indent=2)
    report_path = _write_diagnostic_report(meta, result_root, summary)

    log.info("=== ZIP STRICT GUI-ONLY OSWORLD 2.1 SUMMARY ===")
    log.info(
        "Completed: %d/%d | Partial Score: %.2f%% | Strict Binary Pass: %d/%d (%.2f%%) | Avg Steps: %.1f | Prompt Cache Hit: %.1f%%",
        summary["completed"],
        summary["total_selected"],
        summary["partial_score_pct"],
        summary["binary_pass_count"],
        summary["completed"],
        summary["binary_pass_pct"],
        summary["avg_steps"],
        summary["cache_hit_pct"],
    )
    log.info("Saved summary to %s and forensic report to %s", summary_path, report_path)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
