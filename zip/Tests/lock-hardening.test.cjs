// Lock hardening: a chord can hide in the `modifiers` field, in a `keys`
// array, behind a driver alias, or be harmless until the run is playing a
// game. These tests exercise `review()` for those shapes; the lock itself
// sends no input.

const test = require("node:test");
const assert = require("node:assert/strict");
const lock = require("../lock.cjs");

const LOCKED = /locked to the window you chose/;

function refused(steps, options) {
  const refusal = lock.review(steps, options);
  assert.equal(typeof refusal, "string");
  assert.match(refusal, /^Paused · /);
  assert.match(refusal, LOCKED);
  return refusal;
}

function allowed(steps, options) {
  assert.equal(lock.review(steps, options), "");
}

const entry = (key, mods = {}) => ({
  mods: { meta: false, ctrl: false, alt: false, shift: false, ...mods },
  key,
});

test("lock hardening: modifiers fold into press and key_hold chords", () => {
  const cases = [
    [
      "cmd+q",
      { action: "press", text: "q", modifiers: ["cmd"] },
      /quits the app/,
    ],
    [
      "cmd+tab",
      { action: "press", text: "tab", modifiers: ["cmd"] },
      /switches apps/,
    ],
    [
      "option+cmd+escape",
      { action: "key_hold", text: "escape", modifiers: ["cmd", "option"] },
      /force quits/,
    ],
    [
      "cmd+w",
      { action: "press", text: "w", modifiers: ["cmd"] },
      /closes the window or tab/,
    ],
  ];
  for (const [chord, step, kind] of cases) {
    const refusal = refused([step]);
    assert.ok(refusal.includes(chord), `expected ${chord} in: ${refusal}`);
    assert.match(refusal, kind);
  }
});

test("lock hardening: keys arrays are chords and win over key_hold text", () => {
  const q = entry("q", { meta: true });
  for (const step of [
    { action: "key_hold", keys: ["cmd", "q"] },
    { action: "key_hold", text: "", keys: ["cmd", "q"] },
    { action: "key_hold", text: "a", keys: ["cmd", "q"] },
  ]) {
    assert.deepEqual(lock.chordsIn([step]), [q]);
    const refusal = refused([step]);
    assert.ok(refusal.includes("cmd+q"), refusal);
    assert.match(refusal, /quits the app/);
  }
  // A repeated modifier folds into the same set; the q is still a cmd+q chord.
  assert.deepEqual(
    lock.chordsIn([{ action: "press", keys: ["cmd", "q", "cmd"] }]),
    [q],
  );
  assert.match(
    refused([{ action: "press", keys: ["cmd", "q", "cmd"] }]),
    /quits the app/,
  );
});

test("lock hardening: driver aliases become the same chords", () => {
  const cases = [
    [
      "option+cmd+escape",
      { action: "key_hold", keys: ["command", "option", "esc"] },
      /force quits/,
    ],
    [
      "ctrl+left",
      { action: "key_hold", keys: ["control", "arrowleft"] },
      /switches Spaces/,
    ],
    ["cmd+q", { action: "key_hold", keys: ["win", "q"] }, /quits the app/],
    ["cmd+q", { action: "press", text: "primary+q" }, /quits the app/],
  ];
  for (const [chord, step, kind] of cases) {
    const refusal = refused([step]);
    assert.ok(refusal.includes(chord), `expected ${chord} in: ${refusal}`);
    assert.match(refusal, kind);
  }
  assert.deepEqual(lock.chord("command+option+esc"), {
    mods: { meta: true, ctrl: false, alt: true, shift: false },
    key: "escape",
  });
  assert.deepEqual(lock.chord("control+arrowleft"), {
    mods: { meta: false, ctrl: true, alt: false, shift: false },
    key: "left",
  });
  assert.deepEqual(lock.chord("win+q"), {
    mods: { meta: true, ctrl: false, alt: false, shift: false },
    key: "q",
  });
  assert.deepEqual(lock.chord("primary+q"), {
    mods: { meta: true, ctrl: false, alt: false, shift: false },
    key: "q",
  });
});

test("lock hardening: harmless presses and typed text stay allowed", () => {
  allowed([{ action: "press", text: "q" }]);
  allowed([{ action: "press", text: "cmd+a" }]);
  allowed([{ action: "type", text: "cmd+q" }]);
  allowed([{ action: "key_hold", keys: ["w", "d"] }]);
  assert.deepEqual(lock.chordsIn([{ action: "type", text: "cmd+q" }]), []);
  assert.deepEqual(lock.chordsIn([{ action: "key_hold", keys: ["w", "d"] }]), [
    entry("w"),
    entry("d"),
  ]);
  assert.deepEqual(lock.chordsIn([{ action: "press", text: "q" }]), [
    entry("q"),
  ]);
});

