"""ZipOSWorldAgent — strict GUI-only OSWorld 2.1 agent harness.

Drop-in compatible with xlang-ai/OSWorld-V2's `lib_run_single.run_single_example`
and multi-phase `_run_multi_phase_task_example`:
- `reset(runtime_logger=None)`
- `predict(instruction: str, obs: dict) -> tuple[str, list[str]]`
- `task_current_date` attribute (populated by `_configure_agent_for_task`)

Strict GUI-only contract:
- Consumes ONLY `obs["screenshot"]` (1920x1080 PNG bytes) and optional `obs["user_response"]`.
- Emits ONLY `pyautogui` action strings, `"DONE"`, `"FAIL"`, `"WAIT"`, or `[]` (explicit `ask_user`).
"""

from __future__ import annotations

import concurrent.futures
import json
import logging
import math
import os
import re
import time
import urllib.error
import urllib.request
from typing import Any, Callable, Optional

try:
    import requests as _requests  # type: ignore
except Exception:  # pragma: no cover
    _requests = None

from .actions import ActionCompilationError, compile_desktop_steps
from .compaction import compact_trajectory, count_active_images, prune_old_images
from .fast_path import (
    build_fast_content_steps,
    classify_fast_path,
    generate_ai_fill_text,
    generate_fast_content,
)
from .loop_breaker import (
    LoopBreaker,
    evaluate_finish_gate,
    redact_secrets,
    semantic_action_signature,
    visual_state_key,
)
from .prompt import SYSTEM_PROMPT_LINUX_GUI, build_gui_tools
from .vision import (
    SCREEN_NOTE,
    HostOCR,
    changed_region_roi,
    crop_roi_with_grid,
    encode_full_frame,
    frame_diff_ratio,
    local_patch_diff_ratio,
    open_screenshot_bytes,
)

DEFAULT_FIREWORKS_BASE_URL = "https://api.fireworks.ai/inference/v1"
DEFAULT_FIREWORKS_MODEL = "accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast"
DEFAULT_DEEPSEEK_BASE_URL = "https://api.deepseek.com/v1"

MACRO_SYSTEM_PROMPT = (
    "You are Zip's decoupled background Macro-Planner advising a strict GUI-only Ubuntu desktop agent "
    "(up to 24 batched mouse/keyboard steps per turn, ROI zoom, persistent memory). Output a concise, concrete "
    "Mega-Batch Execution Plan (<=160 words, 3-6 phases targeting 10-45 total turns). "
    "CRITICAL ROUTING RULE: If the task uses an open web app/portal/webmail/form in Chrome, plan DIRECT CHROME GUI "
    "mega-batches (click/type/tab/submit + Ctrl+L native file picker) — NEVER plan inspecting Chrome cache/cookies/IndexedDB, "
    "reading minified JS bundles (app.js), or reverse-engineering private web /api/ endpoints via curl/Python/CDP! "
    "Only use a 1-2 turn Terminal helper on web tasks to summarize local PDFs/CSVs or stitch 4+ local images/receipts "
    "into a labeled contact-sheet PNG, then Alt+Tab straight back to Chrome. "
    "For local file/office/code/data tasks, plan ONE comprehensive 30-60 line discovery script + ONE complete in-place "
    "solver+verifier script (zero micro-peek loops). Include exact target output paths and final visual verification. No preamble."
)

REASON_SYSTEM_PROMPT = (
    "You are Zip's Deep Reasoner assisting a strict GUI-only Ubuntu desktop agent. "
    "Solve the problem rigorously and concisely (exact formulas, coordinates, filenames, logic, or UI recovery steps). "
    "Double-check constraints and edge cases. Keep the final answer direct and actionable."
)

COMPACT_SYSTEM_PROMPT = (
    "You are Zip's Factual State Compactor for a long-horizon Ubuntu desktop agent. "
    "Distill the prior ledger, SEEN/SCREEN visual observations, and newly evicted turns into a dense, lossless Working State Ledger (<=450 words) "
    "using bullet sections: (1) Extracted Facts (exact names, IDs, dates, times, rooms, course codes, visual/image findings, requirements, file paths, numbers), "
    "(2) Completed Edits/Outputs, (3) Dead Ends / Failed Commands (so they are never repeated), and (4) Concrete Next Step. "
    "Never omit specific numbers, IDs, dates, times, or filenames from SEEN/SCREEN lines. No preamble."
)

SPEC_BRANCH_SYSTEM_PROMPT = (
    "You are Zip's wait-time Speculative Branch Planner. While the desktop waits for a slow operation "
    "(download, render, build, app launch), predict up to 2 high-confidence deterministic next-action branches "
    "as raw JSON (no markdown fences): "
    '{"branches": [{"match_all": ["distinctive visible phrase >=4 chars"], "match_any": [], "steps": [<desktop steps>], "note": "<=8 words"}]}. '
    "ONLY emit a branch when a distinctive on-screen phrase unambiguously confirms the expected outcome and the next steps require zero unknown data. "
    'If uncertain, return {"branches": []}.'
)


class LLMAPIError(RuntimeError):
    """Raised when the chat completions endpoint fails after retries."""


class QuotaExhaustedError(LLMAPIError):
    """Raised immediately on hard rolling usage-cap / quota HTTP 429s so queues fail-fast cleanly."""


def _is_hard_quota_429(err_body: str) -> bool:
    low = (err_body or "").lower()
    return any(
        tok in low
        for tok in (
            "usage_limit_reached",
            "usage cap has been reached",
            "insufficient_quota",
            "rolling 5-hour",
        )
    )


def _resolve_chat_endpoint(base_url: str) -> str:
    clean = base_url.rstrip("/")
    if clean.endswith("/chat/completions"):
        return clean
    return f"{clean}/chat/completions"


def _make_http_session() -> Any:
    if _requests is None:
        return None
    sess = _requests.Session()
    try:
        from requests.adapters import HTTPAdapter  # type: ignore

        adapter = HTTPAdapter(pool_connections=4, pool_maxsize=8)
        sess.mount("https://", adapter)
        sess.mount("http://", adapter)
    except Exception:
        pass
    return sess


def _post_chat_completions(
    *,
    endpoint: str,
    api_key: str,
    body: dict[str, Any],
    timeout_s: float = 120.0,
    max_retries: int = 4,
    logger: Optional[logging.Logger] = None,
    session: Any = None,
) -> dict[str, Any]:
    """POST OpenAI-compatible chat/completions with HTTP Keep-Alive, retry, and reasoning_effort fallback."""
    payload = dict(body)
    last_err: Optional[Exception] = None
    headers = {
        "Content-Type": "application/json",
        "Authorization": f"Bearer {api_key}",
        "User-Agent": "Zip-OSWorld-GUI/1.0",
    }

    for attempt in range(max_retries):
        raw_bytes = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        if session is not None:
            try:
                resp = session.post(endpoint, data=raw_bytes, headers=headers, timeout=timeout_s)
                if resp.status_code == 200:
                    return resp.json()
                err_body = (resp.text or "")[:600]
                if resp.status_code == 400 and "reasoning_effort" in payload and "reasoning_effort" in err_body.lower():
                    payload.pop("reasoning_effort", None)
                    if logger:
                        logger.warning("API rejected reasoning_effort; retrying without it.")
                    continue
                if resp.status_code == 429 and _is_hard_quota_429(err_body):
                    raise QuotaExhaustedError(f"HTTP 429 quota exhausted from {endpoint}: {err_body}")
                last_err = LLMAPIError(f"HTTP {resp.status_code} from {endpoint}: {err_body}")
                if resp.status_code in (429, 500, 502, 503, 504) and attempt + 1 < max_retries:
                    backoff = min(20.0, 1.5 * (2**attempt))
                    if logger:
                        logger.warning("Transient HTTP %s; retrying in %.1fs...", resp.status_code, backoff)
                    time.sleep(backoff)
                    continue
                raise last_err
            except LLMAPIError:
                raise
            except Exception as exc:
                last_err = LLMAPIError(f"Network/JSON error from {endpoint}: {exc}")
                if attempt + 1 < max_retries:
                    backoff = min(15.0, 1.2 * (2**attempt))
                    if logger:
                        logger.warning("Transient transport error (%s); retrying in %.1fs...", exc, backoff)
                    time.sleep(backoff)
                    continue
                raise last_err from exc

        req = urllib.request.Request(
            endpoint,
            data=raw_bytes,
            method="POST",
            headers=headers,
        )
        try:
            with urllib.request.urlopen(req, timeout=timeout_s) as resp:
                data = resp.read().decode("utf-8", errors="replace")
                return json.loads(data)
        except urllib.error.HTTPError as exc:
            err_body = ""
            try:
                err_body = exc.read().decode("utf-8", errors="replace")[:600]
            except Exception:
                pass
            # Some OpenAI-compatible gateways reject `reasoning_effort` on certain models
            if exc.code == 400 and "reasoning_effort" in payload and "reasoning_effort" in err_body.lower():
                payload.pop("reasoning_effort", None)
                if logger:
                    logger.warning("API rejected reasoning_effort; retrying without it.")
                continue
            if exc.code == 429 and _is_hard_quota_429(err_body):
                raise QuotaExhaustedError(f"HTTP 429 quota exhausted from {endpoint}: {err_body}") from exc
            last_err = LLMAPIError(f"HTTP {exc.code} from {endpoint}: {err_body}")
            if exc.code in (429, 500, 502, 503, 504) and attempt + 1 < max_retries:
                backoff = min(20.0, 1.5 * (2**attempt))
                if logger:
                    logger.warning("Transient HTTP %s; retrying in %.1fs...", exc.code, backoff)
                time.sleep(backoff)
                continue
            raise last_err from exc
        except (urllib.error.URLError, TimeoutError, OSError, json.JSONDecodeError) as exc:
            last_err = LLMAPIError(f"Network/JSON error from {endpoint}: {exc}")
            if attempt + 1 < max_retries:
                backoff = min(15.0, 1.2 * (2**attempt))
                if logger:
                    logger.warning("Transient transport error (%s); retrying in %.1fs...", exc, backoff)
                time.sleep(backoff)
                continue
            raise last_err from exc

    raise last_err or LLMAPIError("Inference failed after retries")


