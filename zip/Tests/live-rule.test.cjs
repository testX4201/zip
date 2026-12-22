"use strict";

// liveRule() in ../agent.cjs compiles the model's "act" list into the tick the
// native Watcher runs. These tests load the generated source the same way
// JavaScriptCore does: with objects/px/motion/key/click/note injected.

const assert = require("node:assert/strict");
const test = require("node:test");
const { liveRule } = require("../agent.cjs");

// A lane whose action point is x=50, y=700, and the object shape that
// Watcher.objects() hands to a rule.
const LANE = { x: 0, y: 650, w: 100, h: 100 };

function thing(overrides = {}) {
  return {
    id: 1,
    cx: 50,
    cy: 700,
    vx: 0,
    vy: 1000,
    w: 40,
    h: 40,
    age: 100,
    ...overrides,
  };
}

const ACTS_PREFIX = "const acts=";
const ACTS_SUFFIX = ", next=acts.map(()=>0), done=new Set();";

// Walk the embedded JSON string by string so a key containing "]" or even the
// suffix text cannot make us cut the literal early. The literal must be valid
// JSON, and the structural suffix must follow it exactly.
function actsLiteral(rule) {
  assert.ok(rule.startsWith(ACTS_PREFIX), "rule starts with the acts literal");
  let depth = 0;
  let inString = false;
  let escaped = false;
  let end = -1;
  for (let i = ACTS_PREFIX.length; i < rule.length; i++) {
    const ch = rule[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "[") depth++;
    else if (ch === "]" && --depth === 0) {
      end = i + 1;
      break;
    }
  }
  assert.ok(end > 0, "the acts literal closes");
  assert.equal(
    rule.slice(end, end + ACTS_SUFFIX.length),
    ACTS_SUFFIX,
    "the rest of the rule follows the literal",
  );
  return rule.slice(ACTS_PREFIX.length, end);
}

function readActs(rule) {
  return JSON.parse(actsLiteral(rule));
}

// Loads a generated rule with the host functions the Watcher installs and
// records every call. A state value may be a function to vary per tick/area.
function harness(acts, state = {}) {
  const rule = liveRule(acts);
  const parsed = readActs(rule);
  const calls = {
    objects: [],
    px: [],
    motion: [],
    key: [],
    click: [],
    note: [],
  };
  const live = {
    moving: [],
    visible: [],
    color: [0, 0, 0],
    motion: 0,
    ...state,
  };
  const value = (v, ...args) => (typeof v === "function" ? v(...args) : v);
  const fn = new Function(
    "objects",
    "px",
    "motion",
    "key",
    "click",
    "note",
    `${rule}\nreturn { acts, tick };`,
  );
  const { acts: compiled, tick } = fn(
    (x, y, w, h, options) => {
      calls.objects.push([x, y, w, h, options]);
      return value(
        options?.moving ? live.moving : live.visible,
        x,
        y,
        w,
        h,
        options,
      );
    },
    (x, y) => {
      calls.px.push([x, y]);
      return value(live.color, x, y);
    },
    (x, y, w, h) => {
      calls.motion.push([x, y, w, h]);
      return value(live.motion, x, y, w, h);
    },
    (name, ms) => calls.key.push([name, ms]),
    (x, y) => calls.click.push([x, y]),
    (text) => calls.note.push(text),
  );
  return { rule, parsed, compiled, tick, calls, state: live };
}

// ---------------------------------------------------------------------------
// Input shape and validation
// ---------------------------------------------------------------------------

test("liveRule returns no rule for missing, empty or non-array acts", () => {
  for (const acts of [
    undefined,
    null,
    [],
    "changes",
    42,
    { 0: { area: LANE, when: "changes" } },
    new Set([{ area: LANE, when: "changes" }]),
  ]) {
    assert.equal(liveRule(acts), "", `expected no rule for ${String(acts)}`);
  }
  assert.equal(liveRule(), "");
});

test("liveRule caps a list at 24 acts and ignores entries after the cap", () => {
  const many = Array.from({ length: 25 }, (_, i) => ({
    area: { x: i, y: 0, w: 10, h: 10 },
    when: "changes",
  }));
  const parsed = readActs(liveRule(many));
  assert.equal(parsed.length, 24);
  assert.deepEqual(
    parsed.map((a) => a.x),
    many.slice(0, 24).map((a) => a.area.x),
  );

  // The 25th entry is never validated: its area and when are both nonsense.
  const past = [
    ...many.slice(0, 24),
    { area: { x: 0, y: 0, w: 0, h: -1 }, when: "bogus" },
  ];
  assert.equal(readActs(liveRule(past)).length, 24);
});

