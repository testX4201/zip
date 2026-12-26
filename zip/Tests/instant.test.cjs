const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  parseInstantCommand,
  parseHybridCommand,
  executeHybridCommand,
  findInstalledMacApp,
  isKnownBrowserApp,
  parseInstantUrl,
  safeCalculate,
  INSTANT_SITE_SHORTHANDS,
  stripCodeFences,
  resolveSafeUserPath,
  containsApiKeyOrSecret,
} = require("../instant.cjs");

const mockResolveApp = (name) =>
  ({
    slack: "Slack",
    spotify: "Spotify",
    notes: "Notes",
    safari: "Safari",
    obsidian: "Obsidian",
    chrome: "Google Chrome",
    "google chrome": "Google Chrome",
    finder: "Finder",
  })[String(name || "").toLowerCase()] || null;

test("Tier A backwards compatibility: browser shortcuts, scrolling, find, cursor, window ops, apps & URLs", () => {
  assert.equal(isKnownBrowserApp("Google Chrome"), true);
  assert.equal(isKnownBrowserApp("Safari"), true);
  assert.equal(isKnownBrowserApp("Arc"), true);
  assert.equal(isKnownBrowserApp("Xcode"), false);
  assert.equal(isKnownBrowserApp(""), false);

  assert.equal(
    parseInstantCommand("open a new tab", { frontApp: "Google Chrome" })?.steps?.[0]?.text,
    "cmd+t",
  );
  assert.equal(
    parseInstantCommand("reload page", { frontApp: "Xcode" }),
    null,
    "Browser-only shortcut must not fire in non-browser",
  );
  assert.equal(
    parseInstantCommand("scroll down a page", { windowHeight: 1000 })?.steps?.[0]?.dy,
    850,
  );
  assert.equal(
    parseInstantCommand("a little more", {
      lastScroll: { at: 1000, dx: 0, dy: 800 },
      now: 5000,
    })?.steps?.[0]?.dy,
    400,
  );
  const findPage = parseInstantCommand("find latex on this page", {
    frontApp: "Google Chrome",
  });
  assert.equal(findPage?.steps?.length, 3);
  assert.equal(findPage?.steps?.[1]?.text, "latex");

  assert.deepEqual(parseInstantCommand("minimize this window")?.windowOp, {
    do: "minimize",
  });
  assert.deepEqual(
    parseInstantCommand("minimize Spotify", { resolveApp: mockResolveApp })?.windowOp,
    { do: "minimize", app: "Spotify" },
  );
  assert.deepEqual(parseInstantCommand("maximize")?.windowOp, {
    do: "move",
    place: "full",
  });
  assert.deepEqual(parseInstantCommand("snap left")?.windowOp, {
    do: "move",
    place: "left",
  });
  assert.deepEqual(
    parseInstantCommand("tile Safari right", { resolveApp: mockResolveApp })?.windowOp,
    { do: "move", app: "Safari", place: "right" },
  );
  assert.deepEqual(
    parseInstantCommand("switch to Slack", { resolveApp: mockResolveApp })?.windowOp,
    { do: "focus", app: "Slack" },
  );
  assert.equal(parseInstantCommand("open example.com/docs")?.url, "https://example.com/docs");
  assert.equal(
    parseInstantCommand("open Slack", { resolveApp: mockResolveApp })?.macApp,
    "Slack",
  );
  assert.deepEqual(parseInstantCommand("move cursor to top right")?.steps, [
    { action: "move", x: 990, y: 10 },
  ]);
});

test("Tier A expanded window, quadrant, display, space, hide & show desktop commands", () => {
  assert.deepEqual(parseInstantCommand("snap window top")?.windowOp, {
    do: "move",
    place: "top",
  });
  assert.deepEqual(parseInstantCommand("snap bottom")?.windowOp, {
    do: "move",
    place: "bottom",
  });
  assert.deepEqual(parseInstantCommand("tile top left")?.windowOp, {
    do: "move",
    place: "top_left",
  });
  assert.deepEqual(
    parseInstantCommand("tile Safari top right", { resolveApp: mockResolveApp })?.windowOp,
    { do: "move", app: "Safari", place: "top_right" },
  );
  assert.deepEqual(
    parseInstantCommand("snap Safari to top right", { resolveApp: mockResolveApp })?.windowOp,
    { do: "move", app: "Safari", place: "top_right" },
  );
  assert.deepEqual(parseInstantCommand("move window to bottom left")?.windowOp, {
    do: "move",
    place: "bottom_left",
  });
  assert.deepEqual(
    parseInstantCommand("tile Slack bottom-right", { resolveApp: mockResolveApp })?.windowOp,
    { do: "move", app: "Slack", place: "bottom_right" },
  );
  assert.deepEqual(parseInstantCommand("center window")?.windowOp, {
    do: "move",
    place: "center",
  });

  // Display moves
  assert.deepEqual(parseInstantCommand("move window to next display")?.windowOp, {
    do: "move",
    display: "next",
  });
  assert.deepEqual(parseInstantCommand("move this window to other monitor")?.windowOp, {
    do: "move",
    display: "other",
  });
  assert.deepEqual(parseInstantCommand("move window to main screen")?.windowOp, {
    do: "move",
    display: "main",
  });
  assert.deepEqual(parseInstantCommand("move window to display 2")?.windowOp, {
    do: "move",
    display: 2,
  });
  assert.deepEqual(
    parseInstantCommand("move Chrome to display 1", { resolveApp: mockResolveApp })?.windowOp,
    { do: "move", app: "Google Chrome", display: 1 },
  );

  // Space switching
  assert.deepEqual(parseInstantCommand("switch space left")?.windowOp, {
    do: "space",
    direction: "left",
  });
  assert.deepEqual(parseInstantCommand("next desktop")?.windowOp, {
    do: "space",
    direction: "right",
  });
  assert.deepEqual(parseInstantCommand("previous desktop")?.windowOp, {
    do: "space",
    direction: "left",
  });

  // Hide app & show desktop
  assert.deepEqual(parseInstantCommand("hide window")?.systemOp, {
    do: "hide_app",
  });
  assert.deepEqual(
    parseInstantCommand("hide Slack", { resolveApp: mockResolveApp })?.systemOp,
    { do: "hide_app", app: "Slack" },
  );
  assert.deepEqual(parseInstantCommand("show desktop")?.systemOp, {
    do: "show_desktop",
  });
});

