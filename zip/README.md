# Zip for Mac 0.6.0

Zip runs a native SwiftUI interface with Liquid Glass on Apple silicon and macOS 26 or later. It combines an autonomous Devin-for-Desktop agent loop (`zip/agent.cjs`) with the safety-verified automation engine from [Opensky 0.9.7, commit 0d42ee6](https://github.com/saadkamal/opensky/tree/0d42ee6d0b41cad54bbfb1a7a4355b182ec35b6d). The Mac app includes its runtime. The build is signed locally for development and has no Developer ID notarization or automatic updater.

## Try Zip

Zip is a menu bar app (`LSUIElement`), so it does not keep a Dock icon or a permanent window. Click the wing in the menu bar, or press ⌥⇧Space when the shortcut is available, to open a condensed **330 × 48 pt** Liquid Glass capsule below the icon. The panel stays anchored at its top edge and expands downward only when showing replies, attachments, settings, or action reviews.

- **Autonomous full-computer use (default).** Zip defaults to **Autonomous** mode (`trust: "auto"`), **Whole Screen** auto-vision, **DeepSeek V4.1 Ultra-fast (1214)**, **Adaptive Thinking**, **Live On-screen Captions**, and **Speculative Pre-Submit**. Natural requests across Chrome tabs, web apps, local scripts, and desktop apps route directly to the autonomous multi-tool agent without brittle command verbs.
- **Direct Chrome control + local shell/code execution.** Alongside visual mouse/keyboard actions and instant clipboard `paste`, Zip controls Google Chrome directly via Apple Events (`list_tabs`, `switch_tab` with inline preview, `open_url` with auto-ready wait, `close_tab`, `read_page`, `click`, `type`, `keys`, and CSP-free `eval_js`) and executes local bash/Python/Swift commands via `shell` (with mandatory review on destructive commands like `rm -rf`, `sudo`, `diskutil erase`, or pipe-to-shell).
- **Sub-500 ms Reflex & Working Memory.** Zip retains rolling 2-frame visual context plus a persistent key/value `memory` store across turns, and provides a `reflex` tool supporting native ScreenCaptureKit pixel tracking (`bullseye_track`, `color_wait`), tight 448 px VLM ROI vision (`vlm_roi`), and rapid Chrome DOM target loops (`dom_track`).
- **Condensed Action HUD + Floating On-screen Captions.** During autonomous work, Zip shrinks into a **268 × 36 pt** top-center non-activating Action HUD showing the current step, step counter, click-to-steer, and stop, while streaming concise progress and final answers in a floating Liquid Glass `CaptionOverlay` near the top of the screen.
- **Speculative Pre-Submit with Instant Rollback.** When you type a confident, reversible navigation intent (such as switching to a Chrome tab or opening a known site), Zip snapshots your current app/tab and starts ahead of Return. Deleting or pivoting mid-prompt cancels and reverts back to your previous tab/app immediately; destructive verbs are strictly blocked from speculation.
- **Connect Fireworks.** Click **Connect Fireworks** or press ⌘,. Paste your key into the masked field. DeepSeek V4.1 Ultra-fast (1214) is the default, alongside V4.1 Ultra-fast (1017), Flash 1214, Flash, GLM 5.3 Flash, and Kimi K3.1 Pro. Enable **Remember in macOS Keychain** to reconnect automatically on launch without re-entering your key; use **Forget saved key** or disconnect with erasure to remove it.
- **Gemini Live key.** Open **•••** and choose **Settings…**, or press ⌘,. Paste a key from Google AI Studio under **Gemini Live API key**. Zip opens and closes one live conversation with `gemini-live-1` to check the key, then saves it in macOS Keychain. **Change key** and **Remove key** are in the same place. Talking to Zip through Gemini isn’t built yet, so nothing else uses this key. A key pasted into the prompt is never sent: Zip moves it to Settings.
- **Choose an approval & thinking mode.** Open **•••** to switch between **Autonomous**, **Smart (auto-run safe)**, and **Ask every step**, or set thinking to **Adaptive**, **Fast (none)**, **Medium**, or **Max**. In every mode, payments, deletions, sending external messages, and destructive shell commands remain review-gated.
- **Steer or stop mid-task.** Click the Action HUD to **Steer** (interrupts cleanly while preserving conversation and context) or press **Escape twice** within 0.75s globally for an instant emergency stop (“Stopped (Esc × 2)”).
- **Voice & prompt history.** Tap the microphone for on-device dictation with live waveform and ~1.35s silence auto-send, optionally enable **Speak replies** (with instant barge-in), and press ↑ / ↓ in an empty prompt to cycle up to 30 recent prompts in memory.

| Shortcut | Action |
| --- | --- |
| ⌥⇧Space | Show or hide Zip; interrupt active work and show Zip |
| Escape | Cancel review → close settings → stop an active reply or task → collapse the workspace → hide the panel |
| Esc × 2 | Emergency-stop active work, dictation, or a pending review |
| ↑ / ↓ | Navigate prompt history when the prompt is empty or already cycling |
| ⌘N | Clear the conversation and attachment |
| ⌘⇧O | Select a window |
| ⌘O | Attach an image |
| ⌘V | Paste text normally, or attach an image when the clipboard contains an image and no plain text |
| ⌘, | Open connection settings |
| ⌘W | Hide Zip and return focus to the previous app |
| ⌘Q | Quit Zip |

## Data and permissions

Live responses and autonomous runs send prompts, attached or captured screen images, open Chrome tab metadata (titles/URLs), and tool outputs to the fixed Fireworks chat completions endpoint (`https://api.fireworks.ai/inference/v1/chat/completions`) from a native, ephemeral URL session. Avoid sensitive prompts, tabs, windows, or displays when running autonomous tasks.

The Fireworks API key stays exclusively in the native Swift host (and optionally macOS Keychain under service `dev.zip.mac.fireworks`). The Gemini key is kept only in Keychain, under service `dev.zip.mac.gemini`, and goes to `generativelanguage.googleapis.com` in a request header when you check it. The bundled Node helper communicates over private anonymous pipes and never receives provider credentials.

Zip uses:
- **Screen Recording (`ScreenCaptureKit`)** for whole-screen / window / ROI visual capture and native reflex tracking.
- **Accessibility (`AXIsProcessTrusted`)** for real OS mouse/keyboard input, takeover detection, and focus guards.
- **Apple Events (`Google Chrome`)** for direct Chrome tab listing, switching, navigation, and active-tab JS execution (requires Chrome’s *View → Developer → Allow JavaScript from Apple Events* for page reading/interaction).
- **Microphone & On-device Speech Recognition** only when dictation is active.

## Architecture & Opensky modules

The fork keeps the upstream `app/` tree intact. The Mac target lives under `zip/`.

| Source | Role |
| --- | --- |
| `app/commands.js`, `app/shortcuts.js` | Interpret local commands and validate desktop steps |
| `app/chat-completions.js`, `app/zoom.js` | Classic strict/smart vision-action loop and close-up zoom |
| `app/headless/runner.js`, `target.js`, `open.js` | Execute steps, verify targets/takeover, and run fixed application launchers |
| `app/native.js`, `app/input-guard.js`, `app/controls/` | Mac input, takeover detection, focus checks, control matching, risk classification, and review wording |
| `zip/agent.cjs` | Autonomous Devin-for-Desktop loop: Chrome browser tools, local `shell` with destructive guard, persistent + 2-frame visual `memory`, instant `paste`, `reflex` (`vlm_roi`, `bullseye_track`, `color_wait`, `dom_track`), adaptive `reasoning_effort`, truncation recovery, and live `caption` events |
| `zip/engine.cjs` | Native pipe host bridge routing `strict`, `smart`, and `auto` modes plus lightweight `chrome` IPC for speculative pre-submit |
| `zip/Sources/MenuBar.swift`, `zip/Sources/Compact.swift` | Menu bar wing, 330 × 48 condensed capsule, 268 × 36 top-center Action HUD, workspace expansion, menus, and shortcuts |
| `zip/Sources/Sight.swift` | Fast cached ScreenCaptureKit display/ROI capture, native `bullseye_track`/`color_wait` reflex, clipboard paste, Apple Vision OCR, target pulses, and floating `CaptionOverlay` |
| `zip/Sources/Speculative.swift` | Confident pre-submit intent planner and instant reversible rollback coordinator |
| `zip/Sources/Provider.swift`, `Engine.swift`, `Session.swift`, `Automation.swift` | Native Fireworks streaming/completions, adaptive thinking, Keychain auto-connect, voice, and agent session control |

## Building from source

For the Git bundle, start with the following commands. For the source archive, extract it and start in the extracted project root.

```sh
git clone --branch zip/mac Zip-Opensky.bundle Zip
cd Zip
git remote add upstream https://github.com/saadkamal/opensky.git
```

Use Apple Command Line Tools with a matching macOS SDK (built with Swift 6.3.3 and macOS 26.5 SDK) and Node.js v24.24.0 arm64 first on `PATH`:

```sh
node scripts/check-lockfile.js
npm ci --ignore-scripts
bash zip/build.sh
open zip/Zip.app
```

Offline verification suite:

```sh
npm run check
node --test zip/Tests/engine.test.cjs
bash zip/test.sh --render
codesign --verify --deep --strict zip/Zip.app
```

## Verification & live benchmarks on this Mac (0.6.0)

- **Automated offline suites**: `npm run check` (**1,027+ passed, 0 failed, 4 Windows-only skipped**, Prettier clean), `node --test zip/Tests/engine.test.cjs` (**18/18 passed**), `bash zip/test.sh --render --own-window` (all native + menu-bar + condensed geometry + `SpeculativePlanner` checks passed), `codesign --verify --deep --strict zip/Zip.app` passed.
- **Live Fireworks (`deepseek-v4p1-flash-1214-ultrafast`) + real Google Chrome benchmarks** (explicitly consented on this Mac, 0 leaked tabs verified):
  - **“Check my discord tab”**: **2,953 ms** in 2 turns (accurate DM summary).
  - **Speculative switch + mid-type rollback**: **532 ms** switch / **253 ms** rollback back to original tab.
  - **YouTube search (`3Blue1Brown Euler's formula`)**: **5.3 s**, extracted top 3 video titles.
  - **Local Python `shell` execution + Adaptive Thinking**: **3.6 s** (`Σ_{n=1}^{1000} 1/φ(n) = 13.366946`, `φ(360) = 96`).
  - **Human Benchmark Aim Trainer (30 targets)**: **167 ms official average per target** via `reflex(dom_track)` (vs Skydive’s ~500 ms), plus **468 ms** with 0 px error in pure VLM `448 px` ROI vision benchmark.
  - **Human Benchmark Reaction Time (5 rounds)**: **201 ms official average** in 5 turns.
  - **Human Benchmark Verbal Memory (15 words)**: **Score 15, 3/3 lives (0 errors)** at ~601 ms/turn using persistent `memory`.
  - **Gauntle Practice — Wordy**: autonomously solved **`SMILE`** in 4 guesses (21.5 s, writing a Python Shannon-entropy solver via `shell` + playing via `browser(keys)`).
  - **Gauntle Practice — Queens (6×6 regions)**: autonomously extracted the colored region grid, solved uniquely in Python, and placed all 6 queens via fixed Svelte `PointerEvent` clicks (634 ms/turn).
  - **Skydive `Untitled2.mov` Euler’s Formula Recreation**: autonomously generated an Overleaf-ready `main.tex` with Asymptote unit circle (zero double-escaped labels), proof, consequences, balanced-syntax verification, and SVG+MathJax browser preview in **37.9 s** (vs Skydive’s 165 s).
- **Still unexercised end-to-end**: live microphone capture, spoken audio output (`AVSpeechSynthesizer`), and live Keychain UI launch test inside interactive GUI session (Keychain entry itself verified present and readable).

Opensky is MIT licensed by Saad Kamal and contributors. Its license remains at the repository root and ships with the Node.js, Koffi and ws notices in the app’s `Resources/Engine/licenses` directory. Zip’s wing and Blender artwork were created for this project.