class ZipOSWorldAgent:
    """Strict GUI-only Zip harness implementing OSWorld 2.1's `agent.predict(instruction, obs)` API."""

    def __init__(
        self,
        *,
        model: str = DEFAULT_FIREWORKS_MODEL,
        api_key: Optional[str] = None,
        base_url: str = DEFAULT_FIREWORKS_BASE_URL,
        screen_width: int = 1920,
        screen_height: int = 1080,
        base_reasoning_effort: str = "low",
        max_tokens: int = 4096,
        temperature: float = 0.0,
        max_internal_subturns: int = 6,
        keep_full_images: int = 1,
        prune_trigger_images: int = 3,
        compact_at_messages: int = 360,
        compact_keep_recent: int = 180,
        max_steps: int = 500,
        enable_macro_planner: bool = True,
        enable_llm_compaction: bool = True,
        enable_ocr_digests: bool = False,
        enable_verify_before_done: bool = True,
        enable_delta_vision: bool = False,
        enable_speculative_branching: bool = False,
        enable_fast_path: bool = True,
        milestone_interval: int = 35,
        ocr_backend: str = "auto",
        full_max_dim: int = 1920,
        full_jpeg_quality: int = 76,
        roi_max_dim: int = 1280,
        timeout_s: float = 120.0,
        client_fn: Optional[Callable[[dict[str, Any]], dict[str, Any]]] = None,
        ocr_engine: Optional[HostOCR] = None,
    ) -> None:
        self.model = model
        self.base_url = base_url
        self.endpoint = _resolve_chat_endpoint(base_url)
        self.api_key = (
            api_key
            or os.environ.get("FIREWORKS_API_KEY")
            or os.environ.get("DEEPSEEK_API_KEY")
            or os.environ.get("OPENAI_API_KEY")
            or ""
        )
        self.screen_width = int(screen_width)
        self.screen_height = int(screen_height)
        self.base_reasoning_effort = base_reasoning_effort
        self.max_tokens = int(max_tokens)
        self.temperature = float(temperature)
        self.max_internal_subturns = max(1, int(max_internal_subturns))
        self.keep_full_images = max(1, int(keep_full_images))
        self.prune_trigger_images = max(self.keep_full_images + 2, int(prune_trigger_images))
        self.compact_at_messages = max(20, int(compact_at_messages))
        self.compact_keep_recent = max(10, int(compact_keep_recent))
        self.max_steps = max(1, int(max_steps))
        self.enable_macro_planner = bool(enable_macro_planner)
        self.enable_llm_compaction = bool(enable_llm_compaction)
        self.enable_ocr_digests = bool(enable_ocr_digests)
        self.enable_verify_before_done = bool(enable_verify_before_done)
        self.enable_delta_vision = bool(enable_delta_vision)
        self.enable_speculative_branching = bool(enable_speculative_branching)
        self.enable_fast_path = bool(enable_fast_path)
        self.milestone_interval = max(0, int(milestone_interval))
        self.full_max_dim = int(full_max_dim)
        self.full_jpeg_quality = max(45, min(95, int(full_jpeg_quality)))
        self.roi_max_dim = int(roi_max_dim)
        self.timeout_s = float(timeout_s)
        self._client_fn = client_fn
        self._ocr = ocr_engine if ocr_engine is not None else HostOCR(backend=ocr_backend)
        self._tools = build_gui_tools()
        self._http_session = _make_http_session()
        self._logger: logging.Logger = logging.getLogger("zip.osworld")

        # Set externally by OSWorld's `_configure_agent_for_task`
        self.task_current_date: Optional[str] = None
        # Optional path to append structured per-turn forensic JSONL trace
        self.trace_path: Optional[str] = None

        # Per-episode state (initialized in reset())
        self._executor: Optional[concurrent.futures.ThreadPoolExecutor] = None
        self._ocr_executor: Optional[concurrent.futures.ThreadPoolExecutor] = None
        self._spec_executor: Optional[concurrent.futures.ThreadPoolExecutor] = None
        self.reset()

    def reset(self, runtime_logger: Optional[logging.Logger] = None) -> None:
        """Reset all per-task state for a new OSWorld episode or multi-phase task."""
        if runtime_logger is not None:
            self._logger = runtime_logger
        for ex_attr in ("_executor", "_ocr_executor", "_spec_executor"):
            ex = getattr(self, ex_attr, None)
            if ex is not None:
                try:
                    ex.shutdown(wait=False, cancel_futures=True)
                except Exception:
                    pass
                setattr(self, ex_attr, None)

        self.messages: list[dict[str, Any]] = []
        self.memory: dict[str, str] = {}
        self._memory_dirty: bool = False
        self._last_memory_inject_step: int = -99
        self._ocr_futures: dict[int, concurrent.futures.Future[str]] = {}
        self._ocr_digests: dict[int, str] = {}
        self._ocr_pending: int = 0
        self.step_count: int = 0
        self.instruction: str = ""
        self._prev_png: Optional[bytes] = None
        self._prev_img: Any = None
        self._last_image_url: Optional[str] = None
        self._last_action_mutated: bool = False
        self._last_action_mechanical: bool = False
        self._last_action_analytical: bool = False
        self._requested_next_effort: Optional[str] = None
        self._last_click_pt: Optional[tuple[float, float]] = None
        self._recent_clicks: list[tuple[float, float]] = []
        self._recent_action_sigs: list[str] = []
        self._loop_breaker = LoopBreaker(window_size=18)
        self._loop_breaker_warning: str = ""
        self._loop_breaker_escalate: bool = False
        self._treadmill_warning: str = ""
        self._batch_coach_note: str = ""
        self._last_treadmill_step: int = -99
        self._web_re_steps: list[int] = []
        self._last_web_re_step: int = -99
        self._viewer_launch_steps: list[int] = []
        self._last_viewer_tip_step: int = -99
        self._single_gui_streak: int = 0
        self._micro_shell_streak: int = 0
        self._last_batch_coach_step: int = -99
        self._last_diff_ratio: float = 1.0
        self._last_patch_diff_ratio: float = 1.0
        self._last_obs_msg: Optional[dict[str, Any]] = None
        self._last_ocr_digest: str = ""
        self._stagnant_streak: int = 0
        self._error_streak: int = 0
        self._had_error: bool = False
        self._done_verified_step: int = -1
        self._macro_future: Optional[concurrent.futures.Future[str]] = None
        self._macro_injected: bool = False
        self._spec_future: Optional[concurrent.futures.Future[list[dict[str, Any]]]] = None
        self._delta_streak: int = 0
        self._force_full_next: bool = True

        # Telemetry
        self.stats: dict[str, Any] = {
            "model": self.model,
            "endpoint": self.endpoint,
            "api_calls": 0,
            "reason_calls": 0,
            "macro_calls": 0,
            "roi_calls": 0,
            "ocr_calls": 0,
            "ocr_digests": 0,
            "delta_frames": 0,
            "speculative_calls": 0,
            "speculative_hits": 0,
            "fast_path_zero_llm_hits": 0,
            "fast_path_hybrid_hits": 0,
            "fast_content_calls": 0,
            "observed_notes": 0,
            "stagnation_events": 0,
            "loop_breaker_events": 0,
            "finish_gate_warnings": 0,
            "compactions": 0,
            "prompt_tokens": 0,
            "cached_tokens": 0,
            "completion_tokens": 0,
            "total_api_latency_s": 0.0,
        }

    def usage_summary(self) -> dict[str, Any]:
        out = dict(self.stats)
        pt = out["prompt_tokens"] or 0
        ct = out["cached_tokens"] or 0
        out["cache_hit_rate"] = round(ct / pt, 4) if pt > 0 else 0.0
        out["total_api_latency_s"] = round(float(out["total_api_latency_s"]), 2)
        out["env_steps"] = self.step_count
        out["ocr_backend"] = self._ocr.backend_name
        return out

    def _trace(self, event: str, payload: dict[str, Any]) -> None:
        if not self.trace_path:
            return
        try:
            rec = {
                "ts": round(time.time(), 3),
                "step": self.step_count,
                "event": event,
                **payload,
            }
            with open(self.trace_path, "a", encoding="utf-8") as f:
                f.write(json.dumps(rec, ensure_ascii=False, default=str) + "\n")
        except Exception:
            pass

    def _call_llm(self, body: dict[str, Any]) -> dict[str, Any]:
        t0 = time.perf_counter()
        if self._client_fn is not None:
            resp = self._client_fn(body)
        else:
            if not self.api_key:
                raise LLMAPIError(
                    "Missing API key: set FIREWORKS_API_KEY (or DEEPSEEK_API_KEY / api_key)."
                )
            resp = _post_chat_completions(
                endpoint=self.endpoint,
                api_key=self.api_key,
                body=body,
                timeout_s=self.timeout_s,
                logger=self._logger,
                session=self._http_session,
            )
        dt = time.perf_counter() - t0
        self.stats["api_calls"] += 1
        self.stats["total_api_latency_s"] += dt
        usage = resp.get("usage") if isinstance(resp, dict) else None
        if isinstance(usage, dict):
            self.stats["prompt_tokens"] += int(usage.get("prompt_tokens") or 0)
            self.stats["completion_tokens"] += int(usage.get("completion_tokens") or 0)
            details = usage.get("prompt_tokens_details")
            if isinstance(details, dict):
                self.stats["cached_tokens"] += int(details.get("cached_tokens") or 0)
        return resp

    def _launch_macro_planner(self, instruction: str, image_url: str) -> None:
        if not self.enable_macro_planner or self._macro_future is not None:
            return
        if self._client_fn is None and not self.api_key:
            return
        self._executor = concurrent.futures.ThreadPoolExecutor(max_workers=1)
        user_text = f"Task instruction:\n{instruction}"
        if self.task_current_date:
            user_text = f"Current date: {self.task_current_date}\n\n{user_text}"
        macro_body = {
            "model": self.model,
            "messages": [
                {"role": "system", "content": MACRO_SYSTEM_PROMPT},
                {
                    "role": "user",
                    "content": [
                        {"type": "text", "text": user_text},
                        {"type": "image_url", "image_url": {"url": image_url}},
                    ],
                },
            ],
            "max_tokens": 1024,
            "reasoning_effort": "low",
            "stream": False,
        }

        def _run_macro() -> str:
            try:
                r = self._call_llm(macro_body)
                self.stats["macro_calls"] += 1
                msg = (r.get("choices") or [{}])[0].get("message") or {}
                txt = msg.get("content")
                return txt.strip()[:1200] if isinstance(txt, str) else ""
            except Exception as exc:
                self._logger.debug("Macro planner failed cleanly: %s", exc)
                return ""

        self._macro_future = self._executor.submit(_run_macro)

    def _collect_macro_plan(self, timeout_s: float = 0.05) -> str:
        if self._macro_injected or self._macro_future is None:
            return ""
        if not self._macro_future.done():
            try:
                plan = self._macro_future.result(timeout=timeout_s)
            except concurrent.futures.TimeoutError:
                return ""
            except Exception:
                self._macro_injected = True
                return ""
        else:
            try:
                plan = self._macro_future.result()
            except Exception:
                plan = ""
        self._macro_injected = True
        return plan.strip()

    def _extract_slow_wait_sec(self, emitted_actions: list[str]) -> float:
        joined = " ".join(emitted_actions)
        if "_zw['wait']" in joined:
            return 0.0
        return sum(float(m) for m in re.findall(r"time\.sleep\(([0-9.]+)\)", joined))

    def _launch_speculative_branches(self, wait_note: str) -> None:
        if not self.enable_speculative_branching or self._ocr.backend_name == "none":
            return
        if self._client_fn is None and not self.api_key:
            return
        if self._spec_executor is None:
            self._spec_executor = concurrent.futures.ThreadPoolExecutor(max_workers=1)
        recent_ctx = "\n".join(self._recent_action_sigs[-5:])
        mem_json = json.dumps(self.memory, ensure_ascii=False)[:1200] if self.memory else "{}"
        user_txt = (
            f"Instruction:\n{self.instruction[:1000]}\n\n"
            f"Memory: {mem_json}\n"
            f"Recent actions:\n{recent_ctx}\n"
            f"Current slow wait reason: {wait_note[:220]}"
        )
        spec_body = {
            "model": self.model,
            "messages": [
                {"role": "system", "content": SPEC_BRANCH_SYSTEM_PROMPT},
                {"role": "user", "content": user_txt},
            ],
            "max_tokens": 768,
            "reasoning_effort": "none",
            "stream": False,
        }

        def _run_spec() -> list[dict[str, Any]]:
            try:
                r = self._call_llm(spec_body)
                self.stats["speculative_calls"] += 1
                msg = (r.get("choices") or [{}])[0].get("message") or {}
                raw = str(msg.get("content") or "").strip()
                if raw.startswith("```"):
                    raw = re.sub(r"^```[a-zA-Z]*\s*", "", raw)
                    raw = re.sub(r"\s*```$", "", raw)
                parsed = json.loads(raw)
                branches = parsed.get("branches") if isinstance(parsed, dict) else None
                return [b for b in branches[:2] if isinstance(b, dict)] if isinstance(branches, list) else []
            except Exception:
                return []

        self._spec_future = self._spec_executor.submit(_run_spec)

    def _try_consume_speculative_branch(
        self, cur_png: bytes, cur_img: Any
    ) -> Optional[tuple[str, list[str]]]:
        fut = self._spec_future
        self._spec_future = None
        if fut is None or not fut.done() or self._ocr.backend_name == "none":
            return None
        try:
            branches = fut.result(timeout=0.01) or []
        except Exception:
            return None
        if not branches:
            return None
        digest = self._ocr.extract_screen_digest(cur_png, max_chars=2400)
        self.stats["ocr_calls"] += 1
        if not digest:
            return None
        low = digest.lower()
        for idx, br in enumerate(branches):
            m_all = [str(s).strip().lower() for s in (br.get("match_all") or []) if len(str(s).strip()) >= 4]
            m_any = [str(s).strip().lower() for s in (br.get("match_any") or []) if len(str(s).strip()) >= 4]
            if not m_all and not m_any:
                continue
            if m_all and not all(tok in low for tok in m_all):
                continue
            if m_any and not any(tok in low for tok in m_any):
                continue
            steps = br.get("steps")
            if not isinstance(steps, list) or not steps:
                continue
            try:
                cmds, _ = compile_desktop_steps(steps, width=self.screen_width, height=self.screen_height)
            except ActionCompilationError:
                continue
            note = str(br.get("note") or f"Speculative branch #{idx + 1}").strip()[:120]
            tc_id = f"spec_{self.step_count + 1}_{idx}"
            safe_digest = redact_secrets(digest)
            # Keep conversation history & tool_call pairing 100% coherent
            self.messages.append(
                {
                    "role": "user",
                    "content": (
                        f"Step {self.step_count}/{self.max_steps} observation "
                        f"(speculative branch matched via host OCR):\n{safe_digest[:900]}"
                    ),
                }
            )
            self.messages.append(
                {
                    "role": "assistant",
                    "content": "",
                    "tool_calls": [
                        {
                            "id": tc_id,
                            "type": "function",
                            "function": {
                                "name": "desktop",
                                "arguments": json.dumps(
                                    {"current_screen_facts": "", "note": note, "steps": steps},
                                    ensure_ascii=False,
                                ),
                            },
                        }
                    ],
                }
            )
            self.messages.append(
                {
                    "role": "tool",
                    "tool_call_id": tc_id,
                    "content": f"Dispatched {len(cmds)} speculative GUI action(s): {self._summarize_steps_short(steps)}.",
                }
            )
            self._prev_png = cur_png
            self._prev_img = cur_img
            self.step_count += 1
            self._force_full_next = True
            self._last_action_mutated = any(
                str(s.get("action", "")).lower() not in ("wait", "move")
                for s in steps
                if isinstance(s, dict)
            )
            self._loop_breaker.record(
                visual_state_key(cur_img),
                semantic_action_signature("desktop", {"steps": steps}),
            )
            self.stats["speculative_hits"] += 1
            self._trace(
                "speculative_hit",
                {"branch_idx": idx, "note": note, "actions": cmds, "match_all": m_all, "match_any": m_any},
            )
            return f"[Speculative hit] {note}", cmds
        return None

    def _submit_ocr_digest(self, msg: dict[str, Any], png_bytes: bytes) -> None:
        """Compute host-side pixel OCR text digest asynchronously while the LLM call runs."""
        if not self.enable_ocr_digests or self._ocr.backend_name == "none":
            return
        # Backpressure guard: never allow background OCR tasks to pile up and starve host CPU
        if self._ocr_pending >= 3:
            return
        if self._ocr_executor is None:
            self._ocr_executor = concurrent.futures.ThreadPoolExecutor(max_workers=1)
        mid = id(msg)
        self._ocr_pending += 1

        def _extract() -> str:
            try:
                return self._ocr.extract_screen_digest(png_bytes, max_chars=1200)
            except Exception:
                return ""
            finally:
                self._ocr_pending = max(0, self._ocr_pending - 1)

        self._ocr_futures[mid] = self._ocr_executor.submit(_extract)

    def _get_msg_digest(self, msg: dict[str, Any]) -> str:
        """Resolve the precomputed host OCR text digest for a pruned screenshot message."""
        mid = id(msg)
        if mid in self._ocr_digests:
            return self._ocr_digests[mid]
        fut = self._ocr_futures.pop(mid, None)
        if fut is None:
            return ""
        try:
            dig = str(fut.result(timeout=1.5) or "").strip()
        except Exception:
            dig = ""
        if dig:
            dig = redact_secrets(dig)
        self._ocr_digests[mid] = dig
        if dig:
            self.stats["ocr_digests"] += 1
        # Keep side maps bounded over 500-step episodes
        if len(self._ocr_digests) > 160:
            live_ids = {id(m) for m in self.messages}
            self._ocr_digests = {k: v for k, v in self._ocr_digests.items() if k in live_ids}
        return dig

    def _current_ocr_digest(self, cur_png: bytes) -> str:
        """Return a secret-redacted host OCR digest for the current screenshot."""
        if self._last_ocr_digest:
            return self._last_ocr_digest
        dig = ""
        if self._last_obs_msg is not None:
            dig = self._get_msg_digest(self._last_obs_msg)
        if not dig and self._ocr.backend_name != "none":
            try:
                dig = self._ocr.extract_screen_digest(cur_png, max_chars=1200)
            except Exception:
                dig = ""
            if dig:
                dig = redact_secrets(dig)
        self._last_ocr_digest = dig
        return dig

    def _summarize_evicted_slice(
        self, prior_ledger: str, new_lines_text: str, memory: dict[str, str]
    ) -> str:
        if not self.enable_llm_compaction:
            return ""
        if self._client_fn is None and not self.api_key:
            return ""
        parts = [f"Original task instruction:\n{self.instruction[:1400]}"]
        if prior_ledger:
            parts.append(f"Prior ledger:\n{prior_ledger[:2400]}")
        parts.append(f"Newly evicted turns (including SCREEN host OCR digests):\n{new_lines_text[:9000]}")
        if memory:
            parts.append(f"Current memory:\n{json.dumps(memory, ensure_ascii=False)[:2200]}")
        body = {
            "model": self.model,
            "messages": [
                {"role": "system", "content": COMPACT_SYSTEM_PROMPT},
                {"role": "user", "content": "\n\n".join(parts)},
            ],
            "max_tokens": 1600,
            "reasoning_effort": "low",
            "stream": False,
        }
        try:
            r = self._call_llm(body)
            msg = (r.get("choices") or [{}])[0].get("message") or {}
            txt = msg.get("content")
            return txt.strip()[:3400] if isinstance(txt, str) else ""
        except Exception as exc:
            self._logger.debug("LLM compaction fallback: %s", exc)
            return ""

    def _pick_reasoning_effort(
        self,
        *,
        just_used_roi: bool,
        verifying_done: bool,
        force_none: bool,
        milestone_turn: bool = False,
        treadmill_turn: bool = False,
        loop_breaker_turn: bool = False,
        budget_turn: bool = False,
        major_screen_change: bool = False,
        screen_transition: bool = False,
        after_compaction: bool = False,
        mechanical_reflex: bool = False,
        analytical_turn: bool = False,
        requested_effort: Optional[str] = None,
    ) -> str:
        if force_none:
            return "none"
        if (
            self._error_streak >= 2
            or self._stagnant_streak >= 3
            or treadmill_turn
            or loop_breaker_turn
            or budget_turn
        ):
            return "high"
        # Note: major_screen_change (window switches / slide flips) no longer forces medium
        # (it caused 70-86% of unnecessary medium escalations in v8.2-v9.2).
        # Pre-DONE verbatim output-contract verification runs at 'medium' (~1.97s median vs 2.38s
        # high with far lower tail latency while preserving rigorous audit quality).
        if (
            self.step_count <= 1
            or verifying_done
            or milestone_turn
            or after_compaction
            or self._error_streak == 1
            or self._stagnant_streak == 2
            or (just_used_roi and self._stagnant_streak >= 1)
        ):
            return "medium"
        if just_used_roi and self.base_reasoning_effort in ("none", "smart"):
            return "low"
        # Honor upward effort requests immediately
        if requested_effort in ("low", "medium"):
            return requested_effort
        # Smart Dual-Process mode (v15): NEVER let a casual next_effort='none' override
        # initial recon (Turn 1-2) or analytical script/data output turns; keep mechanical
        # reflexes, explicit non-analytical next_effort='none', and small incremental UI
        # steps (<12% diff) at System-1 'none', while meaningful new UI screens/dialogs
        # (>=12% diff) get 'low' reasoning (+0.4s) so pure-GUI tasks never starve.
        if self.base_reasoning_effort == "smart":
            if analytical_turn:
                return "low"
            if mechanical_reflex and self._stagnant_streak == 0 and self._error_streak == 0:
                return "none"
            if self.step_count in (2, 3):
                return "low"
            if requested_effort == "none":
                return "none"
            if screen_transition:
                return "low"
            return "none"
        if requested_effort == "none":
            return "none"
        if mechanical_reflex and self._stagnant_streak == 0 and self._error_streak == 0:
            return "none"
        # Protect Turn 1 (step_count == 2, first turn after Turn-0 macro/init) when base='none'
        if self.base_reasoning_effort == "none" and self.step_count == 2:
            return "low"
        return self.base_reasoning_effort

    def _summarize_steps_short(self, steps: list[dict[str, Any]]) -> str:
        parts = []
        for s in steps[:8]:
            a = str(s.get("action", "?"))
            if a in ("click", "double_click", "triple_click", "right_click", "move") and s.get("x") is not None:
                parts.append(f"{a}({s.get('x')},{s.get('y')})")
            elif a == "type":
                parts.append(f"type({str(s.get('text', ''))[:32]!r})")
            elif a == "open_url":
                parts.append(f"open_url({str(s.get('url') or s.get('text') or '')[:40]!r})")
            elif a == "fill_fields":
                flds = s.get("fields")
                cnt = len(flds) if isinstance(flds, list) else 0
                parts.append(f"fill_fields({cnt} fields)")
            elif a == "press":
                parts.append(f"press({s.get('text') or s.get('keys')})")
            elif a == "drag":
                parts.append(f"drag({s.get('x')},{s.get('y')}->{s.get('x2')},{s.get('y2')})")
            elif a == "scroll":
                parts.append(f"scroll(dy={s.get('dy', 0)},dx={s.get('dx', 0)})")
            else:
                parts.append(a)
        return ", ".join(parts)

    def _build_stagnation_feedback(
        self, cur_png: bytes, cur_img: Any, diff_ratio: float
    ) -> tuple[str, Optional[dict[str, Any]]]:
        notes: list[str] = []
        stagnation_roi: Optional[dict[str, Any]] = None

        # Clear click-loop memory when the screen genuinely transitioned (e.g. new window/page)
        if diff_ratio >= 0.20:
            self._recent_clicks.clear()

        local_diff = (
            local_patch_diff_ratio(self._prev_img, cur_img, self._last_click_pt)
            if self._last_click_pt is not None and self._prev_img is not None
            else (
                local_patch_diff_ratio(self._prev_png, cur_png, self._last_click_pt)
                if self._last_click_pt is not None
                else diff_ratio
            )
        )
        self._last_patch_diff_ratio = local_diff
        # Avoid false-positive stagnation when a click/type mutates a small input, checkbox, or pill
        is_stagnant = self._last_action_mutated and (
            (diff_ratio < 0.0012 and local_diff < 0.008)
            if self._last_click_pt is not None
            else (diff_ratio < 0.0010)
        )

        if is_stagnant:
            self._stagnant_streak += 1
            self.stats["stagnation_events"] += 1
            self._had_error = True
            notes.append(
                f"[Stagnation detected] Screen barely changed after your previous action (diff={diff_ratio:.4f}, local={local_diff:.4f}). "
                "Do NOT repeat the same click blindly — inspect the zoomed red-crosshair ROI below (showing where your last click landed) "
                "or use keyboard shortcuts / an alternate UI control."
            )
            if self._last_click_pt is not None:
                cx, cy = self._last_click_pt
                rx = max(0, min(700, int(round(cx - 150))))
                ry = max(0, min(700, int(round(cy - 150))))
                roi_box = {"x": rx, "y": ry, "w": 300, "h": 300}
                try:
                    roi_res = crop_roi_with_grid(
                        cur_png,
                        roi_box,
                        max_dim=896,
                        mark_point=(cx, cy),
                    )
                    stagnation_roi = {
                        "data_url": roi_res["data_url"],
                        "note": (
                            f"Auto-zoom around your missed click ({int(round(cx))}, {int(round(cy))}) marked by a RED crosshair. "
                            + roi_res["note"]
                        ),
                    }
                    self.stats["roi_calls"] += 1
                except Exception:
                    stagnation_roi = None

                ocr_rx = max(0, min(560, int(round(cx - 220))))
                ocr_ry = max(0, min(560, int(round(cy - 220))))
                labels = self._ocr.recognize(
                    cur_png,
                    roi={"x": ocr_rx, "y": ocr_ry, "w": 440, "h": 440},
                    near=(cx, cy),
                    limit=24,
                )
                self.stats["ocr_calls"] += 1
                if labels:
                    notes.append(
                        f"Nearby on-screen text (GLOBAL 0..1000 coords, closest first): {json.dumps(labels, ensure_ascii=False)}"
                    )
        else:
            self._stagnant_streak = 0

        if self._last_click_pt is not None:
            cx, cy = self._last_click_pt
            near_hits = sum(
                1
                for px, py in self._recent_clicks[:-1]
                if math.hypot(px - cx, py - cy) <= 26.0
            )
            if near_hits >= 2:
                self._had_error = True
                notes.append(
                    f"[Loop guard] You clicked near ({int(round(cx))}, {int(round(cy))}) {near_hits + 1} times recently on the same screen. "
                    "Use the exact coordinates from the zoomed ROI/OCR or try a keyboard shortcut instead."
                )

        return "\n".join(notes), stagnation_roi

    def _execute_host_tool(
        self,
        name: str,
        args: dict[str, Any],
        cur_png: bytes,
    ) -> tuple[str, Optional[dict[str, Any]], bool]:
        """Execute a pure-host tool (vision, memory, reason) without touching the VM.

        Returns (tool_text, optional_roi_attachment, had_error).
        """
        if name == "vision":
            action = str(args.get("action", "roi")).lower()
            if action != "roi":
                return "ERROR: Only vision(action='roi', x, y, w, h) is supported in strict GUI-only mode.", None, True
            try:
                roi_res = crop_roi_with_grid(
                    cur_png,
                    {"x": args.get("x", 0), "y": args.get("y", 0), "w": args.get("w", 250), "h": args.get("h", 250)},
                    max_dim=self.roi_max_dim,
                )
            except Exception as exc:
                return f"ERROR: Invalid vision ROI arguments: {exc}", None, True
            self.stats["roi_calls"] += 1
            ocr_lines = ""
            if args.get("ocr", True) is not False:
                labels = self._ocr.recognize(cur_png, roi=roi_res["roi"], limit=36)
                self.stats["ocr_calls"] += 1
                if labels:
                    ocr_lines = (
                        "OCR labels inside ROI (GLOBAL 0..1000 coordinates): "
                        + json.dumps(labels, ensure_ascii=False)
                        + "\n"
                    )
            return (
                f"Zoomed ROI ready for global region x={int(round(roi_res['roi']['x']))}..{int(round(roi_res['roi']['x'] + roi_res['roi']['w']))}, "
                f"y={int(round(roi_res['roi']['y']))}..{int(round(roi_res['roi']['y'] + roi_res['roi']['h']))}.",
                {"data_url": roi_res["data_url"], "note": ocr_lines + roi_res["note"]},
                False,
            )

        if name == "memory":
            action = str(args.get("action", "list")).lower()
            if action == "set":
                key = str(args.get("key") or "").strip()[:80]
                val = str(args.get("value") or "").strip()[:2000]
                if not key:
                    return "ERROR: memory(set) requires a non-empty key.", None, True
                self.memory[key] = val
                self._memory_dirty = True
                return f"Saved memory[{key!r}]. Total keys: {len(self.memory)}.", None, False
            if action == "delete":
                key = str(args.get("key") or "").strip()
                existed = key in self.memory
                self.memory.pop(key, None)
                if existed:
                    self._memory_dirty = True
                return f"Deleted memory[{key!r}] (existed={existed}).", None, False
            return json.dumps(self.memory, ensure_ascii=False), None, False

        if name == "reason":
            q = str(args.get("question") or "").strip()
            if not q:
                return "ERROR: reason requires a non-empty question.", None, True
            effort = "high" if str(args.get("effort", "medium")).lower() == "high" else "medium"
            attach = bool(args.get("attach_screenshot", False)) and bool(self._last_image_url)
            user_content: Any = (
                [
                    {"type": "text", "text": q[:6000]},
                    {"type": "image_url", "image_url": {"url": self._last_image_url}},
                ]
                if attach
                else q[:6000]
            )
            reason_body = {
                "model": self.model,
                "messages": [
                    {"role": "system", "content": REASON_SYSTEM_PROMPT},
                    {"role": "user", "content": user_content},
                ],
                "max_tokens": 8192 if effort == "high" else 4096,
                "reasoning_effort": effort,
                "stream": False,
            }
            try:
                r = self._call_llm(reason_body)
                self.stats["reason_calls"] += 1
                msg = (r.get("choices") or [{}])[0].get("message") or {}
                txt = (msg.get("content") or "").strip()
                if not txt and isinstance(msg.get("reasoning_content"), str):
                    txt = "[Reasoning summary]\n" + msg["reasoning_content"].strip()[-1800:]
                return (txt or "No reasoning output.")[:3500], None, False
            except Exception as exc:
                return f"ERROR: reason failed: {exc}", None, True

        return f"ERROR: Unknown tool {name!r}.", None, True

    def _try_fast_path(
        self,
        instruction: str,
        cur_png: bytes,
        cur_img: Any,
        obs: dict[str, Any],
    ) -> Optional[tuple[str, list[str]]]:
        """Attempt Turn-0 precision-first Tier A (zero-LLM) or Tier B (hybrid fast-content) execution.

        NEVER emits 'DONE' blindly — always records coherent history so the next observation lets
        the full VLM confirm visible desktop state. Falls back silently to the full VLM loop on
        any ambiguity, missing source_text, or non-quota error.
        """
        if not self.enable_fast_path or self.messages or obs.get("user_response"):
            return None
        plan = classify_fast_path(instruction)
        if plan is None:
            return None

        kind = plan.get("kind")
        if kind == "zero_llm":
            steps = plan.get("steps")
            if not isinstance(steps, list) or not steps:
                return None
            try:
                cmds, _ = compile_desktop_steps(
                    steps, width=self.screen_width, height=self.screen_height
                )
            except ActionCompilationError:
                return None
            label = f"[Fast path] {plan.get('description') or 'Instant GUI action'}"
            self._record_fast_path_turn(
                instruction=instruction,
                cur_png=cur_png,
                cur_img=cur_img,
                steps=steps,
                cmds=cmds,
                note=str(plan.get("description") or "Fast path GUI action"),
                mechanical=plan.get("category") in ("scroll", "zoom", "window", "media"),
            )
            self.stats["fast_path_zero_llm_hits"] += 1
            self._trace(
                "fast_path_zero_llm",
                {
                    "category": plan.get("category"),
                    "description": plan.get("description"),
                    "actions": cmds,
                },
            )
            return label, cmds

        if kind == "hybrid_content":
            source_text: Optional[str] = None
            if plan.get("requires_source_text"):
                raw_src = obs.get("selection") or obs.get("clipboard")
                if not isinstance(raw_src, str) or not raw_src.strip():
                    # Strict GUI-only OSWorld obs has no clipboard/selection text — fall back safely to VLM
                    return None
                source_text = raw_src
            if self._client_fn is None and not self.api_key:
                return None
            try:
                generated = generate_fast_content(
                    plan,
                    self._call_llm,
                    self.model,
                    source_text=source_text,
                )
                self.stats["fast_content_calls"] += 1
                steps = build_fast_content_steps(plan, generated)
                cmds, _ = compile_desktop_steps(
                    steps, width=self.screen_width, height=self.screen_height
                )
            except QuotaExhaustedError:
                raise
            except Exception as exc:
                self._logger.debug("Fast hybrid content fallback to VLM: %s", exc)
                return None
            label = f"[Fast hybrid] {plan.get('description') or 'Generated content pasted'}"
            self._record_fast_path_turn(
                instruction=instruction,
                cur_png=cur_png,
                cur_img=cur_img,
                steps=steps,
                cmds=cmds,
                note=str(plan.get("description") or "Fast hybrid content paste"),
                mechanical=False,
            )
            self.stats["fast_path_hybrid_hits"] += 1
            self._trace(
                "fast_path_hybrid",
                {
                    "mode": plan.get("mode"),
                    "description": plan.get("description"),
                    "chars": len(generated),
                    "actions": cmds,
                },
            )
            return label, cmds

        return None

    def _record_fast_path_turn(
        self,
        *,
        instruction: str,
        cur_png: bytes,
        cur_img: Any,
        steps: list[dict[str, Any]],
        cmds: list[str],
        note: str,
        mechanical: bool,
    ) -> None:
        """Initialize coherent message history for a Turn-0 fast-path execution."""
        sw, sh = cur_img.size
        self.instruction = instruction
        self.messages.append({"role": "system", "content": SYSTEM_PROMPT_LINUX_GUI})
        header_lines = [f"Instruction:\n{instruction}"]
        if self.task_current_date:
            header_lines.insert(0, f"Current date: {self.task_current_date}")
        header_lines.append(
            f"Screen resolution: {sw}x{sh} (use 0..1000 global coordinates from yellow ticks). "
            f"Efficiency target: <=60 steps (hard cap: {self.max_steps} steps)."
        )
        self.messages.append(
            {
                "role": "user",
                "content": [{"type": "text", "text": "\n\n".join(header_lines)}],
            }
        )
        tc_id = f"fast_{self.step_count + 1}"
        self.messages.append(
            {
                "role": "assistant",
                "content": "",
                "tool_calls": [
                    {
                        "id": tc_id,
                        "type": "function",
                        "function": {
                            "name": "desktop",
                            "arguments": json.dumps(
                                {"current_screen_facts": "", "note": note[:80], "steps": steps},
                                ensure_ascii=False,
                            ),
                        },
                    }
                ],
            }
        )
        self.messages.append(
            {
                "role": "tool",
                "tool_call_id": tc_id,
                "content": (
                    f"Dispatched {len(cmds)} fast-path GUI action(s): {self._summarize_steps_short(steps)}. "
                    "Inspect the next screenshot to verify completion before finishing."
                ),
            }
        )
        self._prev_png = cur_png
        self._prev_img = cur_img
        self.step_count += 1
        self._force_full_next = True
        self._last_action_mutated = True
        self._last_action_mechanical = mechanical
        self._loop_breaker.record(
            visual_state_key(cur_img),
            semantic_action_signature("desktop", {"steps": steps}),
        )

    def _resolve_ai_prompts_in_steps(
        self,
        steps: Any,
        *,
        observed_facts: str = "",
    ) -> Any:
        """Resolve optional `ai_prompt` fields in `type` / `fill_fields` via fast text-only calls.

        Runs ONE lean text-only LLM call (`reasoning_effort="none"`, 0 images, 0 tools) per
        `ai_prompt` right before strict `pyautogui` compilation. Leaves steps untouched when
        no `ai_prompt` is present.
        """
        if not isinstance(steps, list):
            return steps

        has_ai_prompt = False
        for s in steps:
            if not isinstance(s, dict):
                continue
            act = str(s.get("action", "")).lower()
            if act == "type" and s.get("ai_prompt") and not s.get("text"):
                has_ai_prompt = True
                break
            if act == "fill_fields" and isinstance(s.get("fields"), list):
                if any(isinstance(f, dict) and f.get("ai_prompt") and not f.get("text") for f in s["fields"]):
                    has_ai_prompt = True
                    break
        if not has_ai_prompt:
            return steps

        ctx_parts: list[str] = []
        if self.instruction:
            ctx_parts.append(f"Task instruction: {self.instruction[:900]}")
        if observed_facts:
            ctx_parts.append(f"Visible screen facts: {observed_facts[:600]}")
        if self.memory:
            ctx_parts.append(f"Saved facts: {json.dumps(self.memory, ensure_ascii=False)[:600]}")
        context = "\n".join(ctx_parts)

        resolved: list[Any] = []
        gen_count = 0
        max_ai_prompts_per_turn = 4

        for s in steps:
            if not isinstance(s, dict):
                resolved.append(s)
                continue
            act = str(s.get("action", "")).lower()
            if act == "type" and s.get("ai_prompt") and not s.get("text"):
                gen_count += 1
                if gen_count > max_ai_prompts_per_turn:
                    raise ActionCompilationError(
                        f"At most {max_ai_prompts_per_turn} ai_prompt fields allowed per desktop batch"
                    )
                try:
                    generated = generate_ai_fill_text(
                        str(s["ai_prompt"]),
                        self._call_llm,
                        self.model,
                        context=context,
                    )
                except QuotaExhaustedError:
                    raise
                except Exception as exc:
                    raise ActionCompilationError(f"ai_prompt generation failed: {exc}") from exc
                self.stats["fast_content_calls"] += 1
                ns = dict(s)
                ns.pop("ai_prompt", None)
                ns["text"] = generated
                resolved.append(ns)
            elif act == "fill_fields" and isinstance(s.get("fields"), list):
                new_fields: list[Any] = []
                for fld in s["fields"]:
                    if isinstance(fld, dict) and fld.get("ai_prompt") and not fld.get("text"):
                        gen_count += 1
                        if gen_count > max_ai_prompts_per_turn:
                            raise ActionCompilationError(
                                f"At most {max_ai_prompts_per_turn} ai_prompt fields allowed per desktop batch"
                            )
                        try:
                            generated = generate_ai_fill_text(
                                str(fld["ai_prompt"]),
                                self._call_llm,
                                self.model,
                                context=context,
                            )
                        except QuotaExhaustedError:
                            raise
                        except Exception as exc:
                            raise ActionCompilationError(f"fill_fields ai_prompt generation failed: {exc}") from exc
                        self.stats["fast_content_calls"] += 1
                        nf = dict(fld)
                        nf.pop("ai_prompt", None)
                        nf["text"] = generated
                        new_fields.append(nf)
                    else:
                        new_fields.append(fld)
                ns = dict(s)
                ns["fields"] = new_fields
                resolved.append(ns)
            else:
                resolved.append(s)

        if gen_count > 0:
            self._trace("fast_content_fill", {"generated_fields": gen_count})
        return resolved

    def predict(self, instruction: str, obs: dict[str, Any]) -> tuple[str, list[str]]:
        """Decide the next OSWorld pyautogui action burst strictly from `obs["screenshot"]`."""
        cur_png = obs.get("screenshot")
        if not isinstance(cur_png, (bytes, bytearray)) or not cur_png:
            raise ValueError("ZipOSWorldAgent requires PNG bytes in obs['screenshot']")
        cur_png = bytes(cur_png)
        cur_img = open_screenshot_bytes(cur_png)
        sw, sh = cur_img.size
        self.screen_width, self.screen_height = sw, sh

        user_response = obs.get("user_response")

        # Turn-0 Precision-First Fast Path (Tier A zero-LLM / Tier B hybrid fast-content)
        if not self.messages and not user_response and self.enable_fast_path:
            fast_hit = self._try_fast_path(instruction, cur_png, cur_img, obs)
            if fast_hit is not None:
                return fast_hit

        # Fast-path: check if a wait-time speculative branch matched the real screen (~50ms, 0 API calls!)
        if self.messages and not user_response and self._spec_future is not None:
            spec_hit = self._try_consume_speculative_branch(cur_png, cur_img)
            if spec_hit is not None:
                return spec_hit

        cur_vis_key = visual_state_key(cur_img)
        self._last_ocr_digest = ""
        had_treadmill = False
        had_loop_breaker = False
        budget_turn = False
        major_screen_change = False
        screen_transition = False
        mechanical_reflex = False
        analytical_turn = False
        requested_effort = self._requested_next_effort
        self._requested_next_effort = None
        if not self.messages:
            data_url, _ = encode_full_frame(
                cur_img, max_dim=self.full_max_dim, quality=self.full_jpeg_quality, grid=True
            )
            self._last_image_url = data_url
            self._delta_streak = 0
            self._force_full_next = False
            self.instruction = instruction
            self.messages.append({"role": "system", "content": SYSTEM_PROMPT_LINUX_GUI})
            header_lines = [f"Instruction:\n{instruction}"]
            if self.task_current_date:
                header_lines.insert(0, f"Current date: {self.task_current_date}")
            header_lines.append(
                f"Screen resolution: {sw}x{sh} (use 0..1000 global coordinates from yellow ticks). "
                f"Efficiency target: <=60 steps (hard cap: {self.max_steps} steps)."
            )
            init_msg: dict[str, Any] = {
                "role": "user",
                "content": [
                    {"type": "text", "text": "\n\n".join(header_lines)},
                    {"type": "text", "text": SCREEN_NOTE},
                    {"type": "image_url", "image_url": {"url": data_url}},
                ],
            }
            self.messages.append(init_msg)
            self._last_obs_msg = init_msg
            self._submit_ocr_digest(init_msg, cur_png)
            self._launch_macro_planner(instruction, data_url)
        else:
            diff_ratio = (
                0.0
                if (self._prev_png is not None and self._prev_png == cur_png)
                else frame_diff_ratio(self._prev_img if self._prev_img is not None else self._prev_png, cur_img)
            )
            self._last_diff_ratio = diff_ratio
            major_screen_change = diff_ratio >= 0.45
            screen_transition = diff_ratio >= 0.12
            mechanical_reflex = bool(self._last_action_mechanical)
            analytical_turn = bool(self._last_action_analytical)
            stagnation_note, stagnation_roi = self._build_stagnation_feedback(cur_png, cur_img, diff_ratio)
            macro_plan = self._collect_macro_plan(timeout_s=0.05)
            self._trace(
                "obs",
                {
                    "screen_size": [sw, sh],
                    "diff_ratio": diff_ratio,
                    "stagnant_streak": self._stagnant_streak,
                    "error_streak": self._error_streak,
                    "has_stagnation_note": bool(stagnation_note),
                    "has_stagnation_roi": bool(stagnation_roi),
                    "has_macro_plan": bool(macro_plan),
                    "has_treadmill": bool(self._treadmill_warning),
                    "has_loop_breaker": bool(self._loop_breaker_warning),
                    "has_user_response": bool(user_response),
                },
            )

            note_parts = [
                f"Step {self.step_count} (target <=60, cap {self.max_steps}) observation (screen_diff={diff_ratio:.4f})."
            ]
            if user_response:
                note_parts.append(f"User response: {user_response}")
            if macro_plan:
                note_parts.append(f"[Background macro plan]\n{macro_plan}")
            if stagnation_note:
                note_parts.append(stagnation_note)
            if self._loop_breaker_warning:
                had_loop_breaker = bool(self._loop_breaker_escalate)
                note_parts.append(self._loop_breaker_warning)
                self._loop_breaker_warning = ""
                self._loop_breaker_escalate = False
            if self._treadmill_warning:
                had_treadmill = True
                note_parts.append(self._treadmill_warning)
                self._treadmill_warning = ""
            if self._batch_coach_note:
                note_parts.append(self._batch_coach_note)
                self._batch_coach_note = ""
            is_milestone = (
                self.milestone_interval > 0
                and self.step_count > 0
                and self.step_count % self.milestone_interval == 0
            )
            if is_milestone:
                note_parts.append(
                    f"[Efficiency milestone — step {self.step_count}/{self.max_steps}] Pause and compare against the original Instruction: "
                    "(1) What concrete outputs/edits are already saved vs still remaining? "
                    "(2) Collapse remaining work into high-density batches (5-20 visible GUI clicks/types per turn, or ONE complete Python script that computes & writes ALL outputs in one shot instead of tiny micro-peeks). "
                    "Save key facts to memory(set), avoid unnecessary loops, and aim to finish cleanly in the next 15-25 steps."
                )
            if self.max_steps >= 20:
                rem = self.max_steps - self.step_count
                step_50 = int(self.max_steps * 0.50)
                step_75 = int(self.max_steps * 0.75)
                step_90 = int(self.max_steps * 0.90)
                step_crit = self.max_steps - 15 if self.max_steps >= 40 else -1
                if self.step_count in (step_50, step_75):
                    budget_turn = True
                    note_parts.append(
                        f"[Budget check — {rem} steps remaining out of {self.max_steps}] "
                        "Prioritize completing, saving, and visually verifying all required target edits/exports/calendar updates before the step budget runs out. "
                        "Write completed deliverables directly to their exact requested target filenames/paths rather than leaving work in temporary copies."
                    )
                elif self.step_count == step_90 and step_90 != step_crit:
                    budget_turn = True
                    note_parts.append(
                        f"[Final-stretch budget check — {rem} steps remaining out of {self.max_steps}] "
                        "Stop exploratory edits and visual perfectionism loops. Immediately write/move every finished deliverable directly to its exact requested target filename/path, "
                        "verify required output files exist and are non-empty, save open applications (ctrl+s), and plan to finish cleanly."
                    )
                elif step_crit > 0 and self.step_count == step_crit:
                    budget_turn = True
                    note_parts.append(
                        f"[CRITICAL DEADLINE — only {rem} steps remaining out of {self.max_steps}] "
                        "Do NOT start new exploratory scripts or multi-step visual previews. Write/commit ALL completed work to the EXACT required target filenames/paths named in the original Instruction NOW "
                        "(if you created filled_*/draft_*/*_v2 copies, overwrite the EXACT requested target files so originals are NOT left blank!), "
                        "save open apps, run one quick verification, and call finish(status='done')."
                    )
            if self.memory and (
                self._memory_dirty
                or is_milestone
                or budget_turn
                or (self.step_count - self._last_memory_inject_step) >= 12
            ):
                note_parts.append(
                    f"[Memory] {json.dumps(self.memory, ensure_ascii=False)[:3500]}"
                )
                self._memory_dirty = False
                self._last_memory_inject_step = self.step_count
            # v12 Changed-Region Delta Vision: when only a localized area changed (<38% of screen)
            # and a recent full frame is active, send a crisp native-1080p GLOBAL-ticked crop (~3x fewer tokens!)
            use_delta_roi = None
            if (
                self.enable_delta_vision
                and not self._force_full_next
                and self._delta_streak < 3
                and not user_response
                and not is_milestone
                and not budget_turn
                and not stagnation_note
                and self._stagnant_streak == 0
                and self._error_streak == 0
                and diff_ratio >= 0.0012
                and self._prev_img is not None
            ):
                use_delta_roi = changed_region_roi(self._prev_img, cur_img)

            if use_delta_roi is not None:
                delta_res = crop_roi_with_grid(
                    cur_png,
                    use_delta_roi,
                    max_dim=min(960, self.roi_max_dim),
                    quality=self.full_jpeg_quality,
                )
                self._delta_streak += 1
                self.stats["delta_frames"] += 1
                self._last_image_url = delta_res["data_url"]
                frame_caption = (
                    "[Changed screen region only — rest of desktop unchanged from recent full frame]\n"
                    + delta_res["note"]
                )
                frame_url = delta_res["data_url"]
            else:
                data_url, _ = encode_full_frame(
                    cur_img, max_dim=self.full_max_dim, quality=self.full_jpeg_quality, grid=True
                )
                self._delta_streak = 0
                self._force_full_next = False
                self._last_image_url = data_url
                frame_caption = SCREEN_NOTE
                frame_url = data_url

            content_parts: list[dict[str, Any]] = [
                {"type": "text", "text": "\n\n".join(note_parts) + "\n\n" + frame_caption},
                {"type": "image_url", "image_url": {"url": frame_url}},
            ]
            if stagnation_roi is not None:
                content_parts.append({"type": "text", "text": stagnation_roi["note"]})
                content_parts.append({"type": "image_url", "image_url": {"url": stagnation_roi["data_url"]}})
            obs_msg: dict[str, Any] = {"role": "user", "content": content_parts}
            self.messages.append(obs_msg)
            self._last_obs_msg = obs_msg
            # Run background OCR digest whenever the screen visibly changed (including small terminal text updates)
            if diff_ratio >= 0.002:
                self._submit_ocr_digest(obs_msg, cur_png)

        self._prev_png = cur_png
        self._prev_img = cur_img
        self.step_count += 1

        # Long-horizon compaction & hysteresis batch image pruning (preserving host OCR screen digests!)
        did_compact = compact_trajectory(
            self.messages,
            self.memory,
            max_messages=self.compact_at_messages,
            keep_recent=self.compact_keep_recent,
            summarizer_fn=self._summarize_evicted_slice if self.enable_llm_compaction else None,
            digest_fn=self._get_msg_digest if self.enable_ocr_digests else None,
        )
        if did_compact:
            self.stats["compactions"] += 1
            self._memory_dirty = True
            self._force_full_next = True
        removed_imgs = prune_old_images(
            self.messages,
            keep_full=self.keep_full_images,
            max_images=self.prune_trigger_images + 2,
            trigger_images=self.prune_trigger_images,
            digest_fn=self._get_msg_digest if self.enable_ocr_digests else None,
        )
        if removed_imgs > 0:
            self._force_full_next = True

        just_used_roi = False
        verifying_done = False
        force_none = False
        after_compaction = did_compact
        milestone_turn = (
            self.milestone_interval > 0
            and self.step_count > 1
            and (self.step_count - 1) % self.milestone_interval == 0
        )
        treadmill_turn = had_treadmill
        loop_breaker_turn = had_loop_breaker
        commentary_parts: list[str] = []

        for subturn in range(self.max_internal_subturns):
            effort = self._pick_reasoning_effort(
                just_used_roi=just_used_roi,
                verifying_done=verifying_done,
                force_none=force_none,
                milestone_turn=milestone_turn,
                treadmill_turn=treadmill_turn,
                loop_breaker_turn=loop_breaker_turn,
                budget_turn=budget_turn,
                major_screen_change=major_screen_change,
                screen_transition=screen_transition,
                after_compaction=after_compaction,
                mechanical_reflex=mechanical_reflex,
                analytical_turn=analytical_turn,
                requested_effort=requested_effort,
            )
            just_used_roi = False
            verifying_done = False
            force_none = False
            milestone_turn = False
            treadmill_turn = False
            loop_breaker_turn = False
            budget_turn = False
            major_screen_change = False
            screen_transition = False
            after_compaction = False
            mechanical_reflex = False
            analytical_turn = False
            requested_effort = None

            eff_max_tokens = (
                max(self.max_tokens, 20480)
                if effort == "high"
                else (max(self.max_tokens, 12288) if effort == "medium" else max(self.max_tokens, 6144))
            )
            body: dict[str, Any] = {
                "model": self.model,
                "messages": self.messages,
                "tools": self._tools,
                "max_tokens": eff_max_tokens,
                "reasoning_effort": effort,
                "stream": False,
            }
            if self.temperature > 0.0:
                body["temperature"] = self.temperature

            t_api = time.perf_counter()
            resp = self._call_llm(body)
            api_ms = int(round((time.perf_counter() - t_api) * 1000))
            choice = (resp.get("choices") or [{}])[0]
            msg = choice.get("message") or {}
            finish_reason = choice.get("finish_reason")
            text_content = (msg.get("content") or "").strip()
            tool_calls = msg.get("tool_calls") or []

            if text_content:
                commentary_parts.append(text_content)

            if not tool_calls:
                if not text_content and finish_reason == "length":
                    force_none = True
                    rc_tail = str(msg.get("reasoning_content") or "").strip()[-1800:]
                    salvage = (
                        f"\nFinal conclusions from your thinking:\n{rc_tail}\n"
                        if rc_tail
                        else "\n"
                    )
                    self.messages.append(
                        {
                            "role": "user",
                            "content": (
                                "Your previous thinking reached the token limit right before calling a tool."
                                + salvage
                                + "Immediately emit the exact concrete desktop, vision, memory, or finish tool call now."
                            ),
                        }
                    )
                    continue
                # Nudge once so plain text never accidentally triggers ASK_USER
                self.messages.append({"role": "assistant", "content": text_content or "..."})
                self.messages.append(
                    {
                        "role": "user",
                        "content": (
                            "Use a tool call to act: desktop(steps=[...]), vision(action='roi', ...), "
                            "ask_user(question=...) if you truly need user input, or finish(status='done'|'infeasible', summary=...)."
                        ),
                    }
                )
                self._had_error = True
                continue

            # Record assistant message cleanly (strip non-standard fields like reasoning_content if huge)
            assistant_record: dict[str, Any] = {
                "role": "assistant",
                "content": msg.get("content") or "",
                "tool_calls": tool_calls,
            }
            self.messages.append(assistant_record)

            # Process every tool call in order; ensure EVERY tool_call_id receives a `role="tool"` reply
            emitted_actions: Optional[list[str]] = None
            ask_user_question: Optional[str] = None
            roi_attachments: list[dict[str, Any]] = []
            turn_had_error = False

            for tc in tool_calls:
                tc_id = tc.get("id") or f"call_{self.step_count}_{subturn}"
                fn = tc.get("function") or {}
                name = str(fn.get("name") or "")
                raw_args = fn.get("arguments") or "{}"
                try:
                    args = json.loads(raw_args) if isinstance(raw_args, str) else raw_args
                    if not isinstance(args, dict):
                        raise ValueError("arguments must be a JSON object")
                except Exception as exc:
                    turn_had_error = True
                    self.messages.append(
                        {
                            "role": "tool",
                            "tool_call_id": tc_id,
                            "content": f"ERROR: Invalid JSON arguments for {name}: {exc}",
                        }
                    )
                    continue

                if name in ("vision", "memory", "reason"):
                    out_text, roi_att, err = self._execute_host_tool(name, args, cur_png)
                    if err:
                        turn_had_error = True
                    if roi_att is not None:
                        roi_attachments.append(roi_att)
                        just_used_roi = True
                    self.messages.append({"role": "tool", "tool_call_id": tc_id, "content": out_text})
                    continue

                if name == "desktop":
                    if emitted_actions is not None:
                        self.messages.append(
                            {
                                "role": "tool",
                                "tool_call_id": tc_id,
                                "content": "Deferred: one desktop batch per turn; inspect the new screenshot first.",
                            }
                        )
                        continue
                    steps = args.get("steps")
                    observed_raw = str(args.get("current_screen_facts") or args.get("observed") or "").strip()
                    try:
                        resolved_steps = self._resolve_ai_prompts_in_steps(
                            steps, observed_facts=observed_raw
                        )
                        cmds, deduped = compile_desktop_steps(
                            resolved_steps,
                            width=self.screen_width,
                            height=self.screen_height,
                        )
                    except ActionCompilationError as exc:
                        turn_had_error = True
                        self.messages.append(
                            {
                                "role": "tool",
                                "tool_call_id": tc_id,
                                "content": f"ERROR: {exc}. Fix the desktop step parameters and try again.",
                            }
                        )
                        continue
                    steps = resolved_steps

                    # Track mutation, mechanical-reflex & click coordinates for next obs
                    self._last_action_mutated = any(
                        str(s.get("action", "")).lower() not in ("wait", "move")
                        for s in steps
                        if isinstance(s, dict)
                    )
                    _NAV_KEYS = {
                        "pagedown", "pageup", "pgdn", "pgup", "down", "up", "left", "right",
                        "home", "end", "esc", "escape", "enter", "return", "alt+tab", "alt+f4",
                    }
                    def _is_mechanical_step(s: Any) -> bool:
                        if not isinstance(s, dict):
                            return False
                        act = str(s.get("action", "")).lower()
                        if act in ("wait", "scroll", "move"):
                            return True
                        if act == "press":
                            raw_k = str(s.get("text") or s.get("key") or "").strip().lower()
                            return raw_k in _NAV_KEYS
                        return False
                    self._last_action_mechanical = all(_is_mechanical_step(s) for s in steps)
                    # Analytical turn trigger for v14 'smart' dual-process routing:
                    # only escalate NEXT turn to 'low' when submitting a multiline script/heredoc
                    # or a non-background data/compute/inspection command (never on GUI form/file-dialog
                    # typing, preview launches ending in '&', or simple file ops like cp/mv/ls/mkdir).
                    _FAST_SHELL_PREFIXES = (
                        "eog ", "evince ", "xdg-open ", "wps ", "wpp ", "et ", "gimp ",
                        "wmctrl ", "xdotool ", "cp ", "mv ", "rm ", "mkdir ", "cd ", "ls ",
                        "ls", "pwd", "clear", "touch ", "chmod ", "pkill ", "kill ",
                    )
                    _ANALYTICAL_HINTS = (
                        "python", "pdftotext", "pdfinfo", "sqlite", "awk ", "jq ", "diff ",
                        "ffprobe", "ffmpeg", "pytest", "unittest", "node ", "gcc ", "g++ ",
                        "grep ", "sed ", "cat ", "head ", "tail ", "find ", " | ", " && ",
                    )
                    def _is_analytical_step(s: Any) -> bool:
                        if not isinstance(s, dict):
                            return False
                        if str(s.get("action", "")).lower() != "type" or s.get("submit") is not True:
                            return False
                        txt = str(s.get("text") or "").strip()
                        if not txt:
                            return False
                        if "\n" in txt:
                            return True
                        low = txt.lower()
                        if low.endswith("&") or any(low.startswith(p) for p in _FAST_SHELL_PREFIXES):
                            return False
                        return any(h in low for h in _ANALYTICAL_HINTS)
                    self._last_action_analytical = any(_is_analytical_step(s) for s in steps)
                    req_eff = str(args.get("next_effort") or "").strip().lower()
                    self._requested_next_effort = req_eff if req_eff in ("none", "low", "medium") else None
                    click_step = next(
                        (
                            s
                            for s in reversed(steps)
                            if isinstance(s, dict)
                            and str(s.get("action", "")).lower()
                            in ("click", "double_click", "triple_click", "right_click")
                            and s.get("x") is not None
                            and s.get("y") is not None
                        ),
                        None,
                    )
                    if click_step is not None:
                        pt = (float(click_step["x"]), float(click_step["y"]))
                        self._last_click_pt = pt
                        self._recent_clicks.append(pt)
                        if len(self._recent_clicks) > 8:
                            self._recent_clicks.pop(0)
                    else:
                        self._last_click_pt = None

                    summary_str = self._summarize_steps_short(steps)
                    note_str = str(args.get("note") or "").strip()
                    observed_str = str(args.get("current_screen_facts") or args.get("observed") or "").strip()
                    if observed_str:
                        self.stats["observed_notes"] += 1
                        commentary_parts.append(f"[Screen] {observed_str[:320]}")
                    if note_str:
                        commentary_parts.append(note_str)
                    # State-graph LoopBreaker: catch 1-, 2-, 3-, and 4-step (visual_state, action) cycles
                    lb_sig = semantic_action_signature("desktop", {"steps": steps})
                    lb_det = self._loop_breaker.record(cur_vis_key, lb_sig)
                    if lb_det.cycle_len > 0:
                        self.stats["loop_breaker_events"] += 1
                        self._loop_breaker_warning = lb_det.warning
                        self._loop_breaker_escalate = lb_det.should_escalate
                        self._trace(
                            "loop_breaker",
                            {
                                "cycle_len": lb_det.cycle_len,
                                "should_escalate": lb_det.should_escalate,
                                "action_sig": lb_sig[:120],
                            },
                        )
                    # Semantic treadmill detector: catch repeating read-only exploration/pagination loops
                    # (Never penalize genuine script authoring/execution like python3 or heredocs!)
                    sig = f"{note_str.lower()[:56]}|{summary_str.lower()[:80]}"
                    self._recent_action_sigs.append(sig)
                    if len(self._recent_action_sigs) > 12:
                        self._recent_action_sigs.pop(0)
                    inspect_tokens = (
                        "ls ", "head ", "tail ", "sed -n", "awk ", "grep ", "wc ",
                        "find ", "file ", "press('right')", "press('left')",
                        "press('pagedown')", "press('pageup')", "press('home')",
                    )
                    inspect_like = sum(
                        1
                        for s_sig in self._recent_action_sigs[-9:]
                        if any(tok in s_sig for tok in inspect_tokens)
                    )
                    exact_dups = self._recent_action_sigs.count(sig)
                    treadmill_ready = (self.step_count - self._last_treadmill_step) >= 15
                    if treadmill_ready and (exact_dups >= 3 or (len(self._recent_action_sigs) >= 8 and inspect_like >= 7)):
                        self._last_treadmill_step = self.step_count
                        self._treadmill_warning = (
                            "[Treadmill guard] You have spent many consecutive steps paging or re-running identical read-only checks without updating the target deliverable. "
                            "STOP paging! Save extracted facts into memory(set) and execute the actual target edit/script now."
                        )
                        # Reset tail half so the guard re-arms cleanly after cooldown
                        self._recent_action_sigs = self._recent_action_sigs[-4:]

                    # Direct-GUI guard (v18 rolling-window): catch Terminal rabbit holes trying to
                    # reverse-engineer Chrome caches/cookies/IndexedDB, minified JS/HTML bundles, CDP,
                    # or remote web /api/ endpoints instead of operating the open web app in Chrome.
                    typed_cmds = " ".join(
                        str(s.get("text") or "")
                        for s in steps
                        if isinstance(s, dict)
                        and str(s.get("action", "")).lower() == "type"
                        and s.get("submit") is True
                    ).lower()
                    if typed_cmds:
                        _instr_low = (self.instruction or "").lower()
                        _is_web_dev_task = any(
                            kw in _instr_low
                            for kw in (".js", "javascript", ".html", "frontend", "react", "vue", "node.js", "webpack", "vite")
                        )
                        _blatant_re_markers = (
                            "google-chrome/default",
                            "chrome/default/cache",
                            "chrome/default/cookies",
                            "indexeddb",
                            "leveldb",
                            "remote-debugging-port",
                            ":9222",
                            "playwright",
                            "puppeteer",
                            "selenium",
                            "session cookie",
                            "session_cookie",
                            "curl -b",
                            "curl --cookie",
                        )
                        _is_localhost = ("localhost" in typed_cmds) or ("127.0.0.1" in typed_cmds)
                        _has_http_client = any(
                            tok in typed_cmds
                            for tok in ("requests.", "urllib", "curl ", "wget ", "http.client", "aiohttp", "httpx")
                        )
                        _remote_api_script = (
                            not _is_localhost
                            and _has_http_client
                            and (
                                "/api/" in typed_cmds
                                or "/assets/" in typed_cmds
                                or bool(re.search(r"https?://[^\s'\"]+\.(js|html)\b", typed_cmds))
                            )
                        )
                        _blatant_hit = any(m in typed_cmds for m in _blatant_re_markers) or _remote_api_script
                        _soft_bundle_hit = (
                            not _is_web_dev_task
                            and (
                                "assets/index-" in typed_cmds
                                or bool(re.search(r"\b[a-z0-9_.-]+\.js\b", typed_cmds))
                                or ("index.html" in typed_cmds)
                                or bool(re.search(r"/tmp/[a-z0-9_.-]+\.(js|html)\b", typed_cmds))
                            )
                        )
                        if _blatant_hit or _soft_bundle_hit:
                            self._web_re_steps.append(self.step_count)
                            self._web_re_steps = [
                                st for st in self._web_re_steps if (self.step_count - st) <= 15
                            ]
                            _cooldown_ok = (self.step_count - self._last_web_re_step) >= 12
                            if _cooldown_ok and (_blatant_hit or len(self._web_re_steps) >= 2):
                                self._last_web_re_step = self.step_count
                                self._web_re_steps.clear()
                                self._treadmill_warning = (
                                    "[Direct-GUI guard] Detected Terminal commands inspecting browser internals "
                                    "(Chrome cache/cookies/IndexedDB/JS/HTML bundles/CDP) or scripting private remote web endpoints. "
                                    "STOP reverse-engineering the web app in Terminal — Alt+Tab back to Chrome and complete the workflow "
                                    "directly in the visible web UI using mega-batched 5-20 step click/type/tab bursts (10x faster and avoids broken auth/session state)!"
                                )

                        # Visual-batching guard (v17.1): catch opening eog/evince image viewers
                        # 4+ times inside 12 steps (narrow-crop / single-frame spam) instead of
                        # tiling into ONE labeled contact sheet + zero-step vision(action='roi').
                        if any(tok in typed_cmds for tok in ("eog ", "feh ", "xdg-open ")):
                            self._viewer_launch_steps.append(self.step_count)
                            self._viewer_launch_steps = [
                                st for st in self._viewer_launch_steps if (self.step_count - st) <= 12
                            ]
                            if (
                                len(self._viewer_launch_steps) >= 4
                                and (self.step_count - self._last_viewer_tip_step) >= 18
                                and not self._treadmill_warning
                            ):
                                self._last_viewer_tip_step = self.step_count
                                self._viewer_launch_steps.clear()
                                self._treadmill_warning = (
                                    "[Visual batching guard] You launched an image viewer 4+ times in the last 12 steps. "
                                    "STOP opening one crop/frame per turn (which also steals Terminal focus) — stitch all remaining "
                                    "images/frames into ONE dense labeled 1920x1080 grid contact-sheet PNG, open it once, and use "
                                    "zero-step vision(action='roi', x, y, w, h) to zoom cleanly on any dense tile or table column!"
                                )
                    # Reset same-page single-action streak whenever a full page reload / major screen switch happens
                    if self._last_diff_ratio >= 0.35:
                        self._single_gui_streak = 0
                    # Real-time Batching Coach (v18.1): gently nudge when the agent drifts into
                    # 6+ consecutive 1-action clicks/types on the same page OR 6+ tiny (<6 line)
                    # terminal micro-peek commands in a row.
                    _coach_ready = (self.step_count - self._last_batch_coach_step) >= 20 and not self._treadmill_warning
                    _is_single_gui_click = (
                        len(steps) == 1
                        and isinstance(steps[0], dict)
                        and str(steps[0].get("action", "")).lower() in ("click", "double_click", "type")
                        and not typed_cmds
                    )
                    if _is_single_gui_click:
                        self._single_gui_streak += 1
                    else:
                        self._single_gui_streak = 0
                    _is_micro_shell = (
                        bool(typed_cmds)
                        and typed_cmds.count("\n") <= 4
                        and len(typed_cmds) <= 220
                        and not any(tok in typed_cmds for tok in ("<<", "cat >", "cat >>", "tee "))
                        and any(
                            tok in typed_cmds
                            for tok in ("head ", "tail ", "sed ", "grep ", "cat ", "ls ", "wc ", "find ", "awk ", "python3 -c", "python -c")
                        )
                    )
                    if _is_micro_shell:
                        self._micro_shell_streak += 1
                    else:
                        self._micro_shell_streak = 0
                    if _coach_ready and self._single_gui_streak >= 6:
                        self._last_batch_coach_step = self.step_count
                        self._single_gui_streak = 0
                        self._batch_coach_note = (
                            "[Batching coach] You sent 6+ single-action GUI turns in a row on the same screen. "
                            "Combine remaining visible fields, checkboxes, dropdowns, and buttons on this page into ONE 5-20 step desktop(steps=[...]) burst!"
                        )
                    elif _coach_ready and self._micro_shell_streak >= 6:
                        self._last_batch_coach_step = self.step_count
                        self._micro_shell_streak = 0
                        self._batch_coach_note = (
                            "[Batching coach] You ran 6+ short shell micro-commands in a row. "
                            "Stop peeking one snippet per turn — paste ONE 30-60 line comprehensive Python script via heredoc that parses ALL remaining data, solves, and prints one compact summary!"
                        )
                    tool_msg = f"Dispatched {len(cmds)} GUI action(s): {summary_str}."
                    if deduped:
                        tool_msg += " (Collapsed repeated clicks at the same spot.)"
                    self.messages.append({"role": "tool", "tool_call_id": tc_id, "content": tool_msg})
                    emitted_actions = cmds
                    continue

                if name == "finish":
                    status = str(args.get("status", "done")).strip().lower()
                    summary = str(args.get("summary") or "").strip()
                    if summary:
                        commentary_parts.append(summary)
                    if status == "infeasible":
                        self.messages.append(
                            {
                                "role": "tool",
                                "tool_call_id": tc_id,
                                "content": "Marking task INFEASIBLE (FAIL).",
                            }
                        )
                        emitted_actions = ["FAIL"]
                        continue

                    # Pre-DONE visual verification gate (costs 0 VM steps!)
                    if (
                        self.enable_verify_before_done
                        and self._done_verified_step != self.step_count
                        and subturn + 1 < self.max_internal_subturns
                    ):
                        self._done_verified_step = self.step_count
                        verifying_done = True
                        orig_req = (self.instruction or "").strip()[:1500]
                        cur_digest = self._current_ocr_digest(cur_png)
                        gate_ok, gate_warning = evaluate_finish_gate(
                            last_frame_diff=self._last_diff_ratio,
                            last_patch_diff=self._last_patch_diff_ratio,
                            last_mutated=self._last_action_mutated,
                            ocr_digest=cur_digest,
                            instruction=self.instruction,
                        )
                        gate_block = ""
                        if not gate_ok and gate_warning:
                            self.stats["finish_gate_warnings"] += 1
                            gate_block = f"{gate_warning}\n\n"
                            self._trace(
                                "finish_gate_warning",
                                {
                                    "last_frame_diff": self._last_diff_ratio,
                                    "last_patch_diff": self._last_patch_diff_ratio,
                                    "last_mutated": self._last_action_mutated,
                                    "warning": gate_warning[:240],
                                },
                            )
                        self.messages.append(
                            {
                                "role": "tool",
                                "tool_call_id": tc_id,
                                "content": (
                                    gate_block
                                    + "[Final verification check] Before emitting DONE, compare what actually exists on disk/screen right now word-for-word against the ORIGINAL INSTRUCTION below:\n"
                                    f"--- ORIGINAL INSTRUCTION ---\n{orig_req}\n--- END ORIGINAL INSTRUCTION ---\n"
                                    "(1) EXACT TARGET PATHS & IN-PLACE CONTRACT: Check EVERY filename/path required above. If you saved work into temporary/renamed copies (e.g. filled_*, draft_*, *_v2, *_completed, /tmp/*) while leaving original target files unmodified/blank, STOP and overwrite/save the EXACT requested target files now!\n"
                                    "(2) COMPLETENESS & PRECISION: Are ALL sub-parts, counts, exact values, formulas, formatting, and edge cases verified against actual observed output?\n"
                                    "(3) NATIVE METHOD & CLEAN SAVE: Did you use the exact requested native method/app feature (no pixel-only workaround), and are all modified files non-empty and explicitly saved (no `*` marker or open Save dialog)?\n"
                                    "(4) VISUAL CHECK: For images, slides, PDFs, or spreadsheets, is the final rendered result visually verified?\n"
                                    "If ANYTHING is missing, misnamed, or uncertain, perform the corrective desktop action now; otherwise call finish(status='done') again."
                                ),
                            }
                        )
                        continue

                    self.messages.append(
                        {"role": "tool", "tool_call_id": tc_id, "content": "Marking task DONE."}
                    )
                    emitted_actions = ["DONE"]
                    continue

                if name == "ask_user":
                    q = str(args.get("question") or "").strip()
                    if not q:
                        turn_had_error = True
                        self.messages.append(
                            {
                                "role": "tool",
                                "tool_call_id": tc_id,
                                "content": "ERROR: ask_user requires a non-empty question.",
                            }
                        )
                        continue
                    self.messages.append(
                        {"role": "tool", "tool_call_id": tc_id, "content": f"Asked user: {q}"}
                    )
                    ask_user_question = q
                    continue

                turn_had_error = True
                self.messages.append(
                    {
                        "role": "tool",
                        "tool_call_id": tc_id,
                        "content": f"ERROR: Disallowed or unknown tool {name!r} in strict GUI-only mode.",
                    }
                )

            self._had_error = turn_had_error
            self._error_streak = self._error_streak + 1 if turn_had_error else 0

            # Append any ROI images produced during this subturn
            if roi_attachments:
                parts: list[dict[str, Any]] = []
                for att in roi_attachments:
                    parts.append({"type": "text", "text": att["note"]})
                    parts.append({"type": "image_url", "image_url": {"url": att["data_url"]}})
                self.messages.append({"role": "user", "content": parts})
                prune_old_images(
                    self.messages,
                    keep_full=self.keep_full_images,
                    max_images=self.prune_trigger_images + 2,
                    trigger_images=self.prune_trigger_images,
                    digest_fn=self._get_msg_digest if self.enable_ocr_digests else None,
                )

            if ask_user_question is not None and emitted_actions is None:
                self._trace("ask_user", {"subturn": subturn, "effort": effort, "question": ask_user_question})
                return ask_user_question, []

            if emitted_actions is not None:
                # v12 Wait-Time Speculative Branching: while VM sleeps >=4s, pre-plan deterministic next branches in parallel (0ms extra wall time!)
                if emitted_actions not in (["DONE"], ["FAIL"], ["WAIT"]):
                    if self._extract_slow_wait_sec(emitted_actions) >= 4.0:
                        self._launch_speculative_branches("\n".join(commentary_parts).strip()[:220])
                call_usage = resp.get("usage") if isinstance(resp, dict) else {}
                c_pt = int((call_usage or {}).get("prompt_tokens") or 0)
                c_ct = int(((call_usage or {}).get("prompt_tokens_details") or {}).get("cached_tokens") or 0)
                c_out = int((call_usage or {}).get("completion_tokens") or 0)
                self._trace(
                    "emit",
                    {
                        "subturn": subturn,
                        "effort": effort,
                        "api_ms": api_ms,
                        "finish_reason": finish_reason,
                        "tool_names": [str((tc.get("function") or {}).get("name", "")) for tc in tool_calls],
                        "actions": emitted_actions,
                        "had_error": turn_had_error,
                        "prompt_tokens": c_pt,
                        "cached_tokens": c_ct,
                        "completion_tokens": c_out,
                        "compactions": self.stats["compactions"],
                        "observed_notes": self.stats["observed_notes"],
                        "ocr_digests": self.stats["ocr_digests"],
                        "ocr_pending": self._ocr_pending,
                        "memory_keys": len(self.memory),
                        "active_images": count_active_images(self.messages),
                        "commentary": "\n".join(commentary_parts).strip()[:240],
                    },
                )
                return "\n".join(commentary_parts).strip() or "Executed GUI actions.", emitted_actions

            self._trace(
                "subturn",
                {
                    "subturn": subturn,
                    "effort": effort,
                    "finish_reason": finish_reason,
                    "tool_names": [str((tc.get("function") or {}).get("name", "")) for tc in tool_calls],
                    "roi_count": len(roi_attachments),
                    "had_error": turn_had_error,
                },
            )

        # Exhausted internal subturns without a desktop/finish call — emit a safe WAIT
        self._trace("subturn_exhausted", {"max_internal_subturns": self.max_internal_subturns})
        return (
            "\n".join(commentary_parts).strip() or "Observing screen before next action.",
            ["WAIT"],
        )