test("Tier A everyday site shorthands (30+), local folders, and web search shortcuts", () => {
  assert.ok(
    Object.keys(INSTANT_SITE_SHORTHANDS).length >= 40,
    "Should expose 40+ everyday site shorthands",
  );

  const noApps = () => null;
  const home = "/Users/tester";

  // Site shorthands
  assert.equal(parseInstantCommand("open gmail", { resolveApp: noApps })?.url, "https://mail.google.com");
  assert.equal(parseInstantCommand("open google drive", { resolveApp: noApps })?.url, "https://drive.google.com");
  assert.equal(parseInstantCommand("open docs", { resolveApp: noApps })?.url, "https://docs.google.com");
  assert.equal(parseInstantCommand("open sheets", { resolveApp: noApps })?.url, "https://sheets.google.com");
  assert.equal(parseInstantCommand("open slides", { resolveApp: noApps })?.url, "https://slides.google.com");
  assert.equal(parseInstantCommand("open youtube", { resolveApp: noApps })?.url, "https://www.youtube.com");
  assert.equal(parseInstantCommand("open github", { resolveApp: noApps })?.url, "https://github.com");
  assert.equal(parseInstantCommand("open notion", { resolveApp: noApps })?.url, "https://www.notion.so");
  assert.equal(parseInstantCommand("open linear", { resolveApp: noApps })?.url, "https://linear.app");
  assert.equal(parseInstantCommand("open figma", { resolveApp: noApps })?.url, "https://www.figma.com");
  assert.equal(parseInstantCommand("open hacker news", { resolveApp: noApps })?.url, "https://news.ycombinator.com");
  assert.equal(parseInstantCommand("go to claude", { resolveApp: noApps })?.url, "https://claude.ai");
  assert.equal(parseInstantCommand("visit chatgpt", { resolveApp: noApps })?.url, "https://chatgpt.com");
  assert.equal(parseInstantCommand("go to slack", { resolveApp: mockResolveApp })?.url, "https://app.slack.com");
  assert.equal(parseInstantCommand("open slack", { resolveApp: noApps })?.url, "https://app.slack.com");
  assert.equal(parseInstantCommand("open twitter", { resolveApp: noApps })?.url, "https://x.com");
  assert.equal(parseInstantCommand("open linkedin", { resolveApp: noApps })?.url, "https://www.linkedin.com");
  assert.equal(parseInstantCommand("open netflix", { resolveApp: noApps })?.url, "https://www.netflix.com");

  // Local folders
  assert.equal(parseInstantCommand("open downloads", { homeDir: home })?.folderPath, path.join(home, "Downloads"));
  assert.equal(parseInstantCommand("open my Desktop folder", { homeDir: home })?.folderPath, path.join(home, "Desktop"));
  assert.equal(parseInstantCommand("open Documents", { homeDir: home })?.folderPath, path.join(home, "Documents"));
  assert.equal(parseInstantCommand("open Applications", { homeDir: home })?.folderPath, "/Applications");
  assert.equal(parseInstantCommand("open Home folder", { homeDir: home })?.folderPath, home);
  assert.equal(parseInstantCommand("open Pictures", { homeDir: home })?.folderPath, path.join(home, "Pictures"));
  assert.equal(parseInstantCommand("open Movies", { homeDir: home })?.folderPath, path.join(home, "Movies"));
  assert.equal(parseInstantCommand("open Music folder", { homeDir: home })?.folderPath, path.join(home, "Music"));

  // Fast web search shortcuts
  assert.equal(
    parseInstantCommand("google rust async")?.url,
    "https://www.google.com/search?q=rust%20async",
  );
  assert.equal(
    parseInstantCommand("search google for sqlite wal mode")?.url,
    "https://www.google.com/search?q=sqlite%20wal%20mode",
  );
  assert.equal(
    parseInstantCommand("search youtube for 3blue1brown linear algebra")?.url,
    "https://www.youtube.com/results?search_query=3blue1brown%20linear%20algebra",
  );
  assert.equal(
    parseInstantCommand("youtube lo-fi beats")?.url,
    "https://www.youtube.com/results?search_query=lo-fi%20beats",
  );
  assert.equal(
    parseInstantCommand("search github for llama.cpp")?.url,
    "https://github.com/search?q=llama.cpp",
  );
  assert.equal(
    parseInstantCommand("wiki Euler's identity")?.url,
    "https://en.wikipedia.org/w/index.php?search=Euler's%20identity",
  );
  assert.equal(
    parseInstantCommand("directions to Golden Gate Bridge")?.url,
    "https://www.google.com/maps/dir/?api=1&destination=Golden%20Gate%20Bridge",
  );
  assert.equal(
    parseInstantCommand("maps coffee near me")?.url,
    "https://www.google.com/maps/search/?api=1&query=coffee%20near%20me",
  );
  assert.equal(
    parseInstantCommand("amazon usb c cable")?.url,
    "https://www.amazon.com/s?k=usb%20c%20cable",
  );
  assert.equal(
    parseInstantCommand("reddit mechanical keyboards")?.url,
    "https://www.reddit.com/search/?q=mechanical%20keyboards",
  );
  assert.equal(
    parseInstantCommand("translate good morning to Spanish")?.url,
    "https://translate.google.com/?sl=auto&tl=es&text=good%20morning&op=translate",
  );
  // Deictic translate MUST stay null in Tier A so Tier B handles selection/clipboard
  assert.equal(parseInstantCommand("translate this to Spanish"), null);
  assert.equal(parseInstantCommand("translate my clipboard to French"), null);
  assert.equal(parseInstantCommand("translate to Japanese"), null);
});

