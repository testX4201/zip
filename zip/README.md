# Zip for Mac (`0.6.0`)

> Back to the [repository overview](../README.md).

Zip is a native SwiftUI + Liquid Glass macOS desktop agent targeting Apple Silicon on **macOS 26 or later**. It combines a Dual-Brain autonomous agent loop (`zip/agent.cjs`), a 110 Hz `ScreenCaptureKit` live vision engine (`zip/Sources/Watcher.swift`), and a hardened window lock (`zip/lock.cjs`) with the safety-verified automation core from [Opensky 0.9.7 (`0d42ee6`)](https://github.com/saadkamal/opensky/tree/0d42ee6d0b41cad54bbfb1a7a4355b182ec35b6d). The macOS app embeds its own Node.js arm64 runtime (`Zip.app/Contents/Helpers/ZipEngine`).

---

## Key Capabilities

Zip runs as a menu bar app (`LSUIElement`) without a Dock icon or persistent window. Click the wing in the menu bar or press <kbd>⌥</kbd><kbd>⇧</kbd><kbd>Space</kbd> to open the **330 &times; 48 pt** Liquid Glass capsule below the icon. The panel stays anchored at its top edge and expands downward only when displaying replies, attachments, settings, or action reviews.

- **Autonomous full-computer use (default).** Defaults to **Autonomous** (`trust: "auto"`), **Whole Screen** auto-vision, **DeepSeek V4.1 Ultra-fast**, **Auto thinking** (adaptive reasoning escalation), **Live On-screen Captions**, and **Speculative Pre-Submit**.
- **110 Hz Live Vision (`Watcher.swift`).** Continuous `ScreenCaptureKit` pixel engine supporting `arrives`, `converges`, `appears`, `color`, `changes`, and general 3D pixel-only `navigate` rules—enabling sub-50 ms reaction times, 110 FPS timing alignment, and real-time motion tracking without site-specific scripts.
- **Window Lock & Input Containment (`lock.cjs`).** Anchors runs to the target window, contains pointer and `draw` strokes to the locked frame, filters OS/tab-escaping chords (including `modifiers` and key arrays), permits same-PID child dialogs (JS alerts, modals, file pickers), and aborts cleanly on focus loss.
- **Direct Chrome Bridge + Native macOS CoreDrag + Local `shell`.** Controls Google Chrome via Apple Events (`list_tabs`, `switch_tab`, `open_url`, `close_tab`, `read_page`, `click`, `type`, `keys`, and CSP-free `eval_js`), performs native macOS Cocoa CoreDrag HTML5 drag-and-drop (`.cgSessionEventTap`), and runs local bash/Python/Swift commands with mandatory review on destructive patterns (`rm -rf`, `sudo`, `diskutil erase`, pipe-to-shell).
- **Multi-Resolution Grounding & Working Memory.** Retains rolling 2-frame visual context, persistent key/value `memory`, `zoom`/`roi` close-up inspection (verified up to 6K XDR & 32:9 ultrawide), and click-stagnation escalation to proximity-sorted accurate Apple Vision OCR (`fast: false`).
- **Action HUD + Floating Captions.** Collapses into a **268 &times; 36 pt** top-center non-activating Action HUD showing step status, click-to-steer, and stop, alongside a floating Liquid Glass `CaptionOverlay`.
- **Speculative Pre-Submit with Instant Rollback.** Snapshots your current app/tab and starts confident, reversible navigation ahead of Return; editing or deleting mid-prompt rolls back immediately. Destructive verbs never speculate.
- **One-Button Voice (Gemini Live + On-Device Dictation).** A single voice button (`Talk.swift` `toggleVoice()`) starts a live two-way **Gemini Live** conversation whenever a Google AI Studio key is saved—automatically pausing (`engine.hold`) and steering running tasks as you speak—or falls back to on-device dictation with live waveform and silence auto-send.
- **Fireworks Models & Keychain Storage.** Press <kbd>⌘</kbd><kbd>,</kbd> to connect Fireworks (**DeepSeek V4.1 Ultra-fast**, DeepSeek V4.1 Ultra-fast 1017, Flash / 1214, **Kimi K3.1 Pro Ultra-fast**, **Qwen4 Max**, **GLM 5.3 Flash**) and optionally add a **Gemini Live** key. Keys pasted into the prompt bar are intercepted locally and moved to Settings.
- **Approval & Thinking Controls.** Open **•••** to switch between **Autonomous**, **Smart (auto-run safe)**, and **Ask every step**, or pick **Auto thinking**, **Instant (no think)**, **Think**, or **Max thinking**. Payments, deletions, external sends, and destructive shell commands remain review-gated in every mode.

---

## Keyboard Shortcuts

| Shortcut | Action |
| --- | --- |
| <kbd>⌥</kbd><kbd>⇧</kbd><kbd>Space</kbd> | Show or hide Zip; interrupt active work and open steering |
| <kbd>Esc</kbd> | Cancel review &rarr; close settings &rarr; stop an active reply or task &rarr; collapse &rarr; hide |
| <kbd>Esc</kbd> &times; 2 | Emergency-stop active work, dictation, or a pending review within 0.75 s |
| <kbd>↑</kbd> / <kbd>↓</kbd> | Cycle up to 30 recent prompts when the prompt is empty or already cycling |
| <kbd>⌘</kbd><kbd>N</kbd> | Clear the conversation and attachment |
| <kbd>⌘</kbd><kbd>⇧</kbd><kbd>O</kbd> | Select a target window |
| <kbd>⌘</kbd><kbd>O</kbd> | Attach an image |
| <kbd>⌘</kbd><kbd>V</kbd> | Paste text, or attach a clipboard image when no plain text is present |
| <kbd>⌘</kbd><kbd>,</kbd> | Open connection &amp; API key settings |
| <kbd>⌘</kbd><kbd>W</kbd> | Hide Zip and return focus to the previous app |
| <kbd>⌘</kbd><kbd>Q</kbd> | Quit Zip |

---

## Data & Permissions

Live responses and autonomous runs send prompts, attached or captured screen images, open Chrome tab metadata (titles/URLs), and tool outputs to the fixed Fireworks chat completions endpoint (`https://api.fireworks.ai/inference/v1/chat/completions`) from a native, ephemeral URL session. When Gemini Live voice is active, audio and voice tool messages stream directly to `generativelanguage.googleapis.com`.

API keys stay exclusively in the native Swift host and optionally macOS Keychain (`dev.zip.mac.fireworks` and `dev.zip.mac.gemini`). The bundled Node helper communicates over private anonymous pipes and never receives provider credentials.

Zip requests:
- **Screen Recording (`ScreenCaptureKit`):** Display/window/ROI capture and 110 Hz live tracking.
- **Accessibility (`AXIsProcessTrusted`):** Synthetic mouse/keyboard input, native CoreDrag, takeover detection, and focus guards.
- **Apple Events (`Google Chrome`):** Tab management and active-tab JS execution (requires *Chrome &rarr; View &rarr; Developer &rarr; Allow JavaScript from Apple Events*).
- **Microphone &amp; Speech Recognition:** Active only during Gemini Live conversation or on-device dictation.

---

## Architecture & Module Map

The upstream `app/` tree remains intact. The native macOS app lives in `zip/`:

| Source | Role |
| --- | --- |
| `app/commands.js`, `app/shortcuts.js` | Interpret local commands and validate desktop steps |
| `app/chat-completions.js`, `app/zoom.js` | Classic strict/smart vision-action loop and close-up zoom |
| `app/headless/runner.js`, `target.js`, `open.js` | Execute steps, verify targets/takeover, and run fixed app launchers |
| `app/native.js`, `app/input-guard.js`, `app/controls/` | Mac input, takeover detection, focus checks, control matching, risk classification, and review wording |
| `zip/agent.cjs`, `zip/prompt.cjs` | Autonomous Dual-Brain loop, Chrome/desktop/shell tools, persistent + 2-frame visual `memory`, `liveRule` compiler, click-stagnation OCR escalation, and captions |
| `zip/lock.cjs` | Window lock anchor, frame &amp; child-dialog matching, pointer/stroke containment, and chord review |
| `zip/engine.cjs` | Native pipe host bridge routing `strict`, `smart`, and `auto` modes plus speculative Chrome IPC |
| `zip/motion.cjs`, `zip/search.cjs`, `zip/diagram.cjs` | Drawing stroke compilation, search helpers, and diagram generation |
| `zip/Sources/Watcher.swift` | 110 Hz `ScreenCaptureKit` live engine (`arrives`, `converges`, `appears`, `color`, `changes`, and general 3D `navigate`) |
| `zip/Sources/Sight.swift` | Cached ScreenCaptureKit capture, native Cocoa CoreDrag HTML5 DnD, Apple Vision OCR, pointer pulses, and floating `CaptionOverlay` |
| `zip/Sources/Browser.swift`, `Reader.swift` | Direct Google Chrome Apple Events bridge and page reading |
| `zip/Sources/Talk.swift`, `Gemini.swift`, `Voice.swift` | Unified voice button: Gemini Live WebSocket conversation + mid-task steering, or on-device dictation |
| `zip/Sources/MenuBar.swift`, `Compact.swift`, `Screen.swift` | Menu bar wing, `330 × 48` capsule, `268 × 36` Action HUD, expanded workspace, and window picker |
| `zip/Sources/Speculative.swift` | Confident pre-submit intent planner and instant reversible rollback |
| `zip/Sources/Provider.swift`, `Engine.swift`, `Session.swift`, `Automation.swift` | Fireworks streaming, adaptive thinking, Keychain vaults, window controls, and agent session lifecycle |

---

## Building from Source

Requires Apple Command Line Tools (Swift 6.x + macOS 26 SDK) and **Node.js `v24.24.0` arm64** first on `PATH`:

```sh
git clone https://github.com/testX4201/zip.git
cd zip
node scripts/check-lockfile.js
npm ci --ignore-scripts
bash zip/build.sh
open zip/Zip.app
```

### Offline Verification Suite

```sh
# Zip Node unit tests (119/119)
node --test zip/Tests/engine.test.cjs zip/Tests/live-rule.test.cjs zip/Tests/lock-hardening.test.cjs

# Native Swift checks (14/14, run on a quiet desktop)
bash zip/test.sh --own-window

# Swift typecheck & bundle signature
bash zip/swift.sh -typecheck zip/Sources/*.swift
codesign --verify --deep --strict zip/Zip.app

# Upstream Opensky check suite
npm run check
```

---

## Verified Benchmark Summary

All live runs executed autonomously in real Google Chrome with **100% general code** (zero site-specific URLs, selectors, colors, coordinates, or preset game scripts):

- **Offline automated suites:** **119/119** Zip Node unit tests (`engine.test.cjs` 66, `live-rule.test.cjs` 42, `lock-hardening.test.cjs` 11), **14/14** native Swift Checks (`test.sh --own-window`, incl. `home-gemini` `330 × 48`), and `codesign --verify --deep --strict`.
- **Real-time reflex & 110 Hz live vision:**
  - **Piano Tiles (`donttap.com`):** **685 tiles** in 36.6 s (**18.7 tiles/s** sustained, 0 misses, +126 s banked).
  - **Human Benchmark Reaction Time:** **41 ms** 5-round blind average from a 1-line prompt (100 FPS `when: "changes"`).
  - **Neon Lane Rhythm (`funsoft.app/rhythm/`):** **110 FPS**, **+10 ms** mean offset, **0 Early / 0 Late** (`when: "arrives"`).
  - **Crossy Road (`cross-road-eight.vercel.app`):** **899 ms** blind 3D isometric calibration, **110 FPS / 28,725 frames / 143 net rows** in 260 s, best single life **44**.
- **Grounding & pure visual deduction:**
  - **ScreenSpot-Pro (16 samples up to 6K XDR & 32:9):** **81.8%** clicked precision, **87.5%** text, **9/16** overall, **15.64 px** mean edge error (&minus;96.2%).
  - **Where's Waldo (2048&times;1251 raw PNG):** Exact hit `(344, 480)` inside 37&times;49 px ground-truth box via `vision(roi)`.
  - **Pure-PNG 9&times;7 Visual Maze:** Continuous START &rarr; GOAL polyline with **0 wall hits**.
- **Speed vision, speculative execution & creative web tasks:**
  - **GeoGuessr (`openguessr.com`):** **5/5 rounds**, **1.58&ndash;3.08 s/turn** single-turn lock, 0 click misses (144.3 km Norway, 167.5 km France).
  - **Krillion (`krillion.io`):** **7/7 rounds**, **595 / 700** (5,950 m depth, 7 Deep Cuts, speculative Turn-0).
  - **`neal.fun`:** Perfect Circle **99.6% ("Divine circle")** first stroke; Password Game **Rules 1&ndash;15** all green; Infinite Craft **12 new elements** in 37.9 s.
  - **What Beats Rock:** **19 consecutive wins**, 0 losses.
- **Web QA & e-commerce:**
  - **The Internet (`the-internet.herokuapp.com`):** **19/20 pass**, including 1st-try native HTML5 Drag &amp; Drop (`A ↔ B`) in 2.6 s, JS Alert/Confirm/Prompt, Shadow DOM, and Dynamic Controls.
  - **UI Testing Playground:** **8/8 pass**, including Progress Bar stopped at exact 75% (`Result: 0`).
  - **Swag Labs &amp; Sauce Demo Shopify:** Full $57.98 checkout after Chrome modal recovery on Swag Labs; £155.00 multi-variant cart verified and stopped safely before payment on Shopify.

---

Opensky is MIT licensed by Saad Kamal and contributors. Its license remains at the repository root and ships with the Node.js, Koffi, and `ws` notices in `Zip.app/Contents/Resources/Engine/licenses`.
