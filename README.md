<p align="center">
  <img src="zip/Resources/Wing.svg" width="96" height="96" alt="Zip wing logo" />
</p>

<h1 align="center">Zip</h1>

<p align="center">
  <strong>A native macOS Liquid Glass desktop agent with 110 Hz live vision, window locking, and sub-second execution.</strong>
</p>

<p align="center">
  SwiftUI + ScreenCaptureKit + Dual-Brain Fireworks &amp; Gemini Live voice, built on the safety-verified <a href="https://github.com/saadkamal/opensky">Opensky</a> core.
</p>

<p align="center">
  <img alt="Platform: macOS 26+ Apple Silicon" src="https://img.shields.io/badge/macOS-26%2B%20Apple%20Silicon-235bff?style=flat-square&logo=apple&logoColor=white" />
  <img alt="Stack: Swift 6 and Node 24" src="https://img.shields.io/badge/Swift%206%20%2B%20Node%2024-4d94ff?style=flat-square" />
  <img alt="Tests: 119 Node + 14 Swift + 27 OSWorld Passing" src="https://img.shields.io/badge/tests-119%20Node%20%2B%2014%20Swift%20%2B%2027%20OSWorld-10b981?style=flat-square" />
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-64748b?style=flat-square" /></a>
</p>

<p align="center">
  <a href="#highlights">Highlights</a> &nbsp;&middot;&nbsp;
  <a href="#verified-benchmarks">Benchmarks</a> &nbsp;&middot;&nbsp;
  <a href="#osworld-21-strict-gui-only-linux-harness">OSWorld 2.1</a> &nbsp;&middot;&nbsp;
  <a href="#architecture">Architecture</a> &nbsp;&middot;&nbsp;
  <a href="#quick-start">Quick Start</a> &nbsp;&middot;&nbsp;
  <a href="#keyboard-shortcuts">Shortcuts</a> &nbsp;&middot;&nbsp;
  <a href="#safety-window-lock--privacy">Safety &amp; Privacy</a> &nbsp;&middot;&nbsp;
  <a href="#upstream-opensky--license">Upstream</a>
</p>

---

## Highlights

Zip lives in your menu bar (`LSUIElement`) as a **330 &times; 48 pt** Liquid Glass capsule that expands downward only when needed, then collapses into a non-activating **268 &times; 36 pt** top-center Action HUD while working across macOS and Google Chrome.

<table>
  <tr>
    <td width="50%" valign="top">
      <strong>110 Hz Live Vision (<code>Watcher.swift</code>)</strong><br />
      Native <code>ScreenCaptureKit</code> stream engine for real-time pixel rules (<code>arrives</code>, <code>converges</code>, <code>appears</code>, <code>color</code>, <code>changes</code>) and general 3D pixel-only <code>navigate</code>&mdash;delivering <strong>41 ms</strong> blind reaction times and <strong>18.7 tiles/s</strong> sustained execution with zero preset scripts.
    </td>
    <td width="50%" valign="top">
      <strong>Dual-Brain Inference &amp; Speculative Pre-Submit</strong><br />
      Streams <strong>DeepSeek V4.1 Ultra-fast</strong> via Fireworks with adaptive reasoning escalation on error streaks, background macro-planning, and reversible speculative tab/URL navigation that starts ahead of Return and rolls back instantly if you edit.
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <strong>Window Lock &amp; Safety Guard (<code>lock.cjs</code>)</strong><br />
      Anchors every run to the target window with pointer &amp; stroke containment, shortcut chord review, same-PID child-dialog tolerance (alerts, pickers, modals), and mandatory human approval before payments, deletions, external sends, or destructive shell commands.
    </td>
    <td width="50%" valign="top">
      <strong>Native macOS Control + Chrome Bridge</strong><br />
      Native Cocoa CoreDrag HTML5 drag-and-drop (<code>.cgSessionEventTap</code>), Apple Vision OCR, multi-resolution <code>zoom</code>/<code>roi</code> grounding up to 6K XDR, direct Chrome Apple Events tab &amp; DOM control, instant clipboard paste, and review-gated local <code>shell</code>.
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <strong>One-Button Voice (Gemini Live + Dictation)</strong><br />
      A single voice button automatically opens a real-time <strong>Gemini Live</strong> conversation when a Google AI Studio key is saved&mdash;pausing and steering running tasks mid-sentence&mdash;or falls back to on-device dictation with live waveform and silence auto-send.
    </td>
    <td width="50%" valign="top">
      <strong>Steerable Action HUD &amp; Floating Captions</strong><br />
      Click the top-center Action HUD (or press <kbd>⌥</kbd><kbd>⇧</kbd><kbd>Space</kbd>) to steer a task without losing context, follow progress in the floating Liquid Glass <code>CaptionOverlay</code>, or hit <kbd>Esc</kbd> twice within 0.75 s for an instant kill switch.
    </td>
  </tr>