test("Tier A macOS System & Media controls (systemOp)", () => {
  // Volume
  assert.deepEqual(parseInstantCommand("volume up")?.systemOp, { do: "volume", action: "up" });
  assert.deepEqual(parseInstantCommand("turn down the volume")?.systemOp, { do: "volume", action: "down" });
  assert.deepEqual(parseInstantCommand("mute")?.systemOp, { do: "volume", action: "mute" });
  assert.deepEqual(parseInstantCommand("unmute audio")?.systemOp, { do: "volume", action: "unmute" });
  assert.deepEqual(parseInstantCommand("set volume to 65%")?.systemOp, { do: "volume", action: "set", level: 65 });
  assert.deepEqual(parseInstantCommand("what's the volume?")?.systemOp, { do: "volume", action: "get" });

  // Brightness
  assert.deepEqual(parseInstantCommand("brightness up")?.systemOp, { do: "brightness", action: "up" });
  assert.deepEqual(parseInstantCommand("dim screen")?.systemOp, { do: "brightness", action: "down" });
  assert.deepEqual(parseInstantCommand("brighten")?.systemOp, { do: "brightness", action: "up" });

  // Media
  assert.deepEqual(parseInstantCommand("play pause")?.systemOp, { do: "media", action: "play_pause" });
  assert.deepEqual(parseInstantCommand("pause music")?.systemOp, { do: "media", action: "play_pause" });
  assert.deepEqual(parseInstantCommand("skip song")?.systemOp, { do: "media", action: "next" });
  assert.deepEqual(parseInstantCommand("previous track")?.systemOp, { do: "media", action: "previous" });
  // Must NOT hijack playing a named game or specific song
  assert.equal(parseInstantCommand("play wordle"), null);
  assert.equal(parseInstantCommand("play bohemian rhapsody"), null);

  // Dark mode
  assert.deepEqual(parseInstantCommand("dark mode on")?.systemOp, { do: "dark_mode", action: "on" });
  assert.deepEqual(parseInstantCommand("dark mode off")?.systemOp, { do: "dark_mode", action: "off" });
  assert.deepEqual(parseInstantCommand("toggle dark mode")?.systemOp, { do: "dark_mode", action: "toggle" });
  assert.deepEqual(parseInstantCommand("light mode")?.systemOp, { do: "dark_mode", action: "off" });

  // Screenshot
  assert.deepEqual(parseInstantCommand("take a screenshot")?.systemOp, {
    do: "screenshot",
    target: "desktop",
  });
  assert.deepEqual(parseInstantCommand("screenshot to clipboard")?.systemOp, {
    do: "screenshot",
    target: "clipboard",
  });
  assert.deepEqual(parseInstantCommand("screenshot to desktop")?.systemOp, {
    do: "screenshot",
    target: "desktop",
  });

  // Timer
  assert.deepEqual(parseInstantCommand("set a timer for 5 minutes")?.systemOp, {
    do: "timer",
    seconds: 300,
  });
  assert.deepEqual(parseInstantCommand("set timer for 90 seconds for tea")?.systemOp, {
    do: "timer",
    seconds: 90,
    label: "tea",
  });
  assert.deepEqual(parseInstantCommand("set a timer for 1 hour and 30 minutes for roast")?.systemOp, {
    do: "timer",
    seconds: 5400,
    label: "roast",
  });
  assert.deepEqual(parseInstantCommand("10 minute timer")?.systemOp, {
    do: "timer",
    seconds: 600,
  });

  // Literal note & reminder
  assert.deepEqual(parseInstantCommand("new note: call the dentist at 3pm")?.systemOp, {
    do: "create_note",
    body: "call the dentist at 3pm",
  });
  assert.deepEqual(parseInstantCommand("jot down: milk, eggs, oat milk")?.systemOp, {
    do: "create_note",
    body: "milk, eggs, oat milk",
  });
  assert.deepEqual(parseInstantCommand("new note Groceries: apples, bread")?.systemOp, {
    do: "create_note",
    title: "Groceries",
    body: "apples, bread",
  });
  assert.deepEqual(parseInstantCommand("remind me to stretch every hour")?.systemOp, {
    do: "create_reminder",
    title: "stretch every hour",
  });
  assert.deepEqual(parseInstantCommand("add reminder pick up dry cleaning")?.systemOp, {
    do: "create_reminder",
    title: "pick up dry cleaning",
  });

  // Battery & Network (with and without ?)
  assert.deepEqual(parseInstantCommand("battery level")?.systemOp, { do: "battery" });
  assert.deepEqual(parseInstantCommand("what's my battery?")?.systemOp, { do: "battery" });
  assert.deepEqual(parseInstantCommand("my ip")?.systemOp, { do: "network" });
  assert.deepEqual(parseInstantCommand("what is my local ip?")?.systemOp, { do: "network" });
});

