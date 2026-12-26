const test = require("node:test");
const assert = require("node:assert/strict");

const {
  buildScreenReceipt,
  evaluateFinishGate,
  createLoopBreaker,
  createGivenPointsTracker,
  shouldSkipTurn0NativeScreenshot,
  redactSecrets,
  mightContainSecret,
  passesLuhn,
} = require("../loop_intel.cjs");

test("buildScreenReceipt diffs AX control lists with modals, appeared, gone, and state changes", () => {
  const before = [
    { role: "button", name: "Edit", x: 100, y: 50 },
    { role: "button", name: "Share", x: 200, y: 50 },
    { role: "checkbox", name: "Auto-Save", state: "off", x: 300, y: 50 },
  ];
  const after = [
    { role: "sheet", name: "Save As", x: 400, y: 300 },
    { role: "button", name: "Export", x: 450, y: 360 },
    { role: "button", name: "Share", x: 204, y: 52 }, // minor jitter ignored
    { role: "checkbox", name: "Auto-Save", state: "on", x: 300, y: 50 },
  ];

  const r = buildScreenReceipt(before, after);
  assert.equal(r.changed, true);
  assert.equal(r.modalOpened, "Save As");
  assert.equal(r.urlChanged, false);
  assert.ok(r.appeared.some((s) => s.includes('modal "Save As"')));
  assert.ok(r.appeared.some((s) => s.includes('button "Export"')));
  assert.ok(r.gone.some((s) => s.includes('button "Edit"')));
  assert.match(r.summary, /\+modal "Save As"/);
  assert.match(r.summary, /\+button "Export"/);
  assert.match(r.summary, /-button "Edit"/);
  assert.ok(r.summary.length <= 240);

  // Unchanged controls produce changed: false and empty summary
  const same = buildScreenReceipt(before, [
    { role: "button", name: "Edit", x: 102, y: 51 },
    { role: "button", name: "Share", x: 199, y: 50 },
    { role: "checkbox", name: "Auto-Save", state: "off", x: 301, y: 50 },
  ]);
  assert.equal(same.changed, false);
  assert.equal(same.modalOpened, null);
  assert.equal(same.summary, "");

  // Implicit confirmation dialog prompt + button triggers modalOpened
  const implicitModal = buildScreenReceipt(
    [{ role: "button", name: "Close", x: 50, y: 50 }],
    [
      { role: "button", name: "Close", x: 50, y: 50 },
      { role: "text", name: "Do you want to save changes?", x: 400, y: 300 },
      { role: "button", name: "Don't Save", x: 360, y: 360 },
      { role: "button", name: "Save", x: 460, y: 360 },
    ],
  );
  assert.equal(implicitModal.changed, true);
  assert.match(implicitModal.modalOpened || "", /Do you want to save changes/i);
});

test("buildScreenReceipt diffs browser preview snapshots including modals, URLs, buttons, inputs, and text", () => {
  const before = {
    url: "https://app.example.com/docs/1",
    title: "Draft 1",
    modals: [],
    buttons: [{ label: "Edit" }, { label: "Publish", disabled: true }],
    inputs: [{ label: "Title" }],
    text: "Hello world",
  };
  const after = {
    url: "https://app.example.com/docs/1/export",
    title: "Export Draft",
    modals: [{ text: "Confirm Export\nExport as PDF?", buttons: [{ label: "Export" }] }],
    buttons: [{ label: "Export" }, { label: "Publish", disabled: false }],
    inputs: [{ label: "Title" }, { label: "Filename" }],
    text: "Hello world\nReady to export.",
  };

  const r = buildScreenReceipt(before, after);
  assert.equal(r.changed, true);
  assert.equal(r.urlChanged, true);
  assert.equal(r.modalOpened, "Confirm Export");
  assert.ok(r.appeared.some((x) => x.includes('button "Export"')));
  assert.ok(r.appeared.some((x) => x.includes('input "Filename"')));
  assert.ok(r.gone.some((x) => x.includes('button "Edit"')));
  assert.match(r.summary, /\+modal "Confirm Export"/);
  assert.match(r.summary, /url -> app\.example\.com\/docs\/1\/export/);
  assert.ok(r.summary.length <= 240);

  // Text-only update still yields compact snippet
  const textOnly = buildScreenReceipt(
    { url: "https://a.test", text: "Form ready." },
    { url: "https://a.test", text: "Form ready.\nInvalid email address." },
  );
  assert.equal(textOnly.changed, true);
  assert.equal(textOnly.modalOpened, null);
  assert.match(textOnly.summary, /Invalid email address/);

  // Long diff obeys <= 240 chars cap and redacts embedded secrets
  const manyButtons = Array.from({ length: 20 }, (_, i) => ({
    label: `Action Button Number ${i} with key sk-proj-abcdefghijklmnop1234`,
  }));
  const capped = buildScreenReceipt({ buttons: [] }, { buttons: manyButtons });
  assert.ok(capped.summary.length <= 240);
  assert.ok(!capped.summary.includes("sk-proj-abcdefghijklmnop1234"));
});