</table>

---

## Verified Benchmarks

> [!TIP]
> **100% general code.** Every result below was executed live in Google Chrome on macOS with zero hardcoded URLs, selectors, colors, coordinates, or site-specific game scripts in `zip/`.

### Real-Time Reflex, Grounding & Web Autonomy Scorecard

| Category | Benchmark / Target | Verified Result | Latency / Throughput |
| --- | --- | --- | --- |
| **Reflex** | **Piano Tiles** (`donttap.com`) | **685 tiles**, 0 misses, +126 s banked | **18.7 tiles/s** sustained (36.6 s) |
| **Reflex** | **Human Benchmark Reaction** | **41 ms** 5-round blind average (1-line prompt) | 100 FPS pixel-flip (`when: "changes"`) |
| **Reflex** | **Neon Lane Rhythm** (`funsoft.app/rhythm/`) | **+10 ms** mean offset, **0 Early / 0 Late** | **110 FPS** (`when: "arrives"`) |
| **Reflex / 3D** | **Crossy Road** (`cross-road-eight.vercel.app`) | **143 net rows** (best single life **44**, ended alive at 32) | **899 ms** blind 3D calibration &middot; 110 FPS |
| **Speed Vision** | **GeoGuessr** (`openguessr.com`) | **5/5 rounds**, 0 click misses (144 km Norway, 168 km France) | **1.58&ndash;3.08 s/turn** single-turn lock |
| **Speculative** | **Krillion** (`krillion.io`) | **7/7 rounds**, **595 / 700** (5,950 m, 7 Deep Cuts) | Speculative Turn-0 &middot; 75.8 s total |
| **Grounding** | **ScreenSpot-Pro** (16 multi-res samples) | **81.8%** clicked precision, **87.5%** text (**9/16** overall) | **15.64 px** mean error (&minus;96.2%) up to 6K XDR |
| **Pure Pixels** | **Where's Waldo** (2048&times;1251 raw PNG) | Exact hit `(344, 480)` inside 37&times;49 px ground-truth box | Zero DOM hints (`vision` ROI crop) |
| **Pure Pixels** | **9&times;7 Visual Maze** (raw PNG) | Continuous START &rarr; GOAL polyline, **0 wall hits** | Pure visual trace |
| **Creative** | **neal.fun &mdash; Perfect Circle** | **99.6% ("Divine circle")** on the very first stroke | 14.4 s |
| **Creative** | **neal.fun &mdash; Password Game** | **Rules 1&ndash;15 all green** (live Wordle, Moon Phase, Street View) | Rules 1&ndash;9 cleared in 181 ms |
| **Creative** | **neal.fun &mdash; Infinite Craft** | **12 new elements** crafted across 32 drags | 37.9 s |
| **Reasoning** | **What Beats Rock** | **19 consecutive wins**, 0 losses | ~650&ndash;900 ms/turn |
| **Web QA** | **The Internet** (`the-internet.herokuapp.com`) | **19/20 pass** &mdash; 1st-try HTML5 Drag &amp; Drop `A ↔ B`, JS dialogs, Shadow DOM | 2.6 s native CoreDrag DnD |
| **Web QA** | **UI Testing Playground** | **8/8 pass** &mdash; Progress Bar stopped at exact 75% (`Result: 0`) | Dynamic ID, AJAX, Hidden Layers, Tables |
| **E-Commerce** | **Swag Labs** (`saucedemo.com`) | Full E2E checkout ($57.98) + Chrome modal recovery | 8 s post-modal |
| **E-Commerce** | **Sauce Demo Shopify** | Multi-variant cart (£155.00 verified), **stopped before payment** | Safety gate enforced |