test("Tier A expanded browser & editing shortcuts", () => {
  assert.equal(
    parseInstantCommand("switch to tab 3", { frontApp: "Google Chrome" })?.steps?.[0]?.text,
    "cmd+3",
  );
  assert.equal(
    parseInstantCommand("first tab", { frontApp: "Safari" })?.steps?.[0]?.text,
    "cmd+1",
  );
  assert.equal(parseInstantCommand("tab 4", { frontApp: "Xcode" }), null);

  assert.equal(
    parseInstantCommand("bookmark this page", { frontApp: "Safari" })?.steps?.[0]?.text,
    "cmd+d",
  );
  assert.deepEqual(
    parseInstantCommand("duplicate tab", { frontApp: "Google Chrome" })?.steps,
    [
      { action: "press", text: "cmd+l" },
      { action: "press", text: "alt+return" },
    ],
  );
  assert.equal(
    parseInstantCommand("reader mode", { frontApp: "Safari" })?.steps?.[0]?.text,
    "cmd+shift+r",
  );
  assert.equal(
    parseInstantCommand("reader mode", { frontApp: "Firefox" })?.steps?.[0]?.text,
    "cmd+alt+r",
  );

  const editCases = [
    ["cut", "cmd+x"],
    ["save file", "cmd+s"],
    ["print page", "cmd+p"],
    ["bold", "cmd+b"],
    ["italicize", "cmd+i"],
    ["underline", "cmd+u"],
    ["new window", "cmd+n"],
  ];
  for (const [cmd, expected] of editCases) {
    assert.equal(parseInstantCommand(cmd)?.steps?.[0]?.text, expected, cmd);
  }
});