test("evaluateFinishGate blocks false victories and allows read-only or genuinely changed actions", () => {
  // No done message -> always allowed
  assert.deepEqual(evaluateFinishGate({ closing: "" }), { allow: true });

  // (a) labelMismatch -> blocked
  const gMismatch = evaluateFinishGate({
    closing: "Clicked Save.",
    steps: [{ action: "click", x: 200, y: 200 }],
    labelMismatch: true,
  });
  assert.equal(gMismatch.allow, false);
  assert.match(gMismatch.reason, /mismatch/i);

  // (b1) Unexpected modal opened -> blocked
  const gModal = evaluateFinishGate({
    closing: "Closed document.",
    steps: [{ action: "press", text: "cmd+w" }],
    receipt: { changed: true, modalOpened: "Save Changes?" },
    settled: { changed_since_mark: true },
  });
  assert.equal(gModal.allow, false);
  assert.match(gModal.reason, /Save Changes\?/);

  // (b2) macOS system popup appeared -> blocked
  const gSysPopup = evaluateFinishGate({
    closing: "Opened file.",
    steps: [{ action: "click", x: 300, y: 300 }],
    receipt: { changed: true, modalOpened: null },
    frontBefore: { name: "Notes", bundle: "com.apple.Notes" },
    frontAfter: { name: "SecurityAgent", bundle: "com.apple.SecurityAgent" },
  });
  assert.equal(gSysPopup.allow, false);
  assert.match(gSysPopup.reason, /SecurityAgent/);

  // (c) Mutating desktop step + BOTH settled.changed_since_mark === false AND receipt.changed === false -> blocked
  const gNoChange = evaluateFinishGate({
    closing: "Clicked Save.",
    steps: [{ action: "click", x: 400, y: 400 }],
    receipt: { changed: false, modalOpened: null },
    settled: { changed_since_mark: false },
  });
  assert.equal(gNoChange.allow, false);
  assert.match(gNoChange.reason, /Nothing on screen changed/i);

  // Genuinely changed via pixels -> allowed
  assert.deepEqual(
    evaluateFinishGate({
      closing: "Clicked Save.",
      steps: [{ action: "click", x: 400, y: 400 }],
      receipt: { changed: false, modalOpened: null },
      settled: { changed_since_mark: true },
    }),
    { allow: true },
  );

  // Genuinely changed via AX/DOM receipt -> allowed even if pixel diff missed subtle state update
  assert.deepEqual(
    evaluateFinishGate({
      closing: "Toggled switch.",
      steps: [{ action: "click", x: 400, y: 400 }],
      receipt: { changed: true, modalOpened: null },
      settled: { changed_since_mark: false },
    }),
    { allow: true },
  );

  // Read-only steps never blocked even when unchanged
  assert.deepEqual(
    evaluateFinishGate({
      closing: "Checked UI.",
      steps: [{ action: "read_ui" }, { action: "wait", ms: 200 }],
      receipt: { changed: false, modalOpened: null },
      settled: { changed_since_mark: false },
    }),
    { allow: true },
  );
});

