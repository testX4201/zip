const test = require("node:test");
const assert = require("node:assert/strict");
const { runJob, inspect } = require("../engine.cjs");
const { LocalCommands } = require("../../app/commands");
const target = {
  pid: 15,
  name: "Fixture",
  bundle: "local.fixture",
  bounds: { x: 81, y: 12, width: 600, height: 400 },
};
const question = { text: "click the blue button", model: "fixture", target };
const click = { action: "click", x: 250, y: 500, effect: "none" };
function rig() {
  const events = [],
    inputs = [],
    frames = [],
    notifications = [],
    commands = new LocalCommands();
  let cursor = { x: 1, y: 2 },
    focus = "a",
    planned = [click],
    patchDelta = false,
    accept = true,
    controlSnapshot = null,
    frontPid = 15,
    expectedMax = 1,
    n = 0;
  const native = {
    permitted: () => true,
    controls: () => controlSnapshot,
    front: () => ({ pid: frontPid }),
    focus: () => ({
      window: focus,
      frame: target.bounds,
      field: { id: "editor" },
    }),
    cursor: async () => cursor,
    open: async (name) => inputs.push(["open", name]),
    driver: {
      strokes: () => 0,
      clicks: () => 0,
      typing: () => false,
      pressing: () => false,
      move: (p) => {
        cursor = p;
        inputs.push(["move", p]);
      },
      press: (k) => inputs.push(["press", k]),
      type: (s) => inputs.push(["type", s.join("")]),
      click: (pt, but, count) => inputs.push(["click", pt, but, count]),
      scroll: (y) => inputs.push(["scroll", y]),
    },
  };
  const call = async (op, arg) => {
    events.push(op);
    if (op === "frame") {
      const frame =
        "data:image/jpeg;base64," +
        Buffer.from("frame" + frames.length).toString("base64");
      frames.push(frame);
      return frame;
    }
    if (op === "patch")
      return patchDelta && events.includes("review") ? "changed" : "same";
    if (op === "review") {
      assert.ok(arg.title);
      return accept;
    }
    if (op === "inference") {
      const { body } = arg;
      assert.equal(body.model, "fixture");
      assert.equal(body.tools[0].function.name, "desktop");
      assert.equal(
        body.tools[0].function.parameters.properties.steps.maxItems,
        expectedMax,
      );
      assert.equal(
        body.messages.at(-1).content.at(-1).image_url.url,
        frames.at(-1),
      );
      const answer =
        n++ === 0
          ? {
              role: "assistant",
              tool_calls: [
                {
                  type: "function",
                  id: "step1",
                  function: {
                    name: "desktop",
                    arguments: JSON.stringify({ steps: planned }),
                  },
                },
              ],
            }
          : { role: "assistant", content: "The window changed." };
      return {
        status: 200,
        json: {
          choices: [
            {
              message: answer,
              finish_reason: answer.tool_calls ? "tool_calls" : "stop",
            },
          ],
        },
      };
    }
    return true;
  };
  const controller = new AbortController();
  const run = (job = question, receiver = call) => {
    expectedMax = job.trust === "smart" ? 3 : 1;
    return runJob(
      job,
      native,
      receiver,
      controller.signal,
      commands,
      (op, payload) => notifications.push({ op, ...payload }),
    );
  };
  return {
    takeOver: () => {
      cursor = { x: 120, y: 30 };
    },
    run,
    native,
    inputs,
    events,
    frames,
    notifications,
    call,
    controller,
    change: () => {
      patchDelta = true;
    },
    plan: (s) => {
      planned = s;
    },
    controls: (snapshot) => {
      controlSnapshot = snapshot;
    },
    frontmost: (pid) => {
      frontPid = pid;
    },
    refuse: () => {
      accept = false;
    },
    defocus: () => {
      focus = "other";
    },
  };
}
test("Opensky recognizes local commands without a token", async () => {
  for (const s of [
    "open calculator",
    "label Hello",
    "scroll down",
    "type anything",
    "next tab",
    "press cmd+l",
  ])
    assert.equal(inspect(s).kind, "local");
  assert.equal(inspect("which invoice is first?").kind, "answer");
  assert.equal(inspect("click the blue button").kind, "agent");
  assert.equal(inspect("record 2 seconds").kind, "unsupported");
  const r = rig();
  await r.run({ text: "label Hello" });
  assert.deepEqual(r.events, ["mark"]);
  await r.run({ text: "open calculator" });
  assert.deepEqual(r.inputs, [["open", "calculator"]]);
  assert.ok(!r.events.includes("inference"));
});
test("real ChatCompletions, View, target binding and runner loop with a synthetic window", async () => {
  const r = rig();
  const a = await r.run();
  assert.equal(a.text, "The window changed.");
  assert.equal(a.applied, 1);
  assert.deepEqual(r.inputs, [
    ["move", { x: 231, y: 212 }],
    ["click", { x: 231, y: 212 }, "left", 1],
  ]);
  assert.equal(r.frames.length, 2);
  assert.notEqual(...r.frames);
  assert.equal(r.events.filter((v) => v === "review").length, 1);
});
test("refusal and cancellation leave the driver untouched", async () => {
  let r = rig();
  r.refuse();
  await assert.rejects(r.run(), /Cancelled/);
  assert.equal(r.inputs.length, 0);
  r = rig();
  await assert.rejects(
    r.run(question, async (op, v) => {
      if (op === "guard") r.controller.abort();
      return r.call(op, v);
    }),
  );
  assert.equal(r.inputs.length, 0);
});
test("changing focus, changing pixels and user takeover stop the click", async () => {
  for (const event of ["focus", "patch", "pointer"]) {
    const r = rig();
    if (event === "patch") r.change();
    await assert.rejects(
      r.run(question, async (op, v) => {
        if (op === "review" && event === "focus") r.defocus();
        if (op === "guard" && event === "pointer") r.takeOver();
        return r.call(op, v);
      }),
      /Paused/,
    );
    assert.ok(!r.inputs.some(([op]) => op === "click"));
  }
});
test("malformed or mixed tool batches fail before input", async () => {
  for (const steps of [
    [click, { action: "nope" }],
    [click, { action: "type", text: "do not type" }],
    [{ action: "click", x: -5, y: 0 }],
    [{ action: "open", text: "calculator" }],
    [{ action: "record", seconds: 3 }],
  ]) {
    const r = rig();
    r.plan(steps);
    await assert.rejects(r.run());
    assert.deepEqual(r.inputs, []);
  }
});
test("real local runner handles typing, shortcuts, scroll and follow-up", async () => {
  const r = rig();
  for (const text of [
    "type Hi, world!",
    "next tab",
    "scroll down",
    "a little more",
  ])
    await r.run({ text, target });
  assert.deepEqual(
    r.inputs.filter(([name]) => name !== "move"),
    [
      ["type", "Hi, world!"],
      ["press", "ctrl+tab"],
      ["scroll", 600],
      ["scroll", 200],
    ],
  );
  assert.ok(!r.events.includes("inference"));
});
test("the provider check only accepts the correct simulated invoice", () => {
  const { sampleDriver } = require("../engine.cjs");
  const demo = sampleDriver();
  for (const fn of [
    demo.open,
    demo.driver.type,
    demo.driver.scroll,
    demo.driver.press,
  ])
    assert.throws(() => fn("anything"), /Unsupported/);
  for (const p of [
    { x: 740, y: 148 },
    { x: 740, y: 360 },
    { x: 657, y: 255 },
  ])
    assert.throws(() => demo.driver.click(p, "left", 1), /Invalid position/);
  assert.equal(demo.didClick(), false);
  demo.driver.click({ x: 740, y: 255 }, "left", 1);
  assert.equal(demo.didClick(), true);
  assert.throws(
    () => demo.driver.click({ x: 740, y: 255 }, "left", 1),
    /Invalid position/,
  );
});
test("Zip voice prefix stays local, cancelled scroll never sends a wheel event", async () => {
  const r = rig();
  assert.equal(inspect("Hey Zip, scroll down").kind, "local");
  r.refuse();
  await assert.rejects(
    r.run({ text: "Zip, scroll down", target }),
    /Cancelled/,
  );
  assert.ok(r.events.includes("frame"));
  assert.equal(r.inputs.length, 0);
  assert.equal(r.events.includes("inference"), false);
});
const benignControls = (name = "Continue") => ({
  window: "fixture",
  controls: [
    {
      role: "button",
      id: "safe-button",
      name,
      x: 211,
      y: 199,
      width: 40,
      height: 26,
    },
  ],
});
const smartJob = (extra = {}) => ({
  ...question,
  trust: "smart",
  ...extra,
});
test("smart trust auto-runs a safe three-step batch with progress and pulse events", async () => {
  const r = rig();
  r.controls(benignControls());
  r.plan([
    { action: "click", x: 250, y: 500, effect: "none" },
    { action: "type", text: "hello" },
    { action: "scroll", dy: 300, x: 500, y: 500 },
  ]);
  const answer = await r.run(smartJob());
  assert.equal(answer.applied, 3);
  assert.equal(answer.text, "The window changed.");
  assert.deepEqual(
    r.inputs.filter(([op]) => op !== "move"),
    [
      ["click", { x: 231, y: 212 }, "left", 1],
      ["type", "hello"],
      ["scroll", 300],
    ],
  );
  assert.equal(r.events.filter((op) => op === "review").length, 0);
  const texts = r.notifications
    .filter((event) => event.op === "progress")
    .map((event) => event.text);
  assert.ok(texts.includes('Clicking "Continue"…'));
  assert.ok(texts.includes("Typing…"));
  assert.ok(texts.includes("Scrolling down…"));
  const pulse = r.notifications.find((event) => event.op === "pulse");
  assert.deepEqual({ x: pulse?.x, y: pulse?.y }, { x: 250, y: 500 });
  assert.equal(pulse?.label, "Continue");
});
test("smart trust still reviews consequential clicks and terminal enter", async () => {
  const cases = [
    {
      steps: [{ action: "click", x: 250, y: 500, effect: "none" }],
      controls: benignControls("Delete"),
      job: smartJob(),
      name: "delete-labelled control",
    },
    {
      steps: [{ action: "click", x: 700, y: 500, effect: "send" }],
      job: smartJob(),
      name: "declared send click",
    },
    {
      steps: [{ action: "press", text: "enter" }],
      job: smartJob({
        target: { ...target, bundle: "com.apple.Terminal" },
      }),
      name: "terminal enter",
    },
    {
      steps: [{ action: "click", x: 700, y: 500 }],
      job: smartJob(),
      name: "unnamed click",
    },
  ];
  for (const fixture of cases) {
    const r = rig();
    if (fixture.controls) r.controls(fixture.controls);
    r.plan(fixture.steps);
    const answer = await r.run(fixture.job);
    assert.equal(answer.text, "The window changed.", fixture.name);
    assert.equal(
      r.events.filter((op) => op === "review").length,
      1,
      fixture.name,
    );
  }
});
test("smart trust stops a batch when a consequential step is refused", async () => {
  const r = rig();
  r.refuse();
  r.plan([
    { action: "type", text: "hello" },
    { action: "press", text: "enter" },
    { action: "scroll", dy: 200, x: 500, y: 500 },
  ]);
  await assert.rejects(
    r.run(
      smartJob({
        target: { ...target, bundle: "com.apple.Terminal" },
      }),
    ),
    /Cancelled/,
  );
  assert.deepEqual(
    r.inputs.filter(([op]) => op !== "move"),
    [["type", "hello"]],
  );
  assert.ok(!r.inputs.some(([op, key]) => op === "press" && key === "enter"));
  assert.equal(r.events.filter((op) => op === "review").length, 1);
});
const displayTarget = {
  ...target,
  display: true,
  bounds: { x: 0, y: 0, width: 1200, height: 800 },
};
test("whole-display targeting avoids Zip and still halts on pointer takeover", async () => {
  const job = { ...question, hostPid: 999, target: displayTarget };
  const r = rig();
  const answer = await r.run(job);
  assert.equal(answer.text, "The window changed.");
  assert.ok(r.inputs.some(([op]) => op === "click"));
  const blocked = rig();
  blocked.frontmost(999);
  await assert.rejects(blocked.run(job), /Paused/);
  assert.deepEqual(blocked.inputs, []);
  const takeover = rig();
  await assert.rejects(
    takeover.run(job, async (op, value) => {
      if (op === "guard") takeover.takeOver();
      return takeover.call(op, value);
    }),
    /Paused/,
  );
  assert.ok(!takeover.inputs.some(([op]) => op === "click"));
});