test("Tier A localAnswer: time/date/day, strict safeCalculate recursive-descent math, and safe mkdirPath", () => {
  const fixedNow = Date.UTC(2026, 11, 26, 15, 30, 0); // Sat Dec 26 2026 15:30 UTC
  const t = parseInstantCommand("what time is it?", { now: fixedNow, timeZone: "UTC" });
  assert.match(t?.localAnswer || "", /3:30\s*PM/i);

  const d = parseInstantCommand("what's today's date?", { now: fixedNow, timeZone: "UTC" });
  assert.match(d?.localAnswer || "", /December 26, 2026/);

  const day = parseInstantCommand("what day of the week is it?", { now: fixedNow, timeZone: "UTC" });
  assert.match(day?.localAnswer || "", /Saturday/);

  // safeCalculate precision, precedence, percentages, functions, safety
  assert.equal(safeCalculate("18% of 245"), 44.1);
  assert.equal(safeCalculate("(12 + 8) * 3.5"), 70);
  assert.equal(safeCalculate("0.1 + 0.2"), 0.3);
  assert.equal(safeCalculate("20% off $85"), 68);
  assert.equal(safeCalculate("2 ^ 10"), 1024);
  assert.equal(safeCalculate("-5 + 3 * 4"), 7);
  assert.equal(safeCalculate("sqrt(144) + 8"), 20);
  assert.equal(safeCalculate("17 mod 5"), 2);
  assert.equal(safeCalculate("1,200 + 300"), 1500);
  assert.equal(safeCalculate("100 + 18% of 245"), 144.1);
  assert.equal(safeCalculate("10 / 0"), null);
  assert.equal(safeCalculate("9^9^9"), null);
  assert.equal(safeCalculate("process.exit(1)"), null);
  assert.equal(safeCalculate("require('fs').readFileSync('/etc/passwd')"), null);
  assert.equal(safeCalculate("constructor.constructor('return 1')()"), null);
  assert.equal(safeCalculate("(".repeat(40) + "1" + ")".repeat(40)), null);

  assert.equal(parseInstantCommand("calculate 18% of 245")?.localAnswer, "44.1");
  assert.equal(parseInstantCommand("what is (12 + 8) * 3.5?")?.localAnswer, "70");
  assert.equal(parseInstantCommand("what is 2026?"), null); // bare number without operator

  // Safe mkdirPath
  const home = "/Users/tester";
  const okDir = parseInstantCommand("create folder Project Notes on Desktop", { homeDir: home });
  assert.equal(okDir?.mkdirPath, path.resolve(home, "Desktop", "Project Notes"));

  const okDir2 = parseInstantCommand("make a new folder in Documents called Q4 Invoices", {
    homeDir: home,
  });
  assert.equal(okDir2?.mkdirPath, path.resolve(home, "Documents", "Q4 Invoices"));

  // Path traversal & disallowed directories MUST be rejected
  for (const bad of [
    "create folder ../evil on Desktop",
    "create folder a/b on Desktop",
    "create folder .hidden on Downloads",
    "create folder .. on Documents",
    "create folder test in /etc",
    "create folder test on Root",
  ]) {
    assert.equal(parseInstantCommand(bad, { homeDir: home }), null, `Must reject: ${bad}`);
  }
  assert.equal(resolveSafeUserPath("../escape", "Desktop", home), null);
  assert.equal(resolveSafeUserPath("sub/dir", "Desktop", home), null);
  assert.equal(resolveSafeUserPath(".ssh", "Desktop", home), null);
});

test("Tier A strict safety: destructive verbs, question-marked actions, forbidden apps, multi-clause workflows NEVER auto-fire", () => {
  const blocked = [
    "close Safari",
    "close tab",
    "quit Chrome",
    "exit app",
    "delete this file",
    "remove folder",
    "trash Downloads",
    "send email to bob",
    "submit form",
    "post tweet",
    "publish article",
    "pay invoice",
    "buy shoes",
    "purchase ticket",
    "clear history",
    "erase disk",
    "format drive",
    "kill process",
    "shutdown",
    "restart mac",
    "reboot",
    "lock screen",
    "lock my screen",
    "open Zip",
    "open 1Password",
    "open Keychain Access",
    "open Bitwarden",
    "open Passwords",
    "open Slack and message Alice",
    "open gmail and then check inbox",
    "minimize and quit",
    "open example.com?",
    "open it",
    "open settings",
    "open Terminal",
    "Move Chrome to display 2 and click inside",
  ];
  for (const cmd of blocked) {
    assert.equal(
      parseInstantCommand(cmd, { resolveApp: mockResolveApp }),
      null,
      `Tier A must reject: ${cmd}`,
    );
  }
  assert.equal(parseInstantUrl("javascript:alert(1)"), null);
  assert.equal(parseInstantUrl("file:///etc/passwd"), null);
  assert.equal(parseInstantUrl("https://evil..com/test"), null);
});