test("createLoopBreaker detects 1-, 2-, 3-, and 4-step cycles despite ±12px jitter and AX ID renumbering", () => {
  // 1-step cycle (A -> A -> A) with ±12px jitter across 24-unit quantization boundary (491 vs 495 vs 488)
  const lb1 = createLoopBreaker({ maxHistory: 16 });
  assert.equal(
    lb1.record({ state: "App|Main", tool: "desktop", steps: [{ action: "click", x: 491, y: 300 }] }).cycleLen,
    0,
  );
  assert.equal(
    lb1.record({ state: "App|Main", tool: "desktop", steps: [{ action: "click", x: 495, y: 306 }] }).cycleLen,
    0,
  );
  const hit1 = lb1.record({
    state: "App|Main",
    tool: "desktop",
    steps: [{ action: "click", x: 488, y: 294 }],
  });
  assert.equal(hit1.cycleLen, 1);
  assert.equal(hit1.escalate, true);
  assert.match(hit1.warning, /LoopBreaker/);

  // 1-step failed repeat (A fail -> A fail) immune to AX ID renumbering
  const lbFail = createLoopBreaker();
  assert.equal(
    lbFail.record({
      state: "App|Dialog",
      tool: "desktop",
      steps: [{ action: "click", id: 12, label: "Save" }],
      failed: true,
    }).cycleLen,
    0,
  );
  const hitFail = lbFail.record({
    state: "App|Dialog",
    tool: "desktop",
    steps: [{ action: "click", id: 89, label: "Save" }],
    failed: true,
  });
  assert.equal(hitFail.cycleLen, 1);
  assert.equal(hitFail.escalate, true);

  // 2-step cycle (A -> B -> A -> B) with ±10px jitter
  const lb2 = createLoopBreaker();
  assert.equal(lb2.record({ state: "S1", tool: "desktop", steps: [{ action: "click", x: 100, y: 200 }] }).cycleLen, 0);
  assert.equal(lb2.record({ state: "S2", tool: "desktop", steps: [{ action: "click", x: 600, y: 200 }] }).cycleLen, 0);
  assert.equal(lb2.record({ state: "S1", tool: "desktop", steps: [{ action: "click", x: 109, y: 194 }] }).cycleLen, 0);
  const hit2 = lb2.record({ state: "S2", tool: "desktop", steps: [{ action: "click", x: 592, y: 208 }] });
  assert.equal(hit2.cycleLen, 2);
  assert.equal(hit2.escalate, true);
  assert.match(hit2.warning, /2-step/);

  // 3-step cycle (A -> B -> C -> A -> B -> C)
  const lb3 = createLoopBreaker();
  const seq3 = [
    { state: "Tab1", tool: "browser", steps: [{ action: "click", text: "Tab 2" }] },
    { state: "Tab2", tool: "browser", steps: [{ action: "click", text: "Tab 3" }] },
    { state: "Tab3", tool: "browser", steps: [{ action: "click", text: "Tab 1" }] },
  ];
  for (let i = 0; i < 5; i++) {
    assert.equal(lb3.record(seq3[i % 3]).cycleLen, 0);
  }
  const hit3 = lb3.record(seq3[2]);
  assert.equal(hit3.cycleLen, 3);
  assert.equal(hit3.escalate, true);
  assert.match(hit3.warning, /3-step/);

  // 4-step cycle (A -> B -> C -> D -> A -> B -> C -> D)
  const lb4 = createLoopBreaker({ maxHistory: 16 });
  const seq4 = [
    { state: "P1", tool: "desktop", steps: [{ action: "press", text: "tab" }] },
    { state: "P2", tool: "desktop", steps: [{ action: "press", text: "enter" }] },
    { state: "P3", tool: "desktop", steps: [{ action: "press", text: "esc" }] },
    { state: "P4", tool: "desktop", steps: [{ action: "press", text: "shift+tab" }] },
  ];
  for (let i = 0; i < 7; i++) {
    assert.equal(lb4.record(seq4[i % 4]).cycleLen, 0);
  }
  const hit4 = lb4.record(seq4[3]);
  assert.equal(hit4.cycleLen, 4);
  assert.equal(hit4.escalate, true);
  assert.match(hit4.warning, /4-step/);

  // Forward progress with changing state does NOT falsely trigger
  const lbProg = createLoopBreaker();
  for (let i = 1; i <= 6; i++) {
    const res = lbProg.record({
      state: `Page${i}`,
      tool: "browser",
      steps: [{ action: "click", text: "Next" }],
    });
    assert.equal(res.cycleLen, 0);
    assert.equal(res.escalate, false);
  }
});