const { pickThinking, DESTRUCTIVE_SHELL } = require("../agent.cjs");

test("inspect routes natural browser, screen, game and code prompts to agent", () => {
  for (const s of [
    "Check my discord tab",
    "Can you go to youtube and search for 3blue1brown?",
    "Play aim trainer on humanbenchmark.com",
    "Solve this problem on my screen",
    "Run a python script to factor 99991",
    "Recreate Euler's Formula in Overleaf",
    "Try gauntle.com",
  ]) {
    assert.equal(inspect(s).kind, "agent", s);
  }
  assert.equal(inspect("which invoice is first?").kind, "answer");
  assert.equal(inspect("What is the capital of Japan?").kind, "answer");
});

test("pickThinking adapts reasoning effort for hard math, coding, errors and fast tasks", () => {
  assert.equal(
    pickThinking("auto", "Check my discord tab", 0, false).reasoning_effort,
    "none",
  );
  assert.equal(
    pickThinking(
      "auto",
      "Open https://youtube.com/results?search_query=euler",
      0,
      false,
    ).reasoning_effort,
    "none",
  );
  assert.equal(
    pickThinking("auto", "Prove Euler's formula in LaTeX on Overleaf", 0, false)
      .reasoning_effort,
    "medium",
  );
  assert.equal(
    pickThinking("high", "Prove Euler's formula in LaTeX", 0, false)
      .reasoning_effort,
    "high",
  );
  assert.equal(
    pickThinking("auto", "Write a short script", 0, false).reasoning_effort,
    "medium",
  );
  assert.equal(
    pickThinking("auto", "Click next", 2, true).reasoning_effort,
    "high",
  );
  assert.equal(
    pickThinking("none", "Prove theorem", 0, true).reasoning_effort,
    "none",
  );
  assert.equal(
    pickThinking("high", "Click next", 0, false).reasoning_effort,
    "high",
  );
});