test("Tier B parseHybridCommand covers all 7 modes and strictly enforces safety & non-collision", () => {
  const home = "/Users/tester";

  // 1. paste_here (requires explicit in-place / paste cue)
  const p1 = parseHybridCommand("write a polite thank you note here");
  assert.equal(p1?.mode, "paste_here");
  assert.equal(p1?.prompt, "a polite thank you note");

  const p2 = parseHybridCommand("compose a concise welcome message for new hires in this box");
  assert.equal(p2?.mode, "paste_here");
  assert.equal(p2?.prompt, "a concise welcome message for new hires");

  const p3 = parseHybridCommand("draft a quick status update at cursor");
  assert.equal(p3?.mode, "paste_here");
  assert.equal(p3?.prompt, "a quick status update");

  const p4 = parseHybridCommand("generate a short bio and paste it");
  assert.equal(p4?.mode, "paste_here");
  assert.equal(p4?.prompt, "a short bio");

  // Bare ask/draft prompts without an in-place cue MUST stay null so panel live-typing / Q&A works
  assert.equal(parseHybridCommand("write a sentence"), null);
  assert.equal(parseHybridCommand("draft an invoice reminder"), null);
  assert.equal(parseHybridCommand("compose a haiku about autumn"), null);

  // 2. transform_selection & transform_clipboard
  const t1 = parseHybridCommand("rewrite my clipboard more formally");
  assert.equal(t1?.mode, "transform_clipboard");
  assert.equal(t1?.source, "clipboard");

  const t2 = parseHybridCommand("polish this selection");
  assert.equal(t2?.mode, "transform_selection");
  assert.equal(t2?.source, "selection");

  const t3 = parseHybridCommand("fix grammar");
  assert.equal(t3?.mode, "transform_selection");

  const t4 = parseHybridCommand("turn this into bullet points");
  assert.equal(t4?.mode, "transform_selection");

  const t5 = parseHybridCommand("translate to Spanish");
  assert.equal(t5?.mode, "transform_selection");

  const t6 = parseHybridCommand("translate my clipboard to Japanese");
  assert.equal(t6?.mode, "transform_clipboard");

  // 3. summarize_clipboard
  const s1 = parseHybridCommand("summarize my clipboard");
  assert.equal(s1?.mode, "summarize_clipboard");
  assert.equal(s1?.source, "clipboard");

  const s2 = parseHybridCommand("tl;dr this");
  assert.equal(s2?.mode, "summarize_clipboard");
  assert.equal(s2?.source, "selection");

  // 4. email_draft
  const e1 = parseHybridCommand("draft an email to alex@example.com about tomorrow's demo");
  assert.equal(e1?.mode, "email_draft");
  assert.equal(e1?.recipient, "alex@example.com");
  assert.equal(e1?.topic, "tomorrow's demo");
  assert.equal(e1?.preferGmail, false);

  const e2 = parseHybridCommand("write an email to alex@example.com about sending the quarterly report", {
    frontApp: "Google Chrome",
    frontUrl: "https://mail.google.com/mail/u/0/#inbox",
  });
  assert.equal(e2?.mode, "email_draft");
  assert.equal(e2?.preferGmail, true);

  // 5. create_note
  const n1 = parseHybridCommand("create a note about 3 quick pasta recipes");
  assert.equal(n1?.mode, "create_note");
  assert.equal(n1?.topic, "3 quick pasta recipes");

  // 6. create_file
  const f1 = parseHybridCommand(
    "create a markdown file sprint-notes.md on Desktop about Q4 release checklist",
    { homeDir: home },
  );
  assert.equal(f1?.mode, "create_file");
  assert.equal(f1?.filePath, path.resolve(home, "Desktop", "sprint-notes.md"));
  assert.equal(f1?.dirLabel, "Desktop");

  // 7. reply_draft
  const r1 = parseHybridCommand("draft a reply saying I can meet at 3pm tomorrow");
  assert.equal(r1?.mode, "reply_draft");
  assert.equal(r1?.intent, "I can meet at 3pm tomorrow");

  // Safety & non-collision regressions (MUST return null -> autonomous agent!)
  const mustReject = [
    "send an email to alex@example.com saying hi",
    "send a reply saying thanks",
    "draft an email to alex@example.com and send it",
    "write an email to alex and then open Slack",
    "publish a blog post about AI",
    "Create a new note in Notes",
    "Write a reminder in Notes",
    "Write a LaTeX proof on Overleaf and format the document",
    "write a python script to scrape Hacker News",
    "create a markdown file ../../.bashrc on Desktop about aliases",
    "create a shell file run.sh on Desktop about cleanup",
    "write a file ../evil.txt on Desktop about secrets",
    "rewrite engine.cjs to optimize loops",
    "Save settings and then delete account",
  ];
  for (const cmd of mustReject) {
    assert.equal(parseHybridCommand(cmd, { homeDir: home }), null, `Tier B must reject: ${cmd}`);
  }
});