### OSWorld 2.1 (Strict GUI-Only Linux Harness)

We also ported Zip's architecture (`zip/osworld/`, currently **`v15.1`**) to Ubuntu Docker KVM for [`xlang-ai/OSWorld-V2@osworld-v2.1`](https://github.com/xlang-ai/OSWorld-V2/tree/osworld-v2.1) under **100% strict GUI-only rules** (`observation_type="screenshot"`, `action_space="pyautogui"`, `require_a11y_tree=False` &mdash; zero bash tool, zero accessibility tree) running **DeepSeek-V4.1-Flash-1214** via Fireworks (`deepseek-v4p1-flash-1214-ultrafast`).

- **Pure-Local Offline Coverage (`40 / 41` tasks, `91` verified runs):** **`70.4%`** best-per-task mean partial score (**`19 / 40`** &ge; `0.99`, **`25 / 40`** &ge; `0.75`); **`87.2%`** mean across `v10&ndash;v10.1` adaptive-wait runs (`n = 9`, `953 s` median wall). *(The remaining 37 tasks in `test_v2_offline_no_internet.json` require hosted stateful websites via `WEBSITE_HOST_SUFFIX`, plus 2 user-simulator and 2 host-FreeCAD tasks; `089` hit an OSWorld CDP port error.)*
- **Verified Wall-Time Speedups (`2.2&times;&ndash;5.4&times;` faster):** Cut median step time from **`7.60 s/step`** (`v6&ndash;v8.2`) down to **`4.31&ndash;5.07 s/step`** (`1.6&ndash;2.1 s` Fireworks API, `~1.3 s` median VM step, `80&ndash;87%` prompt KV cache hit rate) via pure-X11 adaptive pixel-settle waits, instant clipboard heredoc paste, HTTP Keep-Alive, and Smart Dual-Process effort routing.

#### Matched-Task Wall-Time Speedups (Strict GUI-Only)

| OSWorld 2.1 Task | Early Zip Baseline | Optimized Zip (`v10&ndash;v14`) | Verified Score | Wall-Time Speedup |
| --- | --- | --- | --- | --- |
| **`001`** | `v6`: `449 steps`, `2,804 s` (`46.7 min`) | `v12`: `145 steps`, **`520 s`** (`8.7 min`) &middot; `v14`: `899 s` | `1.00 &rarr; 1.00` | **`5.39&times;` faster** |
| **`066`** | `v9`: `199 steps`, `1,237 s` (`20.6 min`) | `v12`: `112 steps`, **`483 s`** (`8.0 min`) | `1.00 &rarr; 1.00` | **`2.56&times;` faster** |
| **`085`** | `v9.2`: `446 steps`, `3,631 s` (`60.5 min`) | `v14`: `206 steps`, **`1,469 s`** (`24.5 min`) | `0.992 &rarr; 0.985` | **`2.47&times;` faster** (`3.7&times;` fewer tokens) |
| **`090`** | `v8.2`: `433 steps`, `3,087 s` (`51.5 min`) | `v12`: `299 steps`, **`1,280 s`** (`21.3 min`) | `0.398 &rarr; 0.460` | **`2.41&times;` faster** (`+6.2` pts) |
| **`061`** | `v9`: `142 steps`, `1,388 s` (`23.1 min`) | `v10`: `106 steps`, **`616 s`** (`10.3 min`) &middot; `v13`: `742 s` | `1.00 &rarr; 1.00` | **`2.25&times;` faster** |
| **`054`** | `v9.2`: `353 steps`, `2,853 s` (`47.6 min`) | `v14`: `305 steps`, **`1,625 s`** (`27.1 min`) | `1.00 &rarr; 1.00` | **`1.76&times;` faster** (`4.0&times;` fewer tokens) |
| **`040`** | `v7`: `161 steps`, `1,276 s` (`21.3 min`) | `v12`: `184 steps`, **`773 s`** (`12.9 min`) | `1.00 &rarr; 1.00` | **`1.65&times;` faster** |

<details>
<summary><strong>Harness ablation findings &amp; <code>Zip v15.1</code> upgrades (3,363+ live API calls)</strong></summary>

