# Zip Strict GUI-Only Harness for OSWorld 2.1

This package runs **Zip** as a **strict GUI-only** agent (`observation_type="screenshot"`, `action_space="pyautogui"`, `require_a11y_tree=False`) against [`xlang-ai/OSWorld-V2@osworld-v2.1`](https://github.com/xlang-ai/OSWorld-V2/tree/osworld-v2.1).

## What’s Included
- **`vision.py`** — Exact Pillow port of Zip’s `Sight.swift` global `0..1000` yellow coordinate ruler & cyan hairline grid, coarse-to-fine `vision(roi)` cropping with adaptive global ticks, frame-stagnation diffing, and optional host-side pixel OCR (`rapidocr-onnxruntime` → `tesseract` CLI → graceful disabled fallback).
- **`actions.py`** — Strict GUI-only compiler translating Zip desktop steps (`click`, `double_click`, `triple_click`, `right_click`, `middle_click`, `multi_click`, `move`, `drag`, `draw`, `type`, `press`, `key_hold`, `key_repeat`, `scroll`, `wait`) to OSWorld `pyautogui` commands, with Linux key normalization, inverted `vscroll` sign handling, Unicode X11 clipboard paste, and mash deduplication.
- **`prompt.py`** — Byte-for-byte cacheable Ubuntu/Linux strict GUI-only system prompt + 6 pure-GUI tools (`desktop`, `vision`, `memory`, `reason`, `finish`, `ask_user`).
- **`compaction.py`** — Long-horizon trajectory compaction + image pruning for 100–500 step OSWorld 2.1 tasks, preserving `tool_call`/`tool` pair integrity and persistent `memory`.
- **`agent.py`** — `ZipOSWorldAgent` drop-in compatible with `lib_run_single.run_single_example` and multi-phase tasks (including `task_current_date`, `obs["user_response"]`, zero-step internal ROI/memory/reason sub-turns, background Dual-Brain Macro-Planner, stagnation OCR escalation, and pre-`DONE` visual verification).
- **`run_multienv_zip.py`** — Parallel Docker/AWS runner defaulting to the official 82-task offline subset (`evaluation_examples/test_v2_offline_no_internet.json`), supporting `--task_ids` pilots, automatic resume, checkpoint evaluation, and partial + strict binary summary reporting.

## Quick Start on an x86_64 Linux KVM Host

```sh
# 0. Verify KVM + Docker + Disk
bash zip/osworld/preflight.sh

# 1. Clone & sync OSWorld 2.1
git clone --branch osworld-v2.1 https://github.com/xlang-ai/OSWorld-V2
cd OSWorld-V2
uv sync --frozen
# Optional (recommended for host-side pixel OCR on stagnation/ROI):
uv pip install rapidocr-onnxruntime

# 2. Download gated tasks, assets & pinned Docker qcow2 (requires HF_TOKEN)
uvx --from huggingface_hub hf auth login --token "$HF_TOKEN"
uv run scripts/tools/download_osworld_v2_tasks.py --benchmark-release osworld-v2.1
uv run scripts/tools/download_osworld_v2_assets.py \
  --benchmark-release osworld-v2.1 \
  --target-dir cache/osworld_v2_assets_v2.1

# Pre-download the pinned qcow2 ONCE (avoids parallel worker download races & saves 15 GB by deleting the .zip)
mkdir -p docker_vm_data
curl -fL "https://huggingface.co/datasets/xlangai/v2-image/resolve/6e16459a2feb5a8f1ed65babcfe7a2a6205d049d/osworld-v2-ubuntu-x86.qcow2.zip" \
  -o docker_vm_data/osworld-v2-ubuntu-x86.qcow2.zip
unzip -o docker_vm_data/osworld-v2-ubuntu-x86.qcow2.zip -d docker_vm_data
rm -f docker_vm_data/osworld-v2-ubuntu-x86.qcow2.zip

export OSWORLD_FILE_BASE_URL="$(pwd)/cache/osworld_v2_assets_v2.1"
export OSWORLD_BENCHMARK_RELEASE="osworld-v2.1"

# 3. 5-task pilot (Fireworks DeepSeek V4.1 Ultra-fast 1214, strict GUI-only)
uv run python /path/to/zip/zip/osworld/run_multienv_zip.py \
  --osworld_dir "$(pwd)" \
  --provider_name docker \
  --path_to_vm "$(pwd)/docker_vm_data/osworld-v2-ubuntu-x86.qcow2" \
  --num_envs 4 \
  --docker_cpu_cores 2 \
  --docker_ram_size 4G \
  --task_ids 001,002,003,004,005 \
  --max_steps 500 \
  --result_dir ./results/osworld_v2/zip_gui_pilot

# 4. Full 82-task offline subset (auto-resumes completed tasks)
uv run python /path/to/zip/zip/osworld/run_multienv_zip.py \
  --osworld_dir "$(pwd)" \
  --provider_name docker \
  --path_to_vm "$(pwd)/docker_vm_data/osworld-v2-ubuntu-x86.qcow2" \
  --num_envs 4 \
  --docker_cpu_cores 2 \
  --docker_ram_size 4G \
  --max_steps 500 \
  --result_dir ./results/osworld_v2/zip_gui_offline82
```

## Offline Self-Tests (No VM Required)

```sh
python3 -m unittest discover -s zip/osworld -p "test_*.py" -v
```