test("Tier B executeHybridCommand: paste_here, transform_clipboard, transform_selection, summarize_clipboard", async () => {
  // 1. paste_here: 1 text-only inference (no tools, no images, reasoning_effort: none) + paste
  const ops1 = [];
  const res1 = await executeHybridCommand(
    parseHybridCommand("write a polite thank you note here"),
    {
      model: "fast-model",
      signal: new AbortController().signal,
      host: async (op, payload) => {
        ops1.push([op, payload]);
        if (op === "inference") {
          assert.equal(payload.body.model, "fast-model");
          assert.equal(payload.body.reasoning_effort, "none");
          assert.equal(payload.body.stream, false);
          assert.equal(payload.body.tools, undefined);
          assert.ok(payload.body.messages.every((m) => typeof m.content === "string"));
          return {
            status: 200,
            json: {
              choices: [
                { message: { content: "```\nThank you so much for your help today!\n```" } },
              ],
            },
          };
        }
        if (op === "paste") return true;
        throw Error("Unexpected op: " + op);
      },
    },
  );
  assert.equal(res1.hybrid, true);
  assert.equal(res1.local, false);
  assert.equal(res1.applied, 1);
  assert.equal(ops1.length, 2);
  assert.equal(ops1[0][0], "inference");
  assert.deepEqual(ops1[1], ["paste", { text: "Thank you so much for your help today!" }]);

  // 2. transform_clipboard: clipboard(read) + 1 inference + paste
  const ops2 = [];
  const res2 = await executeHybridCommand(
    parseHybridCommand("rewrite my clipboard more formally"),
    {
      model: "fast-model",
      signal: new AbortController().signal,
      host: async (op, payload) => {
        ops2.push([op, payload]);
        if (op === "clipboard") return { ok: true, text: "hey thx for the quick fix!" };
        if (op === "inference") {
          return {
            status: 200,
            json: { choices: [{ message: { content: "Thank you for the prompt resolution." } }] },
          };
        }
        if (op === "paste") return true;
        throw Error("Unexpected op: " + op);
      },
    },
  );
  assert.equal(res2.hybrid, true);
  assert.equal(res2.applied, 1);
  assert.deepEqual(ops2[0], ["clipboard", { do: "read" }]);
  assert.equal(ops2[1][0], "inference");
  assert.deepEqual(ops2[2], ["paste", { text: "Thank you for the prompt resolution." }]);

  // 3. transform_selection with native.driver.press -> copies selection first; empty falls back to agent
  const pressed = [];
  const resEmpty = await executeHybridCommand(
    parseHybridCommand("polish this selection"),
    {
      model: "fast-model",
      copyDelayMs: 0,
      signal: new AbortController().signal,
      native: {
        permitted: () => true,
        driver: { press: async (chord) => pressed.push(chord) },
      },
      host: async (op) => {
        if (op === "clipboard") return { ok: true, text: "   " };
        throw Error("Should not call inference on empty selection");
      },
    },
  );
  assert.deepEqual(pressed, ["primary+c"]);
  assert.equal(resEmpty.fallbackToAgent, true);

  // 4. summarize_clipboard: returns answer directly without pasting
  const ops4 = [];
  const res4 = await executeHybridCommand(
    parseHybridCommand("summarize my clipboard"),
    {
      model: "fast-model",
      signal: new AbortController().signal,
      host: async (op, payload) => {
        ops4.push(op);
        if (op === "clipboard") return { ok: true, text: "Long quarterly memo text..." };
        if (op === "inference") {
          return {
            status: 200,
            json: { choices: [{ message: { content: "Revenue rose 15% QoQ." } }] },
          };
        }
        throw Error("Unexpected op: " + op);
      },
    },
  );
  assert.equal(res4.text, "Revenue rose 15% QoQ.");
  assert.equal(res4.applied, 0);
  assert.deepEqual(ops4, ["clipboard", "inference"]);
});