- **Latency vs. Reasoning on Fireworks Ultrafast:** Across 3,363 live calls, median API latency was `1.65 s` at `effort="none"` vs. `2.13 s` at `effort="low"` and `1.98 s` at `effort="medium"` (vision encoding + TTFT dominates). Smart Dual-Process routing (`--base_reasoning_effort smart`) keeps mechanical navigation/waits/small incremental UI clicks on `none` while preserving `low` on script outputs and meaningful GUI transitions.
- **What hurt in ablations (disabled by default):** Downscaling full frames to `1440p` triggered manual `/1.432` pixel-division hallucinations on tight dialogs (`049`, `059`); delta-region cropping lost global desktop context; wait-time speculative branching scored `0 / 77` hits once adaptive pixel-settle eliminated short waits.
- **Shipped in `Zip v15.1` (`zip/osworld/`):** Native `1920&times;1080` (`q=76`) grounding, `prune_trigger_images=5` (~30% lower vision tokens), `440`-message anti-amnesia compaction, verbatim original-instruction Pre-DONE output-contract verification, guarded visual chaining (`wait_settled`/`wait_text`/`click_text`), and `QuotaExhaustedError` fail-fast queue protection. See [`zip/osworld/README.md`](zip/osworld/README.md) for full details and setup.

</details>

### Multi-Resolution Grounding Proof (ScreenSpot-Pro)

Zip's coarse-to-fine ROI grounding hits pixel-accurate controls across 12 resolutions ranging from 1080p to **6016&times;3384 (6K XDR)** and **32:9 ultrawide** (`15.64 px` mean edge error, down from `411.8 px` baseline):

<p align="center">
  <img src="zip/docs/screenspot-pro.jpg" width="880" alt="ScreenSpot-Pro multi-resolution grounding contact sheet showing cyan hit crosshairs inside green ground-truth boxes up to 6K XDR" />
</p>

---

## Architecture

Zip separates **credentials and UI** (native SwiftUI host) from **agent planning and safety guards** (bundled Node.js runtime over private anonymous pipes). Provider API keys never leave Swift or macOS Keychain.

```mermaid
flowchart LR
    subgraph Host["Native SwiftUI Host (macOS 26+)"]
        UI["MenuBar · QuickPrompt · ActionHUD · Captions"]
        Voice["Talk.swift (Gemini Live) & Voice.swift (Dictation)"]
        Spec["Speculative.swift (Pre-Submit + Rollback)"]
        Auth["Provider.swift (Fireworks SSE + macOS Keychain)"]
    end

    subgraph Engine["Bundled Node 24 Engine (Zero Credentials)"]
        Bridge["engine.cjs (IPC Router & Review Gate)"]
        Agent["agent.cjs + prompt.cjs (Dual-Brain Loop & Memory)"]
        Lock["lock.cjs (Window Anchor, Containment & Chord Review)"]
        Core["Opensky app/ (Commands, Input Guard & Risk Classifier)"]
    end

    subgraph Native["Native macOS Actuators"]
        Watch["Watcher.swift (110 Hz SCStream Live & 3D Navigate)"]
        Sight["Sight.swift (ScreenCaptureKit, Vision OCR, CoreDrag)"]
        Chrome["Browser.swift (Chrome Apple Events & CSP-free JS)"]
        Win["Engine.swift (Window Focus, Move & List)"]
    end

    UI --> Auth
    UI --> Spec
    Voice --> UI
    Host <-->|"Private Anonymous Pipes"| Bridge
    Bridge <--> Agent
    Agent <--> Lock
    Bridge <--> Core
    Bridge <--> Watch
    Bridge <--> Sight
    Bridge <--> Chrome
    Bridge <--> Win
```

<details>
<summary><strong>Explore key source modules in <code>zip/</code></strong></summary>