test("liveRule output starts with the acts literal and defines tick", () => {
  const acts = [
    { area: { x: 0, y: 0, w: 10, h: 10 }, when: "changes" },
    { area: { x: 5, y: 6, w: 7, h: 8 }, when: "appears", key: "A" },
  ];
  const rule = liveRule(acts);
  assert.ok(rule.startsWith("const acts=["));
  assert.match(rule, /\nfunction tick\(t\)\{\n/);
  assert.match(rule, /\bconst moving=/);
  const parsed = readActs(rule);
  assert.equal(parsed.length, 2);
  assert.equal(parsed[1].key, "a");

  const h = harness(acts);
  assert.equal(typeof h.tick, "function");
  assert.deepEqual(h.compiled, parsed);
});

test("liveRule rejects every act without a finite, positive area", () => {
  const bad = [
    { when: "changes" }, // no area at all
    { when: "changes", area: null },
    { when: "changes", area: { x: 0, y: 0, w: 0, h: 10 } },
    { when: "changes", area: { x: 0, y: 0, w: 10, h: -1 } },
    { when: "changes", area: { x: NaN, y: 0, w: 10, h: 10 } },
    { when: "changes", area: { x: 0, y: 0, w: 10 } },
    { when: "changes", area: { x: 0, y: 0, w: Infinity, h: 10 } },
    { when: "changes", area: { x: 0, y: "nope", w: 10, h: 10 } },
  ];
  for (const act of bad) {
    assert.throws(() => liveRule([act]), {
      message: /^Every act needs an area with x, y, w and h\.$/,
    });
  }
  // One bad entry rejects the whole list.
  assert.throws(
    () =>
      liveRule([
        { area: LANE, when: "changes" },
        { area: { x: 0, y: 0, w: 0, h: 0 }, when: "changes" },
      ]),
    /Every act needs an area with x, y, w and h\./,
  );
});

test("liveRule rejects unknown when values and malformed color triples", () => {
  for (const when of [
    undefined,
    null,
    "",
    "move",
    "arrive",
    "Arrives",
    "CHANGES",
    1,
  ]) {
    assert.throws(() => liveRule([{ area: LANE, when }]), {
      message: /^when must be arrives, appears, color or changes\.$/,
    });
  }
  for (const color of [
    undefined,
    null,
    [],
    [1, 2],
    [1, 2, 3, 4],
    { length: 2 },
  ]) {
    assert.throws(() => liveRule([{ area: LANE, when: "color", color }]), {
      message: /^when:color needs color \[r,g,b\]\.$/,
    });
  }
  // The area is checked before when.
  assert.throws(
    () => liveRule([{ when: "nope", area: { x: 0, y: 0, w: 0, h: 0 } }]),
    /Every act needs an area with x, y, w and h\./,
  );
});

test("liveRule normalises numbers, keys and early_ms", () => {
  const [act] = readActs(
    liveRule([
      {
        area: { x: "10", y: "20", w: "30", h: "40" },
        when: "arrives",
        key: "ArrowLeft",
        early_ms: "120",
        extra: "dropped",
      },
    ]),
  );
  assert.deepEqual(act, {
    x: 10,
    y: 20,
    w: 30,
    h: 40,
    when: "arrives",
    key: "arrowleft",
    early: 120,
  });
  assert.equal(typeof act.x, "number");
  assert.equal(typeof act.y, "number");
  assert.equal(typeof act.w, "number");
  assert.equal(typeof act.h, "number");

  for (const key of ["Space", "KeyW", "W", "aB"]) {
    const [a] = readActs(liveRule([{ area: LANE, when: "arrives", key }]));
    assert.equal(a.key, key.toLowerCase());
  }
  for (const key of [0, "", false, null, undefined]) {
    const [a] = readActs(liveRule([{ area: LANE, when: "arrives", key }]));
    assert.equal(a.key, "");
  }

  const early = [
    [9999, 400],
    [500, 400],
    [400, 400],
    [250, 250],
    ["150", 150],
    [-9999, -200],
    [-300, -200],
    [-200, -200],
    [undefined, 0],
    [NaN, 0],
    ["soon", 0],
    ["", 0],
  ];
  for (const [raw, want] of early) {
    const [a] = readActs(
      liveRule([{ area: LANE, when: "changes", early_ms: raw }]),
    );
    assert.equal(a.early, want, `early_ms ${String(raw)}`);
  }

  // key: 0 normalises to "", so the act clicks instead of pressing a key.
  const clicky = harness([{ area: LANE, when: "changes", key: 0 }], {
    motion: 0.2,
  });
  clicky.tick(0);
  assert.deepEqual(clicky.calls.click, [[50, 700]]);
  assert.deepEqual(clicky.calls.key, []);
});

// ---------------------------------------------------------------------------
// arrives
// ---------------------------------------------------------------------------

test("arrives: a moving object reaching the line presses its key once", () => {
  const h = harness([{ area: LANE, when: "arrives", key: "ArrowLeft" }], {
    moving: [
      thing({ id: 1, cx: 50, cy: 700, vy: 1000, h: 40, vx: 0, age: 100 }),
    ],
  });
  h.tick(1000);
  assert.deepEqual(h.calls.objects, [
    [0, 0, 1000, 1000, { moving: true, min: 10 }],
  ]);
  assert.deepEqual(h.calls.key, [["arrowleft", 40]]);
  assert.deepEqual(h.calls.click, []);
  assert.deepEqual(h.calls.note, ["arrowleft at 50,700"]);

  h.tick(1100); // same id: the done set remembers it
  h.tick(2000);
  assert.equal(h.calls.key.length, 1);

  h.state.moving = [thing({ id: 2, cx: 62, cy: 700 })];
  h.tick(2100); // a different object can fire again
  assert.deepEqual(h.calls.key, [
    ["arrowleft", 40],
    ["arrowleft", 40],
  ]);
  assert.equal(h.calls.note[1], "arrowleft at 62,700");
});

test("arrives: the key hold is the object's crossing time, floored at 35 ms", () => {
  const cases = [
    {
      why: "down, 80 ms crossing",
      area: LANE,
      object: thing({ h: 80, w: 10, cy: 700 }),
      want: 80,
    },
    {
      why: "down, short crossing floors at 35",
      area: LANE,
      object: thing({ h: 10, w: 10, cy: 700 }),
      want: 35,
    },
    {
      why: "down, slower object",
      area: LANE,
      object: thing({ h: 100, w: 10, cy: 698, vy: 500 }),
      want: 200,
    },
    {
      why: "sideways uses the object's width",
      area: { x: 650, y: 0, w: 100, h: 100 },
      object: thing({ cx: 700, cy: 50, vx: 1000, vy: 0, w: 80, h: 10 }),
      want: 80,
    },
    {
      why: "sideways, short crossing floors at 35",
      area: { x: 650, y: 0, w: 100, h: 100 },
      object: thing({ cx: 700, cy: 50, vx: 1000, vy: 0, w: 10, h: 10 }),
      want: 35,
    },
  ];
  for (const { why, area, object, want } of cases) {
    const h = harness([{ area, when: "arrives", key: "a" }], {
      moving: [object],
    });
    h.tick(1000);
    assert.deepEqual(h.calls.key, [["a", want]], why);
  }
});

test("arrives: without a key the rule clicks the object's centre and notes it", () => {
  const h = harness([{ area: LANE, when: "arrives" }], {
    moving: [thing({ id: 3, cx: 60, cy: 700, vy: 1000 })],
  });
  h.tick(1000);
  assert.deepEqual(h.calls.click, [[60, 700]]);
  assert.deepEqual(h.calls.key, []);
  assert.deepEqual(h.calls.note, ["click at 60,700"]);

  const frac = harness([{ area: LANE, when: "arrives" }], {
    moving: [thing({ id: 4, cx: 60.4, cy: 700.4 })],
  });
  frac.tick(1000);
  assert.deepEqual(frac.calls.click, [[60.4, 700.4]]);
  assert.deepEqual(frac.calls.note, ["click at 60,700"]);
});

test("arrives waits until an object is within 4 ms of the line and does not burn it early", () => {
  // Centre y=702 at 1000 units/s: 698 is 4 ms short (fires); 697 is 5 ms short.
  const area = { x: 0, y: 652, w: 100, h: 100 };
  const h = harness([{ area, when: "arrives", key: "a" }], {
    moving: [thing({ id: 5, cy: 697 })],
  });
  h.tick(1000);
  assert.deepEqual(h.calls.key, []);
  assert.deepEqual(h.calls.note, []);
  h.state.moving = [thing({ id: 5, cy: 698 })]; // same object, one tick later
  h.tick(1001);
  assert.deepEqual(h.calls.key, [["a", 40]]);
  assert.deepEqual(h.calls.note, ["a at 50,698"]);

  const atLine = harness([{ area, when: "arrives", key: "a" }], {
    moving: [thing({ cy: 698 })],
  });
  atLine.tick(1000);
  assert.deepEqual(atLine.calls.key, [["a", 40]]);
});

test("arrives burns an object more than 60 ms past the line instead of acting late", () => {
  // Centre y=670 at 1000 units/s: 730 is exactly 60 ms past (still fires);
  // 731 is 61 ms past, so it is marked done and dropped.
  const area = { x: 0, y: 620, w: 100, h: 100 };
  const late = harness([{ area, when: "arrives", key: "a" }], {
    moving: [thing({ id: 6, cy: 730 })],
  });
  late.tick(1000);
  assert.deepEqual(late.calls.key, [["a", 40]]);
  assert.deepEqual(late.calls.note, ["a at 50,730"]);

  const burned = harness([{ area, when: "arrives", key: "a" }], {
    moving: [thing({ id: 7, cy: 731 })],
  });
  burned.tick(1000);
  assert.deepEqual(burned.calls.key, []);
  burned.state.moving = [thing({ id: 7, cy: 700 })]; // same id, back at the line
  burned.tick(1100);
  assert.deepEqual(burned.calls.key, []);
  assert.deepEqual(burned.calls.note, []);
});

test("arrives ignores objects slower than 60 units/s without burning them", () => {
  const slow = harness([{ area: LANE, when: "arrives", key: "a" }], {
    moving: [thing({ id: 8, vy: 59.9 })],
  });
  slow.tick(1000);
  assert.deepEqual(slow.calls.key, []);
  slow.state.moving = [thing({ id: 8, vy: 60 })]; // same object, fast enough now
  slow.tick(1001);
  assert.deepEqual(slow.calls.key, [["a", (40 / 60) * 1000]]);

  for (const vy of [60, -60]) {
    const h = harness([{ area: LANE, when: "arrives", key: "a" }], {
      moving: [thing({ id: 9, vy, cy: 700 })],
    });
    h.tick(1000);
    assert.equal(h.calls.key.length, 1, `vy ${vy} should fire`);
  }
  for (const vy of [59.9, -59.9]) {
    const h = harness([{ area: LANE, when: "arrives", key: "a" }], {
      moving: [thing({ id: 10, vy, cy: 700 })],
    });
    h.tick(1000);
    assert.equal(h.calls.key.length, 0, `vy ${vy} should not fire`);
  }
});

test("arrives waits for an object to be at least 70 ms old", () => {
  const h = harness([{ area: LANE, when: "arrives", key: "a" }], {
    moving: [thing({ id: 11, age: 69.9 })],
  });
  h.tick(1000);
  assert.deepEqual(h.calls.key, []);
  h.state.moving = [thing({ id: 11, age: 70 })]; // same object, old enough now
  h.tick(1001);
  assert.deepEqual(h.calls.key, [["a", 40]]);

  const at70 = harness([{ area: LANE, when: "arrives", key: "a" }], {
    moving: [thing({ id: 12, age: 70 })],
  });
  at70.tick(1000);
  assert.deepEqual(at70.calls.key, [["a", 40]]);
});

test("arrives only watches its lane: a downward object's cx must be inside the area", () => {
  for (const [cx, fires] of [
    [0, true],
    [100, true],
    [-0.01, false],
    [100.01, false],
  ]) {
    const h = harness([{ area: LANE, when: "arrives", key: "a" }], {
      moving: [thing({ id: 13, cx })],
    });
    h.tick(1000);
    assert.equal(h.calls.key.length, fires ? 1 : 0, `cx=${cx}`);
  }
});

test("arrives handles horizontal motion: the area's y-range is the lane and ms uses vx", () => {
  // Lane spanning y 698..798, line at x=700, object moving right at 1000 units/s.
  const area = { x: 650, y: 698, w: 100, h: 100 };
  const right = (over = {}) =>
    harness([{ area, when: "arrives", key: "h" }], {
      moving: [
        thing({ id: 14, cx: 700, cy: 750, vx: 1000, vy: 0, w: 80, ...over }),
      ],
    });

  // The lane's y bounds are inclusive.
  for (const [cy, fires] of [
    [698, true],
    [697, false],
    [798, true],
    [798.1, false],
  ]) {
    const h = right({ cy });
    h.tick(1000);
    assert.equal(h.calls.key.length, fires ? 1 : 0, `cy=${cy}`);
  }

  // ms = (mx - cx) / |vx| * 1000: 696 is 4 ms short (fires), 695 is 5 ms short.
  let h = right({ cx: 696 });
  h.tick(1000);
  assert.equal(h.calls.key.length, 1);
  h = right({ cx: 695 });
  h.tick(1000);
  assert.equal(h.calls.key.length, 0);

  // Moving left reverses the sign of the distance.
  const left = harness([{ area, when: "arrives", key: "h" }], {
    moving: [thing({ id: 15, cx: 704, cy: 750, vx: -1000, vy: 0, w: 80 })],
  });
  left.tick(1000);
  assert.deepEqual(left.calls.key, [["h", 80]]);
  // 710 is 10 ms short, 690 is 10 ms past, 640 is exactly 60 ms past,
  // and 639 is more than 60 ms past so it is burned.
  for (const [cx, fires] of [
    [710, false],
    [690, true],
    [640, true],
    [639, false],
  ]) {
    const h = harness([{ area, when: "arrives", key: "h" }], {
      moving: [thing({ id: 15, cx, cy: 750, vx: -1000, vy: 0, w: 80 })],
    });
    h.tick(1000);
    assert.equal(h.calls.key.length, fires ? 1 : 0, `left cx=${cx}`);
  }

  // A sideways act clicks the object at its (cx, cy), not the area centre.
  const click = harness([{ area, when: "arrives" }], {
    moving: [thing({ id: 16, cx: 700, cy: 750, vx: 1000, vy: 0, w: 80 })],
  });
  click.tick(1000);
  assert.deepEqual(click.calls.click, [[700, 750]]);
  assert.deepEqual(click.calls.note, ["click at 700,750"]);
});

test("arrives handles upward motion with the same signed distance", () => {
  const up = (cy) =>
    harness([{ area: LANE, when: "arrives", key: "u" }], {
      moving: [thing({ id: 17, cy, vy: -1000 })],
    });
  // 704 is 4 ms short, 705 is 5 ms short, 760 is 60 ms short, 640 is exactly
  // 60 ms past and 639 is too late.
  for (const [cy, fires] of [
    [704, true],
    [705, false],
    [760, false],
    [640, true],
    [639, false],
  ]) {
    const h = up(cy);
    h.tick(1000);
    assert.equal(h.calls.key.length, fires ? 1 : 0, `up cy=${cy}`);
  }
});

test("arrives shifts its window by early_ms and clamps it to [-200, 400]", () => {
  // Centre y=700 at 1000 units/s. Fires when -60 <= (700 - cy) - early <= 4.
  const fires = (early_ms, cy) => {
    const h = harness([{ area: LANE, when: "arrives", key: "a", early_ms }], {
      moving: [thing({ id: 20, cy, vy: 1000 })],
    });
    h.tick(1000);
    return h.calls.key.length === 1;
  };
  assert.equal(fires(10, 686), true);
  assert.equal(fires(10, 685), false);
  assert.equal(fires(10, 690), true); // ms 0 after the shift
  assert.equal(fires(0, 690), false); // would be 10 ms early without it
  assert.equal(fires(-20, 716), true);
  assert.equal(fires(-20, 715), false);
  assert.equal(fires(9999, 296), true); // clamped to 400
  assert.equal(fires(9999, 295), false);
  assert.equal(fires(-9999, 896), true); // clamped to -200
  assert.equal(fires(-9999, 895), false);
});

// ---------------------------------------------------------------------------
// Throttle and multiple acts
// ---------------------------------------------------------------------------

test("repeatable acts are throttled to one action per 70 ms", () => {
  const h = harness(
    [{ area: { x: 0, y: 0, w: 100, h: 100 }, when: "changes" }],
    {
      motion: 0.2,
    },
  );
  h.tick(0);
  assert.equal(h.calls.click.length, 1);
  h.tick(0); // the same timestamp is still inside the window
  assert.equal(h.calls.click.length, 1);
  h.tick(69);
  assert.equal(h.calls.click.length, 1);
  h.tick(70);
  assert.equal(h.calls.click.length, 2);
  h.tick(139);
  assert.equal(h.calls.click.length, 2);
  h.tick(140);
  assert.equal(h.calls.click.length, 3);
});

test("two acts can fire on the same tick and keep separate 70 ms throttles", () => {
  const a = { area: { x: 0, y: 0, w: 100, h: 100 }, when: "changes" };
  const b = { area: { x: 500, y: 0, w: 100, h: 100 }, when: "changes" };
  const h = harness([a, b], { motion: (x) => (x < 500 ? 0.2 : 0) });
  h.tick(0);
  assert.deepEqual(h.calls.click, [[50, 50]]);
  h.state.motion = () => 0.2;
  h.tick(30);
  // b's first shot is not held back by a's throttle.
  assert.deepEqual(h.calls.click, [
    [50, 50],
    [550, 50],
  ]);
  h.tick(70);
  // a is ready again; b is not.
  assert.deepEqual(h.calls.click, [
    [50, 50],
    [550, 50],
    [50, 50],
  ]);
  h.tick(99);
  assert.equal(h.calls.click.length, 3);
  h.tick(100);
  assert.deepEqual(h.calls.click.at(-1), [550, 50]);
  assert.equal(h.calls.click.length, 4);

  // Two arrives acts can both match the same moving object's id on one tick.
  const lanes = harness(
    [
      { area: LANE, when: "arrives", key: "A" },
      { area: { x: 0, y: 652, w: 100, h: 100 }, when: "arrives", key: "B" },
    ],
    { moving: [thing({ id: 1, cy: 700 })] },
  );
  lanes.tick(1000);
  assert.deepEqual(lanes.calls.key, [
    ["a", 40],
    ["b", 40],
  ]);
  assert.equal(lanes.calls.objects.length, 1); // one moving scan for all arrives acts
  assert.deepEqual(lanes.calls.note, ["a at 50,700", "b at 50,700"]);
});

// ---------------------------------------------------------------------------
// appears, color and changes
// ---------------------------------------------------------------------------

test("appears: objects() is asked for the area and each new object is clicked once", () => {
  const area = { x: 10, y: 20, w: 30, h: 40 };
  const h = harness([{ area, when: "appears" }], {
    moving: [{ id: 1, cx: 5, cy: 6 }],
  });
  h.tick(1000);
  assert.deepEqual(h.calls.objects, [[10, 20, 30, 40, { min: 10, moving: true }]]);
  assert.deepEqual(h.calls.click, [[5, 6]]);
  assert.deepEqual(h.calls.key, []);
  assert.deepEqual(h.calls.note, ["click appeared 5,6"]);

  h.tick(1100);
  assert.equal(h.calls.click.length, 1); // same id: no second click
  h.state.moving = [
    { id: 1, cx: 5, cy: 6 },
    { id: 2, cx: 7, cy: 8 },
  ];
  h.tick(1200);
  assert.equal(h.calls.click.length, 2);
  assert.deepEqual(h.calls.click[1], [7, 8]);
  assert.equal(h.calls.note[1], "click appeared 7,8");
  assert.equal(h.calls.objects.length, 3); // objects() is asked on every tick
});

test("appears: a key press is held for 40 ms and the note names the object", () => {
  const area = { x: 10, y: 20, w: 30, h: 40 };
  const h = harness([{ area, when: "appears", key: "Enter" }], {
    moving: [{ id: 9, cx: 12.4, cy: 13.6 }],
  });
  h.tick(0);
  assert.deepEqual(h.calls.key, [["enter", 40]]);
  assert.deepEqual(h.calls.click, []);
  assert.deepEqual(h.calls.note, ["enter appeared 12,14"]);
  assert.deepEqual(h.calls.objects, [[10, 20, 30, 40, { min: 10, moving: true }]]);
});

test("color: a pixel within 40 per channel clicks the centre and repeats every 70 ms", () => {
  const area = { x: 100, y: 200, w: 20, h: 40 }; // centre 110, 220
  const near = harness([{ area, when: "color", color: [100, 150, 200] }], {
    color: [140, 110, 160], // exactly 40 off on every channel
  });
  near.tick(0);
  assert.deepEqual(near.calls.px, [[110, 220]]);
  assert.deepEqual(near.calls.click, [[110, 220]]);
  assert.deepEqual(near.calls.note, ["click color 140,110,160"]);
  assert.equal(near.calls.objects.length, 0);
  assert.equal(near.calls.motion.length, 0);
  near.tick(69);
  assert.equal(near.calls.click.length, 1);
  near.tick(70);
  assert.equal(near.calls.click.length, 2);
  near.tick(140);
  assert.equal(near.calls.click.length, 3);

  const far = harness([{ area, when: "color", color: [100, 150, 200] }], {
    color: [141, 110, 160], // 41 off in red
  });
  far.tick(0);
  assert.deepEqual(far.calls.click, []);
  far.state.color = [100, 150, 241]; // 41 off in blue
  far.tick(1);
  assert.deepEqual(far.calls.click, []);
  far.state.color = [60, 150, 200]; // exactly -40 still matches
  far.tick(2);
  assert.equal(far.calls.click.length, 1);

  const keyed = harness(
    [{ area, when: "color", color: [0, 0, 0], key: "Space" }],
    {
      color: [40, 40, 40],
    },
  );
  keyed.tick(0);
  assert.deepEqual(keyed.calls.key, [["space", 40]]);
  assert.deepEqual(keyed.calls.click, []);
  assert.deepEqual(keyed.calls.note, ["space color 40,40,40"]);
  assert.deepEqual(keyed.calls.px, [[110, 220]]);
});

test("changes: only motion strictly above 0.15 counts, and it repeats every 70 ms", () => {
  const area = { x: 1, y: 2, w: 3, h: 4 }; // centre 2.5, 4
  const idle = harness([{ area, when: "changes" }], { motion: 0.15 });
  idle.tick(0);
  assert.deepEqual(idle.calls.motion, [[1, 2, 3, 4]]);
  assert.deepEqual(idle.calls.click, []);
  assert.equal(idle.calls.objects.length, 0);
  assert.equal(idle.calls.px.length, 0);

  const h = harness([{ area, when: "changes" }], { motion: 0.1500001 });
  h.tick(0);
  assert.deepEqual(h.calls.click, [[2.5, 4]]);
  assert.deepEqual(h.calls.note, ["click changed"]);
  h.tick(69);
  assert.equal(h.calls.click.length, 1);
  h.tick(70);
  assert.equal(h.calls.click.length, 2);
  h.tick(140);
  assert.equal(h.calls.click.length, 3);
  assert.equal(h.calls.objects.length, 0);
  assert.equal(h.calls.px.length, 0);

  const keyed = harness([{ area, when: "changes", key: "D" }], { motion: 0.2 });
  keyed.tick(0);
  assert.deepEqual(keyed.calls.key, [["d", 40]]);
  assert.deepEqual(keyed.calls.click, []);
  assert.deepEqual(keyed.calls.note, ["d changed"]);
});

// ---------------------------------------------------------------------------
// Embedding safety
// ---------------------------------------------------------------------------

test("JSON escaping: quotes, backslashes, newlines and U+2028 survive without injection", () => {
  const nasty =
    'x"\\\n\u2028\u2029]); globalThis.__liveRuleInjected = true; //';
  delete globalThis.__liveRuleInjected;
  try {
    const h = harness(
      [{ area: { x: 0, y: 0, w: 10, h: 10 }, when: "changes", key: nasty }],
      { motion: 0.2 },
    );
    const expected = nasty.toLowerCase();
    assert.equal(h.parsed[0].key, expected);
    assert.equal(h.compiled[0].key, expected);
    assert.ok(h.parsed[0].key.includes("\\"));
    assert.ok(h.parsed[0].key.includes("\n"));
    assert.ok(h.parsed[0].key.includes("\u2028"));
    assert.ok(h.parsed[0].key.includes("\u2029"));
    // The escaped newline stays inside the literal; the rule's first line is intact.
    assert.ok(h.rule.split("\n")[0].endsWith("done=new Set();"));
    assert.equal(globalThis.__liveRuleInjected, undefined);

    h.tick(0);
    assert.deepEqual(h.calls.key, [[expected, 40]]);
    assert.equal(globalThis.__liveRuleInjected, undefined);

    // The literal's own closing text inside a key is not a delimiter.
    const trickyKey = ", next=acts.map(()=>0), done=new Set();";
    const tricky = harness(
      [
        {
          area: { x: 0, y: 0, w: 10, h: 10 },
          when: "changes",
          key: trickyKey,
        },
      ],
      { motion: 0.2 },
    );
    assert.equal(tricky.parsed[0].key, trickyKey.toLowerCase());
    assert.equal(tricky.compiled[0].key, trickyKey.toLowerCase());
    tricky.tick(0);
    assert.deepEqual(tricky.calls.key, [[trickyKey.toLowerCase(), 40]]);
  } finally {
    delete globalThis.__liveRuleInjected;
  }
});

test("liveRule rejects string and non-numeric color values for when:color", () => {
  for (const color of [
    "red",
    [255, "x", 0],
    [-1, 0, 0],
    [0, 256, 0],
    [true, 0, 0],
    [null, 0, 0],
    ["", 0, 0],
  ]) {
    assert.throws(() => liveRule([{ area: LANE, when: "color", color }]), {
      message: /^when:color needs color \[r,g,b\]\.$/,
    });
  }
  const [ok] = readActs(
    liveRule([{ area: LANE, when: "color", color: ["10", 20, "30"] }]),
  );
  assert.deepEqual(ok.color, [10, 20, 30]);
});

test("throttle does not burn a second object on the same tick in appears or arrives", () => {
  const area = { x: 10, y: 20, w: 30, h: 40 };
  const h = harness([{ area, when: "appears" }], {
    moving: [
      { id: 1, cx: 15, cy: 25 },
      { id: 2, cx: 25, cy: 35 },
    ],
  });
  h.tick(1000);
  assert.deepEqual(h.calls.click, [[15, 25]]);
  h.tick(1050); // still throttled, object 2 must stay eligible
  assert.deepEqual(h.calls.click, [[15, 25]]);
  h.tick(1070); // throttle cleared, object 2 now fires
  assert.deepEqual(h.calls.click, [
    [15, 25],
    [25, 35],
  ]);

  const a = harness([{ area: LANE, when: "arrives", key: "d" }], {
    moving: [
      thing({ id: 1, cy: 700, vy: 1000 }),
      thing({ id: 2, cy: 700, vy: 1000 }),
    ],
  });
  a.tick(1000);
  assert.equal(a.calls.key.length, 1);
  // Still within 60ms window when throttle clears at +70ms -> wait, at 1000 u/s
  // 70ms later would be 70 units past; test with slower object (500 u/s) so
  // 70ms later it is only 35 units (70ms -> wait, ms = left/|v|*1000) past:
  const slow = harness([{ area: LANE, when: "arrives", key: "d" }], {
    moving: [
      thing({ id: 1, cy: 700, vy: 1000 }),
      thing({ id: 2, cy: 650, vy: 1000 }), // 50ms later, arrives at t=1050
    ],
  });
  slow.tick(1000);
  assert.equal(slow.calls.key.length, 1);
  slow.state.moving = [thing({ id: 2, cy: 700, vy: 1000 })];
  slow.tick(1050); // throttled (t < 1070), must NOT burn id 2
  assert.equal(slow.calls.key.length, 1);
  slow.state.moving = [thing({ id: 2, cy: 720, vy: 1000 })]; // 20ms past, still <= 60ms
  slow.tick(1070);
  assert.equal(slow.calls.key.length, 2);
});

test("arrives triggers tall elongated hold objects when their leading head arrives and holds for full length", () => {
  // Lane target line at my=715; a 340-unit-tall hold note (w=53) has head center at bottom - 13.25.
  // When bottom=728.25 (cy=558.25, top=388.25), head center is right at 715 even though cy is 157 units above!
  const lane = { x: 334, y: 700, w: 54, h: 30 };
  const h = harness([{ area: lane, when: "arrives", key: "d" }], {
    moving: [
      thing({
        id: 50,
        cx: 361,
        cy: 558.25,
        top: 388.25,
        bottom: 728.25,
        left: 334.5,
        right: 387.5,
        w: 53,
        h: 340,
        vy: 680,
      }),
    ],
  });
  h.tick(1000);
  assert.equal(h.calls.key.length, 1);
  assert.equal(h.calls.key[0][0], "d");
  assert.equal(h.calls.key[0][1], 500); // 340 / 680 * 1000 ms hold!
  assert.equal(h.calls.note[0], "d at 361,715");

  // A normal tap note (w=53, h=21) still fires at exact cy (bottom - 10.5 === cy).
  const tap = harness([{ area: lane, when: "arrives", key: "d" }], {
    moving: [
      thing({
        id: 51,
        cx: 361,
        cy: 715,
        top: 704.5,
        bottom: 725.5,
        left: 334.5,
        right: 387.5,
        w: 53,
        h: 21,
        vy: 680,
      }),
    ],
  });
  tap.tick(1000);
  assert.equal(tap.calls.key.length, 1);
  assert.equal(tap.calls.key[0][1], 35);
});

test("arrives ignores hit flashes born at or past the target line (sy/sx approach check)", () => {
  const lane = { x: 420, y: 736, w: 80, h: 60 }; // my = 766
  const h = harness([{ area: lane, when: "arrives", key: "f" }], {
    moving: [
      // Flash born at y=780 (already past my=766), drifting downward
      thing({ id: 70, cx: 460, cy: 790, sy: 780, sx: 460, top: 775, bottom: 805, w: 70, h: 30, vy: 500, age: 80 }),
    ],
  });
  h.tick(1000);
  assert.equal(h.calls.key.length, 0);

  // Real note born at y=120 approaching my=766 fires cleanly
  h.state.moving = [
    thing({ id: 71, cx: 460, cy: 766, sy: 120, sx: 460, top: 754, bottom: 778, w: 70, h: 24, vy: 830, age: 200 }),
  ];
  h.tick(1100);
  assert.equal(h.calls.key.length, 1);
});

test("arrives honours host lead_ms and live tail-tracking release() for long hold notes", () => {
  const lane = { x: 420, y: 736, w: 80, h: 60 }; // my = 766
  const rule = liveRule([{ area: lane, when: "arrives", key: "f" }]);
  const keys = [];
  const releases = [];
  let moving = [];
  const fn = new Function(
    "objects", "px", "motion", "key", "release", "click", "note", "lead_ms",
    `${rule}\nreturn tick;`,
  );
  const tick = fn(
    () => moving, () => [0, 0, 0], () => 0,
    (k, ms) => keys.push([k, ms]),
    (k) => releases.push(k),
    () => {}, () => {}, 32,
  );

  // At vy=1000 and lead_ms=32, head at 766 - 32 = 734 triggers immediately (bottom = 734 + 17.5 = 751.5).
  // Long hold note taller than screen: top clipped at 110 (len=641.5), holds past initial estimate!
  moving = [thing({ id: 90, cx: 460, cy: 430, sy: 120, top: 110, bottom: 751.5, w: 70, h: 641.5, vy: 1000, age: 400 })];
  tick(1000);
  assert.deepEqual(keys, [["f", 3000]]);
  assert.deepEqual(releases, []);

  // Even 500ms later, top is STILL clipped at 110 and ID changed to 91 (no double press, no early release!)
  moving = [thing({ id: 91, cx: 460, cy: 444, sy: 120, top: 110, bottom: 778, w: 70, h: 668, vy: 0, age: 100 })];
  tick(1500);
  assert.equal(keys.length, 1);
  assert.equal(releases.length, 0);

  // Tail finally enters and approaches line: top=700 (66ms away minus 32ms lead = 34ms > 8 -> still holding)
  moving = [thing({ id: 91, cx: 460, cy: 739, sy: 120, top: 700, bottom: 778, w: 70, h: 78, vy: 1000, age: 300 })];
  tick(2000);
  assert.equal(releases.length, 0);

  // Tail reaches 728 (38ms away minus 32ms lead = 6ms <= 8 -> release!)
  moving = [thing({ id: 91, cx: 460, cy: 753, sy: 120, top: 728, bottom: 778, w: 70, h: 50, vy: 1000, age: 328 })];
  tick(2028);
  assert.deepEqual(releases, ["f"]);
  assert.equal(keys.length, 1);
});

test("hold tail tracker ignores thin or opposite-moving UI bars and respects 2800ms safety cap", () => {
  const lane = { x: 580, y: 690, w: 95, h: 130 }; // my = 755, includes sidebar at x=662
  const rule = liveRule([{ area: lane, when: "arrives", key: "k" }]);
  const keys = [];
  const releases = [];
  let moving = [];
  const fn = new Function(
    "objects", "px", "motion", "key", "release", "click", "note", "lead_ms",
    `${rule}\nreturn tick;`,
  );
  const tick = fn(
    () => moving, () => [0, 0, 0], () => 0,
    (k, ms) => keys.push([k, ms]),
    (k) => releases.push(k),
    () => {}, () => {}, 16,
  );

  // Start a 300ms hold note (w=73, h=240, vy=800)
  moving = [thing({ id: 100, cx: 617, cy: 640, sy: 120, top: 520, bottom: 760, w: 73, h: 240, vy: 800, age: 400 })];
  tick(1000);
  assert.deepEqual(keys, [["k", 3000]]);

  // Hold note is gone, ONLY thin upward-moving fever meter (w=3, vy=-242) remains at x=662
  moving = [thing({ id: 101, cx: 662, cy: 678, sy: 746, top: 610, bottom: 746, w: 3, h: 136, vy: -242, age: 500 })];
  tick(1350); // past until (1300) and >100ms unseen -> must release immediately!
  assert.deepEqual(releases, ["k"]);

  // Next real K note fires cleanly right afterward!
  moving = [thing({ id: 102, cx: 617, cy: 750, sy: 120, top: 738, bottom: 762, w: 73, h: 24, vy: 800, age: 300 })];
  tick(1500);
  assert.equal(keys.length, 2);
});

test("appears supports moving+color isolation over busy backgrounds and delay_ms oldest-first clicking", () => {
  const field = { x: 80, y: 150, w: 840, h: 750 };
  const h = harness(
    [{ area: field, when: "appears", color: [255, 255, 255], delay_ms: 400 }],
    {
      moving: [
        { id: 2, cx: 485, cy: 525, age: 350 }, // newer circle
        { id: 1, cx: 367, cy: 555, age: 420 }, // older circle ready!
      ],
    },
  );
  h.tick(1000);
  assert.deepEqual(h.calls.objects, [
    [80, 150, 840, 750, { min: 20, moving: true, color: [255, 255, 255], near: 45 }],
  ]);
  // Clicks older circle 1 first; circle 2 is not yet 400ms old
  assert.deepEqual(h.calls.click, [[367, 555]]);

  // 100ms later circle 2 is 450ms old -> clicks circle 2 cleanly
  h.state.moving = [
    { id: 1, cx: 367, cy: 555, age: 520 },
    { id: 2, cx: 485, cy: 525, age: 450 },
  ];
  h.tick(1100);
  assert.deepEqual(h.calls.click, [
    [367, 555],
    [485, 525],
  ]);
});

test("arrives projects angled 3D-perspective paths (vx) and uses Newtonian acceleration (ay)", () => {
  // Angled outer 3D lane whose hit box at y=800 is x=200..280 (center 240).
  // Object is at cx=270, cy=720 moving down-left (vx=-300, vy=800, ay=2000).
  // Linear t = 80/800 = 0.1s; with ay=2000, tHit = (-800 + sqrt(640000 + 320000))/2000 = 89.9ms -> proj cx = 243 (inside 200..280!).
  const lane = { x: 200, y: 780, w: 80, h: 40 }; // my = 800
  const h = harness([{ area: lane, when: "arrives", key: "d", early_ms: 90 }], {
    moving: [
      thing({ id: 200, cx: 282, cy: 720, vx: -300, vy: 800, ay: 2000, w: 60, h: 20, age: 200 }),
    ],
  });
  // Without projection, cx=282 would be OUTSIDE x=200..280! With projection (282 - 300*0.09 = 255) + ay, it hits!
  h.tick(1000);
  assert.equal(h.calls.key.length, 1);
  assert.equal(h.calls.key[0][0], "d");
});

test("converges clicks 2D targets only when ring() closes onto the target border", () => {
  const field = { x: 80, y: 120, w: 840, h: 780 };
  const rule = liveRule([{ area: field, when: "converges", color: [255, 255, 255] }]);
  const clicks = [];
  let moving = [
    { id: 1, cx: 367, cy: 555, w: 94, h: 140, age: 200 },
    { id: 2, cx: 485, cy: 525, w: 94, h: 140, age: 100 },
    { id: 3, cx: 300, cy: 200, w: 15, h: 12, age: 200 }, // tiny spark -> ignored
  ];
  let ringVal = (cx) => (cx < 400 ? 0.2 : 0.1);
  const fn = new Function(
    "objects", "px", "motion", "ring", "click", "key", "note",
    `${rule}\nreturn tick;`,
  );
  const tick = fn(
    () => moving, () => [0, 0, 0], () => 0,
    (cx, cy, rx, ry) => ringVal(cx, cy, rx, ry),
    (x, y) => clicks.push([x, y]),
    () => {}, () => {},
  );

  tick(1000);
  assert.deepEqual(clicks, []); // rings still wide -> waits

  ringVal = (cx) => (cx < 400 ? 0.85 : 0.25); // circle 1 ring converged!
  tick(1300);
  assert.deepEqual(clicks, [[367, 555]]);

  ringVal = () => 0.85; // circle 2 ring now converged!
  tick(1600);
  assert.deepEqual(clicks, [[367, 555], [485, 525]]);
});

test("color checks 3-of-4 inner quadrants when center hits text, without tripping on thin edges", () => {
  const box = { x: 400, y: 400, w: 100, h: 100 }; // center (450,450), quadrants at (425/475, 425/475)
  // Case 1: White text dead center on a black tile -> 4/4 inner quadrants are black -> clicks!
  const textOnBlack = harness([{ area: box, when: "color", color: [0, 0, 0] }], {
    color: (x, y) => (x === 450 && y === 450 ? [255, 255, 255] : [5, 5, 5]),
  });
  textOnBlack.tick(1000);
  assert.deepEqual(textOnBlack.calls.click, [[450, 450]]);

  // Case 2: White tile with only 1 dark quadrant noise -> 1/4 < 3 -> does NOT click white tile!
  const whiteTile = harness([{ area: box, when: "color", color: [0, 0, 0] }], {
    color: (x, y) => (x === 425 && y === 425 ? [0, 0, 0] : [255, 255, 255]),
  });
  whiteTile.tick(1000);
  assert.deepEqual(whiteTile.calls.click, []);
});

test("color over a large board area locates and clicks verified solid colored tiles inside it", () => {
  const board = { x: 296, y: 148, w: 396, h: 600 };
  const h = harness([{ area: board, when: "color", color: [0, 0, 0] }], {
    visible: [
      { id: 1, x: 296, y: 598, w: 99, h: 150, cx: 345, cy: 673 }, // real black tile
      { id: 2, x: 296, y: 148, w: 396, h: 600, cx: 494, cy: 448 }, // hollow gridline spanning white tiles
    ],
    // Real tile center (345,673) is black; hollow gridline center (494,448) is white
    color: (x, y) => (x < 395 && y > 598 ? [0, 0, 0] : [255, 255, 255]),
  });
  h.tick(1000);
  assert.deepEqual(h.calls.click, [[345, 673]]);
});

test("converges with optical-flow converge() predicts exact convergence timing and smoothly drags via flowAt()", () => {
  const rule = liveRule([{ area: { x: 40, y: 150, w: 920, h: 800 }, when: "converges" }]);
  const downs = [], moves = [], ups = [];
  let list = [];
  let flow = null;
  const fn = new Function(
    "objects", "px", "motion", "ring", "converge", "flowAt", "click", "down", "move", "up", "key", "note", "lead_ms",
    `${rule}\nreturn tick;`,
  );
  const tick = fn(
    () => [], () => [0, 0, 0], () => 0, () => 0,
    () => list,
    () => flow,
    () => {},
    (x, y) => downs.push([x, y]),
    (x, y) => moves.push([x, y]),
    (x, y) => ups.push([x, y]),
    () => {}, () => {}, 16,
  );

  // Target 1 still 120ms from converging -> waits
  list = [{ id: 1, cx: 240, cy: 695, rx: 45, ry: 68, r: 14, meanR: 25, converging: 1, msToHit: 120, age: 200 }];
  tick(1000);
  assert.deepEqual(downs, []);

  // Target 1 within lead_ms (msToHit=20 -> 20-16 = 4 <= 6) -> down()!
  list = [{ id: 1, cx: 240, cy: 695, rx: 45, ry: 68, r: 14, meanR: 15, converging: 1, msToHit: 20, age: 300 }];
  tick(1100);
  assert.deepEqual(downs, [[240, 695]]);
  assert.deepEqual(ups, []);

  // Local temporal flow glides smoothly left -> move() follows smoothly!
  list = [{ id: 3, cx: 320, cy: 553, rx: 45, ry: 68, r: 14, meanR: 36, converging: 1, msToHit: 400, age: 100 }];
  flow = { cx: 210, cy: 700, count: 28 };
  tick(1140);
  assert.equal(moves.length, 1);
  assert.ok(moves[0][0] < 230);
  assert.deepEqual(ups, []);

  // Flow glides further left
  flow = { cx: 180, cy: 708, count: 24 };
  tick(1180);
  assert.equal(moves.length, 2);
  assert.ok(moves[1][0] < moves[0][0]);
  assert.deepEqual(ups, []);

  // Motion pauses briefly (60ms, e.g. slider reversal) -> stays held since moved=true (lostMs=110)
  flow = null;
  tick(1240);
  assert.equal(ups.length, 0);
  // Motion stays gone past 110ms debounce -> up() releases cleanly
  tick(1295);
  assert.equal(ups.length, 1);
});

test("color auto-evicts cDead spots when the pixel changes color", () => {
  const board = { x: 300, y: 246, w: 392, h: 603 };
  let isBlack = true;
  const h = harness([{ area: board, when: "color", color: [0, 0, 0] }], {
    visible: [{ id: 1, x: 460, y: 460, w: 98, h: 140, cx: 509, cy: 530 }],
    color: () => (isBlack ? [0, 0, 0] : [255, 255, 255]),
    motion: () => 0,
  });
  // Two inert clicks (>=160ms apart) blacklist (509,530) in cDead
  h.tick(1000);
  h.tick(1170);
  h.tick(1340);
  assert.equal(h.calls.click.length, 2);
  h.tick(1520);
  assert.equal(h.calls.click.length, 2); // still blacklisted while unchanged

  // Screen flips white, then a brand-new black tile appears at (509,530) -> cDead evicted immediately!
  isBlack = false;
  h.tick(1600);
  isBlack = true;
  h.tick(1670);
  assert.equal(h.calls.click.length, 3);
});

test("converges deduplicates flowAt seq on duplicate frames and gates nextReady on next[i]", () => {
  const code = liveRule([{ area: { x: 20, y: 120, w: 960, h: 860 }, when: "converges" }]);
  let list = [];
  let flow = null;
  const downs = [], moves = [], ups = [];
  const tick = new Function(
    "objects", "px", "find", "motion", "ring", "converge", "flowAt", "key", "release", "click", "down", "move", "up", "note", "stop", "lead_ms",
    `${code}\nreturn tick;`,
  )(
    () => [], () => [0, 0, 0], () => ({ n: 0 }), () => 0, () => 0,
    () => list, () => flow,
    () => {}, () => {}, () => {},
    (x, y) => downs.push([x, y]),
    (x, y) => moves.push([x, y]),
    (x, y) => ups.push([x, y]),
    () => {}, () => {}, 16,
  );

  // Target 1 arrives at t=1000
  list = [{ id: 1, cx: 400, cy: 500, rx: 45, ry: 68, r: 16, meanR: 16, converging: 1, msToHit: 18, age: 300 }];
  tick(1000);
  assert.equal(downs.length, 1);

  // Duplicate flowAt seq=10 on 120Hz twin frames moves only once and does not refresh seen
  list = [{ id: 2, cx: 600, cy: 500, rx: 45, ry: 68, r: 16, meanR: 16, converging: 1, msToHit: 18, age: 300 }];
  flow = { cx: 425, cy: 500, count: 20, seq: 10 };
  tick(1010);
  assert.equal(moves.length, 1);
  // At t=1025 (25ms after down, still < next[i]=1030): nextReady must NOT release prematurely while throttled!
  tick(1025);
  assert.equal(moves.length, 1, "duplicate seq=10 should not emit a second move");
  assert.equal(ups.length, 0, "should not release for nextReady while next[i] throttle is active");

  // At t=1032 (>= next[i]=1030): releases cleanly and fires target 2 immediately
  tick(1032);
  assert.equal(ups.length, 1);
  assert.equal(downs.length, 2);
});

test("arrives triggers both overlapped lanes for a merged wide 3D chord blob", () => {
  const lane1 = { x: 200, y: 780, w: 120, h: 40 };
  const lane2 = { x: 320, y: 780, w: 120, h: 40 };
  const h = harness([
    { area: lane1, when: "arrives", key: "d" },
    { area: lane2, when: "arrives", key: "f" },
  ], {
    // Wide merged chord spanning both lane1 (200..320) and lane2 (320..440), centered at x=320, arriving at my=800
    moving: [thing({ id: 70, cx: 320, cy: 799, w: 220, h: 30, left: 210, right: 430, top: 784, bottom: 814, vy: 800, sy: 300, age: 250 })],
  });
  h.tick(1000);
  assert.deepEqual(h.calls.key.map((k) => k[0]).sort(), ["d", "f"]);
});

test("arrives hold tail tracker prefers crossing bar over upstream tap note without burning the tap note", () => {
  const lane = { x: 200, y: 780, w: 100, h: 40 };
  let cur = [
    thing({ id: 81, cx: 250, cy: 718, w: 80, h: 200, left: 210, right: 290, top: 618, bottom: 818, vy: 600, sy: 200, age: 250 }),
  ];
  const keys = [], releases = [];
  const rule = liveRule([{ area: lane, when: "arrives", key: "d" }]);
  const tick = new Function(
    "objects", "px", "motion", "key", "release", "click", "note", "lead_ms",
    `${rule}\nreturn tick;`,
  )(
    () => cur, () => [0, 0, 0], () => 0,
    (k, ms) => keys.push([k, ms]),
    (k) => releases.push(k),
    () => {}, () => {}, 0,
  );
  tick(1000);
  assert.equal(keys.length, 1, "hold bar triggers key down");
  assert.equal(releases.length, 0);

  // At t=1150, hold bar id=81 is finishing (top=770, bottom=820) while a NEW tap note id=82 approaches upstream (bottom=770, top=740).
  cur = [
    thing({ id: 81, cx: 250, cy: 795, w: 80, h: 50, left: 210, right: 290, top: 770, bottom: 820, vy: 600, sy: 200, age: 400 }),
    thing({ id: 82, cx: 250, cy: 755, w: 80, h: 30, left: 210, right: 290, top: 740, bottom: 770, vy: 600, sy: 200, age: 200 }),
  ];
  tick(1150);
  assert.equal(releases.length, 0, "still holding id=81");

  // At t=1200, hold bar id=81 tail arrives at hit line (top=798 -> tailMs <= 8) -> releases cleanly!
  cur = [
    thing({ id: 81, cx: 250, cy: 815, w: 80, h: 34, left: 210, right: 290, top: 798, bottom: 832, vy: 600, sy: 200, age: 450 }),
    thing({ id: 82, cx: 250, cy: 785, w: 80, h: 30, left: 210, right: 290, top: 770, bottom: 800, vy: 600, sy: 200, age: 250 }),
  ];
  tick(1200);
  assert.equal(releases.length, 1, "hold id=81 released on tail");

  // At t=1255 (past 50ms release cooldown), upstream tap note id=82 arrives at my=800 and fires without being burned!
  cur = [
    thing({ id: 82, cx: 250, cy: 799, w: 80, h: 30, left: 210, right: 290, top: 784, bottom: 814, vy: 600, sy: 200, age: 305 }),
  ];
  tick(1255);
  assert.equal(keys.length, 2, "following tap note id=82 fires cleanly without being burned");
});

test("color board mode bursts distinct solid tiles at 16ms and instantly unlocks on repaint", () => {
  const board = { x: 300, y: 246, w: 392, h: 603 };
  const tiles = new Map([
    ["350,700", true],
    ["450,550", true],
    ["550,400", true],
  ]);
  const isBlackAt = (x, y) => {
    for (const [k, on] of tiles) {
      if (!on) continue;
      const [tx, ty] = k.split(",").map(Number);
      if (Math.abs(x - tx) <= 40 && Math.abs(y - ty) <= 60) return true;
    }
    return false;
  };
  const visible = () => {
    const out = [];
    let id = 1;
    for (const [k, on] of tiles) {
      if (!on) continue;
      const [tx, ty] = k.split(",").map(Number);
      out.push({ id: id++, x: tx - 40, y: ty - 60, w: 80, h: 120, cx: tx, cy: ty });
    }
    return out;
  };
  const h = harness([{ area: board, when: "color", color: [0, 0, 0] }], {
    visible,
    color: (x, y) => (isBlackAt(x, y) ? [0, 0, 0] : [255, 255, 255]),
    motion: () => 0.05,
  });
  h.tick(1000); // clicks lowest tile (350,700)
  assert.equal(h.calls.click.length, 1);
  // Tile 1 hasn't repainted yet, 16ms later -> bursts distinct tile 2 (450,550)!
  h.tick(1016);
  assert.equal(h.calls.click.length, 2);
  // Tile 1 & 2 repaint white, new tile spawns -> instant click on very next tick without 70ms stall!
  tiles.set("350,700", false);
  tiles.set("450,550", false);
  h.tick(1025);
  assert.equal(h.calls.click.length, 3);
});

test("navigate learns arbitrary isometric basis vectors in <0.5s, waits for traffic, retreats on emergency, and sidesteps trees", () => {
  const code = liveRule([{ area: { x: 20, y: 120, w: 960, h: 850 }, when: "navigate" }]);
  const keys = [], notes = [], stops = [];
  let seq = 1;
  let lastKey = "";
  let stepDx = 0, stepDy = 0;
  let diffRes = { dx: 0, dy: 0, px: 500, py: 520, pdx: 0, pdy: 0, pConf: 0.9, seq: 1 };
  let stripMap = {};

  const shift = (_x, _y, _w, _h, mode) => {
    if (mode === "snap" || mode === "mid") return { seq };
    if (mode === "idle") return { dx: 0, dy: 0, dt: 0.016, seq };
    if (mode === "step") return { dx: stepDx, dy: stepDy, dt: 0.016, seq };
    if (mode === "diff") return { ...diffRes, seq };
    return { seq };
  };
  const scanStrip = (_px, _py, _fx, _fy, _rx, _ry, rowOff) =>
    stripMap[rowOff] || { v: 0, vConf: 0, hazards: [], flicker: 0, staticOcc: [0, 0, 0, 0, 0], med: [120, 190, 90], movingBins: 0, seq };

  const tick = new Function(
    "objects", "px", "find", "motion", "ring", "converge", "flowAt", "shift", "scanStrip", "key", "release", "click", "down", "move", "up", "note", "stop", "lead_ms",
    `${code}\nreturn tick;`,
  )(
    () => [], () => [0, 0, 0], () => ({ n: 0 }), () => 0, () => 0,
    () => [], () => null, shift, scanStrip,
    (k) => {
      keys.push(k);
      lastKey = k;
      // Simulate rigid-follow isometric camera shift: vR=(+40,+24), vF=(+40,-24) => bg shifts opposite!
      if (k === "arrowright") diffRes = { dx: -40, dy: -24, px: 500, py: 520, pdx: 0, pdy: 0, pConf: 0.9 };
      if (k === "arrowleft") diffRes = { dx: 40, dy: 24, px: 500, py: 520, pdx: 0, pdy: 0, pConf: 0.9 };
      if (k === "arrowup") diffRes = { dx: -40, dy: 24, px: 500, py: 520, pdx: 0, pdy: 0, pConf: 0.9 };
      if (k === "arrowdown") diffRes = { dx: 40, dy: -24, px: 500, py: 520, pdx: 0, pdy: 0, pConf: 0.9 };
    },
    () => {}, () => {}, () => {}, () => {}, () => {},
    (txt) => notes.push(txt),
    (why) => stops.push(why),
    0,
  );

  // 1. Sub-second probe: idle (0..128ms) -> arrowright (128..450ms) -> 95ms settle pause -> arrowup (545..870ms)
  tick(0);
  for (let t = 16; t <= 128; t += 16) { seq++; tick(t); }
  assert.equal(keys[0], "arrowright", "probes lateral direction first");
  stepDx = -12; stepDy = -7;
  seq++; tick(240);
  stepDx = 0; stepDy = 0;
  seq++; tick(360); seq++; tick(440); // >=300ms elapsed + >=65ms quiet -> enters probePause
  seq++; tick(545); // >=95ms settle pause -> fires arrowup!
  assert.equal(keys[1], "arrowup", "probes forward direction second");
  stepDx = -12; stepDy = 7;
  seq++; tick(660);
  stepDx = 0; stepDy = 0;
  seq++; tick(780); seq++; tick(860); // settles probeF -> learned!
  assert.ok(notes.some((n) => n.includes("learned") && n.includes("vF=40,-24") && n.includes("vR=40,24")), "learned exact isometric basis: " + notes.join("; "));

  // 2. Road ahead (row 1) has oncoming car at s=-1.0 moving +4 tiles/s -> MUST wait (no forward hop!)
  const countBefore = keys.length;
  stripMap = {
    1: { v: 4.0, vConf: 0.9, hazards: [[-1.2, -0.3]], flicker: 0, staticOcc: [0, 0, 0, 0, 0], med: [80, 80, 90], movingBins: 10, seq: 99 },
  };
  seq++; tick(900);
  seq++; tick(916);
  assert.equal(keys.length, countBefore, "must wait while car sweeps across next cell");

  // 3. Car passes to s=[+0.8, +2.0] moving away (+4 tiles/s) -> tail-gates cleanly with arrowup!
  stripMap = {
    1: { v: 4.0, vConf: 0.9, hazards: [[0.8, 2.0]], flicker: 0, staticOcc: [0, 0, 0, 0, 0], med: [80, 80, 90], movingBins: 10, seq: 100 },
  };
  seq++; tick(1000); // >70ms since firstSeen(900) -> settled!
  assert.equal(keys.at(-1), "arrowup", "tail-gates behind passing vehicle immediately");

  // Finish hop onto road (row 2)
  seq++; tick(1240); seq++; tick(1315);
  // 4. Now standing on moving road (row 0) with incoming car AND row 1 blocked -> emergency retreat arrowdown!
  stripMap = {
    0: { v: 4.0, vConf: 0.9, hazards: [[-1.4, -0.5]], flicker: 0, staticOcc: [0, 0, 0, 0, 0], med: [80, 80, 90], movingBins: 10, seq: 101 },
    1: { v: 0, vConf: 0, hazards: [], flicker: 0, staticOcc: [0, 0, 0.9, 0, 0], med: [120, 190, 90], movingBins: 0, seq: 101 },
  };
  seq++; tick(1340);
  assert.equal(keys.at(-1), "arrowdown", "emergency retreats when endangered on road and forward is blocked");
  assert.equal(stops.length, 0);
});