test("autonomous mode runs browser, memory, shell, paste, caption and reflex end-to-end", async () => {
  const events = [];
  const pastes = [];
  const clicks = [];
  const captions = [];
  const chromeLog = [];
  let turn = 0;
  const native = {
    permitted: () => true,
    controls: () => null,
    front: () => ({ pid: 42 }),
    focus: () => ({ window: "w", frame: displayTarget.bounds, field: null }),
    cursor: async () => ({ x: 10, y: 10 }),
    open: async () => {},
    chrome: {
      listTabs: async () => [
        {
          window: 1,
          index: 1,
          active: true,
          id: 10,
          title: "Mail",
          url: "https://mail.example",
        },
        {
          window: 1,
          index: 5,
          active: false,
          id: 15,
          title: "Discord | @Friend",
          url: "https://discord.com/channels/@me/1",
        },
      ],
      switchTab: async (a) => {
        chromeLog.push(["switch", a.query || a.index]);
        return {
          switched: true,
          index: 5,
          title: "Discord | @Friend",
          url: "https://discord.com/channels/@me/1",
        };
      },
      readPage: async () => ({
        title: "Discord",
        url: "https://discord.com",
        text: "Friend: hello!",
        interactive: [],
      }),
      openUrl: async (a) => ({ opened: true, url: a.url, index: 6, id: 16 }),
      closeTab: async () => ({ status: "closed" }),
      evalJs: async () => "ok",
    },
    shell: async (cmd) => ({ exitCode: 0, stdout: "ran:" + cmd, stderr: "" }),
    driver: {
      strokes: () => 0,
      clicks: () => 0,
      typing: () => false,
      pressing: () => false,
      move: () => {},
      press: () => {},
      type: () => {},
      click: (pt) => clicks.push(pt),
      scroll: () => {},
    },
  };
  const call = async (op, arg) => {
    events.push(op);
    if (op === "frame")
      return (
        "data:image/jpeg;base64," + Buffer.from("img" + turn).toString("base64")
      );
    if (op === "paste") {
      pastes.push(arg.text);
      return true;
    }
    if (op === "review") return false;
    if (op === "inference") {
      turn++;
      if (turn === 1) {
        // System prompt must stay frozen (no dynamic tabs) for 90%+ Fireworks KV prefix caching!
        assert.ok(!arg.body.messages[0].content.includes("Discord | @Friend"));
        const uText = Array.isArray(arg.body.messages[1].content)
          ? arg.body.messages[1].content.map((p) => p.text || "").join("\n")
          : String(arg.body.messages[1].content);
        assert.ok(uText.includes("Discord | @Friend"));
        return {
          status: 200,
          json: {
            choices: [
              {
                message: {
                  role: "assistant",
                  tool_calls: [
                    {
                      id: "c1",
                      type: "function",
                      function: {
                        name: "browser",
                        arguments: JSON.stringify({
                          action: "switch_tab",
                          query: "discord",
                        }),
                      },
                    },
                    {
                      id: "c2",
                      type: "function",
                      function: {
                        name: "caption",
                        arguments: JSON.stringify({
                          text: "Checking Discord…",
                        }),
                      },
                    },
                    {
                      id: "c3",
                      type: "function",
                      function: {
                        name: "memory",
                        arguments: JSON.stringify({
                          action: "set",
                          key: "last_tab",
                          value: "Discord",
                        }),
                      },
                    },
                  ],
                },
              },
            ],
          },
        };
      }
      if (turn === 2) {
        return {
          status: 200,
          json: {
            choices: [
              {
                message: {
                  role: "assistant",
                  tool_calls: [
                    {
                      id: "c4",
                      type: "function",
                      function: {
                        name: "shell",
                        arguments: JSON.stringify({ command: "echo hi" }),
                      },
                    },
                    {
                      id: "c5",
                      type: "function",
                      function: {
                        name: "desktop",
                        arguments: JSON.stringify({
                          steps: [
                            {
                              action: "paste",
                              text: "\\begin{theorem}E\\end{theorem}",
                            },
                          ],
                        }),
                      },
                    },
                  ],
                },
              },
            ],
          },
        };
      }
      return {
        status: 200,
        json: {
          choices: [
            {
              message: {
                role: "assistant",
                content: "Friend said hello on Discord.",
              },
            },
          ],
        },
      };
    }
    return true;
  };
  const res = await runJob(
    {
      text: "Check my discord tab",
      model: "fixture",
      target: displayTarget,
      trust: "auto",
      hostPid: 999,
    },
    native,
    call,
    new AbortController().signal,
    new LocalCommands(),
    (op, payload) => {
      if (op === "caption") captions.push(payload);
    },
  );
  assert.equal(res.text, "Friend said hello on Discord.");
  assert.equal(res.memory.last_tab, "Discord");
  assert.deepEqual(chromeLog, [["switch", "discord"]]);
  assert.deepEqual(pastes, ["\\begin{theorem}E\\end{theorem}"]);
  assert.ok(captions.some((c) => c.text === "Checking Discord…" && !c.final));
  assert.ok(
    captions.some((c) => c.text === "Friend said hello on Discord." && c.final),
  );
  assert.equal(events.filter((e) => e === "review").length, 0);
});