| File | Responsibility |
| --- | --- |
| [`zip/agent.cjs`](zip/agent.cjs) & [`zip/prompt.cjs`](zip/prompt.cjs) | Autonomous Dual-Brain loop, rolling visual memory, Chrome/desktop/shell tools, click-stagnation OCR escalation, `liveRule` compiler, and streaming captions |
| [`zip/lock.cjs`](zip/lock.cjs) | Window anchor & frame tracking, pointer/stroke containment, shortcut chord denylist & game-mode guards, and same-PID child-dialog tolerance |
| [`zip/engine.cjs`](zip/engine.cjs) | Anonymous-pipe IPC bridge between Swift and Node, routing `auto`, `smart`, and `strict` modes plus speculative Chrome IPC |
| [`zip/motion.cjs`](zip/motion.cjs), [`zip/search.cjs`](zip/search.cjs), [`zip/diagram.cjs`](zip/diagram.cjs) | Stroke geometry compilation, fast local search helpers, and diagram rendering |
| [`zip/Sources/Watcher.swift`](zip/Sources/Watcher.swift) | 110 Hz `ScreenCaptureKit` continuous vision runtime (`arrives`, `converges`, `appears`, `color`, `changes`, and pixel-only 3D `navigate`) |
| [`zip/Sources/Sight.swift`](zip/Sources/Sight.swift) | Fast cached display/window/ROI capture, Apple Vision OCR, native Cocoa CoreDrag HTML5 drag-and-drop, pointer takeover detection, and floating `CaptionOverlay` |
| [`zip/Sources/Browser.swift`](zip/Sources/Browser.swift) & [`zip/Sources/Reader.swift`](zip/Sources/Reader.swift) | Direct Google Chrome tab listing, switching, navigation, active-tab JS execution, and page reading via Apple Events |
| [`zip/Sources/MenuBar.swift`](zip/Sources/MenuBar.swift), [`Compact.swift`](zip/Sources/Compact.swift), [`Screen.swift`](zip/Sources/Screen.swift) | Liquid Glass menu bar capsule (`330 × 48`), Action HUD (`268 × 36`), expanded workspace, and window picker |
| [`zip/Sources/Talk.swift`](zip/Sources/Talk.swift), [`Gemini.swift`](zip/Sources/Gemini.swift), [`Voice.swift`](zip/Sources/Voice.swift) | One-button voice coordinator: Gemini Live WebSocket audio/tool streaming with live task steering, plus on-device dictation |
| [`zip/Sources/Speculative.swift`](zip/Sources/Speculative.swift) | Confident pre-submit intent planner with instant reversible rollback |
| [`zip/Sources/Provider.swift`](zip/Sources/Provider.swift), [`Session.swift`](zip/Sources/Session.swift), [`Automation.swift`](zip/Sources/Automation.swift), [`Engine.swift`](zip/Sources/Engine.swift) | Fireworks streaming client, Keychain vaults, adaptive thinking, window management (`list`/`focus`/`move`), and session lifecycle |

| [`zip/osworld/`](zip/osworld/README.md) | Strict GUI-only Ubuntu/Linux OSWorld 2.1 harness (`v15.1`): `vision.py`, `actions.py`, `agent.py`, `prompt.py`, `compaction.py`, `run_multienv_zip.py`, and 27 offline unit tests |

</details>

---

## Quick Start

### Prerequisites

- **macOS 26+** on **Apple Silicon** (arm64)
- **Xcode Command Line Tools** (Swift 6.x + matching macOS 26 SDK)
- **Node.js `v24.24.0` arm64** first on `PATH` (embedded into `Zip.app/Contents/Helpers/ZipEngine`)

### Build & Launch

```sh
git clone https://github.com/testX4201/zip.git
cd zip
node scripts/check-lockfile.js
npm ci --ignore-scripts
bash zip/build.sh
open zip/Zip.app
```

> [!NOTE]
> `zip/build.sh` signs `Zip.app` with a local `Zip Local Signing` certificate (if present) or ad-hoc signing so macOS preserves Screen Recording and Accessibility permissions across rebuilds.

### Connect Models

Press <kbd>⌘</kbd><kbd>,</kbd> (or click **Connect Fireworks**) to configure providers:

- **Fireworks AI (default):** Supports **DeepSeek V4.1 Ultra-fast** (default), DeepSeek V4.1 Ultra-fast 1017, DeepSeek V4.1 Flash / 1214, **Kimi K3.1 Pro Ultra-fast**, **Qwen4 Max**, and **GLM 5.3 Flash**.
- **Gemini Live (optional voice):** Paste a Google AI Studio key under **Settings &rarr; Gemini Live API key** to enable live two-way voice conversation and mid-task spoken steering on the voice button.
- Keys are stored optionally in **macOS Keychain** (`dev.zip.mac.fireworks` / `dev.zip.mac.gemini`). Any API key accidentally pasted into the prompt bar is intercepted locally and moved to Settings without being sent.