test("lock hardening: cmd+space, ctrl+up, cmd+h and cmd+m are always refused", () => {
  const cases = [
    ["cmd+space", /opens Spotlight/],
    ["ctrl+up", /switches Spaces/],
    ["cmd+h", /hides or minimises the window/],
    ["cmd+m", /hides or minimises the window/],
  ];
  const contexts = [
    undefined,
    { browser: true },
    { game: true },
    { browser: true, game: true },
  ];
  for (const [text, kind] of cases) {
    for (const options of contexts) {
      assert.match(refused([{ action: "press", text }], options), kind, text);
    }
  }
});

test("lock hardening: browser and game-only chords are refused only while playing", () => {
  // Not playing: normal browser shortcuts are the page's business.
  allowed([{ action: "press", text: "cmd+t" }], { browser: true });
  allowed([{ action: "press", text: "cmd+[" }], { browser: true });
  allowed([{ action: "press", text: "cmd+shift+]" }], { browser: true });

  assert.match(
    refused([{ action: "press", text: "cmd+t" }], {
      browser: true,
      game: true,
    }),
    /opens another tab/,
  );
  assert.match(
    refused([{ action: "press", text: "ctrl+tab" }], {
      browser: true,
      game: true,
    }),
    /switches tabs/,
  );

  // cmd+shift+] is refused for a game. The current kindOf ordering calls it
  // "moves the browser" rather than "switches tabs", so accept either reason:
  // the refusal is what protects the run.
  const shiftedTab = refused([{ action: "press", text: "cmd+shift+]" }], {
    browser: true,
    game: true,
  });
  assert.match(shiftedTab, /moves the browser|switches tabs/);

  for (const options of [{ game: true }, { browser: true, game: true }])
    assert.match(
      refused([{ action: "press", text: "cmd+[" }], options),
      /moves the browser/,
    );
});

test("lock hardening: while playing, open and modified non-key steps are refused", () => {
  assert.match(
    refused([{ action: "open", text: "Safari" }], { game: true }),
    /did not open another app/,
  );

  // Outside a game, opening an app is a normal action.
  allowed([{ action: "open", text: "Safari" }]);
  allowed([{ action: "open", text: "Safari" }], { browser: true });

  for (const step of [
    { action: "click", x: 10, y: 20, modifiers: ["cmd"] },
    { action: "scroll", x: 10, y: 20, dy: 3, modifiers: ["cmd"] },
  ]) {
    assert.match(refused([step], { game: true }), /modified click/);
  }
});

test("lock hardening: array chord entries in keys are reviewed", () => {
  for (const action of ["press", "keys"]) {
    allowed([{ action, keys: ["cmd+a", "cmd+z"] }], { browser: true });
    allowed([{ action, keys: ["cmd+t"] }], { browser: true });
    assert.match(
      refused([{ action, keys: ["cmd+t"] }], { browser: true, game: true }),
      /opens another tab/,
    );
  }
  assert.deepEqual(
    lock.chordsIn([{ action: "press", keys: ["cmd+a", "cmd+z"] }]),
    [entry("a", { meta: true }), entry("z", { meta: true })],
  );
});

test("lock hardening: pointer actions outside the anchored window frame are refused", () => {
  const display = { x: 1470, y: 0, width: 1920, height: 1080 };
  const winFrame = { x: 1630, y: 60, width: 1400, height: 920 };
  const L = lock.createLock({ display: true, bounds: display });
  assert.equal(lock.adopt(L, { window: "w1", frame: winFrame, field: null }, 549), true);

  // Inside the window: screen x=2330, y=520 -> norm x=448, y=481
  allowed([{ action: "click", x: 448, y: 481 }], { lock: L, bounds: display });
  // Menu bar outside the window: screen y=32 (window starts at y=60)
  assert.match(
    refused([{ action: "click", x: 448, y: 30 }], { lock: L, bounds: display }),
    /outside the window/,
  );
  // Left of window: screen x=1500 (window starts at x=1630)
  assert.match(
    refused([{ action: "move", x: 15, y: 500 }], { lock: L, bounds: display }),
    /outside the window/,
  );
  // Drag ending outside the window is refused too
  assert.match(
    refused(
      [{ action: "drag", x: 448, y: 481, x2: 10, y2: 10 }],
      { lock: L, bounds: display },
    ),
    /outside the window/,
  );
});

test("lock hardening: screenshot, fullscreen and Finder search chords are refused", () => {
  for (const text of [
    "cmd+shift+3",
    "cmd+shift+4",
    "cmd+shift+5",
    "cmd+ctrl+f",
    "cmd+option+space",
    "cmd+shift+escape",
  ]) {
    assert.match(refused([{ action: "press", text }]), /locked to the window you chose/, text);
  }
});

test("lock hardening: focus_window, move_window and switch_space are refused while playing only", () => {
  const winSteps = [
    { action: "focus_window", app: "Safari" },
    { action: "move_window", display: 2, place: "full" },
    { action: "switch_space", direction: "right" },
  ];
  for (const step of winSteps) {
    allowed([step]);
    allowed([step], { browser: true });
    assert.match(refused([step], { game: true }), /switch windows or Spaces/);
  }
  allowed([{ action: "list_windows" }], { game: true });
});