test("autonomous mode guards destructive shell commands with review", async () => {
  assert.ok(DESTRUCTIVE_SHELL.test("rm -rf /tmp/foo"));
  assert.ok(DESTRUCTIVE_SHELL.test("sudo reboot"));
  assert.ok(!DESTRUCTIVE_SHELL.test("python3 -c 'print(2+2)'"));
  let reviewed = 0;
  let shellRan = false;
  const native = {
    permitted: () => true,
    controls: () => null,
    front: () => ({ pid: 42 }),
    focus: () => ({ window: "w", frame: displayTarget.bounds, field: null }),
    cursor: async () => ({ x: 0, y: 0 }),
    open: async () => {},
    chrome: { listTabs: async () => [] },
    shell: async () => {
      shellRan = true;
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    driver: {
      strokes: () => 0,
      clicks: () => 0,
      typing: () => false,
      pressing: () => false,
      move: () => {},
      press: () => {},
      type: () => {},
      click: () => {},
      scroll: () => {},
    },
  };
  await assert.rejects(
    runJob(
      {
        text: "run cleanup",
        model: "fixture",
        target: displayTarget,
        trust: "auto",
        hostPid: 999,
      },
      native,
      async (op) => {
        if (op === "frame") return "data:image/jpeg;base64,abc";
        if (op === "review") {
          reviewed++;
          return false;
        }
        if (op === "inference") {
          return {
            status: 200,
            json: {
              choices: [
                {
                  message: {
                    role: "assistant",
                    tool_calls: [
                      {
                        id: "d1",
                        type: "function",
                        function: {
                          name: "shell",
                          arguments: JSON.stringify({
                            command: "rm -rf ~/test",
                          }),
                        },
                      },
                    ],
                  },
                },
              ],
            },
          };
        }
        return true;
      },
      new AbortController().signal,
      new LocalCommands(),
    ),
    /Cancelled/,
  );
  assert.equal(reviewed, 1);
  assert.equal(shellRan, false);
});

test("autonomous reflex vlm_roi clicks mapped ROI coordinates with subsecond timing telemetry", async () => {
  const clicks = [];
  let cursor = { x: 0, y: 0 };
  let inf = 0;
  const native = {
    permitted: () => true,
    controls: () => null,
    front: () => ({ pid: 42 }),
    focus: () => ({ window: "w", frame: displayTarget.bounds, field: null }),
    cursor: async () => cursor,
    open: async () => {},
    chrome: { listTabs: async () => [] },
    driver: {
      strokes: () => 0,
      clicks: () => 0,
      typing: () => false,
      pressing: () => false,
      move: (p) => {
        cursor = p;
      },
      press: () => {},
      type: () => {},
      click: (pt) => clicks.push(pt),
      scroll: () => {},
    },
  };
  const res = await runJob(
    {
      text: "Play aim trainer",
      model: "fixture",
      target: displayTarget,
      trust: "auto",
      hostPid: 999,
    },
    native,
    async (op, arg) => {
      if (op === "frame") return "data:image/jpeg;base64,abc";
      if (op === "inference") {
        inf++;
        if (inf === 1) {
          return {
            status: 200,
            json: {
              choices: [
                {
                  message: {
                    role: "assistant",
                    tool_calls: [
                      {
                        id: "r1",
                        type: "function",
                        function: {
                          name: "reflex",
                          arguments: JSON.stringify({
                            mode: "vlm_roi",
                            roi: { x: 200, y: 200, w: 600, h: 400 },
                            target_desc: "white bullseye",
                            count: 2,
                          }),
                        },
                      },
                    ],
                  },
                },
              ],
            },
          };
        }
        if (inf === 2 || inf === 3) {
          return {
            status: 200,
            json: {
              choices: [
                {
                  message: { role: "assistant", content: '{"x":500,"y":500}' },
                },
              ],
            },
          };
        }
        return {
          status: 200,
          json: {
            choices: [
              {
                message: { role: "assistant", content: "Finished 2 targets." },
              },
            ],
          },
        };
      }
      return true;
    },
    new AbortController().signal,
    new LocalCommands(),
  );
  assert.equal(res.text, "Finished 2 targets.");
  assert.equal(clicks.length, 2);
  // ROI (200..800, 200..600) midpoint (500,500) -> global (500,400) -> on 1200x800 display = (600, 320)
  assert.equal(Math.round(clicks[0].x), 600);
  assert.equal(Math.round(clicks[0].y), 320);
});

test("autonomous mode recovers from finish_reason length and dispatches browser click & keys", async () => {
  const actions = [];
  let inf = 0;
  const native = {
    permitted: () => true,
    controls: () => null,
    front: () => ({ pid: 42 }),
    focus: () => ({ window: "w", frame: displayTarget.bounds, field: null }),
    cursor: async () => ({ x: 0, y: 0 }),
    open: async () => {},
    chrome: {
      listTabs: async () => [],
      clickEl: async (a) => {
        actions.push(["click", a.selector, a.clicks]);
        return { clicked: true, clicks: a.clicks || 1 };
      },
      sendKeys: async (a) => {
        actions.push(["keys", a.text, a.submit]);
        return { sent: true, keys: a.text.length };
      },
      focusChrome: async () => {
        actions.push(["focus"]);
        return { focused: true };
      },
      typeEl: async (a) => {
        actions.push(["type", a.selector, a.replace, a.text.length]);
        return { typed: true, method: "paste", length: a.text.length };
      },
      readPage: async () => {
        actions.push(["read_page"]);
        return {
          title: "Overleaf",
          url: "https://www.overleaf.com",
          text: "Compiled",
          canvases: 2,
        };
      },
    },
    driver: {
      strokes: () => 0,
      clicks: () => 0,
      typing: () => false,
      pressing: () => false,
      move: () => {},
      press: () => {},
      type: () => {},
      click: () => {},
      scroll: () => {},
    },
  };
  const res = await runJob(
    {
      text: "Solve Wordy puzzle",
      model: "fixture",
      target: null,
      trust: "auto",
      hostPid: 999,
    },
    native,
    async (op) => {
      if (op === "inference") {
        inf++;
        if (inf === 1) {
          return {
            status: 200,
            json: {
              choices: [
                {
                  finish_reason: "length",
                  message: { role: "assistant", content: "" },
                },
              ],
            },
          };
        }
        if (inf === 2) {
          return {
            status: 200,
            json: {
              choices: [
                {
                  finish_reason: "tool_calls",
                  message: {
                    role: "assistant",
                    tool_calls: [
                      {
                        id: "b1",
                        type: "function",
                        function: {
                          name: "browser",
                          arguments: JSON.stringify({
                            action: "click",
                            selector: "[data-cell-idx='4']",
                            clicks: 2,
                          }),
                        },
                      },
                      {
                        id: "b2",
                        type: "function",
                        function: {
                          name: "browser",
                          arguments: JSON.stringify({
                            action: "keys",
                            text: "SMILE",
                            submit: true,
                          }),
                        },
                      },
                      {
                        id: "b3",
                        type: "function",
                        function: {
                          name: "browser",
                          arguments: JSON.stringify({
                            action: "focus",
                          }),
                        },
                      },
                      {
                        id: "b4",
                        type: "function",
                        function: {
                          name: "browser",
                          arguments: JSON.stringify({
                            action: "type",
                            selector: ".cm-content",
                            text: "\\section{Proof}",
                            replace: true,
                          }),
                        },
                      },
                      {
                        id: "b5",
                        type: "function",
                        function: {
                          name: "browser",
                          arguments: JSON.stringify({
                            action: "wait",
                            wait_ms: 100,
                          }),
                        },
                      },
                    ],
                  },
                },
              ],
            },
          };
        }
        return {
          status: 200,
          json: {
            choices: [
              {
                finish_reason: "stop",
                message: { role: "assistant", content: "Solved cleanly." },
              },
            ],
          },
        };
      }
      return true;
    },
    new AbortController().signal,
    new LocalCommands(),
  );
  assert.equal(inf, 3);
  assert.equal(res.text, "Solved cleanly.");
  assert.deepEqual(actions, [
    ["click", "[data-cell-idx='4']", 2],
    ["keys", "SMILE", true],
    ["focus"],
    ["type", ".cm-content", true, 15],
    ["read_page"],
  ]);
});

test("browser switch_tab/open_url focus Chrome by default and browser click/type emit cursor coordinates", async () => {
  const calls = [];
  const events = [];
  let inf = 0;
  const native = {
    front: () => ({ pid: 100 }),
    focus: () => null,
    controls: () => null,
    cursor: () => ({ x: 10, y: 10 }),
    permitted: () => true,
    chrome: {
      listTabs: async () => [],
      switchTab: async (a) => {
        calls.push(["switch_tab", a.query, a.focus]);
        return { switched: true, title: "Discord", url: "https://discord.com" };
      },
      openUrl: async (a) => {
        calls.push(["open_url", a.url, a.focus]);
        return { opened: true, url: a.url };
      },
      clickEl: async () => ({
        clicked: true,
        text: "Recompile",
        screen_x: 640,
        screen_y: 220,
      }),
      typeEl: async () => ({
        typed: true,
        length: 5,
        screen_x: 420,
        screen_y: 380,
      }),
    },
    driver: {
      strokes: () => 0,
      clicks: () => 0,
      typing: () => false,
      pressing: () => false,
      move: () => {},
      press: () => {},
      type: () => {},
      click: () => {},
      scroll: () => {},
    },
  };
  const res = await runJob(
    {
      text: "Open Discord and click Recompile",
      model: "fixture",
      target: null,
      trust: "auto",
      hostPid: 999,
    },
    native,
    async (op) => {
      if (op === "inference") {
        inf++;
        if (inf === 1) {
          return {
            status: 200,
            json: {
              choices: [
                {
                  finish_reason: "tool_calls",
                  message: {
                    role: "assistant",
                    tool_calls: [
                      {
                        id: "c1",
                        type: "function",
                        function: {
                          name: "browser",
                          arguments: JSON.stringify({
                            action: "switch_tab",
                            query: "discord",
                          }),
                        },
                      },
                      {
                        id: "c2",
                        type: "function",
                        function: {
                          name: "browser",
                          arguments: JSON.stringify({
                            action: "open_url",
                            url: "https://example.com",
                          }),
                        },
                      },
                      {
                        id: "c3",
                        type: "function",
                        function: {
                          name: "browser",
                          arguments: JSON.stringify({
                            action: "click",
                            text: "Recompile",
                          }),
                        },
                      },
                      {
                        id: "c4",
                        type: "function",
                        function: {
                          name: "browser",
                          arguments: JSON.stringify({
                            action: "type",
                            selector: ".cm-content",
                            text: "hello",
                          }),
                        },
                      },
                    ],
                  },
                },
              ],
            },
          };
        }
        return {
          status: 200,
          json: {
            choices: [
              {
                finish_reason: "stop",
                message: { role: "assistant", content: "Opened Discord." },
              },
            ],
          },
        };
      }
      return true;
    },
    new AbortController().signal,
    new LocalCommands(),
    (op, payload) => events.push([op, payload]),
  );
  assert.equal(res.text, "Opened Discord.");
  assert.deepEqual(calls, [
    ["switch_tab", "discord", true],
    ["open_url", "https://example.com", true],
  ]);
  const cursorEvents = events
    .filter(([op]) => op === "cursor")
    .map(([, p]) => p);
  assert.deepEqual(cursorEvents, [
    { screen_x: 640, screen_y: 220, kind: "click", label: "Recompile" },
    { screen_x: 420, screen_y: 380, kind: "type", label: "Typing…" },
  ]);
});

test("Hyper-Speed: frozen KV system prompt, browser(batch), Parallel Dual-Brain macro injection, and needsInitialScreen", async () => {
  const { needsInitialScreen } = require("../agent.cjs");
  assert.equal(needsInitialScreen("Check React releases on GitHub"), false);
  assert.equal(
    needsInitialScreen("Check FastAPI latest release highlight on GitHub"),
    false,
  );
  assert.equal(needsInitialScreen("Search arXiv for DeepSeek-R1"), false);
  assert.equal(needsInitialScreen("What is on my screen right now?"), true);
  assert.equal(needsInitialScreen("Play Human Benchmark Aim Trainer"), true);

  const steps = [];
  const sysPrompts = [];
  let mainTurn = 0;
  let macroCalls = 0;
  let frameCalls = 0;
  const native = {
    front: () => ({ pid: 100 }),
    focus: () => null,
    controls: () => null,
    cursor: () => ({ x: 10, y: 10 }),
    permitted: () => true,
    chrome: {
      listTabs: async () => [],
      openUrl: async (a) => {
        steps.push(["open_url", a.url]);
        return {
          opened: true,
          url: a.url,
          text: "arXiv home",
          inputs: [{ sel: 'input[name="query"]', label: "Search" }],
        };
      },
      typeEl: async (a) => {
        steps.push(["type", a.selector, a.text, a.submit]);
        return {
          typed: true,
          url: "https://arxiv.org/search/?query=DeepSeek",
          after_text: "DeepSeek-R1: Incentivizing Reasoning",
          screen_x: 310,
          screen_y: 120,
        };
      },
      readPage: async () => {
        steps.push(["read_page"]);
        return {
          url: "https://arxiv.org/search/?query=DeepSeek",
          title: "Search | arXiv",
          text: "DeepSeek-R1 (2501.12948)",
        };
      },
    },
    driver: {
      strokes: () => 0,
      clicks: () => 0,
      typing: () => false,
      pressing: () => false,
      move: () => {},
      press: () => {},
      type: () => {},
      click: () => {},
      scroll: () => {},
    },
  };

  process.env.ZIP_NO_SITE_CACHE = "1";
  try {
    const res = await runJob(
      {
        text: "Analyze and compare the latest DeepSeek paper on https://arxiv.org/",
        model: "real-dual-brain-sim",
        target: displayTarget,
        trust: "auto",
        hostPid: 999,
      },
      native,
      async (op, arg) => {
        if (op === "frame") {
          frameCalls++;
          return "data:image/jpeg;base64,abc";
        }
        if (op === "inference") {
          // Background Macro-Reasoner call has no tools and reasoning_effort:"medium"
          if (!arg.body.tools && arg.body.reasoning_effort === "medium") {
            macroCalls++;
            return {
              status: 200,
              json: {
                choices: [
                  {
                    finish_reason: "stop",
                    message: {
                      role: "assistant",
                      content:
                        "- Open arXiv search directly\n- Verify arXiv ID 2501.12948",
                    },
                  },
                ],
              },
            };
          }
          mainTurn++;
          sysPrompts.push(arg.body.messages[0].content);
          // Turn 0 Micro-Actor must run at reasoning_effort:"none" (fast!)
          assert.equal(arg.body.reasoning_effort, "none");
          if (mainTurn === 1) {
            return {
              status: 200,
              json: {
                usage: {
                  prompt_tokens: 1200,
                  prompt_tokens_details: { cached_tokens: 0 },
                },
                choices: [
                  {
                    finish_reason: "tool_calls",
                    message: {
                      role: "assistant",
                      tool_calls: [
                        {
                          id: "batch1",
                          type: "function",
                          function: {
                            name: "browser",
                            arguments: JSON.stringify({
                              action: "batch",
                              steps: [
                                {
                                  action: "open_url",
                                  url: "https://arxiv.org/",
                                },
                                {
                                  action: "type",
                                  selector: 'input[name="query"]',
                                  text: "DeepSeek-R1",
                                  submit: true,
                                },
                                { action: "read_page" },
                              ],
                            }),
                          },
                        },
                      ],
                    },
                  },
                ],
              },
            };
          }
          // Turn 1 tool output must include the background Macro-Reasoner strategy!
          const toolMsg = arg.body.messages.find((m) => m.role === "tool");
          assert.ok(toolMsg.content.includes("[Background macro strategy]"));
          assert.ok(toolMsg.content.includes("2501.12948"));
          return {
            status: 200,
            json: {
              usage: {
                prompt_tokens: 1400,
                prompt_tokens_details: { cached_tokens: 1200 },
              },
              choices: [
                {
                  finish_reason: "stop",
                  message: {
                    role: "assistant",
                    content:
                      "Found DeepSeek-R1 (2501.12948) via batch + dual-brain.",
                  },
                },
              ],
            },
          };
        }
        return true;
      },
      new AbortController().signal,
      new LocalCommands(),
    );
    // Pure web prompt skips unneeded initial screenshot!
    assert.equal(frameCalls, 0);
    // Background Macro-Reasoner ran in parallel & injected into Turn 1
    assert.equal(macroCalls, 1);
    assert.equal(res.metrics.dual_brain, true);
    assert.equal(res.metrics.cached_tokens, 1200);
    // System prompt is 100% byte-for-byte frozen across turns (KV cache!)
    assert.equal(sysPrompts.length, 2);
    assert.equal(sysPrompts[0], sysPrompts[1]);
    // All 3 chained batch steps executed in ONE single turn!
    assert.deepEqual(steps, [
      ["open_url", "https://arxiv.org/"],
      ["type", 'input[name="query"]', "DeepSeek-R1", true],
      ["read_page"],
    ]);
    assert.ok(res.text.includes("2501.12948"));
  } finally {
    delete process.env.ZIP_NO_SITE_CACHE;
  }
});