test("createGivenPointsTracker rescales stale coordinates on bounds shift and no-ops otherwise", () => {
  const tracker = createGivenPointsTracker();
  const oldBounds = { x: 0, y: 0, width: 1000, height: 1000 };
  const shiftedBounds = { x: 200, y: 100, width: 1000, height: 1000 };
  const widerBounds = { x: 0, y: 0, width: 2000, height: 1000 };

  tracker.record([{ name: "Submit", x: 500, y: 500 }], oldBounds);

  // Same bounds -> no-op
  const sameRes = tracker.rescaleIfStale({ action: "click", x: 500, y: 500 }, oldBounds);
  assert.equal(sameRes.x, 500);
  assert.equal(sameRes.y, 500);

  // Shifted bounds + ±2 unit copy of recorded point -> accurately remapped!
  // Global (502, 499) inside oldBounds -> in shiftedBounds (x:200, y:100, 1000x1000) = (302, 399)
  const shiftedRes = tracker.rescaleIfStale({ action: "click", x: 502, y: 499 }, shiftedBounds);
  assert.equal(shiftedRes.x, 302);
  assert.equal(shiftedRes.y, 399);

  // Resized bounds -> global (500, 500) in widerBounds (2000x1000) = (250, 500)
  const widerRes = tracker.rescaleIfStale({ action: "click", x: 500, y: 500 }, widerBounds);
  assert.equal(widerRes.x, 250);
  assert.equal(widerRes.y, 500);

  // Unrecorded coordinate -> untouched!
  const unrec = tracker.rescaleIfStale({ action: "click", x: 810, y: 720 }, shiftedBounds);
  assert.equal(unrec.x, 810);
  assert.equal(unrec.y, 720);

  // Drag with both (x, y) and (x2, y2) recorded
  tracker.record([{ x: 600, y: 600 }], oldBounds, { sameGeneration: true });
  const dragRes = tracker.rescaleIfStale(
    { action: "drag", x: 500, y: 500, x2: 600, y2: 600 },
    shiftedBounds,
  );
  assert.equal(dragRes.x, 300);
  assert.equal(dragRes.y, 400);
  assert.equal(dragRes.x2, 400);
  assert.equal(dragRes.y2, 500);

  // Once the same coordinate is recorded under shiftedBounds, it is NO LONGER stale!
  tracker.record([{ name: "NewButton", x: 500, y: 500 }], shiftedBounds);
  const currentRes = tracker.rescaleIfStale({ action: "click", x: 500, y: 500 }, shiftedBounds);
  assert.equal(currentRes.x, 500);
  assert.equal(currentRes.y, 500);
});

test("shouldSkipTurn0NativeScreenshot handles content-heavy vs standard native Mac apps accurately", () => {
  const notesControls = [
    { role: "button", name: "New Note", x: 120, y: 60 },
    { role: "button", name: "Share", x: 860, y: 60 },
    { role: "button", name: "Delete", x: 920, y: 60 },
    { role: "edit", name: "Search", x: 250, y: 60 },
  ];
  const textEditControls = [
    { role: "button", name: "Bold", x: 100, y: 60 },
    { role: "button", name: "Italic", x: 140, y: 60 },
    { role: "button", name: "Underline", x: 180, y: 60 },
    { role: "button", name: "Share", x: 860, y: 60 },
  ];
  const mailControls = [
    { role: "button", name: "Compose", x: 100, y: 60 },
    { role: "button", name: "Reply", x: 200, y: 60 },
    { role: "button", name: "Archive", x: 300, y: 60 },
    { role: "edit", name: "Search", x: 800, y: 60 },
  ];
  const finderControls = [
    { role: "button", name: "Back", x: 80, y: 60 },
    { role: "button", name: "Forward", x: 120, y: 60 },
    { role: "button", name: "New Folder", x: 220, y: 60 },
    { role: "button", name: "Share", x: 700, y: 60 },
  ];

  // Content-heavy: single toolbar action matching exposed AX control -> SKIP screenshot
  assert.equal(
    shouldSkipTurn0NativeScreenshot({
      frontApp: { name: "Notes", bundle: "com.apple.Notes" },
      prompt: "Create a new note in Notes",
      controls: notesControls,
    }),
    true,
  );
  assert.equal(
    shouldSkipTurn0NativeScreenshot({
      frontApp: { name: "Finder", bundle: "com.apple.finder" },
      prompt: "Create a new folder in Finder",
      controls: finderControls,
    }),
    true,
  );
  assert.equal(
    shouldSkipTurn0NativeScreenshot({
      frontApp: { name: "Mail", bundle: "com.apple.mail" },
      prompt: "Click Compose in Mail",
      controls: mailControls,
    }),
    true,
  );

  // Content-heavy: reading, searching, spatial, or multi-step prompts -> CAPTURE Turn-0 pixels!
  assert.equal(
    shouldSkipTurn0NativeScreenshot({
      frontApp: { name: "TextEdit", bundle: "com.apple.TextEdit" },
      prompt: "Summarize the text in TextEdit",
      controls: textEditControls,
    }),
    false,
  );
  assert.equal(
    shouldSkipTurn0NativeScreenshot({
      frontApp: { name: "Mail", bundle: "com.apple.mail" },
      prompt: "Find the invoice in Mail",
      controls: mailControls,
    }),
    false,
  );
  assert.equal(
    shouldSkipTurn0NativeScreenshot({
      frontApp: { name: "Finder", bundle: "com.apple.finder" },
      prompt: "Rename the second file in Finder",
      controls: finderControls,
    }),
    false,
  );
  assert.equal(
    shouldSkipTurn0NativeScreenshot({
      frontApp: { name: "Notes", bundle: "com.apple.Notes" },
      prompt: "Create a new note in Notes and write my shopping list",
      controls: notesControls,
    }),
    false,
  );
  assert.equal(
    shouldSkipTurn0NativeScreenshot({
      frontApp: { name: "Notes", bundle: "com.apple.Notes" },
      prompt: "What color is the icon in Notes?",
      controls: notesControls,
    }),
    false,
  );

  // Standard native apps (Settings, Calculator, Slack, Spotify) keep >= 4 actionable fast path
  assert.equal(
    shouldSkipTurn0NativeScreenshot({
      frontApp: { name: "System Settings", bundle: "com.apple.systempreferences" },
      prompt: "Turn on Night Shift",
      controls: notesControls,
    }),
    true,
  );
  assert.equal(
    shouldSkipTurn0NativeScreenshot({
      frontApp: { name: "Calculator", bundle: "com.apple.calculator" },
      prompt: "Compute 12 times 7",
      controls: notesControls,
    }),
    true,
  );
  // Sparse controls (< 4 actionable) -> always false
  assert.equal(
    shouldSkipTurn0NativeScreenshot({
      frontApp: { name: "System Settings", bundle: "com.apple.systempreferences" },
      prompt: "Turn on Night Shift",
      controls: [
        { role: "text", name: "Display" },
        { role: "text", name: "Brightness" },
        { role: "button", name: "Night Shift" },
        { role: "button", name: "Done" },
      ],
    }),
    false,
  );
});