### Verification Suite

```sh
# 1. Zip Node unit tests (119 tests: 66 engine + 42 liveRule + 11 lock-hardening)
node --test zip/Tests/engine.test.cjs zip/Tests/live-rule.test.cjs zip/Tests/lock-hardening.test.cjs

# 2. Native Swift UI, geometry, HUD & safety checks (14 checks; run on a quiet desktop)
bash zip/test.sh --own-window

# 3. Swift typecheck & code signature verification
bash zip/swift.sh -typecheck zip/Sources/*.swift
codesign --verify --deep --strict zip/Zip.app

# 4. OSWorld 2.1 strict GUI-only harness offline unit tests (27 tests, no VM required)
python3 -m unittest discover -s zip/osworld -p "test_*.py" -v

# 5. Upstream Opensky formatting & test suite
npm run check
```

---

## Keyboard Shortcuts

| Shortcut | Action |
| --- | --- |
| <kbd>⌥</kbd><kbd>⇧</kbd><kbd>Space</kbd> | Show or hide Zip; interrupt active work and open steering |
| <kbd>Esc</kbd> | Cancel review &rarr; close settings &rarr; stop active task &rarr; collapse &rarr; hide |
| <kbd>Esc</kbd> &times; 2 | Global emergency stop within 0.75 s (`Stopped (Esc × 2)`) |
| <kbd>↑</kbd> / <kbd>↓</kbd> | Cycle up to 30 recent prompts in memory |
| <kbd>⌘</kbd><kbd>N</kbd> | Clear the current conversation and attachment |
| <kbd>⌘</kbd><kbd>⇧</kbd><kbd>O</kbd> | Choose a target window |
| <kbd>⌘</kbd><kbd>O</kbd> | Attach an image |
| <kbd>⌘</kbd><kbd>V</kbd> | Paste text, or attach a clipboard image automatically |
| <kbd>⌘</kbd><kbd>,</kbd> | Open connection &amp; API key settings |
| <kbd>⌘</kbd><kbd>W</kbd> | Hide Zip and return focus to the previous app |
| <kbd>⌘</kbd><kbd>Q</kbd> | Quit Zip |

---

## Safety, Window Lock & Privacy

- **Strict Credential Isolation:** Fireworks and Gemini keys live exclusively in native Swift memory and macOS Keychain. The bundled Node helper communicates over anonymous pipes and never sees API keys.
- **Window Lock (`lock.cjs`):** Once anchored to a window, Zip blocks stray pointer/stroke actions outside the target frame, blocks OS/window-escaping chords (`⌘Tab`, `⌘Q`, `⌘W`, `⌃Arrows`, `⌘Space`, etc.), and pauses immediately if the locked window loses focus&mdash;while allowing legitimate same-PID child dialogs (alerts, file pickers, modals).
- **Mandatory Human Review:** Even in Autonomous mode, payments, deletions, external message sends, and destructive shell commands (`rm -rf`, `sudo`, `diskutil erase`, pipe-to-shell) remain review-gated. Zip also refuses to solve or bypass CAPTCHAs.
- **macOS Permissions Used:**
  - **Screen Recording (`ScreenCaptureKit`):** Display/window/ROI capture and 110 Hz live tracking.
  - **Accessibility (`AXIsProcessTrusted`):** Synthetic input, native CoreDrag, pointer takeover detection, and focus guards.
  - **Apple Events (`Google Chrome`):** Tab management and active-tab JS (*Chrome &rarr; View &rarr; Developer &rarr; Allow JavaScript from Apple Events*).
  - **Microphone &amp; Speech Recognition:** Activated only when voice/dictation is explicitly started.

For full implementation details, see [`zip/README.md`](zip/README.md) and [`SECURITY.md`](SECURITY.md).

---

## Upstream Opensky & License

Zip is built on top of **[Opensky](https://github.com/saadkamal/opensky)** (v0.9.7), an open-source cross-platform AI desktop agent by Saad Kamal and contributors. The upstream Electron app (`app/`) and cross-platform docs (`docs/`) remain intact in this repository.

Licensed under the **[MIT License](LICENSE)**. Copyright 2026 Saad Kamal, Opensky contributors, and Zip contributors.
