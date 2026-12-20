# Zip for Mac 0.4.0

Zip runs a native SwiftUI interface with Liquid Glass on Apple silicon and macOS 26 or later. It uses the automation engine from [Opensky 0.9.7, commit 0d42ee6](https://github.com/saadkamal/opensky/tree/0d42ee6d0b41cad54bbfb1a7a4355b182ec35b6d). The Mac app includes its runtime. The build is signed locally for development and has no Developer ID notarization or automatic updater.

## Try Zip

Zip is a menu bar app (`LSUIElement`), so it does not keep a Dock icon or a permanent window. Click the wing in the menu bar, or press ⌥⇧Space when the shortcut is available, to open a compact 390 pt panel below the icon. The panel stays anchored at its top edge and grows downward for replies, attachments, settings and action reviews.

- **Run a local command.** Under **+**, choose **Try a command** and press Return. Zip shows a temporary label. Try “open calculator” and review the launch. Cancel leaves Calculator alone.
- **Connect Fireworks.** Click **Connect Fireworks** or press ⌘,. Paste your key into the masked field. DeepSeek V4.1 Flash is the default. The connection check uses a short text prompt and a fictional invoice image. Leave **Remember in macOS Keychain** unchecked to keep the key in memory for this session. If you choose to save it, use **Use saved key** on future launches.
- **Ask as you type.** Under **+**, choose **Try sample invoices**. Without a connection this enters Point mode; the compact toolbar shows the active mode as a small pill, and its × returns to Ask. Once connected, the reply starts automatically. Return keeps a matching preview for follow-ups. Try “Point to 14 Jan” or “Draft a reminder for the earliest unpaid invoice.” You can edit the draft before copying it or opening it in Mail.
- **Work in a window.** Choose **+ → Choose window** and select a non-sensitive window. Keep it visible. Try “scroll down” and then “a little more” within 15 seconds. Try a visual task such as “Click the search field and type blue sky” in a blank test document with a search box. Starting a request with `do:` explicitly routes it to the desktop model. Press Return when your instruction is ready.
- **Review each action.** Zip shows the proposed input and, where available, the window and click position. Check it before choosing **Allow once**. **Cancel** stops that task. Zip checks the chosen window and focus again before input. If the layout changes, refresh the snapshot or reselect the window. A key combination or a button can have effects outside the window, so check its meaning in the current app.
- **Use your voice.** Tap the microphone. Partial transcripts feed the same prompt. Dictation ends when stopped, on a final recognition result, or after 45 seconds. When dictation finishes, a recognized desktop command can advance to review. Live previews alone never execute a desktop action.

The panel normally hides when you switch to another app. Turn on **Keep open** in the compact panel’s **More** menu to pin it; the toolbar then shows an unpin button. Choose the workspace button or **Open workspace** to expand the same surface to 756 × 536 for a larger conversation and attachment view. Escape collapses the workspace; hiding an unpinned panel also collapses it, so it reopens as the compact prompt.

Right-clicking the wing opens the menu bar menu. Depending on the current state it offers **Stop**, **Ask Zip**, **Open workspace**, **New conversation**, **Fireworks settings…** or **Connect Fireworks…**, and **Quit Zip**. Left-clicking toggles the panel; if a task or dictation is active, the shortcut interrupts it and brings Zip forward.

| Shortcut | Action |
| --- | --- |
| ⌥⇧Space | Show or hide Zip; interrupt active work and show Zip |
| Escape | Cancel review → close settings → stop an active reply or task → collapse the workspace → hide the panel |
| ⌘N | Clear the conversation and attachment |
| ⌘⇧O | Select a window |
| ⌘O | Attach an image |
| ⌘, | Open connection settings |
| ⌘W | Hide Zip and return focus to the previous app |
| ⌘Q | Quit Zip |

## Data and permissions

Live responses start by default after connection. Partial prompts and transcripts can incur several billable requests before Return. Fireworks can receive the attached image, recent conversation, recognized labels, and, during a desktop task, updated snapshots of the selected window, control hints and tool results. Avoid sensitive prompts, windows and attachments. Use the model menu to disconnect or remove a saved key.

The microphone is active only during dictation. Speech recognition is on-device and depends on language support and permission. Audio stays on the Mac. Zip uses ScreenCaptureKit for a single selected window, Apple Vision to recognize labels, and Accessibility for desktop input. Use System Settings → Privacy & Security → Accessibility if macOS prompts you. A file or the sample invoices can be used for questions and pointing only.

Zip sends requests to the fixed Fireworks chat completions endpoint from a native, ephemeral URL session. The app passes messages, screenshots and tool results over private pipes to the bundled helper. It does not pass the Fireworks authorization header to the helper. The app has no local HTTP server or saved chat history. Its saved-key option uses macOS Keychain.

## Which parts come from Opensky

The fork keeps the upstream `app/` tree intact. The Mac target lives under `zip/`.

| Source | Role |
| --- | --- |
| `app/commands.js`, `app/shortcuts.js` | Interpret local commands and validate desktop steps |
| `app/chat-completions.js`, `app/zoom.js` | Run the model and tool loop, validate the next step and refresh the view |
| `app/headless/runner.js`, `target.js`, `open.js` | Execute steps, check targets and use fixed application launchers |
| `app/native.js`, `app/input-guard.js`, `app/controls/` | Provide Mac input, takeover detection, focus checks, control matching and review wording |
| `zip/engine.cjs` | Connect those modules to the Swift host with one action per review |
| `zip/Sources/MenuBar.swift`, `zip/Sources/Compact.swift` | Present the menu bar wing, anchored compact panel, workspace expansion, menus and shortcuts |
| `zip/Sources/` | Stream Fireworks previews, capture one window, request approval, automate the desktop and authenticate model calls |

The task loop can use up to 20 model turns and checks the next window image after an action. It accepts one step per response. Local launch commands use Opensky’s supported app and folder list. Visual tasks stay with the chosen window. Recording, copying a screen region and the full Electron workflow interface are outside the native target. This build does not provide continuous desktop video or unattended multi-app execution. The upstream Electron target is still available separately.

## Building from source

For the Git bundle, start with the following commands. For the source archive, extract it and start in the extracted project root.

```sh
git clone --branch zip/mac Zip-Opensky.bundle Zip
cd Zip
git remote add upstream https://github.com/saadkamal/opensky.git
```

Use Apple Command Line Tools with a matching macOS SDK. This build used Swift 6.3.3 and the macOS 26.5 SDK. Put the official [Node.js v24.24.0 macOS arm64 distribution](https://nodejs.org/dist/v24.24.0/node-v24.24.0-darwin-arm64.tar.gz) first on PATH, keeping its LICENSE alongside its bin directory. The archive used here had SHA-256 `a729e07b7a04780eaf657544ab0a6d6c25a64a06f835cbc4caf50d9fe4126e14`.

```sh
node scripts/check-lockfile.js
npm ci --ignore-scripts
bash zip/build.sh
open zip/Zip.app
```

To run the checks without credentials, use the following commands. The native checks display a short-lived label. The input tests use a simulated driver.

```sh
npm run check
node --test zip/Tests/engine.test.cjs
bash zip/test.sh --render
codesign --verify --deep --strict zip/Zip.app
```

For the optional live integration test, quit Zip and launch it with `open zip/Zip.app --args --check-fireworks`. Choose **Test & connect** in the masked connection sheet. This uses Fireworks credits. The check uses a generated invoice list and an isolated in-memory driver. Only a correct click reveals the new image with a random reference code. The app verifies the model’s answer and reports timings and test status to standard output. It then keeps the connection for ordinary use.

## Verification on this Mac

The v0.3.0 live Fireworks measurements on the same engine and provider were: DeepSeek V4.1 Flash returned first text content after 818 ms and first image-answer content after 1,020 ms. The subsequent live two-turn invoice task took 3,007 ms including the simulated click and verification of the hidden code. These are individual observations from that earlier build, not new v0.4.0 measurements. They do not establish typical latency or a speed advantage over Skydive.

For v0.4.0, the synthetic menu bar checks cover status-item placement, the compact panel’s anchor and growth, rapid hide-and-reopen focus restoration, connection settings, refusal review, attachments, workspace expansion and collapse, a simulated live reply, session restoration and hiding. Broader native checks cover OCR, streaming, stale responses, cancellation, draft handoff, a real label overlay, declining a launch, and the bundled engine with simulated Fireworks responses. The separate upstream Electron smoke test timed out on this Mac. Zip runs the native host independently of Electron. Microphone capture, saved-key restoration, the system picker and approved clicks or typing into personal applications were not exercised end to end.

Opensky is MIT licensed by Saad Kamal and contributors. Its license remains at the repository root and ships with the Node.js, Koffi and ws notices in the app’s Resources/Engine/licenses directory. Zip’s wing and Blender artwork were created for this project.