test("redactSecrets masks API keys, JWTs, PEM keys, SSNs, and Luhn-valid cards without corrupting normal text", () => {
  // Fast prefilter returns false on ordinary UI prose
  assert.equal(mightContainSecret("Click Save Changes in Preferences"), false);
  assert.equal(mightContainSecret("Revenue $1,234.56 in 2026 at 1920x1080"), false);

  const syntheticSecrets = [
    ["Google", "AIzaSyA1234567890abcdefghij1234567890"],
    ["Fireworks", "fw_3Z9kLmNoPqRsTuVwXyZ012345"],
    ["OpenAI", "sk-proj-AbCdEfGhIjKlMnOpQrStUvWx1234"],
    ["Anthropic", "sk-ant-api03-AbCdEfGhIjKlMnOpQrStUvWx1234"],
    ["GitHub", "ghp_1234567890abcdefghij1234567890"],
    ["Slack", "xoxb-123456789012-123456789012-AbCdEfGhIjKl"],
    ["AWS", "AKIAIOSFODNN7EXAMPLE"],
    ["JWT", "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U"],
    ["PEM", "-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEAtestkeydata\n-----END RSA PRIVATE KEY-----"],
    ["SSN", "123-45-6789"],
    ["Visa Luhn", "4111-1111-1111-1111"],
    ["Amex Luhn", "3782 822463 10005"],
  ];

  for (const [label, secret] of syntheticSecrets) {
    const out = redactSecrets(`Token (${label}): ${secret} done`);
    assert.ok(!out.includes(secret), `Must redact ${label}`);
    assert.match(out, /\[REDACTED\]/, `Must insert [REDACTED] for ${label}`);
  }

  // Luhn validation accuracy (including repeated-digit guard)
  assert.equal(passesLuhn("4111-1111-1111-1111"), true);
  assert.equal(passesLuhn("4111-1111-1111-1112"), false);
  assert.equal(passesLuhn("8888-8888-8888-8888"), false);

  // False-positive guards: normal numbers, years, decimals, resolutions, non-Luhn IDs,
  // calendar week rows, 2-digit tables, repeated digits, word-suffixes, image data URLs
  const safeSamples = [
    "Year 2026 resolution 1920x1080 total $1,234.56",
    "Invalid card 4111-1111-1111-1112 should stay intact",
    "Calendar: 23 24 25 26 27 28 29",
    "41 11 11 11 11 11 11 11",
    "8888-8888-8888-8888",
    "Pi is 3.14159265358979323846",
    "See task-management-overview-dashboard for details",
    "Timestamp 2026-12-26 14:52:51 UTC",
    "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q==",
  ];
  for (const safe of safeSamples) {
    assert.equal(redactSecrets(safe), safe, `Must NOT corrupt benign text: ${safe}`);
  }
});