test("Tier B executeHybridCommand: email_draft (mailto + Gmail, NEVER auto-sends), create_note, create_file, reply_draft", async () => {
  // 1. email_draft -> mailto
  const openedUrls = [];
  const resEmail = await executeHybridCommand(
    parseHybridCommand("draft an email to alex@example.com about tomorrow's demo"),
    {
      model: "fast-model",
      signal: new AbortController().signal,
      openUrl: async (u) => openedUrls.push(u),
      host: async (op) => {
        if (op === "inference") {
          return {
            status: 200,
            json: {
              choices: [
                {
                  message: {
                    content: '```json\n{"subject":"Tomorrow\'s Demo","body":"Hi Alex,\\n\\nLooking forward to the demo tomorrow."}\n```',
                  },
                },
              ],
            },
          };
        }
        throw Error("Unexpected op: " + op);
      },
    },
  );
  assert.equal(resEmail.hybrid, true);
  assert.equal(resEmail.applied, 1);
  assert.equal(openedUrls.length, 1);
  assert.ok(openedUrls[0].startsWith("mailto:alex@example.com?subject="));
  assert.match(resEmail.text, /not sent/i);

  // 1b. email_draft -> Gmail compose URL when requested
  const gmailUrls = [];
  await executeHybridCommand(
    parseHybridCommand("draft an email in gmail to alex@example.com about demo"),
    {
      model: "fast-model",
      signal: new AbortController().signal,
      openUrl: async (u) => gmailUrls.push(u),
      host: async () => ({
        status: 200,
        json: {
          choices: [{ message: { content: '{"subject":"Demo","body":"Hi Alex"}' } }],
        },
      }),
    },
  );
  assert.ok(gmailUrls[0].startsWith("https://mail.google.com/mail/?view=cm&fs=1"));

  // 2. create_note -> host("system", { do: "create_note", title, body })
  const sysOps = [];
  const resNote = await executeHybridCommand(
    parseHybridCommand("create a note about 3 quick pasta recipes"),
    {
      model: "fast-model",
      signal: new AbortController().signal,
      host: async (op, payload) => {
        if (op === "inference") {
          return {
            status: 200,
            json: {
              choices: [
                {
                  message: {
                    content: '{"title":"3 Quick Pasta Recipes","body":"1. Aglio e Olio\\n2. Cacio e Pepe\\n3. Pesto"}',
                  },
                },
              ],
            },
          };
        }
        if (op === "system") {
          sysOps.push(payload);
          return { ok: true, summary: 'Created note "3 Quick Pasta Recipes".' };
        }
        throw Error("Unexpected op: " + op);
      },
    },
  );
  assert.equal(resNote.hybrid, true);
  assert.equal(resNote.applied, 1);
  assert.deepEqual(sysOps[0], {
    do: "create_note",
    title: "3 Quick Pasta Recipes",
    body: "1. Aglio e Olio\n2. Cacio e Pepe\n3. Pesto",
  });

  // 3. create_file -> writes safely into temp home/Desktop without overwriting existing files
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "zip-instant-test-"));
  try {
    const plan = parseHybridCommand(
      "create a markdown file notes.md on Desktop about launch checklist",
      { homeDir: tmpHome },
    );
    const revealed = [];
    const ctxFile = {
      model: "fast-model",
      signal: new AbortController().signal,
      revealFile: async (p) => revealed.push(p),
      host: async (op) => {
        if (op === "inference") {
          return {
            status: 200,
            json: { choices: [{ message: { content: "# Launch Checklist\n- Ship" } }] },
          };
        }
        throw Error("Unexpected op: " + op);
      },
    };
    const fRes1 = await executeHybridCommand(plan, ctxFile);
    assert.equal(fRes1.filePath, path.join(tmpHome, "Desktop", "notes.md"));
    assert.equal(fs.readFileSync(fRes1.filePath, "utf8"), "# Launch Checklist\n- Ship");
    assert.equal(revealed.length, 1);

    // Second write MUST NOT overwrite notes.md — creates notes-2.md!
    const fRes2 = await executeHybridCommand(plan, ctxFile);
    assert.equal(fRes2.filePath, path.join(tmpHome, "Desktop", "notes-2.md"));
    assert.equal(fs.readFileSync(fRes2.filePath, "utf8"), "# Launch Checklist\n- Ship");
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }

  // 4. reply_draft -> pastes reply draft, never auto-sends
  const pasted = [];
  const resReply = await executeHybridCommand(
    parseHybridCommand("draft a reply saying I'll be 10 minutes late"),
    {
      model: "fast-model",
      copyDelayMs: 0,
      signal: new AbortController().signal,
      host: async (op, payload) => {
        if (op === "clipboard") return { ok: true, text: "Are we still on for 2pm?" };
        if (op === "inference") {
          return {
            status: 200,
            json: { choices: [{ message: { content: "Yes! Running about 10 minutes behind—see you at 2:10." } }] },
          };
        }
        if (op === "paste") {
          pasted.push(payload.text);
          return true;
        }
        throw Error("Unexpected op: " + op);
      },
    },
  );
  assert.equal(resReply.hybrid, true);
  assert.equal(resReply.applied, 1);
  assert.deepEqual(pasted, ["Yes! Running about 10 minutes behind—see you at 2:10."]);
});

test("Tier B privacy & cancellation: API keys in clipboard are refused and AbortSignal cancels cleanly", async () => {
  assert.equal(containsApiKeyOrSecret("fw_1234567890abcdef12345678"), true);
  assert.equal(containsApiKeyOrSecret("AIzaSyD1234567890abcdefghijklmnopqrstuvwxyz"), true);
  assert.equal(containsApiKeyOrSecret("Normal meeting notes from Tuesday."), false);

  // Refusal from Swift host clipboard privacy guard must NOT call inference
  const resHostBlocked = await executeHybridCommand(
    parseHybridCommand("summarize my clipboard"),
    {
      model: "fast-model",
      signal: new AbortController().signal,
      host: async (op) => {
        if (op === "clipboard") {
          return {
            ok: false,
            error: "Clipboard contains an API key, so Zip refused to read it.",
          };
        }
        throw Error("Inference must NOT be called when clipboard is blocked");
      },
    },
  );
  assert.equal(resHostBlocked.blocked, true);
  assert.equal(resHostBlocked.applied, 0);

  // Defense-in-depth JS API key guard refuses even if clipboard string slipped through
  const resJsBlocked = await executeHybridCommand(
    parseHybridCommand("rewrite my clipboard more formally"),
    {
      model: "fast-model",
      signal: new AbortController().signal,
      host: async (op) => {
        if (op === "clipboard") {
          return { ok: true, text: "My key is fw_9876543210abcdef9876543210" };
        }
        throw Error("Inference must NOT be called on secret clipboard text");
      },
    },
  );
  assert.equal(resJsBlocked.blocked, true);
  assert.equal(resJsBlocked.applied, 0);

  // AbortSignal cancellation
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(
    executeHybridCommand(parseHybridCommand("write a thank you note here"), {
      model: "fast-model",
      signal: ac.signal,
      host: async () => {
        throw Error("Should not call host when already aborted");
      },
    }),
    /Cancelled|Abort/,
  );

  assert.equal(stripCodeFences("```json\n{\"a\":1}\n```"), '{"a":1}');
  assert.equal(typeof findInstalledMacApp, "function");
  assert.equal(findInstalledMacApp("1Password"), null);
  assert.equal(findInstalledMacApp("Zip"), null);
});
