# Zip Strict GUI-Only Harness for OSWorld 2.1 (`v15.1`)

This package runs **Zip** as a **strict GUI-only** agent (`observation_type="screenshot"`, `action_space="pyautogui"`, `require_a11y_tree=False` — zero bash tool, zero accessibility tree) against [`xlang-ai/OSWorld-V2@osworld-v2.1`](https://github.com/xlang-ai/OSWorld-V2/tree/osworld-v2.1).

## Verified Benchmark Results (`DeepSeek-V4.1-Flash-1214` via Fireworks)

Across **91 verified strict GUI-only runs** spanning **40 / 41 pure-local offline tasks** from `test_v2_offline_no_internet.json`:
- **Best-per-task accuracy (`40 / 41` pure-local):** **`70.4%`** mean partial score (**`19 / 40`** `>= 0.99`, **`25 / 40`** `>= 0.75`); **`87.2%`** mean across `v10–v10.1` (`n = 9`, `953 s` median wall).
- **Verified wall-time speedups (`2.2×–5.4×` faster on matched `1.00` tasks):**
  - `001`: `2,804 s` (`v6`, 449 steps) → **`520 s`** (`v12`, 145 steps) — **`5.39×` faster** (`899 s` on `v14 1920p`)
  - `066`: `1,237 s` (`v9`, 199 steps) → **`483 s`** (`v12`, 112 steps) — **`2.56×` faster**
  - `085`: `3,631 s` (`v9.2`, 446 steps) → **`1,469 s`** (`v14`, 206 steps) — **`2.47×` faster** (`0.992 → 0.985`)
  - `090`: `3,087 s` (`v8.2`, 433 steps) → **`1,280 s`** (`v12`, 299 steps) — **`2.41×` faster** (`0.398 → 0.460`)
  - `061`: `1,388 s` (`v9`, 142 steps) → **`616 s`** (`v10-turbo`, 106 steps) — **`2.25×` faster** (`742 s` on `v13 smart`)
  - `054`: `2,853 s` (`v9.2`, 353 steps) → **`1,625 s`** (`v14`, 305 steps) — **`1.76×` faster**
- **82-task offline subset inventory:** `41` pure-local (`40/41` scored; `089` hit OSWorld Chrome CDP port `9223`), `37` stateful-website tasks requiring `export WEBSITE_HOST_SUFFIX="site.hku.icu"`, `2` user-simulator (`024, 034`), and `2` host-FreeCAD evaluator tasks (`103, 104`).

## What’s Included (`v15.1`)
- **`vision.py`** — Exact Pillow port of Zip’s `Sight.swift` global `0..1000` yellow coordinate ruler & cached cyan hairline grid (`1920×1080`, `q=76`), coarse-to-fine `vision(roi)` cropping with red stagnation crosshairs and adaptive global ticks, local-patch frame-stagnation diffing, and host-side pixel OCR (`rapidocr-onnxruntime` → `tesseract` CLI → graceful fallback).
- **`actions.py`** — Strict GUI-only compiler translating up to 12 batched Zip desktop steps (`click`, `double_click`, `triple_click`, `right_click`, `middle_click`, `multi_click`, `move`, `drag`, `draw`, `type`, `press`, `key_hold`, `key_repeat`, `scroll`, `wait`, plus guarded visual chaining `wait_settled`, `wait_text`, `click_text`) into a single compound OSWorld `pyautogui` burst with instant X11 clipboard paste (length-scaled bracketed-paste settle) and pure-X11 adaptive pixel-settle waits.
- **`prompt.py`** — Byte-for-byte cacheable Ubuntu/Linux strict GUI-only system prompt (`80–87%` KV cache hit rate) + 6 pure-GUI tools (`desktop`, `vision`, `memory`, `reason`, `finish`, `ask_user`), CAD/EDA GUI-first rule, and Chrome CDP preservation.
- **`compaction.py`** — Anti-amnesia long-horizon trajectory compaction (`440`-message trigger, `200`-message recent window) + hysteresis batch image pruning (`prune_trigger_images=5`, `keep_full_images=2`) preserving `tool_call`/`tool` pairs and persistent `memory`.
- **`agent.py`** — `ZipOSWorldAgent` with Smart Dual-Process effort routing (`--base_reasoning_effort smart`), persistent HTTP Keep-Alive, `QuotaExhaustedError` fail-fast on hard 429 caps, background Dual-Brain Macro-Planner, stagnation OCR escalation, reasoning salvage on length truncation, and verbatim original-instruction Pre-DONE output-contract verification.
- **`run_multienv_zip.py`** — Parallel Docker/AWS runner with `_ResilientEnvWrapper` (transient screenshot retries + dead-X11 circuit breaker), clean quota-cap exit without corrupting queued tasks, automatic resume, checkpoint evaluation, and forensic diagnostic reports.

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
export OSWORLD_LOCAL_ASSET_DIR="$(pwd)/cache/osworld_v2_assets_v2.1"
export OSWORLD_BENCHMARK_RELEASE="osworld-v2.1"
# Optional: enable the 37 stateful-website tasks in the 82-task offline set:
# export WEBSITE_HOST_SUFFIX="site.hku.icu"

# 3. 5-task pilot (Fireworks DeepSeek V4.1 Ultra-fast 1214, strict GUI-only, v15.1 defaults)
uv run python /path/to/zip/zip/osworld/run_multienv_zip.py \
  --osworld_dir "$(pwd)" \
  --provider_name docker \
  --num_envs 2 \
  --docker_cpu_cores 4 \
  --docker_ram_size 6G \
  --docker_disk_size 48G \
  --base_reasoning_effort smart \
  --full_max_dim 1920 \
  --jpeg_quality 76 \
  --task_ids 001,002,003,004,012 \
  --max_steps 500 \
  --result_dir ./results/osworld_v2/zip_gui_pilot

# 4. Full 82-task offline subset (auto-resumes completed tasks)
uv run python /path/to/zip/zip/osworld/run_multienv_zip.py \
  --osworld_dir "$(pwd)" \
  --provider_name docker \
  --num_envs 2 \
  --docker_cpu_cores 4 \
  --docker_ram_size 6G \
  --docker_disk_size 48G \
  --base_reasoning_effort smart \
  --full_max_dim 1920 \
  --jpeg_quality 76 \
  --max_steps 500 \
  --result_dir ./results/osworld_v2/zip_gui_offline82
```

## Offline Self-Tests (27 Tests, No VM Required)

```sh
python3 -m unittest discover -s zip/osworld -p "test_*.py" -v
```
