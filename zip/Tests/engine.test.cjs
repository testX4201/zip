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

test("motion.cjs: aspect-corrected circles, Catmull-Rom splines, stars, rects, SVG paths, and canvas_roi", () => {
  const {
    compileStroke,
    resolveDrawBounds,
    sampleSvgPath,
    parseHoldKeys,
  } = require("../motion.cjs");
  // Widescreen 16:9 display (1600x900): circle must stay geometrically round in pixels!
  const wide = { x: 0, y: 0, width: 1600, height: 900 };
  const [circle] = compileStroke(
    { type: "circle", cx: 500, cy: 500, r: 200 },
    wide,
  );
  assert.ok(circle.length >= 40);
  const xs = circle.map((p) => p.x);
  const ys = circle.map((p) => p.y);
  const rxPx = (Math.max(...xs) - Math.min(...xs)) / 2;
  const ryPx = (Math.max(...ys) - Math.min(...ys)) / 2;
  // Expected radius = 0.2 * min(1600, 900) = 180 px on BOTH axes
  assert.ok(Math.abs(rxPx - 180) < 2.5, `rxPx=${rxPx}`);
  assert.ok(Math.abs(ryPx - 180) < 2.5, `ryPx=${ryPx}`);

  // Centripetal Catmull-Rom smooth polyline passes through waypoints without overshoot
  const [smooth] = compileStroke(
    {
      type: "polyline",
      points: [
        [100, 500],
        [300, 200],
        [600, 700],
        [900, 400],
      ],
      smooth: true,
    },
    wide,
  );
  assert.ok(smooth.length >= 30);
  assert.ok(Math.hypot(smooth[0].x - 160, smooth[0].y - 450) < 2);
  assert.ok(Math.hypot(smooth.at(-1).x - 1440, smooth.at(-1).y - 360) < 2);

  // Sharp rectangle preserves corner markers & closes cleanly
  const [rect] = compileStroke(
    { type: "rect", x: 200, y: 200, w: 300, h: 400 },
    wide,
  );
  const corners = rect.filter((p) => p.corner);
  assert.equal(corners.length, 3);
  assert.ok(
    Math.hypot(rect[0].x - rect.at(-1).x, rect[0].y - rect.at(-1).y) < 1,
  );

  // 5-point star points straight up (-90 deg) with alternating outer/inner radii
  const [star] = compileStroke(
    { type: "star", cx: 500, cy: 500, r: 200, inner_r: 80, points: 5 },
    wide,
  );
  assert.ok(Math.abs(star[0].x - 800) < 1);
  assert.ok(Math.abs(star[0].y - (450 - 180)) < 1);

  // SVG path with multi-subpaths, cubic/quad Beziers, compact arc flags ("01"), and Z
  const svgStrokes = sampleSvgPath(
    "M 100 100 L 300 100 Q 400 200 300 300 T 300 500 Z M 500 500 C 550 400 650 400 700 500 A 80 80 0 01 860 500",
    wide,
  );
  assert.equal(svgStrokes.length, 2);
  assert.ok(svgStrokes[0].length > 20);
  assert.ok(svgStrokes[1].length > 20);

  // Dot stroke compiles to a micro-dab so canvas apps register visible ink
  const [dot] = compileStroke({ type: "dot", x: 500, y: 500 }, wide);
  assert.equal(dot.length, 2);

  // canvas_roi scopes 0..1000 strokes inside the target box
  const roiBounds = resolveDrawBounds(wide, { x: 250, y: 100, w: 500, h: 800 });
  assert.deepEqual(roiBounds, { x: 400, y: 90, width: 800, height: 720 });
  const [roiLine] = compileStroke(
    { type: "line", x: 0, y: 0, x2: 1000, y2: 1000 },
    roiBounds,
    wide,
  );
  assert.ok(Math.hypot(roiLine[0].x - 400, roiLine[0].y - 90) < 1);
  assert.ok(Math.hypot(roiLine.at(-1).x - 1200, roiLine.at(-1).y - 810) < 1);

  // Simultaneous movement + modifier keys sort modifiers first
  assert.deepEqual(parseHoldKeys("d+shift+w"), ["shift", "d", "w"]);
  assert.deepEqual(parseHoldKeys("ArrowUp+ArrowRight"), ["up", "right"]);

  // Multi-statement eval_js snippets return their expression value cleanly
  const { wrapJs } = require("../agent.cjs");
  assert.equal((0, eval)(wrapJs("var c = 21; c * 2")), "42");
  assert.equal((0, eval)(wrapJs("const f = () => { return 7; }; f()")), "7");
  assert.equal((0, eval)(wrapJs("const x = 5; return x + 1;")), "6");
});

test("autonomous desktop continuous draw, drag with modifiers/hold_keys, and move_path", async () => {
  const { needsInitialScreen } = require("../agent.cjs");
  assert.equal(inspect("Draw a smiley face on the canvas").kind, "agent");
  assert.equal(inspect("Sketch a house and a star").kind, "agent");
  assert.equal(inspect("Hold the right arrow key for 2 seconds").kind, "agent");
  assert.equal(needsInitialScreen("Draw a smiley face on the canvas"), true);
  assert.equal(needsInitialScreen("Hold space for 800ms"), true);

  let cursor = { x: 100, y: 100 };
  let clickCount = 0;
  let strokeCount = 0;
  const heldButtons = new Set();
  const heldKeys = new Set();
  const log = [];
  const pulses = [];
  let clock = 0;
  const native = {
    permitted: () => true,
    controls: () => null,
    front: () => ({ pid: 42 }),
    focus: () => ({
      window: "canvas",
      frame: displayTarget.bounds,
      field: null,
    }),
    cursor: async () => cursor,
    open: async () => {},
    chrome: { listTabs: async () => [] },
    motionNow: () => clock,
    motionDelay: async (ms) => {
      clock += Number(ms) || 0;
    },
    driver: {
      clicks: () => clickCount,
      strokes: () => strokeCount,
      typing: () => false,
      pressing: () => heldButtons.size > 0,
      move: (p, flags, delta) => {
        cursor = p;
        log.push(["move", Math.round(p.x), Math.round(p.y), flags || 0, delta]);
      },
      mouseDown: (p, btn, flags) => {
        cursor = p;
        clickCount++;
        heldButtons.add(btn);
        log.push(["mouseDown", btn, flags || 0]);
      },
      mouseDrag: (p, btn, flags, delta) => {
        cursor = p;
        log.push(["mouseDrag", btn, flags || 0, delta]);
      },
      mouseUp: (p, btn, flags) => {
        cursor = p;
        heldButtons.delete(btn);
        log.push(["mouseUp", btn, flags || 0]);
      },
      keyState: (k, down, flags, autorepeat) => {
        if (down) {
          strokeCount++;
          heldKeys.add(k);
        } else {
          heldKeys.delete(k);
        }
        log.push(["keyState", k, down, flags || 0, Boolean(autorepeat)]);
      },
      press: () => {},
      type: () => {},
      click: () => {},
      scroll: () => {},
    },
  };

  let turn = 0;
  const res = await runJob(
    {
      text: "Draw a smiley face and pan the canvas",
      model: "fixture",
      target: displayTarget,
      trust: "auto",
      hostPid: 999,
    },
    native,
    async (op) => {
      if (op === "frame") return "data:image/jpeg;base64,abc";
      if (op === "inference") {
        turn++;
        if (turn === 1) {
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
                        id: "draw1",
                        type: "function",
                        function: {
                          name: "desktop",
                          arguments: JSON.stringify({
                            steps: [
                              {
                                action: "draw",
                                strokes: [
                                  { type: "circle", cx: 500, cy: 500, r: 150 },
                                  { type: "dot", x: 450, y: 450 },
                                  {
                                    type: "svg",
                                    d: "M 440 540 Q 500 600 560 540",
                                  },
                                ],
                              },
                              {
                                action: "drag",
                                x: 600,
                                y: 500,
                                x2: 400,
                                y2: 500,
                                button: "left",
                                modifiers: ["shift"],
                                hold_keys: ["space"],
                                duration_ms: 120,
                              },
                              {
                                action: "move_path",
                                points: [
                                  [300, 300],
                                  [450, 200],
                                  [600, 300],
                                ],
                                smooth: true,
                                duration_ms: 100,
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
                finish_reason: "stop",
                message: {
                  role: "assistant",
                  content: "Drew smiley and panned.",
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
    (op, payload) => {
      if (op === "pulse") pulses.push(payload);
    },
  );

  assert.equal(res.text, "Drew smiley and panned.");
  // 3 draw strokes + 1 drag = 4 mouseDowns and 4 matching mouseUps; nothing left held!
  const downs = log.filter(([k]) => k === "mouseDown");
  const ups = log.filter(([k]) => k === "mouseUp");
  const drags = log.filter(([k]) => k === "mouseDrag");
  assert.equal(downs.length, 4);
  assert.equal(ups.length, 4);
  assert.ok(drags.length > 50);
  // Shift flag (1<<17) was active during the drag and both shift & space were released afterward!
  const shiftDrag = drags.filter(([, , flags]) => (flags & (1 << 17)) !== 0);
  assert.ok(shiftDrag.length >= 5);
  assert.equal(heldButtons.size, 0);
  assert.equal(heldKeys.size, 0);
  // Continuous cursor overlay pulses emitted with continuous:true & pen_down toggles
  assert.ok(pulses.some((p) => p.continuous === true && p.pen_down === true));
  assert.ok(pulses.some((p) => p.continuous === true && p.pen_down === false));
});

test("autonomous desktop mouse_hold, stateful mouse_down/move_path/mouse_up, key_hold (w+d autorepeat), and key_repeat", async () => {
  let cursor = { x: 200, y: 200 };
  let clickCount = 0;
  let strokeCount = 0;
  const heldButtons = new Set();
  const heldKeys = new Set();
  const log = [];
  let clock = 0;
  const native = {
    permitted: () => true,
    controls: () => null,
    front: () => ({ pid: 42 }),
    focus: () => ({ window: "game", frame: displayTarget.bounds, field: null }),
    cursor: async () => cursor,
    open: async () => {},
    chrome: { listTabs: async () => [] },
    motionNow: () => clock,
    motionDelay: async (ms) => {
      clock += Number(ms) || 0;
    },
    driver: {
      clicks: () => clickCount,
      strokes: () => strokeCount,
      typing: () => false,
      pressing: () => heldButtons.size > 0,
      move: (p) => {
        cursor = p;
        log.push(["move"]);
      },
      mouseDown: (p, btn) => {
        cursor = p;
        clickCount++;
        heldButtons.add(btn);
        log.push(["mouseDown", btn]);
      },
      mouseDrag: (p, btn) => {
        cursor = p;
        log.push(["mouseDrag", btn]);
      },
      mouseUp: (p, btn) => {
        cursor = p;
        heldButtons.delete(btn);
        log.push(["mouseUp", btn]);
      },
      keyState: (k, down, _flags, autorepeat) => {
        if (down) {
          strokeCount++;
          heldKeys.add(k);
        } else {
          heldKeys.delete(k);
        }
        log.push(["key", k, down, Boolean(autorepeat)]);
      },
      press: () => {},
      type: () => {},
      click: () => {},
      scroll: () => {},
    },
  };

  let turn = 0;
  const res = await runJob(
    {
      text: "Hold mouse and move diagonally in the game",
      model: "fixture",
      target: displayTarget,
      trust: "auto",
      hostPid: 999,
    },
    native,
    async (op) => {
      if (op === "frame") return "data:image/jpeg;base64,abc";
      if (op === "inference") {
        turn++;
        if (turn === 1) {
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
                        id: "hold1",
                        type: "function",
                        function: {
                          name: "desktop",
                          arguments: JSON.stringify({
                            steps: [
                              {
                                action: "mouse_hold",
                                x: 400,
                                y: 400,
                                button: "left",
                                duration_ms: 250,
                              },
                              {
                                action: "mouse_down",
                                x: 300,
                                y: 300,
                                button: "right",
                              },
                              { action: "wait", ms: 40 },
                              {
                                action: "move_path",
                                points: [[500, 350]],
                                duration_ms: 80,
                              },
                              { action: "mouse_up", button: "right" },
                              {
                                action: "key_hold",
                                text: "w+d",
                                duration_ms: 350,
                                autorepeat: true,
                                interval_ms: 50,
                              },
                              {
                                action: "key_repeat",
                                text: "space",
                                count: 4,
                                interval_ms: 30,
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
                finish_reason: "stop",
                message: {
                  role: "assistant",
                  content: "Continuous controls done.",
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

  assert.equal(res.text, "Continuous controls done.");
  assert.equal(heldButtons.size, 0);
  assert.equal(heldKeys.size, 0);
  // Stateful right mouse_down -> move_path emitted right mouseDrag events!
  assert.ok(log.some((e) => e[0] === "mouseDrag" && e[1] === "right"));
  // key_hold("w+d") sent initial presses, autorepeat events, and clean releases
  const repeats = log.filter((e) => e[0] === "key" && e[3] === true);
  assert.ok(repeats.length >= 4);
  const spaceDowns = log.filter(
    (e) => e[0] === "key" && e[1] === "space" && e[2] === true,
  );
  const spaceUps = log.filter(
    (e) => e[0] === "key" && e[1] === "space" && e[2] === false,
  );
  assert.equal(spaceDowns.length, 4);
  assert.equal(spaceUps.length, 4);
});

test("continuous gestures halt on pointer takeover with guaranteed button/key release, and reject bad batches upfront", async () => {
  let cursor = { x: 200, y: 200 };
  let clickCount = 0;
  let strokeCount = 0;
  let dragSteps = 0;
  const heldButtons = new Set();
  const heldKeys = new Set();
  const events = [];
  let clock = 0;
  const native = {
    permitted: () => true,
    controls: () => null,
    front: () => ({ pid: 42 }),
    focus: () => ({ window: "w", frame: displayTarget.bounds, field: null }),
    cursor: async () => cursor,
    open: async () => {},
    chrome: { listTabs: async () => [] },
    motionNow: () => clock,
    motionDelay: async (ms) => {
      clock += Number(ms) || 0;
    },
    driver: {
      clicks: () => clickCount,
      strokes: () => strokeCount,
      typing: () => false,
      pressing: () => heldButtons.size > 0,
      move: (p) => {
        cursor = p;
        events.push("move");
      },
      mouseDown: (p, btn) => {
        cursor = p;
        clickCount++;
        heldButtons.add(btn);
        events.push("mouseDown");
      },
      mouseDrag: (p, btn) => {
        cursor = p;
        dragSteps++;
        events.push("mouseDrag");
        // Simulate user grabbing the mouse after 3 drag frames!
        if (dragSteps === 3) cursor = { x: p.x + 120, y: p.y + 80 };
      },
      mouseUp: (_p, btn) => {
        heldButtons.delete(btn);
        events.push("mouseUp");
      },
      keyState: (k, down) => {
        if (down) {
          strokeCount++;
          heldKeys.add(k);
        } else {
          heldKeys.delete(k);
        }
        events.push(down ? "keyDown:" + k : "keyUp:" + k);
      },
      press: () => {},
      type: () => {},
      click: () => {},
      scroll: () => {},
    },
  };

  let turn = 0;
  let toolOutputs = [];
  const res = await runJob(
    {
      text: "Drag with shift held",
      model: "fixture",
      target: displayTarget,
      trust: "auto",
      hostPid: 999,
    },
    native,
    async (op, arg) => {
      if (op === "frame") return "data:image/jpeg;base64,abc";
      if (op === "inference") {
        turn++;
        if (turn === 1) {
          // Turn 1: malformed second step must fail upfront BEFORE step 1 runs!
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
                        id: "bad1",
                        type: "function",
                        function: {
                          name: "desktop",
                          arguments: JSON.stringify({
                            steps: [
                              {
                                action: "drag",
                                x: 100,
                                y: 100,
                                x2: 200,
                                y2: 200,
                              },
                              {
                                action: "draw",
                                strokes: [
                                  { type: "circle", cx: 500, cy: 500, r: -5 },
                                ],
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
        const latestTool = arg.body.messages
          .filter((m) => m.role === "tool")
          .at(-1);
        if (latestTool) toolOutputs.push(latestTool.content);
        if (turn === 2) {
          assert.equal(events.length, 0);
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
                        id: "takeover1",
                        type: "function",
                        function: {
                          name: "desktop",
                          arguments: JSON.stringify({
                            steps: [
                              {
                                action: "drag",
                                x: 200,
                                y: 200,
                                x2: 800,
                                y2: 200,
                                modifiers: ["shift"],
                                duration_ms: 200,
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
                finish_reason: "stop",
                message: {
                  role: "assistant",
                  content: "Stopped safely on takeover.",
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

  assert.equal(res.text, "Stopped safely on takeover.");
  assert.match(toolOutputs[0], /ERROR:/);
  assert.match(toolOutputs[1], /You took over control/);
  // Even after abrupt takeover mid-drag, both mouse button AND shift key were guaranteed released!
  assert.equal(heldButtons.size, 0);
  assert.equal(heldKeys.size, 0);
  assert.ok(events.includes("mouseUp"));
  assert.ok(events.includes("keyUp:shift"));
});

test("Cloudglide-grade file_drop path resolution, missing-file suggestions, and sensitive-file protection", () => {
  const fs = require("node:fs");
  const os = require("node:os");
  const path = require("node:path");
  const {
    resolveFileDropPaths,
    sensitivityReasonForPath,
  } = require("../agent.cjs");

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "zip-drop-test-"));
  const fakeHome = path.join(tmpDir, "home");
  fs.mkdirSync(path.join(fakeHome, "Desktop"), { recursive: true });
  fs.mkdirSync(path.join(fakeHome, ".ssh"), { recursive: true });
  fs.mkdirSync(path.join(fakeHome, "Library", "Keychains"), {
    recursive: true,
  });
  fs.mkdirSync(path.join(fakeHome, "Library", "Mobile Documents", "iCloud"), {
    recursive: true,
  });

  const safeReport = path.join(fakeHome, "Desktop", "report-2026.pdf");
  const secretEnv = path.join(fakeHome, "Desktop", ".env.production");
  const sshKey = path.join(fakeHome, ".ssh", "id_ed25519");
  const privKey = path.join(fakeHome, "Desktop", "server.key");
  const keynoteZip = path.join(fakeHome, "Desktop", "slides.key");
  const keychain = path.join(
    fakeHome,
    "Library",
    "Keychains",
    "login.keychain-db",
  );
  const icloudDoc = path.join(
    fakeHome,
    "Library",
    "Mobile Documents",
    "iCloud",
    "notes.txt",
  );
  fs.writeFileSync(safeReport, "PDFDATA");
  fs.writeFileSync(secretEnv, "API_KEY=123");
  fs.writeFileSync(sshKey, "PRIVATE KEY");
  fs.writeFileSync(privKey, "-----BEGIN PRIVATE KEY-----");
  fs.writeFileSync(
    keynoteZip,
    Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]),
  );
  fs.writeFileSync(keychain, "KEYCHAIN");
  fs.writeFileSync(icloudDoc, "hello");

  try {
    // Safe desktop file & PK-zip Keynote .key & iCloud Mobile Documents are NOT flagged sensitive
    assert.equal(sensitivityReasonForPath(safeReport, fakeHome), null);
    assert.equal(sensitivityReasonForPath(keynoteZip, fakeHome), null);
    assert.equal(sensitivityReasonForPath(icloudDoc, fakeHome), null);

    // Sensitive files ARE flagged
    assert.match(
      sensitivityReasonForPath(secretEnv, fakeHome),
      /hidden|credentials/i,
    );
    assert.match(sensitivityReasonForPath(sshKey, fakeHome), /hidden/i);
    assert.match(sensitivityReasonForPath(privKey, fakeHome), /private key/i);
    assert.match(sensitivityReasonForPath(keychain, fakeHome), /Library/i);
    assert.match(
      sensitivityReasonForPath("/etc/hosts", fakeHome),
      /system file/i,
    );

    // Missing file suggests similar names in the same folder
    assert.throws(
      () =>
        resolveFileDropPaths(
          [path.join(fakeHome, "Desktop", "report.pdf")],
          fakeHome,
        ),
      /report-2026\.pdf/,
    );

    // Folder is rejected
    assert.throws(
      () => resolveFileDropPaths([path.join(fakeHome, "Desktop")], fakeHome),
      /regular files/i,
    );

    // Valid safe file resolves cleanly with sensitiveReason: null
    const resolved = resolveFileDropPaths([safeReport], fakeHome);
    assert.equal(resolved.length, 1);
    assert.equal(resolved[0].sensitiveReason, null);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("multi_click, smooth_scroll (2-axis + zoom modifiers), and phased HTML5 drag (mode: dnd)", async () => {
  const { createMotionSession } = require("../motion.cjs");
  let cursor = { x: 100, y: 100 };
  let clicks = 0;
  let strokes = 0;
  let clock = 0;
  const heldButtons = new Set();
  const heldKeys = new Set();
  const events = [];

  const session = createMotionSession({
    driver: {
      clicks: () => clicks,
      strokes: () => strokes,
      typing: () => false,
      pressing: () => heldButtons.size > 0,
      move: (p) => {
        cursor = p;
        events.push(["move", Math.round(p.x), Math.round(p.y)]);
      },
      mouseDown: (p, btn, flags) => {
        cursor = p;
        clicks++;
        heldButtons.add(btn);
        events.push([
          "down",
          btn,
          Math.round(p.x),
          Math.round(p.y),
          flags || 0,
        ]);
      },
      mouseDrag: (p, btn, flags) => {
        cursor = p;
        events.push([
          "drag",
          btn,
          Math.round(p.x),
          Math.round(p.y),
          flags || 0,
        ]);
      },
      mouseUp: (p, btn, flags) => {
        cursor = p;
        heldButtons.delete(btn);
        events.push(["up", btn, Math.round(p.x), Math.round(p.y), flags || 0]);
      },
      scroll: (dy, dx = 0, flags = 0) => {
        events.push(["scroll2D", dy, dx, flags || 0]);
      },
      keyState: (k, down) => {
        if (down) {
          strokes++;
          heldKeys.add(k);
        } else {
          heldKeys.delete(k);
        }
        events.push(["key", k, down]);
      },
    },
    bounds: { x: 0, y: 0, width: 1000, height: 1000 },
    cursorFn: async () => cursor,
    frontFn: () => ({ pid: 42 }),
    hostPid: 999,
    signal: new AbortController().signal,
    now: () => clock,
    delay: async (ms) => {
      clock += Number(ms) || 0;
    },
  });

  // 1. Phased HTML5 drag-and-drop (mode: "dnd") includes press dwell + lift + travel + drop dwell!
  const t0 = clock;
  const dndSummary = await session.execute({
    action: "drag",
    mode: "dnd",
    x: 200,
    y: 200,
    x2: 700,
    y2: 400,
  });
  assert.match(dndSummary, /dnd/i);
  assert.ok(
    clock - t0 >= 300,
    "DnD should include press + pickup + drop dwell",
  );
  assert.equal(heldButtons.size, 0);
  const dndDrags = events.filter((e) => e[0] === "drag");
  assert.ok(dndDrags.length >= 12);

  // 2. Rapid multi_click burst (8 clicks at x,y + 3-point sequence)
  events.length = 0;
  const mc1 = await session.execute({
    action: "multi_click",
    x: 500,
    y: 500,
    count: 8,
    interval_ms: 8,
  });
  assert.match(mc1, /x8/);
  assert.equal(events.filter((e) => e[0] === "down").length, 8);
  assert.equal(events.filter((e) => e[0] === "up").length, 8);

  events.length = 0;
  const mc2 = await session.execute({
    action: "multi_click",
    points: [
      [100, 100],
      [200, 200],
      [300, 300],
    ],
    interval_ms: 5,
  });
  assert.match(mc2, /x3/);
  assert.equal(events.filter((e) => e[0] === "down").length, 3);

  // 3. Smooth 2-axis pixel scroll with Cmd zoom modifier
  events.length = 0;
  const ss = await session.execute({
    action: "smooth_scroll",
    x: 500,
    y: 500,
    dy: -120,
    dx: 40,
    modifiers: ["cmd"],
    steps: 6,
    duration_ms: 90,
  });
  assert.match(ss, /smooth_scroll/);
  const s2d = events.filter((e) => e[0] === "scroll2D");
  assert.equal(s2d.length, 6);
  const sumDy = s2d.reduce((a, e) => a + e[1], 0);
  const sumDx = s2d.reduce((a, e) => a + e[2], 0);
  assert.equal(sumDy, -120);
  assert.equal(sumDx, 40);
  assert.ok(s2d.every((e) => (e[3] & (1 << 20)) !== 0));
  assert.equal(heldKeys.size, 0);
});

test("browser normalization, Safari prompt inference, fuzzy app resolution, and synthetic event marker", () => {
  const {
    normalizeBrowserName,
    inferBrowserFromPrompt,
    resolveMacAppName,
  } = require("../agent.cjs");
  const nativeDriver = require("../../app/native");

  assert.equal(nativeDriver.SYNTHETIC_EVENT_USER_DATA, 0x5a495021);
  assert.equal(typeof nativeDriver.scroll2D, "function");

  assert.equal(normalizeBrowserName("safari"), "Safari");
  assert.equal(normalizeBrowserName("Chrome"), "Google Chrome");
  assert.equal(normalizeBrowserName("auto"), null);
  assert.equal(inferBrowserFromPrompt("Open Wikipedia in Safari"), "Safari");
  assert.equal(
    inferBrowserFromPrompt("Test this page in Chrome"),
    "Google Chrome",
  );
  assert.equal(inferBrowserFromPrompt("Compare Safari and Chrome"), null);

  assert.equal(resolveMacAppName("vscode"), "Visual Studio Code");
  assert.equal(resolveMacAppName("Safari"), "Safari");
  assert.equal(resolveMacAppName("settings"), "System Settings");
  assert.equal(resolveMacAppName("Zip"), null);
  assert.equal(resolveMacAppName("Keychain Access"), null);
  assert.equal(resolveMacAppName("../etc/passwd"), null);
});

test("autonomous desktop file_drop triggers mandatory review on sensitive files and runs cleanly on safe files", async () => {
  const fs = require("node:fs");
  const os = require("node:os");
  const path = require("node:path");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "zip-fd-run-"));
  const safeFile = path.join(tmpDir, "demo.txt");
  const secretFile = path.join(tmpDir, ".env");
  fs.writeFileSync(safeFile, "hello");
  fs.writeFileSync(secretFile, "SECRET=1");

  const hostOps = [];
  let turn = 0;
  const native = {
    permitted: () => true,
    controls: () => null,
    front: () => ({ pid: 42 }),
    focus: () => ({ window: "w", frame: displayTarget.bounds, field: null }),
    cursor: async () => ({ x: 500, y: 500 }),
    open: async () => {},
    chrome: { listTabs: async () => [] },
    driver: {
      clicks: () => 0,
      strokes: () => 0,
      typing: () => false,
      pressing: () => false,
      move: () => {},
      press: () => {},
      type: () => {},
      click: () => {},
      scroll: () => {},
    },
  };

  try {
    const res = await runJob(
      {
        text: "Drop demo.txt onto the upload box",
        model: "fixture",
        target: displayTarget,
        trust: "auto",
        hostPid: 999,
      },
      native,
      async (op, arg) => {
        hostOps.push([op, arg]);
        if (op === "frame") return "data:image/jpeg;base64,abc";
        if (op === "file_drop") return { accepted: true, detail: "accepted" };
        if (op === "review") return false; // User denies sensitive drop!
        if (op === "inference") {
          turn++;
          if (turn === 1) {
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
                          id: "fd1",
                          type: "function",
                          function: {
                            name: "desktop",
                            arguments: JSON.stringify({
                              steps: [
                                {
                                  action: "file_drop",
                                  file_paths: [safeFile],
                                  x: 500,
                                  y: 500,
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
          if (turn === 2) {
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
                          id: "fd2",
                          type: "function",
                          function: {
                            name: "desktop",
                            arguments: JSON.stringify({
                              steps: [
                                {
                                  action: "file_drop",
                                  file_paths: [secretFile],
                                  x: 500,
                                  y: 500,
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
                  finish_reason: "stop",
                  message: { role: "assistant", content: "Done." },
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
    assert.fail(
      "Should have thrown Cancelled on denied sensitive file_drop, got: " +
        res.text,
    );
  } catch (err) {
    assert.equal(err.message, "Cancelled");
    const drops = hostOps.filter(([op]) => op === "file_drop");
    const reviews = hostOps.filter(([op]) => op === "review");
    assert.equal(drops.length, 1);
    assert.equal(drops[0][1].paths[0], fs.realpathSync(safeFile));
    assert.equal(reviews.length, 1);
    assert.match(reviews[0][1].title, /sensitive file/i);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("desktop normalizes press keys[] aliases, types >200-char multi-chunk text without false takeover, and respects no_screenshot", async () => {
  const { runJob } = require("../engine.cjs");
  const { LocalCommands } = require("../../app/commands.js");
  const pressed = [];
  const typed = [];
  let strokes = 0;
  let frames = 0;
  let turn = 0;
  const longText = "alpha beta gamma delta ".repeat(14).trim();
  const native = {
    permitted: () => true,
    controls: () => null,
    front: () => ({ pid: 42, name: "Google Chrome" }),
    focus: () => ({ window: "w", frame: displayTarget.bounds, field: null }),
    cursor: async () => ({ x: 500, y: 500 }),
    open: async () => {},
    chrome: { listTabs: async () => [] },
    driver: {
      clicks: () => 0,
      strokes: () => strokes,
      typing: () => false,
      pressing: () => false,
      move: () => {},
      press: (combo) => {
        strokes++;
        pressed.push(combo);
      },
      type: (text) => {
        const piece = Array.isArray(text) ? text.join("") : String(text);
        strokes += piece.length;
        typed.push(piece);
      },
      click: () => {},
      scroll: () => {},
    },
  };

  const res = await runJob(
    {
      text: "Press escape and type a paragraph",
      model: "fixture",
      target: displayTarget,
      trust: "auto",
      hostPid: 999,
    },
    native,
    async (op) => {
      if (op === "frame") {
        frames++;
        return "data:image/jpeg;base64,abc";
      }
      if (op === "inference") {
        turn++;
        if (turn === 1) {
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
                        id: "p1",
                        type: "function",
                        function: {
                          name: "desktop",
                          arguments: JSON.stringify({
                            no_screenshot: true,
                            steps: [
                              { action: "press", keys: ["esc"] },
                              { action: "type", text: longText },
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
                finish_reason: "stop",
                message: { role: "assistant", content: "Typed full text." },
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

  assert.equal(res.text, "Typed full text.");
  assert.deepEqual(pressed, ["escape"]);
  assert.equal(typed.join(""), longText);
  assert.ok(typed.length >= 2);
  // Only Turn-0 initial frame (no extra post-desktop capture thanks to no_screenshot: true)
  assert.equal(frames, 1);
});

test("browser sendKeys handles case-insensitive special keys cleanly", async () => {
  const { makeChromeBridge } = require("../agent.cjs");
  const evals = [];
  const bridge = makeChromeBridge(null, "Google Chrome", async (code) => {
    evals.push(code);
    return JSON.stringify({
      sent: true,
      keys: 1,
      submit: false,
      after_text: "ok",
    });
  });
  await bridge.sendKeys({ text: "enter" });
  assert.ok(evals.length >= 1);
  assert.match(evals[0], /normSpecial/);
  assert.match(evals[0], /enter:\s*\["Enter",\s*13\]/);
});

test("reason tool runs at high effort with auto-captured screenshot in parallel with shell", async () => {
  let turn = 0;
  let reasonEffort = null;
  let reasonHadImage = false;
  let frameCalls = 0;
  const native = {
    permitted: () => true,
    controls: () => null,
    front: () => ({ pid: 42, name: "Google Chrome" }),
    focus: () => ({ window: "w", frame: displayTarget.bounds, field: null }),
    cursor: async () => ({ x: 500, y: 500 }),
    open: async () => {},
    chrome: { listTabs: async () => [] },
    driver: {
      clicks: () => 0,
      strokes: () => 0,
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
      text: "Solve the visual geometry diagram and verify numerically",
      model: "fixture",
      target: displayTarget,
      trust: "auto",
      hostPid: 999,
    },
    native,
    async (op, arg) => {
      if (op === "frame") {
        frameCalls++;
        return "data:image/jpeg;base64,imgdata";
      }
      if (op === "inference") {
        const sys = String(arg?.body?.messages?.[0]?.content || "");
        if (sys.includes("Deep Reasoner")) {
          reasonEffort = arg.body.reasoning_effort;
          const u = arg.body.messages[1]?.content;
          reasonHadImage =
            Array.isArray(u) && u.some((p) => p?.type === "image_url");
          return {
            status: 200,
            json: {
              choices: [
                {
                  finish_reason: "stop",
                  message: {
                    role: "assistant",
                    content: "Exact answer: 1 + sqrt(2)",
                  },
                },
              ],
            },
          };
        }
        if (sys.includes("Macro-Reasoner")) {
          return {
            status: 200,
            json: {
              choices: [
                {
                  finish_reason: "stop",
                  message: {
                    role: "assistant",
                    content: "- Verify with reason + python",
                  },
                },
              ],
            },
          };
        }
        turn++;
        if (turn === 1) {
          return {
            status: 200,
            json: {
              choices: [
                {
                  finish_reason: "tool_calls",
                  message: {
                    role: "assistant",
                    content: "",
                    tool_calls: [
                      {
                        id: "c_reason",
                        type: "function",
                        function: {
                          name: "reason",
                          arguments: JSON.stringify({
                            question: "Find k from the geometry diagram.",
                            effort: "high",
                            attach_screenshot: true,
                          }),
                        },
                      },
                      {
                        id: "c_shell",
                        type: "function",
                        function: {
                          name: "shell",
                          arguments: JSON.stringify({
                            command: "echo verified_2.414",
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
                message: {
                  role: "assistant",
                  content: "Verified: 1 + sqrt(2).",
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

  assert.equal(res.text, "Verified: 1 + sqrt(2).");
  assert.equal(reasonEffort, "high");
  assert.equal(reasonHadImage, true);
  assert.ok(frameCalls >= 1);
});

test("PREVIEW_JS & clickEl/typeEl support universal modals, math LaTeX, visible-only targets, and added_text diffs", async () => {
  const { PREVIEW_JS, makeChromeBridge } = require("../agent.cjs");
  assert.doesNotThrow(() => new Function(PREVIEW_JS));
  assert.match(PREVIEW_JS, /__zipModals/);
  assert.match(PREVIEW_JS, /elementFromPoint/);
  assert.match(PREVIEW_JS, /\[ACTIVE POPUP ON SCREEN:/);
  assert.match(PREVIEW_JS, /katex/);
  assert.match(PREVIEW_JS, /mq-editable-field/);

  const calls = [];
  const bridge = makeChromeBridge(null, "Google Chrome", async (code) => {
    calls.push(code);
    if (code.includes("__zipModals")) {
      return JSON.stringify({
        url: "https://example.test/quiz",
        bodyLen: 200,
        modals: [
          {
            text: "Please rationalize the denominator.",
            buttons: [{ sel: "button.ok", label: "OK" }],
          },
        ],
        text: "[ACTIVE POPUP ON SCREEN: Please rationalize the denominator. | Buttons: OK (button.ok)]\n\nProblem 1\nCorrect! Way to go!",
      });
    }
    return JSON.stringify({
      clicked: true,
      clicks: 1,
      tag: "button",
      text: "Submit",
      _preLines: ["Problem 1"],
      _preUrl: "https://example.test/quiz",
    });
  });

  const clickRes = await bridge.clickEl({
    selector: "button.submit",
    wait_ms: 10,
  });
  assert.equal(clickRes.clicked, true);
  assert.ok(
    Array.isArray(clickRes.after_modals) && clickRes.after_modals.length === 1,
  );
  assert.match(clickRes.added_text, /Correct! Way to go!/);
  assert.match(calls[0], /visibleBox/);

  let typedCode = "";
  const typeBridge = makeChromeBridge(null, "Google Chrome", async (code) => {
    typedCode = code;
    return JSON.stringify({ typed: true, method: "mathquill", preview: "2" });
  });
  const typeRes = await typeBridge.typeEl({
    selector: 'input[placeholder="Enter your answer"]',
    text: "2",
    skipPreview: true,
  });
  assert.equal(typeRes.typed, true);
  assert.match(typedCode, /isVisibleInput/);
  assert.match(typedCode, /MathQuill/);
});

test("macOS system popup/permission dialog detection triggers auto-screenshot and Accessibility controls injection", async () => {
  const { isMacSystemPopup } = require("../agent.cjs");
  assert.equal(isMacSystemPopup({ name: "CoreServicesUIAgent" }), true);
  assert.equal(isMacSystemPopup({ name: "UserNotificationCenter" }), true);
  assert.equal(isMacSystemPopup({ name: "SecurityAgent" }), true);
  assert.equal(
    isMacSystemPopup({ bundle: "com.apple.universalaccessAuthWarn" }),
    true,
  );
  assert.equal(isMacSystemPopup({ name: "Google Chrome" }), false);

  let turn = 0;
  let popupPromptSeen = false;
  let popupImageSeen = false;
  let frameCount = 0;
  const native = {
    permitted: () => true,
    controls: () => [
      { role: "AXButton", label: "Allow", x: 610, y: 580 },
      { role: "AXButton", label: "Don't Allow", x: 480, y: 580 },
    ],
    front: () =>
      turn === 0
        ? { pid: 42, name: "Google Chrome" }
        : {
            pid: 777,
            name: "UserNotificationCenter",
            bundle: "com.apple.UserNotificationCenter",
          },
    focus: () => ({ window: "w", frame: displayTarget.bounds, field: null }),
    cursor: async () => ({ x: 500, y: 500 }),
    open: async () => {},
    chrome: { listTabs: async () => [] },
    driver: {
      clicks: () => 0,
      strokes: () => 0,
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
      text: "Check browser status",
      model: "fixture",
      target: displayTarget,
      trust: "auto",
      hostPid: 999,
    },
    native,
    async (op, arg) => {
      if (op === "frame") {
        frameCount++;
        return "data:image/jpeg;base64,syspopupimg";
      }
      if (op === "inference") {
        const sys = String(arg?.body?.messages?.[0]?.content || "");
        if (sys.includes("Macro-Reasoner")) {
          return {
            status: 200,
            json: {
              choices: [
                {
                  finish_reason: "stop",
                  message: { role: "assistant", content: "- Check" },
                },
              ],
            },
          };
        }
        turn++;
        if (turn === 1) {
          return {
            status: 200,
            json: {
              choices: [
                {
                  finish_reason: "tool_calls",
                  message: {
                    role: "assistant",
                    content: "",
                    tool_calls: [
                      {
                        id: "c_mem",
                        type: "function",
                        function: {
                          name: "memory",
                          arguments: JSON.stringify({
                            action: "set",
                            key: "step",
                            value: "1",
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
        for (const m of arg.body.messages) {
          if (Array.isArray(m.content)) {
            for (const part of m.content) {
              if (
                part.type === "text" &&
                part.text.includes(
                  "macOS system popup/dialog detected on screen: UserNotificationCenter",
                ) &&
                part.text.includes("Allow")
              ) {
                popupPromptSeen = true;
              }
              if (
                part.type === "image_url" &&
                part.image_url?.url === "data:image/jpeg;base64,syspopupimg"
              ) {
                popupImageSeen = true;
              }
            }
          }
        }
        return {
          status: 200,
          json: {
            choices: [
              {
                finish_reason: "stop",
                message: {
                  role: "assistant",
                  content:
                    "A macOS permission dialog appeared; please approve Allow or Don't Allow.",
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

  assert.match(res.text, /macOS permission dialog/i);
  assert.equal(popupPromptSeen, true);
  assert.equal(popupImageSeen, true);
  assert.ok(frameCount >= 1);
});

test("browser locateEl & pre-action cursor glide emit move before click with exact zero-toolbar chrome_top", async () => {
  const { makeChromeBridge } = require("../agent.cjs");
  const bridge = makeChromeBridge(null, "Google Chrome", async (code) => {
    assert.match(code, /pointerover/);
    assert.match(code, /mouseover/);
    assert.match(code, /devicePixelRatio/);
    return JSON.stringify({
      found: true,
      cx: 410,
      cy: 520,
      iw: 1470,
      ih: 923,
      ow: 1470,
      oh: 923,
      dpr: 2,
      wx: 0,
      wy: 33,
      label: "SUBMIT",
    });
  });
  const loc = await bridge.locateEl({ selector: ".alc--submit" });
  assert.equal(loc.found, true);
  assert.equal(loc.screen_x, 410);
  assert.equal(loc.screen_y, 553);
  assert.equal(loc.label, "SUBMIT");

  const order = [];
  let turn = 0;
  const native = {
    permitted: () => true,
    controls: () => null,
    front: () => ({ pid: 42, name: "Google Chrome" }),
    focus: () => ({ window: "w", frame: displayTarget.bounds, field: null }),
    cursor: async () => ({ x: 500, y: 500 }),
    open: async () => {},
    chrome: {
      listTabs: async () => [
        { active: true, title: "Demo", url: "https://example.test" },
      ],
      locateEl: async () => {
        order.push("locate");
        return { found: true, screen_x: 410, screen_y: 553, label: "SUBMIT" };
      },
      clickEl: async () => {
        order.push("dom_click");
        return { clicked: true, text: "SUBMIT", screen_x: 410, screen_y: 553 };
      },
    },
    driver: {
      clicks: () => 0,
      strokes: () => 0,
      typing: () => false,
      pressing: () => false,
      move: () => {},
      press: () => {},
      type: () => {},
      click: () => {},
      scroll: () => {},
    },
  };
  await runJob(
    {
      text: "Click submit on the page",
      model: "live-sim",
      target: displayTarget,
      trust: "auto",
      dualBrain: false,
      hostPid: 999,
    },
    native,
    async (op) => {
      if (op === "inference") {
        turn++;
        if (turn === 1) {
          return {
            status: 200,
            json: {
              choices: [
                {
                  finish_reason: "tool_calls",
                  message: {
                    role: "assistant",
                    content: "",
                    tool_calls: [
                      {
                        id: "c_clk",
                        type: "function",
                        function: {
                          name: "browser",
                          arguments: JSON.stringify({
                            action: "click",
                            selector: "button.submit",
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
                message: { role: "assistant", content: "Clicked SUBMIT." },
              },
            ],
          },
        };
      }
      return true;
    },
    new AbortController().signal,
    new LocalCommands(),
    (op, arg) => {
      if (op === "cursor")
        order.push(`cursor:${arg.kind}:${arg.screen_x},${arg.screen_y}`);
    },
  );
  assert.deepEqual(order, [
    "locate",
    "cursor:move:410,553",
    "cursor:click:410,553",
    "dom_click",
  ]);
});

test("parseCaptionPayload & formatTranscriptCues handle JSON3, WebVTT/SRT, and TimedText XML", () => {
  const {
    parseCaptionPayload,
    formatTranscriptCues,
    formatTimecode,
  } = require("../agent.cjs");

  assert.equal(formatTimecode(0), "00:00");
  assert.equal(formatTimecode(84), "01:24");
  assert.equal(formatTimecode(3665), "1:01:05");

  const json3 = JSON.stringify({
    events: [
      { tStartMs: 1200, segs: [{ utf8: "Euler&#39;s " }, { utf8: "formula" }] },
      { tStartMs: 1200, segs: [{ utf8: "Euler's formula" }] },
      { tStartMs: 65400, segs: [{ utf8: "relates e, i, and pi." }] },
    ],
  });
  const jCues = parseCaptionPayload(json3);
  assert.equal(jCues.length, 2);
  assert.deepEqual(jCues[0], { start_s: 1.2, text: "Euler's formula" });
  assert.deepEqual(jCues[1], { start_s: 65.4, text: "relates e, i, and pi." });

  const vtt = `WEBVTT

00:00:02.500 --> 00:00:05.000 align:start
<c>First</c> line here

00:01:10.000 --> 00:01:14.000
Second &amp; final line`;
  const vCues = parseCaptionPayload(vtt);
  assert.equal(vCues.length, 2);
  assert.equal(vCues[0].start_s, 2.5);
  assert.equal(vCues[0].text, "First line here");
  assert.equal(vCues[1].start_s, 70);
  assert.equal(vCues[1].text, "Second & final line");

  const xml = `<?xml version="1.0"?><transcript><text start="4.5" dur="2.0">Hello &quot;world&quot;</text><p t="90000" d="3000">At ninety seconds</p></transcript>`;
  const xCues = parseCaptionPayload(xml);
  assert.equal(xCues.length, 2);
  assert.deepEqual(xCues[0], { start_s: 4.5, text: 'Hello "world"' });
  assert.deepEqual(xCues[1], { start_s: 90, text: "At ninety seconds" });

  const longCues = Array.from({ length: 120 }, (_, i) => ({
    start_s: i * 10,
    text: `Segment number ${i} discussing topic alpha beta gamma delta`,
  }));
  const fmt = formatTranscriptCues(longCues, 600, 1200);
  assert.equal(fmt.total_cues, 120);
  assert.match(fmt.around_now, /\[10:00\] Segment number 60/);
  assert.match(fmt.transcript, /around 10:00/);
});

test("vision(watch) and browser(media:inspect) run in parallel, attach storyboard + live audio transcript, and map video desktop_roi", async () => {
  const { makeChromeBridge, PREVIEW_JS } = require("../agent.cjs");
  assert.match(PREVIEW_JS, /querySelectorAll\("video"\)/);

  let evalStep = 0;
  const bridge = makeChromeBridge(null, "Google Chrome", async (code) => {
    evalStep++;
    if (evalStep === 1) {
      assert.match(code, /video/);
      return JSON.stringify({
        found: true,
        tag: "video",
        title: "Euler's Formula - YouTube",
        url: "https://www.youtube.com/watch?v=demo",
        op: "inspect",
        playing: true,
        paused: false,
        ended: false,
        time_s: 84.2,
        duration_s: 612.0,
        rate: 1,
        muted: false,
        volume: 1,
        resolution: "1920x1080",
        viewport: { w: 1440, h: 900 },
        _rect: {
          l: 72,
          t: 90,
          w_px: 864,
          h_px: 486,
          vx: 50,
          vy: 100,
          vw: 600,
          vh: 540,
        },
        _win: { x: 0, y: 0, w: 1440, h: 900, chrome_top: 0, chrome_left: 0 },
        live_captions: "Notice how e to the i pi rotates by 180 degrees",
        chapters: [{ start_s: 0, title: "Intro" }],
        _syncCues: [],
        _captionFetchStarted: true,
        caption_lang: "en",
      });
    }
    return JSON.stringify({
      done: true,
      status: 200,
      text: JSON.stringify({
        events: [
          { tStartMs: 80000, segs: [{ utf8: "e^(i pi) + 1 = 0" }] },
          { tStartMs: 85000, segs: [{ utf8: "rotates on the unit circle" }] },
        ],
      }),
    });
  });

  const mediaInfo = await bridge.mediaControl(
    { op: "inspect" },
    { x: 0, y: 0, width: 1440, height: 900 },
  );
  assert.equal(mediaInfo.found, true);
  assert.equal(mediaInfo.playing, true);
  assert.equal(mediaInfo.time_fmt, "01:24");
  assert.equal(mediaInfo.duration_fmt, "10:12");
  assert.deepEqual(mediaInfo.desktop_roi, { x: 50, y: 100, w: 600, h: 540 });
  assert.equal(mediaInfo.transcript_cues, 2);
  assert.match(mediaInfo.transcript_around_now, /e\^\(i pi\) \+ 1 = 0/);

  let watchActive = false;
  let sawConcurrentMedia = false;
  let turn = 0;
  let sawStoryboardImg = false;
  let sawAudioTranscript = false;
  const native = {
    permitted: () => true,
    controls: () => null,
    front: () => ({ pid: 42, name: "Google Chrome" }),
    focus: () => ({ window: "w", frame: displayTarget.bounds, field: null }),
    cursor: async () => ({ x: 500, y: 500 }),
    open: async () => {},
    chrome: {
      listTabs: async () => [
        {
          active: true,
          title: "Euler's Formula - YouTube",
          url: "https://www.youtube.com/watch?v=demo",
        },
      ],
      mediaControl: async (opts) => {
        if (watchActive) sawConcurrentMedia = true;
        return {
          found: true,
          playing: true,
          op: opts.op,
          time_fmt: "01:24",
          desktop_roi: { x: 50, y: 100, w: 600, h: 540 },
          transcript_around_now: "[01:24] rotating along the unit circle",
        };
      },
    },
    driver: {
      clicks: () => 0,
      strokes: () => 0,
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
      text: "Watch this YouTube video live and analyze what it's explaining",
      model: "live-sim",
      target: displayTarget,
      trust: "auto",
      dualBrain: false,
      hostPid: 999,
    },
    native,
    async (op, payload) => {
      if (op === "watch") {
        watchActive = true;
        await new Promise((r) => setTimeout(r, 30));
        watchActive = false;
        assert.equal(payload.listen, true);
        assert.equal(payload.frames, 6);
        assert.deepEqual(payload.roi, { x: 50, y: 100, w: 600, h: 540 });
        return {
          image: "data:image/jpeg;base64,storyboardJPEG",
          duration_s: 5.0,
          frames_captured: 6,
          grid: "3x2",
          timestamps: [
            "#1 +0.0s",
            "#2 +1.0s",
            "#3 +2.0s",
            "#4 +3.0s",
            "#5 +4.0s",
            "#6 +5.0s",
          ],
          motion: 0.142,
          video_moving: true,
          audio_captured: true,
          audio_active: true,
          audio_db: -14.2,
          audio_status: "ok",
          audio_transcript:
            "As theta increases, e to the i theta traces the unit circle.",
        };
      }
      if (op === "inference") {
        turn++;
        if (turn === 1) {
          return {
            status: 200,
            json: {
              choices: [
                {
                  finish_reason: "tool_calls",
                  message: {
                    role: "assistant",
                    content: "",
                    tool_calls: [
                      {
                        id: "w1",
                        type: "function",
                        function: {
                          name: "vision",
                          arguments: JSON.stringify({
                            action: "watch",
                            duration_s: 5,
                            frames: 6,
                            listen: true,
                            x: 50,
                            y: 100,
                            w: 600,
                            h: 540,
                          }),
                        },
                      },
                      {
                        id: "m1",
                        type: "function",
                        function: {
                          name: "browser",
                          arguments: JSON.stringify({
                            action: "media",
                            op: "inspect",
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
        const msgs = payload?.body?.messages || [];
        for (const m of msgs) {
          if (
            m.role === "tool" &&
            typeof m.content === "string" &&
            m.content.includes("traces the unit circle")
          ) {
            sawAudioTranscript = true;
          }
          if (
            m.role === "user" &&
            Array.isArray(m.content) &&
            m.content.some(
              (p) =>
                p?.type === "image_url" &&
                p.image_url?.url === "data:image/jpeg;base64,storyboardJPEG",
            )
          ) {
            sawStoryboardImg = true;
          }
        }
        return {
          status: 200,
          json: {
            choices: [
              {
                finish_reason: "stop",
                message: {
                  role: "assistant",
                  content:
                    "The video animates e^(i*theta) tracing the unit circle.",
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

  assert.equal(sawConcurrentMedia, true);
  assert.equal(sawStoryboardImg, true);
  assert.equal(sawAudioTranscript, true);
  assert.match(res.text, /unit circle/i);
});

test("basic Mac/web/screen routing, local system clock injection, web_search tool, and graceful screen fallback", async () => {
  const { inspect, runJob } = require("../engine.cjs");
  const { needsInitialScreen, agentTools } = require("../agent.cjs");
  const { LocalCommands } = require("../../app/commands.js");

  const cmds = new LocalCommands();
  assert.equal(inspect("whats using all my ram", cmds).kind, "agent");
  assert.equal(inspect("can u delete the reminder", cmds).kind, "agent");
  assert.equal(inspect("whats the weather today", cmds).kind, "agent");
  assert.equal(inspect("whats my token usage today", cmds).kind, "agent");
  assert.equal(inspect("help me complete the task", cmds).kind, "agent");

  assert.equal(needsInitialScreen("what is the date"), false);
  assert.equal(needsInitialScreen("whats using all my ram"), false);
  assert.equal(needsInitialScreen("can u delete the reminder"), false);
  assert.equal(needsInitialScreen("whats the weather today"), false);
  assert.equal(needsInitialScreen("was the riemann hypothesis solved"), false);
  assert.equal(needsInitialScreen("whats my token usage today"), true);
  assert.equal(needsInitialScreen("help me complete the task"), true);
  assert.equal(needsInitialScreen("draw me a cute dog"), true);

  assert.ok(agentTools().some((t) => t.function?.name === "web_search"));

  let sawClock = false;
  let sawFrameNote = false;
  let searchCalls = [];
  let turn = 0;
  const native = {
    permitted: () => true,
    controls: () => null,
    front: () => ({ pid: 42, name: "Finder" }),
    focus: () => null,
    cursor: async () => ({ x: 100, y: 100 }),
    open: async () => {},
    chrome: { listTabs: async () => [] },
    webSearch: async (args) => {
      searchCalls.push(args);
      if (args.type === "weather") {
        return {
          query: args.query,
          weather: { location: "Sydney, AU", current: { temp_c: "25" } },
        };
      }
      return {
        query: args.query,
        wikipedia: [
          {
            title: "Alpöge's proof of the Riemann hypothesis",
            extract: "Released on 20 November 2026.",
          },
        ],
      };
    },
    driver: {
      clicks: () => 0,
      strokes: () => 0,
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
      text: "Check my screen, today's weather, and whether the Riemann hypothesis was solved",
      model: "fixture",
      target: displayTarget,
      trust: "auto",
      hostPid: 999,
    },
    native,
    async (op, payload) => {
      if (op === "frame") {
        throw new Error(
          "Screen Recording permission needs refreshing for this build of Zip.",
        );
      }
      if (op === "inference") {
        turn++;
        const msgs = payload?.body?.messages || [];
        if (turn === 1) {
          const userMsg = JSON.stringify(msgs[1]?.content || "");
          sawClock = /Local system clock:/i.test(userMsg);
          sawFrameNote = /Screen Recording permission needs refreshing/i.test(
            userMsg,
          );
          return {
            status: 200,
            json: {
              choices: [
                {
                  finish_reason: "tool_calls",
                  message: {
                    role: "assistant",
                    content: "",
                    tool_calls: [
                      {
                        id: "ws1",
                        type: "function",
                        function: {
                          name: "web_search",
                          arguments: JSON.stringify({
                            query: "weather today",
                            type: "weather",
                          }),
                        },
                      },
                      {
                        id: "ws2",
                        type: "function",
                        function: {
                          name: "web_search",
                          arguments: JSON.stringify({
                            query: "was the riemann hypothesis solved",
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
                message: {
                  role: "assistant",
                  content:
                    "Sydney is 25°C, and Levent Alpöge released a proof of the Riemann hypothesis in Nov 2026.",
                },
              },
            ],
          },
        };
      }
      return true;
    },
    new AbortController().signal,
    cmds,
  );

  assert.equal(sawClock, true);
  assert.equal(sawFrameNote, true);
  assert.equal(searchCalls.length, 2);
  assert.match(res.text, /25°C.*2026/i);
});

test("14-scenario Automation Bench: local PDF tab inspection, close_tab, YouTube transcript #expand, and blank-Doc clarification", async () => {
  const { AUTOMATION_BENCH } = require("./automation_bench.cjs");
  const {
    makeChromeBridge,
    agentTools,
    readLocalPdf,
  } = require("../agent.cjs");

  // Full 14-scenario catalog is present and well-structured
  assert.equal(AUTOMATION_BENCH.length, 14);
  const ids = AUTOMATION_BENCH.map((c) => c.id);
  for (const required of [
    "01-youtube-ai-search",
    "02-imo-aops-bbcode-draft",
    "03-google-slides-shenzhen",
    "04-codex-usage-discovery",
    "05-pdf-tab-c4-source",
    "06-blank-doc-image-gen-intent",
    "07-gemini-helium-parallel-caption",
  ]) {
    assert.ok(ids.includes(required), `Missing scenario ${required}`);
  }

  // Tool schema exposes close_tab + multi-URL web_search(type:'youtube'|'web'|'news'|'weather')
  const tools = agentTools();
  const browserTool = tools.find((t) => t.function?.name === "browser");
  assert.ok(
    browserTool.function.parameters.properties.steps.items.properties.action.enum.includes(
      "close_tab",
    ),
  );
  const wsTool = tools.find((t) => t.function?.name === "web_search");
  assert.ok(
    wsTool.function.parameters.properties.type.enum.includes("youtube"),
  );
  assert.ok(wsTool.function.parameters.properties.urls);

  // readLocalPdf gracefully rejects non-file / missing paths without throwing
  assert.equal(await readLocalPdf("https://example.com/a.pdf", "C4"), null);
  assert.equal(
    await readLocalPdf("file:///nonexistent/missing.pdf", "C4"),
    null,
  );

  // mediaControl injects #expand fallback + description extraction for PO-token-gated YouTube pages
  const seenScripts = [];
  const bridge = makeChromeBridge(null, "Google Chrome", async (code) => {
    seenScripts.push(code);
    return JSON.stringify({
      found: true,
      tag: "video",
      title: "AI NEWS - YouTube",
      url: "https://www.youtube.com/watch?v=demo123",
      op: "inspect",
      playing: true,
      paused: false,
      ended: false,
      time_s: 10,
      duration_s: 600,
      rate: 1,
      muted: false,
      volume: 1,
      viewport: { w: 1440, h: 900 },
      _rect: {
        l: 0,
        t: 0,
        w_px: 800,
        h_px: 450,
        vx: 0,
        vy: 0,
        vw: 555,
        vh: 500,
      },
      live_captions: "",
      description: "00:00 Skydive 03:12 Gemini Helium",
      chapters: [{ start_s: 0, title: "Skydive" }],
      _syncCues: [],
      _captionFetchStarted: false,
      _transcriptPanelClicked: true,
    });
  });
  const mres = await bridge.mediaControl({ op: "inspect" });
  assert.equal(mres.found, true);
  assert.match(mres.description, /Gemini Helium/);
  assert.match(seenScripts[0], /#description-inline-expander #expand/);
});

test("makeShellBridge kills entire process group on timeout and abort without leaving orphaned children", async () => {
  if (process.platform === "win32") return;
  const { makeShellBridge } = require("../agent.cjs");
  const { setTimeout: pause } = require("node:timers/promises");
  const runShell = makeShellBridge();

  const isAlive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  // 1. Timeout must kill spawned background child & release stdout pipe promptly
  const t0 = Date.now();
  const res = await runShell(
    `python3 -c 'import os, time; print("CHILD_PID=" + str(os.getpid()), flush=True); time.sleep(30)' & wait`,
    350,
  );
  const elapsed = Date.now() - t0;
  assert.equal(res.timedOut, true);
  assert.equal(res.exitCode, 124);
  assert.ok(
    elapsed < 4000,
    `Expected prompt timeout teardown, took ${elapsed}ms`,
  );
  const pidMatch = res.stdout.match(/CHILD_PID=(\d+)/);
  assert.ok(pidMatch, `Expected child PID in stdout, got: ${res.stdout}`);
  const childPid = Number(pidMatch[1]);
  await pause(120);
  assert.equal(
    isAlive(childPid),
    false,
    `Orphaned child PID ${childPid} survived shell timeout!`,
  );

  // 2. Abort signal must also terminate spawned child process group
  const ac = new AbortController();
  let abortPid = 0;
  const abortFile = `/tmp/zip-abort-pid-${process.pid}-${Date.now()}`;
  const runP = runShell(
    `python3 -c 'import os, time; open(${JSON.stringify(abortFile)}, "w").write(str(os.getpid())); time.sleep(30)' & wait`,
    15000,
    ac.signal,
  );
  for (let i = 0; i < 30; i++) {
    await pause(30);
    try {
      abortPid = Number(
        require("node:fs").readFileSync(abortFile, "utf8").trim(),
      );
      if (abortPid > 0) break;
    } catch {}
  }
  ac.abort();
  await assert.rejects(runP, /Cancelled/);
  await pause(180);
  try {
    require("node:fs").unlinkSync(abortFile);
  } catch {}
  assert.ok(abortPid > 0, "Child PID should have been written before abort");
  assert.equal(
    isAlive(abortPid),
    false,
    `Orphaned child PID ${abortPid} survived abort!`,
  );
});

test("parseDdgLiteHtml handles varied attributes/redirects and runAutonomous injects timeout, duplicate-loop, and turn-budget guards", async () => {
  const { parseDdgLiteHtml } = require("../agent.cjs");
  const html = `
    <table>
      <tr><td><a rel="nofollow" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fartofproblemsolving.com%2Fwiki%2Findex.php%2F2000_IMO_Problems&amp;rut=abc" class='result-link'>2000 IMO Problems - AoPS</a></td></tr>
      <tr><td class='result-snippet'>Problem 4: A magician has one hundred cards numbered 1 to 100 in three boxes.</td></tr>
      <tr><td><a class="result-link" href="https://example.org/test">Example Org</a></td></tr>
      <tr><td class="result-snippet">Second snippet text</td></tr>
    </table>
  `;
  const parsed = parseDdgLiteHtml(html, 5);
  assert.equal(parsed.length, 2);
  assert.equal(
    parsed[0].url,
    "https://artofproblemsolving.com/wiki/index.php/2000_IMO_Problems",
  );
  assert.match(parsed[0].snippet, /magician/i);
  assert.equal(parsed[1].url, "https://example.org/test");

  // Verify timeout guard, duplicate-call loop guard, and final-turn budget nudge
  let turn = 0;
  let sawTimeoutGuard = false;
  let sawLoopGuard = false;
  let sawTurnBudget = false;
  const native = {
    permitted: () => true,
    controls: () => null,
    front: () => ({ pid: 42, name: "Terminal" }),
    focus: () => ({ window: "w", frame: displayTarget.bounds, field: null }),
    cursor: async () => ({ x: 100, y: 100 }),
    open: async () => {},
    chrome: { listTabs: async () => [] },
    shell: async (cmd) => {
      if (cmd === "slow") {
        return { exitCode: 124, timedOut: true, stdout: "", stderr: "timeout" };
      }
      return { exitCode: 0, stdout: "ok:" + cmd, stderr: "" };
    },
    webSearch: async () => ({ query: "q", web: [] }),
    driver: {
      clicks: () => 0,
      strokes: () => 0,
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
      text: "Run a quick shell probe",
      model: "fixture",
      target: displayTarget,
      trust: "auto",
      maxTurns: 8,
      hostPid: 999,
    },
    native,
    async (op, arg) => {
      if (op === "inference") {
        const msgs = arg.body.messages;
        const lastTool = msgs.filter((m) => m.role === "tool").at(-1);
        if (lastTool?.content?.includes("[Timeout guard]"))
          sawTimeoutGuard = true;
        if (lastTool?.content?.includes("[Loop guard]")) sawLoopGuard = true;
        if (lastTool?.content?.includes("[Turn budget]")) sawTurnBudget = true;
        turn++;
        if (turn === 1) {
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
                        id: "t1",
                        type: "function",
                        function: {
                          name: "shell",
                          arguments: JSON.stringify({ command: "slow" }),
                        },
                      },
                    ],
                  },
                },
              ],
            },
          };
        }
        if (turn === 2 || turn === 3) {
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
                        id: "t" + turn,
                        type: "function",
                        function: {
                          name: "web_search",
                          arguments: JSON.stringify({ query: "same-query" }),
                        },
                      },
                    ],
                  },
                },
              ],
            },
          };
        }
        if (turn <= 7) {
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
                        id: "t" + turn,
                        type: "function",
                        function: {
                          name: "shell",
                          arguments: JSON.stringify({
                            command: "step-" + turn,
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
                message: {
                  role: "assistant",
                  content: "Synthesized cleanly on final turn.",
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

  assert.equal(res.text, "Synthesized cleanly on final turn.");
  assert.equal(sawTimeoutGuard, true);
  assert.equal(sawLoopGuard, true);
  assert.equal(sawTurnBudget, true);

  // Also verify graceful tool-free synthesis when all maxTurns emit tool calls
  let synthCalledWithoutTools = false;
  const resPaused = await runJob(
    {
      text: "Run an 8-step probe",
      model: "fixture",
      target: displayTarget,
      trust: "auto",
      maxTurns: 8,
      hostPid: 999,
    },
    native,
    async (op, arg) => {
      if (op === "inference") {
        if (!arg.body.tools) {
          synthCalledWithoutTools = true;
          return {
            status: 200,
            json: {
              choices: [
                {
                  finish_reason: "stop",
                  message: {
                    role: "assistant",
                    content:
                      "Completed 8 steps and verified intermediate result 42.",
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
                finish_reason: "tool_calls",
                message: {
                  role: "assistant",
                  tool_calls: [
                    {
                      id: "loop-" + Math.random().toString(36).slice(2, 7),
                      type: "function",
                      function: {
                        name: "shell",
                        arguments: JSON.stringify({
                          command:
                            "step-" + Math.random().toString(36).slice(2, 7),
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
  );
  assert.equal(synthCalledWithoutTools, true);
  assert.equal(resPaused.paused, true);
  assert.match(resPaused.text, /verified intermediate result 42/i);
});

test("nativePointer drives real physical cursor for desktop actions and visible browser clicks/types, and GUI prompts capture screen", async () => {
  const { needsInitialScreen, buildSystemPrompt } = require("../agent.cjs");
  assert.equal(
    needsInitialScreen("move my discord tab to be #3 on the list"),
    true,
  );
  assert.equal(needsInitialScreen("reorder my Chrome tabs"), true);
  assert.equal(needsInitialScreen("click the settings button"), true);
  assert.equal(needsInitialScreen("what is the date"), false);
  assert.equal(needsInitialScreen("Check React releases on GitHub"), false);

  const sysPrompt = buildSystemPrompt(true);
  assert.match(sysPrompt, /real mouse and keyboard/i);
  assert.match(sysPrompt, /never click.*osascript/i);

  const pointerCalls = [];
  let domClicks = 0;
  let domTypes = 0;
  let turn = 0;
  const native = {
    permitted: () => true,
    controls: () => null,
    front: () => ({ pid: 42, name: "Google Chrome" }),
    focus: () => ({ window: "w", frame: displayTarget.bounds, field: null }),
    cursor: async () => ({ x: 500, y: 500 }),
    open: async () => {},
    chrome: {
      listTabs: async () => [
        {
          active: true,
          title: "Demo",
          url: "https://example.test",
          browser: "Google Chrome",
        },
      ],
      evalJs: async () =>
        JSON.stringify({
          url: "https://example.test/next",
          ready: "complete",
          text: "Submitted OK",
          modals: [],
        }),
      locateEl: async (args) => ({
        found: true,
        in_viewport: true,
        screen_x: args?.input ? 310 : 410,
        screen_y: args?.input ? 220 : 553,
        label: args?.input ? "Search" : "SUBMIT",
        browser: "Google Chrome",
      }),
      clickEl: async () => {
        domClicks++;
        return { clicked: true, text: "SUBMIT", screen_x: 410, screen_y: 553 };
      },
      typeEl: async () => {
        domTypes++;
        return { typed: true, text: "hello", screen_x: 310, screen_y: 220 };
      },
    },
    driver: {
      clicks: () => 0,
      strokes: () => 0,
      typing: () => false,
      pressing: () => false,
      move: () => {
        throw Error(
          "nativePointer should execute desktop/browser cursor moves via host pointer",
        );
      },
      press: () => {},
      type: () => {},
      click: () => {
        throw Error(
          "nativePointer should execute desktop/browser clicks via host pointer",
        );
      },
      scroll: () => {},
    },
  };

  const cursorEvents = [];
  const res = await runJob(
    {
      text: "Click submit and drag the Discord tab",
      model: "live-sim",
      target: displayTarget,
      trust: "auto",
      dualBrain: false,
      nativePointer: true,
      hostPid: 999,
    },
    native,
    async (op, arg) => {
      if (op === "pointer") {
        pointerCalls.push(arg);
        return { ok: true, via: "cursor" };
      }
      if (op === "pointer_batch") {
        for (const s of arg.steps || []) pointerCalls.push(s);
        return {
          ok: true,
          via: "cursor_batch",
          count: (arg.steps || []).length,
        };
      }
      if (op === "inference") {
        turn++;
        if (turn === 1) {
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
                        id: "tc_btype",
                        type: "function",
                        function: {
                          name: "browser",
                          arguments: JSON.stringify({
                            action: "type",
                            selector: "input.search",
                            text: "hello",
                          }),
                        },
                      },
                      {
                        id: "tc_bclick",
                        type: "function",
                        function: {
                          name: "browser",
                          arguments: JSON.stringify({
                            action: "click",
                            selector: "button.submit",
                          }),
                        },
                      },
                      {
                        id: "tc_ddrag",
                        type: "function",
                        function: {
                          name: "desktop",
                          arguments: JSON.stringify({
                            steps: [
                              { action: "click", x: 100, y: 200 },
                              {
                                action: "drag",
                                x: 600,
                                y: 40,
                                x2: 260,
                                y2: 40,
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
                finish_reason: "stop",
                message: {
                  role: "assistant",
                  content: "Done with virtual cursor.",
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
    (op, payload) => {
      if (op === "cursor") cursorEvents.push(payload);
    },
  );

  assert.equal(res.text, "Done with virtual cursor.");
  // Browser type & click use virtual ZipCursor glide/ripple + exact DOM action (never hijack physical pointer)
  assert.equal(domTypes, 1);
  assert.equal(domClicks, 1);
  assert.ok(
    cursorEvents.some(
      (e) => e.kind === "click" && e.screen_x === 410 && e.screen_y === 553,
    ),
    "browser(click) should animate virtual ZipCursor at exact target coordinates",
  );
  // Desktop actions route through trusted native Swift host pointer
  assert.equal(pointerCalls.length, 2);
  assert.equal(pointerCalls[0].action, "click");
  assert.equal(pointerCalls[1].action, "drag");
});

test("auto-mode local scroll up runs via host pointer without review or fullscreen target-changed abort", async () => {
  const pointerCalls = [];
  const reviewCalls = [];
  const patchCalls = [];
  const activateCalls = [];
  const native = {
    permitted: () => true,
    controls: () => null,
    front: () => ({ pid: 77 }),
    // Fullscreen Chrome AXWindow (0,0,1470,956) differs from content CGWindow (0,121,1470,835)
    focus: () => ({
      window: "chrome-fs",
      frame: { x: 0, y: 0, width: 1470, height: 956 },
      field: null,
    }),
    cursor: async () => ({ x: 50, y: 50 }),
    open: async () => {},
    driver: {
      clicks: () => 0,
      strokes: () => 0,
      typing: () => false,
      pressing: () => false,
      move: () => {
        throw Error(
          "auto nativePointer local scroll should not use legacy Node driver",
        );
      },
      press: () => {},
      type: () => {},
      click: () => {},
      scroll: () => {
        throw Error("auto nativePointer local scroll should use host pointer");
      },
    },
  };

  const res = await runJob(
    {
      text: "scroll up",
      trust: "auto",
      nativePointer: true,
      hostPid: 999,
      target: {
        pid: 77,
        bundle: "com.google.Chrome",
        name: "Google Chrome",
        bounds: { x: 0, y: 121, width: 1470, height: 835 },
      },
    },
    native,
    async (op, arg) => {
      if (op === "activate") {
        activateCalls.push(arg);
        return true;
      }
      if (op === "pointer") {
        pointerCalls.push(arg);
        return { ok: true, via: "cursor" };
      }
      if (op === "review") {
        reviewCalls.push(arg);
        return false;
      }
      if (op === "patch") {
        patchCalls.push(arg);
        throw Error(
          "Animated content patch should not run for auto local scroll",
        );
      }
      return true;
    },
    new AbortController().signal,
    new LocalCommands(),
  );

  assert.equal(res.local, true);
  assert.equal(res.applied, 1);
  assert.equal(reviewCalls.length, 0);
  assert.equal(patchCalls.length, 0);
  assert.equal(activateCalls.length, 1);
  assert.equal(pointerCalls.length, 1);
  assert.equal(pointerCalls[0].action, "scroll");
  assert.equal(pointerCalls[0].x, 500);
  assert.equal(pointerCalls[0].y, 500);
  assert.ok(pointerCalls[0].dy < 0);
});

test("computeBrowserScreenPoint eliminates +33px fullscreen Chrome notch offset and desktop click stagnation guard fires", async () => {
  const { computeBrowserScreenPoint } = require("../agent.cjs");
  assert.equal(typeof computeBrowserScreenPoint, "function");

  // Case 1: Fullscreen Chrome with exact CGWindow content bounds (0, 121, 1470, 835)
  const fsWithBounds = computeBrowserScreenPoint(
    {
      cx: 760,
      cy: 89,
      iw: 1470,
      ih: 835,
      ow: 1470,
      oh: 956,
      wx: 0,
      wy: 33,
      chrome_top: 121,
      chrome_left: 0,
    },
    { x: 0, y: 121, w: 1470, h: 835 },
    { x: 0, y: 0, width: 1470, height: 956 },
  );
  assert.deepEqual(fsWithBounds, { screen_x: 760, screen_y: 210 });

  // Case 2: Fullscreen Chrome JS-only fallback (no CGWindow bounds; wy=33 + oh=956 > displayBottom=956)
  const fsFallback = computeBrowserScreenPoint(
    {
      cx: 760,
      cy: 89,
      iw: 1470,
      ih: 835,
      ow: 1470,
      oh: 956,
      wx: 0,
      wy: 33,
      chrome_top: 121,
      chrome_left: 0,
    },
    null,
    { x: 0, y: 0, width: 1470, height: 956 },
  );
  assert.deepEqual(fsFallback, { screen_x: 760, screen_y: 210 });

  // Case 3: Normal windowed Chrome
  const windowed = computeBrowserScreenPoint(
    {
      cx: 400,
      cy: 100,
      iw: 1200,
      ih: 762,
      ow: 1200,
      oh: 850,
      wx: 100,
      wy: 60,
      chrome_top: 88,
      chrome_left: 0,
    },
    { x: 100, y: 60, w: 1200, h: 850 },
    { x: 0, y: 0, width: 1470, height: 956 },
  );
  assert.deepEqual(windowed, { screen_x: 500, screen_y: 248 });

  // Case 4: the page is zoomed to 90% (numbers read from a real tab)
  const zoomed = {
    cx: 1238,
    cy: 200,
    iw: 1633,
    ih: 928,
    ow: 1470,
    oh: 835,
    dpr: 1.7999999523162842,
    wx: 0,
    wy: 121,
  };
  const page = { x: 0, y: 121, w: 1470, h: 835, scale: 2 };
  const display = { x: 0, y: 0, width: 1470, height: 956 };
  const right = { screen_x: 1114, screen_y: 301 };
  assert.deepEqual(computeBrowserScreenPoint(zoomed, page, display), right);
  assert.deepEqual(computeBrowserScreenPoint(zoomed, null, display), right);
  // 150% on an ordinary display next to it
  assert.deepEqual(
    computeBrowserScreenPoint(
      { cx: 400, cy: 100, iw: 1280, ih: 640, ow: 1920, oh: 1048, dpr: 1.5 },
      { x: 1470, y: -92, w: 1920, h: 1048, scale: 1 },
      { x: 1470, y: -124, width: 1920, height: 1080 },
    ),
    { screen_x: 2070, screen_y: 146 },
  );

  // Stagnation guard: repeated identical desktop clicks must inject a [Loop guard] warning and cap retained screenshots to <= 3
  let turn = 0;
  let sawLoopGuard = false;
  let maxImagesInRequest = 0;
  const fakeImg = "data:image/jpeg;base64,/9j/4AAQSkZJRg==";
  const native = {
    permitted: () => true,
    controls: () => null,
    front: () => ({ pid: 42 }),
    focus: () => ({ window: "w", frame: displayTarget.bounds, field: null }),
    cursor: async () => ({ x: 10, y: 10 }),
    open: async () => {},
    chrome: { listTabs: async () => [] },
    driver: {
      clicks: () => 0,
      strokes: () => 0,
      typing: () => false,
      pressing: () => false,
      move: () => {},
      press: () => {},
      type: () => {},
      click: () => {},
      scroll: () => {},
    },
  };
  await runJob(
    {
      text: "Click on community",
      model: "live-sim",
      target: displayTarget,
      trust: "auto",
      dualBrain: false,
      nativePointer: true,
      initialFrame: fakeImg,
      hostPid: 999,
    },
    native,
    async (op, arg) => {
      if (op === "frame") return fakeImg;
      if (op === "pointer") return { ok: true, via: "cursor" };
      if (op === "inference") {
        turn++;
        const imgs = (arg.body?.messages || []).reduce(
          (n, m) =>
            n +
            (Array.isArray(m.content)
              ? m.content.filter((p) => p?.type === "image_url").length
              : 0),
          0,
        );
        maxImagesInRequest = Math.max(maxImagesInRequest, imgs);
        for (const m of arg.body?.messages || []) {
          if (
            m.role === "tool" &&
            String(m.content || "").includes("[Loop guard]")
          ) {
            sawLoopGuard = true;
          }
        }
        if (turn <= 5) {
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
                        id: "tc_" + turn,
                        type: "function",
                        function: {
                          name: "desktop",
                          arguments: JSON.stringify({
                            steps: [{ action: "click", x: 750, y: 210 }],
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
                message: { role: "assistant", content: "Stopped after guard." },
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
  assert.equal(
    sawLoopGuard,
    true,
    "Repeated identical desktop clicks must trigger [Loop guard]",
  );
  assert.ok(
    maxImagesInRequest <= 3,
    `Expected <= 3 retained screenshots per inference turn, got ${maxImagesInRequest}`,
  );
});

test("CodeMirror 6 atomic LaTeX replacement in typeEl and modifier-chord safety in sendKeys", async () => {
  const vm = require("node:vm");
  const { makeChromeBridge } = require("../agent.cjs");
  let docText =
    "\\documentclass{article}\n\\begin{document}\n\\section{Intro}\n\\end{document}";
  let dispatched = [];
  const cmViewObj = {
    view: {
      focus() {},
      state: {
        get doc() {
          return {
            length: docText.length,
            lines: docText.split("\n").length,
            toString: () => docText,
          };
        },
        selection: { main: { from: 26, to: 26 } },
      },
      dispatch(spec) {
        dispatched.push(spec);
        if (spec?.changes) {
          const { from = 0, to = docText.length, insert = "" } = spec.changes;
          docText = docText.slice(0, from) + insert + docText.slice(to);
        }
      },
    },
  };
  const keyEvents = [];
  const cmEl = {
    tagName: "DIV",
    className: "cm-content",
    cmView: cmViewObj,
    get innerText() {
      return docText;
    },
    focus() {},
    closest: (s) => (s === ".cm-editor" ? { cmView: cmViewObj } : null),
    matches: (s) => s.includes(".cm-content"),
    getBoundingClientRect: () => ({
      left: 200,
      top: 150,
      width: 600,
      height: 500,
    }),
    dispatchEvent(ev) {
      keyEvents.push(ev);
      return true;
    },
  };
  const runInFakeDom = (code) => {
    const sandbox = {
      window: {
        innerWidth: 1470,
        innerHeight: 835,
        outerWidth: 1470,
        outerHeight: 956,
        screenX: 0,
        screenY: 0,
      },
      document: {
        activeElement: cmEl,
        body: cmEl,
        querySelectorAll: (s) => (s.includes(".cm-content") ? [cmEl] : []),
        execCommand: () => false,
      },
      getComputedStyle: () => ({
        display: "block",
        visibility: "visible",
        opacity: "1",
      }),
      KeyboardEvent: function (type, init) {
        return { type, ...init };
      },
      Event: function (type, init) {
        return { type, ...init };
      },
      location: { href: "https://example.test/editor" },
      JSON,
      Math,
      Number,
      String,
      Array,
      Object,
      RegExp,
      Boolean,
    };
    return String(vm.runInNewContext(code, sandbox));
  };
  const bridge = makeChromeBridge(
    async (wrapped) => runInFakeDom(wrapped),
    "Google Chrome",
  );
  const fullLatex =
    "\\documentclass{article}\n\\usepackage{amsmath}\n\\begin{document}\n\\begin{align}\nx^2 + y^2 &= z^2\n\\end{align}\n\\end{document}";
  const typed = await bridge.typeEl({
    selector: ".cm-content",
    text: fullLatex,
    replace: true,
    skipPreview: true,
  });
  assert.equal(typed.typed, true);
  assert.equal(typed.method, "codemirror6");
  assert.equal(docText, fullLatex);
  assert.equal(dispatched.length, 1);

  keyEvents.length = 0;
  await bridge.sendKeys({ keys: ["cmd+a", "cmd+z"], skipPreview: true });
  const keydowns = keyEvents.filter((e) => e.type === "keydown");
  assert.ok(
    keydowns.some((e) => e.key.toLowerCase() === "a" && e.metaKey === true),
    "cmd+a must dispatch with metaKey:true",
  );
  assert.ok(
    keydowns.some((e) => e.key.toLowerCase() === "z" && e.metaKey === true),
    "cmd+z must dispatch with metaKey:true",
  );
  assert.equal(
    keyEvents.filter((e) => e.type === "keypress" && !e.metaKey && !e.ctrlKey)
      .length,
    0,
    "Modifier chords must NEVER emit plain unmodified keypress events",
  );
});

test("Decoupled Background Reasoner keeps Actor instant, chains desktop steps via pointer_batch, handles Google Docs native paste, and prompt covers reflex + bursts", async () => {
  const { buildSystemPrompt } = require("../agent.cjs");
  const sysPrompt = buildSystemPrompt(true);
  assert.match(sysPrompt, /live/i, "System prompt must document the live tool");
  assert.match(
    sysPrompt,
    /burst|chain/i,
    "System prompt must instruct chaining multi-step bursts",
  );
  assert.match(
    sysPrompt,
    /Overleaf|CodeMirror/i,
    "System prompt must cover Overleaf/CodeMirror editing",
  );

  const displayTarget = {
    pid: 42,
    display: true,
    bundle: "com.google.Chrome",
    name: "Google Chrome",
    bounds: { x: 0, y: 0, width: 1470, height: 956 },
  };
  const fakeImg = "data:image/jpeg;base64,/9j/4AAQSkZJRg==";
  const actorEfforts = [];
  const bgEfforts = [];
  const batchCalls = [];
  let actorTurn = 0;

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
          title: "Untitled document - Google Docs",
          url: "https://docs.google.com/document/d/abc/edit",
        },
      ],
      evalJs: async () =>
        JSON.stringify({
          url: "https://docs.google.com/document/d/abc/edit",
          text: "Untitled document",
        }),
      locateEl: async () => ({
        found: true,
        in_viewport: true,
        screen_x: 520,
        screen_y: 410,
        label: "Document",
      }),
      typeEl: async () => ({
        typed: false,
        needs_native_paste: true,
        screen_x: 520,
        screen_y: 410,
      }),
    },
    driver: {
      clicks: () => 0,
      strokes: () => 0,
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
      text: "Write a LaTeX proof on Overleaf and format the document",
      model: "live-sim",
      target: displayTarget,
      trust: "auto",
      thinking: "auto",
      dualBrain: true,
      nativePointer: true,
      initialFrame: fakeImg,
      hostPid: 999,
    },
    native,
    async (op, arg) => {
      if (op === "frame") return fakeImg;
      if (op === "pointer_batch") {
        batchCalls.push(arg);
        return { ok: true, count: (arg.steps || []).length };
      }
      if (op === "pointer") {
        throw Error("Multi-step bursts should route through pointer_batch");
      }
      if (op === "inference") {
        const isBg = !arg.body.tools;
        if (isBg) {
          bgEfforts.push(arg.body.reasoning_effort);
          return {
            status: 200,
            json: {
              choices: [
                {
                  finish_reason: "stop",
                  message: {
                    role: "assistant",
                    content:
                      "Plan: chain burst [click, paste, click Recompile].",
                  },
                },
              ],
            },
          };
        }
        actorTurn++;
        actorEfforts.push(arg.body.reasoning_effort);
        if (actorTurn === 1) {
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
                        id: "tc_docs_type",
                        type: "function",
                        function: {
                          name: "browser",
                          arguments: JSON.stringify({
                            action: "type",
                            text: "Projective Geometry Notes",
                            replace: true,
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
        if (actorTurn === 2) {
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
                        id: "tc_burst",
                        type: "function",
                        function: {
                          name: "desktop",
                          arguments: JSON.stringify({
                            steps: [
                              { action: "click", x: 300, y: 200 },
                              { action: "press", text: "cmd+a" },
                              { action: "paste", text: "\\section{Proof}" },
                              { action: "click", x: 620, y: 185 },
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
                finish_reason: "stop",
                message: {
                  role: "assistant",
                  content: "Chained burst complete.",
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

  assert.equal(res.text, "Chained burst complete.");
  assert.ok(bgEfforts.length >= 1, "Background Reasoner must run concurrently");
  assert.ok(
    actorEfforts.every((e) => e === "none"),
    `Instant Actor must stay at reasoning_effort:"none", got ${JSON.stringify(actorEfforts)}`,
  );
  assert.equal(
    batchCalls.length,
    2,
    "Expected 1 native-paste fallback batch + 1 chained desktop burst",
  );
  assert.equal(
    batchCalls[0].steps.some((s) => s.action === "paste"),
    true,
  );
  assert.equal(batchCalls[1].steps.length, 4);
});

test("browser(batch) chains search_and_open -> wait_for -> scroll in ONE sub-second turn", async () => {
  const displayTarget = {
    pid: 42,
    display: true,
    bundle: "com.google.Chrome",
    name: "Google Chrome",
    bounds: { x: 0, y: 0, width: 1470, height: 956 },
  };
  const opened = [];
  const evalCalls = [];
  let turn = 0;
  const native = {
    permitted: () => true,
    controls: () => null,
    front: () => ({ pid: 42 }),
    focus: () => ({ window: "w", frame: displayTarget.bounds, field: null }),
    cursor: async () => ({ x: 10, y: 10 }),
    open: async () => {},
    webSearch: async ({ query }) => ({
      query,
      results: [
        {
          title: "Attention Is All You Need",
          url: "https://arxiv.org/abs/1706.03762",
        },
      ],
    }),
    chrome: {
      listTabs: async () => [],
      openUrl: async ({ url }) => {
        opened.push(url);
        return {
          opened: true,
          url,
          title: "Attention Is All You Need",
          text: "Abstract...",
        };
      },
      evalJs: async (code) => {
        evalCalls.push(code);
        if (code.includes("scrollBy")) {
          return JSON.stringify({
            scrolled: true,
            dy: 900,
            dx: 0,
            scroll_y: 900,
            max_scroll: 4000,
          });
        }
        return JSON.stringify({
          matched: true,
          url: "https://arxiv.org/abs/1706.03762",
          ready: "complete",
          text_len: 1200,
        });
      },
    },
    driver: {
      clicks: () => 0,
      strokes: () => 0,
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
      text: "Search up Attention Is All You Need on arXiv, open it, and scroll down",
      model: "live-sim",
      target: displayTarget,
      trust: "auto",
      dualBrain: false,
      nativePointer: true,
      hostPid: 999,
    },
    native,
    async (op, arg) => {
      if (op === "frame") return "data:image/jpeg;base64,/9j/4AAQSkZJRg==";
      if (op === "inference") {
        turn++;
        if (turn === 1) {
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
                        id: "tc_wf",
                        type: "function",
                        function: {
                          name: "browser",
                          arguments: JSON.stringify({
                            action: "batch",
                            steps: [
                              {
                                action: "search_and_open",
                                query: "Attention Is All You Need arxiv",
                              },
                              { action: "wait_for", url_contains: "arxiv.org" },
                              { action: "scroll", dy: 900 },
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
                finish_reason: "stop",
                message: {
                  role: "assistant",
                  content: "Opened arXiv paper and scrolled down.",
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
  assert.equal(res.text, "Opened arXiv paper and scrolled down.");
  assert.deepEqual(opened, ["https://arxiv.org/abs/1706.03762"]);
  assert.equal(
    evalCalls.length,
    2,
    "Expected wait_for + scroll inside the single batch",
  );
});

test("Nyx + Freefall upgrades: zero-LLM instant commands, diagram paste (Excalidraw/draw.io/SVG/chart), answer sanity, no-commit guard, and per-app notes", async () => {
  const { parseInstantCommand, isKnownBrowserApp } = require("../engine.cjs");
  const {
    layoutDiagram,
    diagramToExcalidraw,
    diagramToDrawio,
    diagramToSvg,
    chartToSvg,
  } = require("../diagram.cjs");
  const {
    checkAnswerSanity,
    violatesNoCommitGuard,
    loadAppNotes,
  } = require("../agent.cjs");

  // 1. Instant commands (Nyx + Freefall)
  assert.equal(isKnownBrowserApp("Google Chrome"), true);
  assert.equal(isKnownBrowserApp("Xcode"), false);
  const newTab = parseInstantCommand("open a new tab", {
    frontApp: "Google Chrome",
  });
  assert.equal(newTab?.steps?.[0]?.text, "cmd+t");
  assert.equal(
    parseInstantCommand("reload page", { frontApp: "Xcode" }),
    null,
    "Browser-only cmd+r must NOT run as instant shortcut in Xcode",
  );
  assert.equal(
    parseInstantCommand("close tab", { frontApp: "Google Chrome" }),
    null,
    "Destructive close tab must NEVER be instant",
  );
  assert.equal(
    parseInstantCommand("delete this file"),
    null,
    "Destructive delete must NEVER be instant",
  );
  const pageScroll = parseInstantCommand("scroll down a page", {
    windowHeight: 1000,
  });
  assert.equal(pageScroll?.steps?.[0]?.dy, 850);
  const again = parseInstantCommand("a little more", {
    lastScroll: { at: 1000, dx: 0, dy: 800 },
    now: 5000,
  });
  assert.equal(again?.steps?.[0]?.dy, 400);
  const findPage = parseInstantCommand("find latex on this page", {
    frontApp: "Google Chrome",
  });
  assert.equal(findPage?.steps?.length, 3);
  assert.equal(findPage?.steps?.[1]?.text, "latex");

  // 2. Diagram layout + Excalidraw JSON + draw.io XML + SVG/Chart emitters (Nyx)
  const lay = layoutDiagram({
    title: "Pipeline",
    nodes: [
      { id: "a", label: "Input", shape: "round" },
      { id: "b", label: "Process", shape: "box", group: "core" },
      { id: "c", label: "Valid?", shape: "diamond" },
    ],
    edges: [
      { from: "a", to: "b", label: "parse" },
      { from: "b", to: "c" },
    ],
  });
  assert.equal(lay.nodes.length, 3);
  assert.equal(lay.edges.length, 2);
  const ex = JSON.parse(diagramToExcalidraw(lay));
  assert.equal(ex.type, "excalidraw/clipboard");
  assert.ok(ex.elements.length >= 9);
  const drawio = diagramToDrawio(lay);
  assert.match(drawio, /<mxGraphModel>.*Pipeline.*<\/mxGraphModel>/);
  const svgOut = diagramToSvg(lay);
  assert.match(svgOut.svg, /^<svg .*<\/svg>$/);
  const chartOut = chartToSvg(
    {
      type: "bar",
      labels: ["Q1", "Q2"],
      series: [{ name: "Rev", values: [120, 240] }],
    },
    "Revenue",
  );
  assert.match(chartOut.svg, /Revenue/);

  // 3. Deterministic answer sanity check (Nyx)
  assert.ok(
    checkAnswerSanity("Item A at $120 is cheaper than Item B at $90.").length >=
      1,
  );
  assert.ok(
    checkAnswerSanity(
      "Option A is $120 and Option B is $95.",
      "Which is cheaper and by how much?",
    ).length >= 1,
  );
  assert.equal(
    checkAnswerSanity(
      "Option B ($95) is cheaper than Option A ($120) by $25.",
      "Which is cheaper and by how much?",
    ).length,
    0,
  );

  // 4. Deterministic no-commit guard (Nyx)
  assert.ok(
    violatesNoCommitGuard("Draft an email to Alice, don't send it", "browser", {
      action: "click",
      text: "Send",
    }),
  );
  assert.ok(
    violatesNoCommitGuard("Fill out the form, do not submit", "browser", {
      action: "type",
      text: "hello",
      submit: true,
    }),
  );
  assert.equal(
    violatesNoCommitGuard("Fill out the form and submit", "browser", {
      action: "click",
      text: "Submit",
    }),
    null,
  );

  // 5. Per-app notes loader (Freefall)
  const os = require("node:os");
  const fs = require("node:fs");
  const path = require("node:path");
  const tmpNotes = path.join(os.tmpdir(), `zip-app-notes-${Date.now()}.json`);
  try {
    fs.writeFileSync(
      tmpNotes,
      JSON.stringify({
        version: 1,
        apps: { Mail: ["Sign emails with Best, Grace"] },
      }),
    );
    assert.deepEqual(loadAppNotes("Mail.app", tmpNotes), [
      "Sign emails with Best, Grace",
    ]);
    assert.deepEqual(loadAppNotes("Safari", tmpNotes), []);
  } finally {
    try {
      fs.unlinkSync(tmpNotes);
    } catch {}
  }

  // 6. End-to-end paste_diagram Excalidraw routing inside runJob
  const pasted = [];
  let turn = 0;
  const displayTarget = {
    pid: 42,
    display: true,
    bundle: "com.google.Chrome",
    name: "Google Chrome",
    bounds: { x: 0, y: 0, width: 1470, height: 956 },
  };
  const native = {
    permitted: () => true,
    controls: () => null,
    front: () => ({ pid: 42, name: "Google Chrome" }),
    focus: () => ({ window: "w", frame: displayTarget.bounds, field: null }),
    cursor: async () => ({ x: 10, y: 10 }),
    open: async () => {},
    chrome: {
      listTabs: async () => [
        {
          window: 1,
          index: 1,
          active: true,
          title: "Excalidraw",
          url: "https://excalidraw.com/",
        },
      ],
      evalJs: async () => JSON.stringify({ url: "https://excalidraw.com/" }),
    },
    driver: {
      clicks: () => 0,
      strokes: () => 0,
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
      text: "Draw an editable flowchart on Excalidraw from Start to End",
      model: "live-sim",
      target: displayTarget,
      trust: "auto",
      dualBrain: false,
      nativePointer: true,
      hostPid: 999,
    },
    native,
    async (op, arg) => {
      if (op === "frame") return "data:image/jpeg;base64,/9j/4AAQSkZJRg==";
      if (op === "paste") {
        pasted.push(arg.text);
        return true;
      }
      if (op === "inference") {
        turn++;
        if (turn === 1) {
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
                        id: "tc_diag",
                        type: "function",
                        function: {
                          name: "paste_diagram",
                          arguments: JSON.stringify({
                            nodes: [{ label: "Start" }, { label: "End" }],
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
                message: {
                  role: "assistant",
                  content: "Pasted editable flowchart onto Excalidraw.",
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
  assert.equal(res.text, "Pasted editable flowchart onto Excalidraw.");
  assert.equal(pasted.length, 1);
  assert.equal(JSON.parse(pasted[0]).type, "excalidraw/clipboard");
});

test("live-benchmark fixes: search_and_open web+fast+arxiv abs, opaque CM6 native paste, eval_js loop guard, and ARM64 scrollWheelEvent2", async () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const { runJob } = require("../engine.cjs");
  const { LocalCommands } = require("../../app/commands");

  // 1. app/native.js uses non-variadic CGEventCreateScrollWheelEvent2 for Apple Silicon ARM64 ABI safety
  const nativeSrc = fs.readFileSync(
    path.join(__dirname, "../../app/native.js"),
    "utf8",
  );
  assert.match(nativeSrc, /CGEventCreateScrollWheelEvent2\(/);
  assert.doesNotMatch(nativeSrc, /CGEventCreateScrollWheelEvent\(/);

  // 2. search_and_open reads searchRes.web with fast:true, prefers non-PDF / maps arxiv /pdf/ -> /abs/
  const opened = [];
  const searchArgs = [];
  const evals = [];
  const pointerBatches = [];
  let turn = 0;
  const displayTarget = {
    pid: 42,
    display: true,
    bundle: "com.google.Chrome",
    name: "Google Chrome",
    bounds: { x: 0, y: 0, width: 1470, height: 956 },
  };
  const native = {
    permitted: () => true,
    controls: () => null,
    front: () => ({ pid: 42, name: "Google Chrome" }),
    focus: () => ({ window: "w", frame: displayTarget.bounds, field: null }),
    cursor: async () => ({ x: 10, y: 10 }),
    open: async () => {},
    webSearch: async (arg) => {
      searchArgs.push(arg);
      return {
        query: arg.query,
        web: [
          {
            title: "Attention Is All You Need",
            url: "https://arxiv.org/pdf/1706.03762.pdf",
          },
        ],
      };
    },
    chrome: {
      listTabs: async () => [
        {
          window: 1,
          index: 1,
          active: true,
          title: "Blank",
          url: "about:blank",
        },
      ],
      openUrl: async (arg) => {
        opened.push(arg.url);
        return {
          opened: true,
          url: arg.url,
          title: "[1706.03762] Attention Is All You Need",
        };
      },
      typeEl: async () => ({
        typed: false,
        needs_native_paste: true,
        tag: "codemirror6",
        editor: "codemirror6_native_paste",
        screen_x: 420,
        screen_y: 360,
      }),
      evalJs: async (js) => {
        evals.push(js);
        return JSON.stringify({ scrolled: true, scroll_y: 375 });
      },
    },
    driver: {
      clicks: () => 0,
      strokes: () => 0,
      typing: () => false,
      pressing: () => false,
      move: () => {},
      press: () => {},
      type: () => {},
      click: () => {},
      scroll: () => {},
    },
  };
  let seenLoopGuard = false;
  const res = await runJob(
    {
      text: "Search Attention Is All You Need on arXiv, open it, scroll down, and paste LaTeX",
      model: "live-sim",
      target: displayTarget,
      trust: "auto",
      dualBrain: false,
      nativePointer: true,
      hostPid: 999,
    },
    native,
    async (op, arg) => {
      if (op === "frame") return "data:image/jpeg;base64,/9j/4AAQSkZJRg==";
      if (op === "pointer_batch") {
        pointerBatches.push(arg.steps);
        return { ok: true };
      }
      if (op === "inference") {
        turn++;
        const msgs = arg.body?.messages || [];
        if (
          msgs.some(
            (m) =>
              m.role === "tool" &&
              String(m.content || "").includes("4+ consecutive eval_js probes"),
          )
        ) {
          seenLoopGuard = true;
        }
        if (turn === 1) {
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
                        id: "tc_wf",
                        type: "function",
                        function: {
                          name: "browser",
                          arguments: JSON.stringify({
                            action: "batch",
                            steps: [
                              {
                                action: "search_and_open",
                                query: "Attention Is All You Need arxiv",
                              },
                              { action: "scroll", dy: 800 },
                              {
                                action: "type",
                                selector: ".cm-content",
                                text: "\\documentclass{article}",
                                replace: true,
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
        if (turn >= 2 && turn <= 5) {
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
                        id: `tc_eval_${turn}`,
                        type: "function",
                        function: {
                          name: "browser",
                          arguments: JSON.stringify({
                            action: "eval_js",
                            code: `return ${turn};`,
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
                message: { role: "assistant", content: "Done." },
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
  assert.equal(res.text, "Done.");
  assert.equal(searchArgs[0]?.fast, true);
  assert.deepEqual(opened, ["https://arxiv.org/abs/1706.03762"]);
  assert.equal(pointerBatches.length, 1);
  assert.ok(
    pointerBatches[0].some((s) => s.action === "paste"),
    "opaque CodeMirror 6 should route through atomic pointer_batch paste",
  );
  assert.equal(
    seenLoopGuard,
    true,
    "4 consecutive eval_js calls should trip loop guard",
  );
});

test("the native host accepts every tool the agent offers", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const { agentTools } = require("../agent.cjs");
  const swift = fs.readFileSync(
    path.join(__dirname, "../Sources/Engine.swift"),
    "utf8",
  );
  const list = swift.match(/allowedTools: Set<String> = \[([\s\S]*?)\]/)?.[1];
  assert.ok(list, "Engine.swift must declare allowedTools");
  const allowed = [...list.matchAll(/"([a-z_]+)"/g)].map((m) => m[1]).sort();
  const offered = agentTools()
    .map((t) => t.function.name)
    .sort();
  assert.deepEqual(offered, allowed);
});

// A browser with real tab identity, answering the native host's requests.
function fakeBrowser(tabs) {
  const vm = require("node:vm");
  const state = { tabs, log: [], next: 900, focused: [] };
  const page = (t) =>
    (t.sandbox ??= vm.createContext({ ...t.page, window: {} }));
  state.link = async (m) => {
    state.log.push(m);
    const list = () =>
      state.tabs.map((t, i) => ({ ...t, page: undefined, index: i + 1 }));
    const chosen = state.tabs.find((t) => t.id === m.tab);
    if (m.do === "tabs") return { browser: "Google Chrome", tabs: list() };
    if (m.do === "eval") {
      const target = m.tab ? chosen : state.tabs.find((t) => t.active);
      if (!target) return { error: "Apple event -1728", code: -1728 };
      return { raw: String(vm.runInContext(m.code, page(target))) };
    }
    if (m.do === "open") {
      const id = String(state.next++);
      for (const t of state.tabs) t.active = false;
      state.tabs.push({
        id,
        windowId: "w1",
        window: 1,
        active: true,
        title: "Opened",
        url: m.url,
        page: { location: { href: m.url } },
      });
      return { browser: "Google Chrome", tab: id, windowId: "w1" };
    }
    if (m.do === "close") {
      state.tabs = state.tabs.filter((t) => t.id !== m.tab);
      return { closed: true, browser: "Google Chrome" };
    }
    if (m.do === "select") {
      for (const t of state.tabs) t.active = t.id === m.tab;
      return { browser: "Google Chrome", index: 1, window: 1 };
    }
    throw Error("Unexpected request " + m.do);
  };
  return state;
}
const tab = (id, url, active = false, extra = {}) => ({
  id,
  windowId: "w1",
  window: 1,
  active,
  title: url,
  url,
  page: { location: { href: url } },
  ...extra,
});
const linked = (state) => {
  const { makeChromeBridge } = require("../agent.cjs");
  return makeChromeBridge(null, null, null, null, null, state.link);
};

test("Zip keeps working in its own tab when the person switches to another one", async () => {
  const state = fakeBrowser([
    tab("1", "https://zip.test/", true),
    tab("2", "https://mail.test/"),
  ]);
  const bridge = linked(state);
  await bridge.listTabs();
  assert.equal(await bridge.evalJs("location.href"), "https://zip.test/");
  state.tabs[0].active = false;
  state.tabs[1].active = true;
  assert.equal(await bridge.evalJs("location.href"), "https://zip.test/");
  // A closed tab falls back to the one in front instead of failing for good.
  state.tabs.shift();
  assert.equal(await bridge.evalJs("location.href"), "https://mail.test/");
});

test("closing a tab uses the tab the model saw, never whatever moved into its place", async () => {
  const state = fakeBrowser([
    tab("1", "https://bank.test/"),
    tab("2", "https://old.test/"),
    tab("3", "https://zip.test/", true),
  ]);
  const bridge = linked(state);
  await bridge.listTabs();
  await assert.rejects(bridge.closeTab(), /which tab/i);
  // The person closes the first tab, so every position shifts by one.
  state.tabs.shift();
  await bridge.closeTab({ index: 2 });
  assert.deepEqual(
    state.tabs.map((t) => t.url),
    ["https://zip.test/"],
  );
  await bridge.openUrl({ url: "https://temp.test/", wait_ms: 0, read: false });
  assert.equal(state.tabs.length, 2);
  await bridge.closeTab();
  assert.deepEqual(
    state.tabs.map((t) => t.url),
    ["https://zip.test/"],
  );
});

test("private windows stay out of the tab list unless one is in front", async () => {
  const hidden = tab("9", "https://secret.test/", true, {
    windowId: "w2",
    window: 2,
    private: true,
  });
  const state = fakeBrowser([tab("1", "https://zip.test/", true), hidden]);
  assert.deepEqual(
    (await linked(state).listTabs()).map((t) => t.url),
    ["https://zip.test/"],
  );
  hidden.window = 1;
  state.tabs = [hidden];
  assert.deepEqual(
    (await linked(state).listTabs()).map((t) => t.url),
    ["https://secret.test/"],
  );
});

test("page scripts can await their result", async () => {
  const state = fakeBrowser([
    tab("1", "https://zip.test/", true, {
      page: { setTimeout, location: { href: "https://zip.test/" } },
    }),
  ]);
  const bridge = linked(state);
  await bridge.listTabs();
  assert.equal(
    await bridge.evalJs(
      "new Promise((r) => setTimeout(() => r({ ok: 1 }), 40))",
    ),
    '{"ok":1}',
  );
  assert.equal(
    await bridge.evalJs("(async () => { throw Error('no luck'); })()"),
    "JS_ERR: no luck",
  );
});

test("a browser that blocks page scripts explains the way out once", async () => {
  const { makeChromeBridge } = require("../agent.cjs");
  const bridge = makeChromeBridge(null, null, null, null, null, async (m) =>
    m.do === "eval"
      ? {
          error: "turned off",
          code: 12,
          scripts_off: true,
          browser: "ego lite",
        }
      : { browser: "ego lite", tabs: [tab("1", "https://zip.test/", true)] },
  );
  await bridge.listTabs();
  await assert.rejects(
    bridge.evalJs("1"),
    /Allow JavaScript from Apple Events/,
  );
});

test("the engine starts with flags that leave web access working", () => {
  const { execFileSync } = require("node:child_process");
  const fs = require("node:fs");
  const path = require("node:path");
  const swift = fs.readFileSync(
    path.join(__dirname, "../Sources/Engine.swift"),
    "utf8",
  );
  const flags = [
    ...swift.match(/p\.arguments = \[([\s\S]*?)\]/)[1].matchAll(/"(--[^"]+)"/g),
  ].map((m) => m[1]);
  // --jitless removes WebAssembly, and Node's fetch can't run without it.
  const out = execFileSync(
    process.execPath,
    [
      ...flags,
      "-e",
      "fetch('data:,ok').then((r) => r.text()).then((t) => console.log(typeof WebAssembly, t))",
    ],
    { encoding: "utf8" },
  );
  assert.equal(out.trim(), "object ok");
});

test("unrelated search results are refused, and the site someone named is opened", () => {
  const { onTopic, pickResult, readablePage } = require("../search.cjs");
  const junk = [
    {
      title: "Charlie Puth - Attention (Lyrics)",
      url: "https://m.youtube.com/watch?v=1",
    },
    {
      title: "South Korean won",
      url: "https://en.wikipedia.org/wiki/South_Korean_won",
    },
  ];
  assert.equal(onTopic(junk, "who won the 2026 US Open men's singles"), false);
  assert.equal(onTopic(junk, "deepseek flash release notes"), false);
  const real = [
    {
      title: "Attention Is All You Need - Wikipedia",
      url: "https://en.wikipedia.org/wiki/Attention_Is_All_You_Need",
    },
    {
      title: "Attention Is All You Need",
      url: "https://arxiv.org/pdf/1706.03762",
    },
    {
      title: "[1706.03762] Attention Is All You Need",
      url: "https://arxiv.org/abs/1706.03762",
    },
  ];
  const query = "arxiv attention is all you need";
  assert.equal(onTopic(real, query), true);
  assert.equal(
    pickResult(real, { query }).url,
    "https://arxiv.org/abs/1706.03762",
  );
  assert.equal(
    pickResult(real, { query: "attention paper", domain: "wikipedia.org" }).url,
    real[0].url,
  );
  assert.equal(
    readablePage("https://arxiv.org/pdf/1706.03762v7"),
    "https://arxiv.org/abs/1706.03762v7",
  );
});

test("pages give their article, and long ones the parts about the question", () => {
  const { htmlToText, passages } = require("../search.cjs");
  const filler =
    "<p>Nothing to see in this paragraph about the weather.</p>".repeat(30);
  const text = htmlToText(
    `<html><head><title>x</title></head><body><nav>Home Login</nav><main><h1>Otters</h1>${filler}<p>A sea otter holds its breath for 5 minutes &amp; dives to 75&nbsp;m.</p>${filler}</main><footer>Cookies</footer><script>var a = 1</script></body></html>`,
  );
  assert.ok(!/Login|Cookies|var a/.test(text));
  const best = passages(text, "how long can a sea otter hold its breath", 500);
  assert.match(best, /^Otters/);
  assert.match(best, /holds its breath for 5 minutes & dives to 75 m/);
  assert.ok(best.length < 720);
});

test("weather understands where and defaults to this Mac's time zone city", () => {
  const { weatherPlace, homeCity } = require("../search.cjs");
  assert.equal(weatherPlace("Sydney weather tomorrow"), "Sydney");
  assert.equal(
    weatherPlace("Sydney weather forecast Wednesday December 23 2026"),
    "Sydney",
  );
  assert.equal(weatherPlace("will it rain in New York tonight?"), "New York");
  assert.equal(weatherPlace("what's the weather like today?"), "");
  if (process.platform === "darwin") {
    const home = homeCity("America/New_York");
    assert.equal(home.name, "New York");
    assert.ok(Math.abs(home.latitude - 40.7) < 0.1);
    assert.ok(Math.abs(home.longitude + 74) < 0.1);
  }
});

test("an instruction sent mid-task replaces the answer in flight and keeps the work done", async () => {
  const { createSteering } = require("../agent.cjs");
  const steering = createSteering();
  const asked = [];
  const dropped = [];
  const opened = [];
  const steered = [];
  const say = (message, finish_reason) => ({
    status: 200,
    json: { choices: [{ finish_reason, message }] },
  });
  const open = (url) =>
    say(
      {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "t" + asked.length,
            type: "function",
            function: {
              name: "browser",
              arguments: JSON.stringify({
                steps: [{ action: "open_url", url }],
              }),
            },
          },
        ],
      },
      "tool_calls",
    );
  const res = await runJob(
    {
      text: "Open the first site",
      model: "live",
      target: displayTarget,
      trust: "auto",
      hostPid: 999,
      dualBrain: false,
      tabs: [],
      steering,
    },
    {
      front: () => ({ pid: 1, name: "Google Chrome" }),
      focus: () => null,
      controls: () => null,
      cursor: () => ({ x: 1, y: 1 }),
      permitted: () => true,
      chrome: {
        listTabs: async () => [],
        openUrl: async ({ url }) => {
          opened.push(url);
          return { opened: true, url, text: "x".repeat(80), links: [{}] };
        },
      },
      driver: { clicks: () => 0, strokes: () => 0, pressing: () => false },
    },
    (op, arg) => {
      if (op !== "inference") return Promise.resolve(true);
      const n = asked.push(structuredClone(arg.body.messages));
      if (n === 1) return Promise.resolve(open("https://one.test/"));
      if (n === 2) {
        // The model is still thinking when the person speaks up.
        const never = new Promise(() => {});
        never.drop = () => dropped.push(n);
        setTimeout(() => steering.push("no, open the second one"), 10);
        return never;
      }
      if (n === 3) return Promise.resolve(open("https://two.test/"));
      return Promise.resolve(
        say({ role: "assistant", content: "Opened the second site." }, "stop"),
      );
    },
    new AbortController().signal,
    new LocalCommands(),
    (op, m) => op === "steered" && steered.push(m.text),
  );
  assert.equal(res.text, "Opened the second site.");
  assert.deepEqual(opened, ["https://one.test/", "https://two.test/"]);
  assert.deepEqual(dropped, [2]);
  assert.deepEqual(steered, ["no, open the second one"]);
  assert.match(asked[2].at(-1).content, /no, open the second one/);
  assert.ok(asked[2].some((m) => m.role === "tool"));
});

test("typing holds a task between steps, and a message stops the rest of the batch", async () => {
  const { createSteering } = require("../agent.cjs");
  const steering = createSteering();
  const clicked = [];
  let turn = 0;
  let toolResult = "";
  const started = Date.now();
  let heldFor = 0;
  const res = await runJob(
    {
      text: "Click all three",
      model: "live",
      target: displayTarget,
      trust: "auto",
      hostPid: 999,
      dualBrain: false,
      tabs: [],
      steering,
    },
    {
      front: () => ({ pid: 1, name: "Google Chrome" }),
      focus: () => null,
      controls: () => null,
      cursor: () => ({ x: 1, y: 1 }),
      permitted: () => true,
      chrome: {
        listTabs: async () => [],
        clickEl: async ({ text }) => {
          clicked.push(text);
          if (text === "one") {
            steering.hold(true);
            setTimeout(() => {
              heldFor = Date.now() - started;
              steering.push("that's enough");
            }, 120);
          }
          return { clicked: true };
        },
      },
      driver: { clicks: () => 0, strokes: () => 0, pressing: () => false },
    },
    async (op, arg) => {
      if (op !== "inference") return true;
      if (++turn > 1) {
        toolResult = arg.body.messages.find((m) => m.role === "tool").content;
        return {
          status: 200,
          json: {
            choices: [
              {
                finish_reason: "stop",
                message: { role: "assistant", content: "Stopped after one." },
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
              finish_reason: "tool_calls",
              message: {
                role: "assistant",
                content: null,
                tool_calls: [
                  {
                    id: "a",
                    type: "function",
                    function: {
                      name: "browser",
                      arguments: JSON.stringify({
                        steps: ["one", "two", "three"].map((text) => ({
                          action: "click",
                          text,
                        })),
                      }),
                    },
                  },
                ],
              },
            },
          ],
        },
      };
    },
    new AbortController().signal,
    new LocalCommands(),
  );
  assert.equal(res.text, "Stopped after one.");
  assert.deepEqual(clicked, ["one"]);
  assert.ok(heldFor >= 110);
  assert.match(toolResult, /new instruction/);
});

test("window lock: chords that leave or close the chosen window are refused", () => {
  const lock = require("../lock.cjs");
  assert.deepEqual(lock.chord("cmd+q"), {
    mods: { meta: true, ctrl: false, alt: false, shift: false },
    key: "q",
  });
  assert.equal(lock.chord("q"), null);
  for (const text of ["cmd+q", "cmd+tab", "cmd+w", "cmd+`", "ctrl+right", "cmd+n"])
    assert.match(
      lock.review([{ action: "press", text }]),
      /locked to the window you chose/,
      text,
    );
  // A bare "q" belongs to the window; typing or a harmless chord is not a chord.
  assert.equal(lock.review([{ action: "press", text: "q" }]), "");
  assert.equal(lock.review([{ action: "type", text: "cmd+q" }]), "");
  assert.equal(lock.review([{ action: "press", text: "cmd+a" }]), "");
  // Tab-level chords only matter in a browser, and only while playing.
  assert.equal(
    lock.review([{ action: "keys", text: "cmd+t" }], { browser: true }),
    "",
  );
  assert.match(
    lock.review([{ action: "keys", text: "cmd+t" }], {
      browser: true,
      game: true,
    }),
    /another tab/,
  );
  assert.match(
    lock.review([{ action: "keys", text: "ctrl+tab" }], {
      browser: true,
      game: true,
    }),
    /switches tabs/,
  );
  assert.equal(
    lock.review([{ action: "keys", text: "ctrl+tab" }], { browser: true }),
    "",
  );
  // Array key shapes count too.
  assert.match(
    lock.review([{ action: "press", keys: ["cmd", "q"] }]),
    /quits the app/,
  );
});

test("window lock: stays on the window it adopted, and display runs adopt the front window", () => {
  const lock = require("../lock.cjs");
  const t = {
    pid: 15,
    name: "Fixture",
    bundle: "local.fixture",
    bounds: { x: 81, y: 12, width: 600, height: 400 },
  };
  const now = (w = "a") => ({ window: w, frame: t.bounds, field: null });
  const L = lock.createLock(t);
  assert.equal(lock.adopt(L, now("a"), 16), false); // wrong app
  assert.equal(L.anchor, null);
  assert.equal(lock.adopt(L, now("a"), 15), true); // first look adopts it
  assert.equal(lock.same(L, now("a"), 15), true);
  assert.equal(lock.same(L, now("other"), 15), false); // other window, same app and frame
  assert.equal(
    lock.same(L, { window: "a", frame: { ...t.bounds, x: 90 }, field: null }, 15),
    false,
  );
  assert.equal(lock.same(L, now("a"), 16), false);

  // Chrome in full screen reports a taller frame than the picked area.
  const fs = lock.createLock({
    ...t,
    bounds: { x: 0, y: 121, width: 1470, height: 835 },
  });
  assert.equal(
    lock.adopt(
      fs,
      {
        window: "c",
        frame: { x: 0, y: 0, width: 1470, height: 956 },
        field: null,
      },
      15,
    ),
    true,
  );

  // A whole-display target locks to the window focused when the run starts.
  const d = lock.createLock({
    ...t,
    display: true,
    bounds: { x: 0, y: 0, width: 1200, height: 800 },
  });
  const d0 = {
    window: "w1",
    frame: { x: 0, y: 0, width: 1200, height: 800 },
    field: null,
  };
  assert.equal(lock.adopt(d, d0, 15), true);
  assert.equal(lock.same(d, d0, 15), true);
  assert.equal(lock.same(d, { ...d0, window: "w2" }, 15), false);
  // No focused window to anchor to: the app in front is the fallback.
  const f = lock.createLock({ ...t, display: true });
  assert.equal(lock.adopt(f, null, 15), true);
  assert.equal(lock.adopt(f, null, 15), true);
  assert.equal(lock.adopt(f, null, 16), false);
});

test("window lock: a desktop chord that would switch or close wins nothing but a stop", async () => {
  for (const text of ["cmd+q", "cmd+tab", "cmd+w", "ctrl+right", "cmd+n"]) {
    const r = rig();
    r.plan([{ action: "press", text }]);
    await assert.rejects(r.run(), /locked to the window you chose/, text);
    assert.deepEqual(r.inputs, [], text);
  }
});

test("window lock: when the chosen window is no longer in front, the next input stops", async () => {
  const r = rig();
  let turns = 0;
  await assert.rejects(
    r.run(question, async (op, v) => {
      if (op === "inference") {
        turns++;
        if (turns === 2) r.defocus(); // same app and frame, different window
        if (turns <= 2)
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
                        id: "t" + turns,
                        type: "function",
                        function: {
                          name: "desktop",
                          arguments: JSON.stringify({
                            steps: [{ action: "click", x: 250, y: 500 }],
                          }),
                        },
                      },
                    ],
                  },
                },
              ],
            },
          };
        return {
          status: 200,
          json: {
            choices: [
              {
                finish_reason: "stop",
                message: { role: "assistant", content: "Done." },
              },
            ],
          },
        };
      }
      return r.call(op, v);
    }),
    /locked to the window you chose/,
  );
  // The first click went through; the turn after the window changed sent none.
  assert.equal(r.inputs.filter(([name]) => name === "click").length, 1);
});

test("steering: typing hold interrupts live/watch immediately, stops multi-call turns, and drains final-turn steers", async () => {
  const { createSteering } = require("../agent.cjs");
  const steering = createSteering();
  let dropped = false;
  const never = new Promise(() => {});
  never.drop = () => {
    dropped = true;
  };
  setTimeout(() => steering.hold(true), 15);
  const res = await steering.unless(never, () => never.drop());
  assert.equal(res, null);
  assert.equal(dropped, true);
  steering.hold(false);

  // A steer arriving during a multi-call turn halts remaining tool calls.
  const ran = [];
  let turn = 0;
  const out = await runJob(
    {
      text: "Click then check",
      model: "live",
      target: displayTarget,
      trust: "auto",
      hostPid: 999,
      dualBrain: false,
      tabs: [],
      steering,
    },
    {
      front: () => ({ pid: 1, name: "Google Chrome" }),
      focus: () => ({ window: "w1", frame: displayTarget.bounds, field: null }),
      controls: () => null,
      cursor: () => ({ x: 1, y: 1 }),
      permitted: () => true,
      chrome: {
        listTabs: async () => [],
        clickEl: async ({ text }) => {
          ran.push(text);
          if (text === "first") steering.push("stop and report");
          return { clicked: true };
        },
      },
      driver: { clicks: () => 0, strokes: () => 0, pressing: () => false },
    },
    async (op) => {
      if (op !== "inference") return true;
      turn++;
      if (turn === 1) {
        return {
          status: 200,
          json: {
            choices: [
              {
                finish_reason: "tool_calls",
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [
                    {
                      id: "c1",
                      type: "function",
                      function: {
                        name: "browser",
                        arguments: JSON.stringify({
                          steps: [{ action: "click", text: "first" }],
                        }),
                      },
                    },
                    {
                      id: "c2",
                      type: "function",
                      function: {
                        name: "browser",
                        arguments: JSON.stringify({
                          steps: [{ action: "click", text: "second" }],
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
              message: { role: "assistant", content: "Steered cleanly." },
            },
          ],
        },
      };
    },
    new AbortController().signal,
    new LocalCommands(),
  );
  assert.deepEqual(ran, ["first"]);
  assert.equal(out.text, "Steered cleanly.");
});

test("window management: list_windows, focus_window, move_window and switch_space update display bounds and re-anchor lock", async () => {
  const display2 = { x: 1470, y: 0, width: 1920, height: 1080 };
  const movedWin = { x: 1600, y: 60, width: 1400, height: 920 };
  let curFocus = { window: "w1", frame: displayTarget.bounds, field: null };
  let curPid = 1;
  const winCalls = [];
  let turn = 0;
  const out = await runJob(
    {
      text: "Move Chrome to display 2 and click inside",
      model: "live",
      target: { ...displayTarget },
      displays: [displayTarget.bounds, display2],
      trust: "auto",
      hostPid: 999,
      dualBrain: false,
      tabs: [],
    },
    {
      front: () => ({ pid: curPid, name: "Google Chrome" }),
      focus: () => curFocus,
      controls: () => null,
      cursor: () => ({ x: 1, y: 1 }),
      permitted: () => true,
      chrome: { listTabs: async () => [] },
      driver: { clicks: () => 0, strokes: () => 0, pressing: () => false },
    },
    async (op, arg) => {
      if (op === "windows") {
        winCalls.push(arg);
        if (arg.do === "move") {
          curFocus = { window: "w2", frame: movedWin, field: null };
          return {
            ok: true,
            display: 2,
            bounds: movedWin,
            display_bounds: display2,
          };
        }
        return { displays: [], windows: [] };
      }
      if (op !== "inference") return true;
      turn++;
      if (turn === 1) {
        return {
          status: 200,
          json: {
            choices: [
              {
                finish_reason: "tool_calls",
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [
                    {
                      id: "m1",
                      type: "function",
                      function: {
                        name: "desktop",
                        arguments: JSON.stringify({
                          steps: [
                            { action: "move_window", app: "Google Chrome", display: 2, place: "full" },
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
      if (turn === 2) {
        // Click inside the moved window on display 2 (should pass lock containment after re-anchor!)
        return {
          status: 200,
          json: {
            choices: [
              {
                finish_reason: "tool_calls",
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [
                    {
                      id: "m2",
                      type: "function",
                      function: {
                        name: "desktop",
                        arguments: JSON.stringify({
                          steps: [{ action: "click", x: 500, y: 500 }],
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
              message: { role: "assistant", content: "Moved to display 2." },
            },
          ],
        },
      };
    },
    new AbortController().signal,
    new LocalCommands(),
  );
  assert.equal(out.text, "Moved to display 2.");
  assert.equal(winCalls.length, 1);
  assert.equal(winCalls[0].do, "move");
  assert.equal(winCalls[0].display, 2);
});

test("ZeroDive everyday instant commands: open app/URL, minimize/maximize/snap, focus, move cursor (0 LLM calls + strict safety)", async () => {
  const { parseInstantCommand } = require("../engine.cjs");
  const resolveApp = (name) =>
    ({ slack: "Slack", spotify: "Spotify", notes: "Notes", safari: "Safari", obsidian: "Obsidian" })[
      String(name || "").toLowerCase()
    ] || null;

  // Safe instant commands resolve without LLM
  const minCmd = parseInstantCommand("minimize this window");
  assert.deepEqual(minCmd.windowOp, { do: "minimize" });

  const minAppCmd = parseInstantCommand("minimize Spotify", { resolveApp });
  assert.deepEqual(minAppCmd.windowOp, { do: "minimize", app: "Spotify" });

  const maxCmd = parseInstantCommand("maximize");
  assert.deepEqual(maxCmd.windowOp, { do: "move", place: "full" });

  const snapCmd = parseInstantCommand("snap left");
  assert.deepEqual(snapCmd.windowOp, { do: "move", place: "left" });

  const snapAppCmd = parseInstantCommand("tile Safari right", { resolveApp });
  assert.deepEqual(snapAppCmd.windowOp, {
    do: "move",
    app: "Safari",
    place: "right",
  });

  const focusCmd = parseInstantCommand("switch to Slack", { resolveApp });
  assert.deepEqual(focusCmd.windowOp, { do: "focus", app: "Slack" });

  const urlCmd = parseInstantCommand("open example.com/docs");
  assert.equal(urlCmd.url, "https://example.com/docs");

  const appCmd = parseInstantCommand("open Slack", { resolveApp });
  assert.equal(appCmd.macApp, "Slack");

  const hoverCmd = parseInstantCommand("move cursor to top right");
  assert.deepEqual(hoverCmd.steps, [{ action: "move", x: 990, y: 10 }]);

  // Destructive, vague, or multi-clause commands MUST NOT auto-fire
  for (const unsafe of [
    "close Safari",
    "quit Chrome",
    "delete this window",
    "open Slack and message Alice",
    "open it",
    "open settings",
    "open Terminal",
    "minimize and quit",
    "open example.com?",
  ]) {
    assert.equal(
      parseInstantCommand(unsafe, { resolveApp }),
      null,
      `Expected null for: ${unsafe}`,
    );
  }

  // End-to-end runJob executes minimize, open URL, and open app with ZERO inference calls
  const hostOps = [];
  const openedUrls = [];
  const openedApps = [];
  const mkNative = () => ({
    front: () => ({ pid: 22, name: "Notes" }),
    focus: () => ({ window: "Notes", frame: displayTarget.bounds, field: null }),
    controls: () => null,
    cursor: () => ({ x: 1, y: 1 }),
    permitted: () => true,
    resolveApp,
    openUrl: async (u) => openedUrls.push(u),
    open: async (a) => openedApps.push(a),
    driver: { clicks: () => 0, strokes: () => 0, pressing: () => false },
  });
  const callStub = async (op, arg) => {
    hostOps.push([op, arg]);
    if (op === "windows") return { ok: true };
    throw Error("Unexpected inference/host op: " + op);
  };

  const r1 = await runJob(
    { text: "minimize", model: "live", trust: "auto", target: { ...displayTarget } },
    mkNative(),
    callStub,
    new AbortController().signal,
    new LocalCommands(),
  );
  assert.equal(r1.local, true);
  assert.equal(r1.applied, 1);
  assert.deepEqual(hostOps[0], ["windows", { do: "minimize" }]);

  const r2 = await runJob(
    { text: "open github.com", model: "live", trust: "auto", target: { ...displayTarget } },
    mkNative(),
    callStub,
    new AbortController().signal,
    new LocalCommands(),
  );
  assert.equal(r2.local, true);
  assert.deepEqual(openedUrls, ["https://github.com"]);

  const r3 = await runJob(
    { text: "open Obsidian", model: "live", trust: "auto", target: { ...displayTarget } },
    mkNative(),
    callStub,
    new AbortController().signal,
    new LocalCommands(),
  );
  assert.equal(r3.local, true);
  assert.deepEqual(openedApps, ["Obsidian"]);
  assert.equal(hostOps.filter(([op]) => op === "inference").length, 0);
});

test("AX-tree-first mode skips Turn-0 screenshot on native Mac apps with 4+ controls and falls back when sparse or visual", async () => {
  const richAx = [
    { role: "button", name: "New Note", x: 120, y: 60, w: 80, h: 28 },
    { role: "button", name: "Share", x: 860, y: 60, w: 60, h: 28 },
    { role: "button", name: "Delete", x: 920, y: 60, w: 60, h: 28 },
    { role: "edit", name: "Search", x: 250, y: 60, w: 180, h: 28 },
  ];
  const ops1 = [];
  let seenUserMsg = "";
  const out1 = await runJob(
    {
      text: "Create a new note in Notes",
      model: "live",
      trust: "auto",
      nativePointer: true,
      target: { ...displayTarget, name: "Notes" },
      front: { pid: 50, name: "Notes", bundle: "com.apple.Notes" },
      dualBrain: false,
    },
    {
      front: () => ({ pid: 50, name: "Notes", bundle: "com.apple.Notes" }),
      focus: () => ({ window: "Notes", frame: displayTarget.bounds, field: null }),
      controls: () => null,
      cursor: () => ({ x: 1, y: 1 }),
      permitted: () => true,
      chrome: { listTabs: async () => [] },
      driver: { clicks: () => 0, strokes: () => 0, pressing: () => false },
    },
    async (op, arg) => {
      ops1.push(op);
      if (op === "ax_controls") return richAx;
      if (op === "inference") {
        const u = arg.body.messages.find((m) => m.role === "user");
        seenUserMsg = JSON.stringify(u.content);
        return {
          status: 200,
          json: {
            choices: [
              {
                finish_reason: "stop",
                message: { role: "assistant", content: "Ready via AX." },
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
  assert.equal(out1.text, "Ready via AX.");
  assert.ok(ops1.includes("ax_controls"));
  assert.ok(!ops1.includes("frame"), "AX-first mode must skip Turn-0 frame capture");
  assert.match(seenUserMsg, /AX-first mode/);
  assert.match(seenUserMsg, /New Note/);

  // Fallback 1: < 4 actionable controls -> must capture screenshot!
  const opsSparse = [];
  await runJob(
    {
      text: "Click something in CanvasApp",
      model: "live",
      trust: "auto",
      nativePointer: true,
      target: { ...displayTarget, name: "CanvasApp" },
      front: { pid: 51, name: "CanvasApp", bundle: "com.example.CanvasApp" },
      dualBrain: false,
    },
    {
      front: () => ({ pid: 51, name: "CanvasApp", bundle: "com.example.CanvasApp" }),
      focus: () => ({ window: "Canvas", frame: displayTarget.bounds, field: null }),
      controls: () => null,
      cursor: () => ({ x: 1, y: 1 }),
      permitted: () => true,
      chrome: { listTabs: async () => [] },
      driver: { clicks: () => 0, strokes: () => 0, pressing: () => false },
    },
    async (op) => {
      opsSparse.push(op);
      if (op === "ax_controls") return [{ role: "button", name: "OnlyOne", x: 100, y: 100 }];
      if (op === "frame") return "data:image/jpeg;base64,ZmFrZQ==";
      if (op === "ocr") return [];
      if (op === "inference") {
        return {
          status: 200,
          json: {
            choices: [
              { finish_reason: "stop", message: { role: "assistant", content: "Saw pixels." } },
            ],
          },
        };
      }
      return true;
    },
    new AbortController().signal,
    new LocalCommands(),
  );
  assert.ok(opsSparse.includes("frame"), "Sparse AX tree must fall back to Turn-0 screenshot");

  // Fallback 2: visual prompt ("what color...") -> must capture screenshot even with 4+ AX controls!
  const opsVisual = [];
  await runJob(
    {
      text: "What color is the icon in Notes?",
      model: "live",
      trust: "auto",
      nativePointer: true,
      target: { ...displayTarget, name: "Notes" },
      front: { pid: 50, name: "Notes", bundle: "com.apple.Notes" },
      dualBrain: false,
    },
    {
      front: () => ({ pid: 50, name: "Notes", bundle: "com.apple.Notes" }),
      focus: () => ({ window: "Notes", frame: displayTarget.bounds, field: null }),
      controls: () => null,
      cursor: () => ({ x: 1, y: 1 }),
      permitted: () => true,
      chrome: { listTabs: async () => [] },
      driver: { clicks: () => 0, strokes: () => 0, pressing: () => false },
    },
    async (op) => {
      opsVisual.push(op);
      if (op === "ax_controls") return richAx;
      if (op === "frame") return "data:image/jpeg;base64,ZmFrZQ==";
      if (op === "ocr") return [];
      if (op === "inference") {
        return {
          status: 200,
          json: {
            choices: [
              { finish_reason: "stop", message: { role: "assistant", content: "Yellow." } },
            ],
          },
        };
      }
      return true;
    },
    new AbortController().signal,
    new LocalCommands(),
  );
  assert.ok(opsVisual.includes("frame"), "Visual prompt must capture Turn-0 screenshot");
});

test("Live click-by-control-name (near disambiguation), wait_control, expect_ui, risky review, and post-action AX-diff verification", async () => {
  let state = "before";
  let waitPolls = 0;
  const pointerCalls = [];
  const reviewCalls = [];
  const frameCalls = [];
  let turn = 0;
  let seenAxDiffMsg = "";

  const axByState = () => {
    if (state === "before") {
      return [
        { role: "text", name: "Drafts", x: 150, y: 200, w: 60, h: 20 },
        { role: "button", name: "Save", x: 150, y: 230, w: 60, h: 24 },
        { role: "text", name: "Settings", x: 750, y: 200, w: 70, h: 20 },
        { role: "button", name: "Save", x: 750, y: 230, w: 60, h: 24 },
        { role: "button", name: "Delete Account", x: 750, y: 310, w: 120, h: 28 },
        { role: "button", name: "Cancel", x: 650, y: 230, w: 60, h: 24 },
        { role: "checkbox", name: "Auto-sync", x: 750, y: 170, w: 80, h: 22 },
      ];
    }
    waitPolls++;
    if (waitPolls < 2) {
      return [
        { role: "text", name: "Saving...", x: 750, y: 230, w: 80, h: 20 },
        { role: "button", name: "Cancel", x: 650, y: 230, w: 60, h: 24 },
        { role: "button", name: "Back", x: 100, y: 60, w: 60, h: 24 },
        { role: "checkbox", name: "Auto-sync", x: 750, y: 170, w: 80, h: 22 },
        { role: "button", name: "Delete Account", x: 750, y: 310, w: 120, h: 28 },
      ];
    }
    return [
      { role: "text", name: "Saved", x: 750, y: 230, w: 60, h: 20 },
      { role: "button", name: "Done", x: 750, y: 270, w: 60, h: 24 },
      { role: "button", name: "Back", x: 100, y: 60, w: 60, h: 24 },
      { role: "checkbox", name: "Auto-sync", x: 750, y: 170, w: 80, h: 22 },
      { role: "button", name: "Delete Account", x: 750, y: 310, w: 120, h: 28 },
    ];
  };

  const out = await runJob(
    {
      text: "Save settings and then delete account",
      model: "live",
      trust: "auto",
      nativePointer: true,
      target: { ...displayTarget, name: "SettingsApp" },
      front: { pid: 60, name: "SettingsApp", bundle: "com.example.SettingsApp" },
      dualBrain: false,
    },
    {
      front: () => ({ pid: 60, name: "SettingsApp", bundle: "com.example.SettingsApp" }),
      focus: () => ({ window: "Settings", frame: displayTarget.bounds, field: null }),
      controls: () => null,
      cursor: () => ({ x: 1, y: 1 }),
      permitted: () => true,
      chrome: { listTabs: async () => [] },
      driver: { clicks: () => 0, strokes: () => 0, pressing: () => false },
    },
    async (op, arg) => {
      if (op === "ax_controls") return axByState();
      if (op === "frame") {
        frameCalls.push(arg);
        return "data:image/jpeg;base64,ZmFrZQ==";
      }
      if (op === "pixel_settle") return { changed: true, settled: true };
      if (op === "pointer") {
        pointerCalls.push(arg);
        if (arg.x === 750 && arg.y === 230) state = "after";
        return { ok: true, via: "cursor", action: arg.action };
      }
      if (op === "review") {
        reviewCalls.push(arg);
        return true;
      }
      if (op === "inference") {
        turn++;
        if (turn === 1) {
          return {
            status: 200,
            json: {
              choices: [
                {
                  finish_reason: "tool_calls",
                  message: {
                    role: "assistant",
                    content: null,
                    tool_calls: [
                      {
                        id: "ax1",
                        type: "function",
                        function: {
                          name: "desktop",
                          arguments: JSON.stringify({
                            steps: [
                              { action: "click", text: "Save", near: "Settings" },
                              { action: "wait_control", text: "Saved", timeout_ms: 1500 },
                              { action: "expect_ui", text: "Save", gone: true, timeout_ms: 800 },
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
        if (turn === 2) {
          assert.equal(frameCalls.length, 0, "Turn 0 and post-action AX-diff verified Turn 1 must skip screenshots");
          const lastUser = arg.body.messages.at(-1);
          seenAxDiffMsg = typeof lastUser.content === "string" ? lastUser.content : JSON.stringify(lastUser.content);
          return {
            status: 200,
            json: {
              choices: [
                {
                  finish_reason: "tool_calls",
                  message: {
                    role: "assistant",
                    content: null,
                    tool_calls: [
                      {
                        id: "ax2",
                        type: "function",
                        function: {
                          name: "desktop",
                          arguments: JSON.stringify({
                            steps: [{ action: "click", text: "Delete Account" }],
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
              { finish_reason: "stop", message: { role: "assistant", content: "Saved and deleted." } },
            ],
          },
        };
      }
      return true;
    },
    new AbortController().signal,
    new LocalCommands(),
  );

  assert.equal(out.text, "Saved and deleted.");
  assert.equal(pointerCalls[0].x, 750, "Must click Save near Settings (750,230), not Drafts (150,230)");
  assert.equal(pointerCalls[0].y, 230);
  assert.match(seenAxDiffMsg, /\[AX verified change:/, "Post-action AX diff must verify change without screenshot");
  assert.equal(frameCalls.length, 1, "Unchanged AX after Turn 2 must automatically fall back to 1 screenshot");
  assert.equal(reviewCalls.length, 1, "Risky named control ('Delete Account') must still trigger review!");
  assert.match(reviewCalls[0].title, /Delete/i);
});

test("Streaming incremental step dispatch executes Step 0 mid-stream and aborts SSE stream immediately on failure", async () => {
  // 1. Happy path: Step 0 & Step 1 run BEFORE inference resolves, and are NOT re-executed when reply lands!
  const browserLog = [];
  let executedBeforeReply = false;
  let replyResolved = false;

  const outOk = await runJob(
    {
      text: "Fill the form in Chrome",
      model: "live",
      trust: "auto",
      target: { ...displayTarget },
      front: { pid: 70, name: "Google Chrome", bundle: "com.google.Chrome" },
      dualBrain: false,
    },
    {
      front: () => ({ pid: 70, name: "Google Chrome", bundle: "com.google.Chrome" }),
      focus: () => ({ window: "Form", frame: displayTarget.bounds, field: null }),
      controls: () => null,
      cursor: () => ({ x: 1, y: 1 }),
      permitted: () => true,
      chrome: {
        listTabs: async () => [{ id: 1, active: true, title: "Form", url: "https://example.com/form" }],
        readPage: async () => ({ url: "https://example.com/form", title: "Form", text: "Form ready" }),
        preview: async () => ({ url: "https://example.com/form", title: "Form", text: "Submitted!" }),
        clickEl: async (a) => {
          browserLog.push(["click", a.text || a.selector, replyResolved]);
          if (!replyResolved) executedBeforeReply = true;
          return { clicked: true, text: a.text || "Field" };
        },
        typeEl: async (a) => {
          browserLog.push(["type", a.text, replyResolved]);
          return { typed: true, text: a.text };
        },
      },
      driver: { clicks: () => 0, strokes: () => 0, pressing: () => false },
    },
    (op, arg, opts) => {
      if (op !== "inference") return Promise.resolve(true);
      assert.equal(arg.stream_steps, true);
      assert.equal(typeof opts?.onStreamStep, "function");
      const p = new Promise((resolve) => {
        setTimeout(() => {
          opts.onStreamStep({ tool: "browser", index: 0, step: { action: "click", text: "Name" } });
        }, 5);
        setTimeout(() => {
          opts.onStreamStep({ tool: "browser", index: 1, step: { action: "type", text: "Grace" } });
        }, 25);
        setTimeout(() => {
          replyResolved = true;
          resolve({
            status: 200,
            json: {
              choices: [
                {
                  finish_reason: "tool_calls",
                  message: {
                    role: "assistant",
                    content: null,
                    tool_calls: [
                      {
                        id: "st1",
                        type: "function",
                        function: {
                          name: "browser",
                          arguments: JSON.stringify({
                            steps: [
                              { action: "click", text: "Name" },
                              { action: "type", text: "Grace" },
                            ],
                            done: "Filled Name with Grace.",
                          }),
                        },
                      },
                    ],
                  },
                },
              ],
            },
          });
        }, 90);
      });
      p.drop = () => {};
      return p;
    },
    new AbortController().signal,
    new LocalCommands(),
  );
  assert.equal(outOk.text, "Filled Name with Grace.");
  assert.equal(executedBeforeReply, true, "Step 0 must execute while inference SSE stream is still in flight");
  assert.equal(browserLog.length, 2, "Streamed steps must NOT be double-executed after reply resolves");
  assert.equal(browserLog[0][0], "click");
  assert.equal(browserLog[1][0], "type");

  // 2. Failure path: Step 0 fails mid-stream -> asked.drop() fires immediately and Turn 2 recovers cleanly!
  let droppedTurn1 = false;
  let infTurn = 0;
  let turn2SawAbortNote = false;
  const outAbort = await runJob(
    {
      text: "Click submit in Chrome",
      model: "live",
      trust: "auto",
      target: { ...displayTarget },
      front: { pid: 70, name: "Google Chrome", bundle: "com.google.Chrome" },
      dualBrain: false,
    },
    {
      front: () => ({ pid: 70, name: "Google Chrome", bundle: "com.google.Chrome" }),
      focus: () => ({ window: "Form", frame: displayTarget.bounds, field: null }),
      controls: () => null,
      cursor: () => ({ x: 1, y: 1 }),
      permitted: () => true,
      chrome: {
        listTabs: async () => [{ id: 1, active: true, title: "Form", url: "https://example.com/form" }],
        readPage: async () => ({ url: "https://example.com/form", title: "Form", text: "Use Continue button" }),
        clickEl: async (a) => {
          if (a.text === "Missing") return { clicked: false, error: "Element Missing not found" };
          return { clicked: true, text: a.text };
        },
      },
      driver: { clicks: () => 0, strokes: () => 0, pressing: () => false },
    },
    (op, arg, opts) => {
      if (op !== "inference") return Promise.resolve(true);
      infTurn++;
      if (infTurn === 1) {
        // Never resolves on its own — MUST be aborted early via asked.drop() when Step 0 fails!
        const p = new Promise(() => {});
        p.drop = () => {
          droppedTurn1 = true;
        };
        setTimeout(() => {
          opts?.onStreamStep?.({ tool: "browser", index: 0, step: { action: "click", text: "Missing" } });
        }, 5);
        return p;
      }
      const toolMsg = arg.body.messages.find((m) => m.role === "tool");
      turn2SawAbortNote = String(toolMsg?.content || "").includes("Stream aborted early");
      return Promise.resolve({
        status: 200,
        json: {
          choices: [
            {
              finish_reason: "stop",
              message: { role: "assistant", content: "Recovered after early stream abort." },
            },
          ],
        },
      });
    },
    new AbortController().signal,
    new LocalCommands(),
  );
  assert.equal(droppedTurn1, true, "asked.drop() must cancel SSE stream immediately when Step 0 fails");
  assert.equal(turn2SawAbortNote, true, "Recovery turn must see early stream abort diagnostic");
  assert.equal(outAbort.text, "Recovered after early stream abort.");
});

test("Mid-execution focus_stolen guard aborts batch cleanly, requests fresh frame, and lets model recover", async () => {
  let turn = 0;
  let capturedFrameAfterSteal = false;
  let seenFocusErr = "";
  const out = await runJob(
    {
      text: "Write a reminder in Notes",
      model: "live",
      trust: "auto",
      nativePointer: true,
      target: { ...displayTarget, name: "Notes" },
      front: { pid: 80, name: "Notes", bundle: "com.apple.Notes" },
      dualBrain: false,
    },
    {
      front: () => ({ pid: 80, name: "Notes", bundle: "com.apple.Notes" }),
      focus: () => ({ window: "Notes", frame: displayTarget.bounds, field: null }),
      controls: () => null,
      cursor: () => ({ x: 1, y: 1 }),
      permitted: () => true,
      chrome: { listTabs: async () => [] },
      driver: { clicks: () => 0, strokes: () => 0, pressing: () => false },
    },
    async (op, arg) => {
      if (op === "ax_controls") return [];
      if (op === "frame") {
        if (turn >= 1) capturedFrameAfterSteal = true;
        return "data:image/jpeg;base64,ZmFrZQ==";
      }
      if (op === "ocr") return [];
      if (op === "pixel_settle") return { changed: true, settled: true };
      if (op === "pointer_batch") {
        return {
          ok: false,
          focus_stolen: true,
          stolen_by: "NotificationCenter",
          count: 1,
          results: [{ ok: true }],
        };
      }
      if (op === "inference") {
        turn++;
        if (turn === 1) {
          return {
            status: 200,
            json: {
              choices: [
                {
                  finish_reason: "tool_calls",
                  message: {
                    role: "assistant",
                    content: null,
                    tool_calls: [
                      {
                        id: "fs1",
                        type: "function",
                        function: {
                          name: "desktop",
                          arguments: JSON.stringify({
                            steps: [
                              { action: "click", x: 300, y: 300 },
                              { action: "type", text: "secret note" },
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
        const toolMsg = arg.body.messages.find((m) => m.role === "tool");
        seenFocusErr = String(toolMsg?.content || "");
        return {
          status: 200,
          json: {
            choices: [
              {
                finish_reason: "stop",
                message: { role: "assistant", content: "Stopped safely on focus steal." },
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
  assert.equal(out.text, "Stopped safely on focus steal.");
  assert.match(seenFocusErr, /Focus changed to NotificationCenter mid-batch/);
  assert.equal(capturedFrameAfterSteal, true, "Focus steal must force a fresh screenshot for recovery");
});

test("Tier A zero-LLM integration via inspect & runJob: systemOp, localAnswer, folderPath, mkdirPath, site shorthands & web search", async () => {
  const fs = require("node:fs");
  const os = require("node:os");
  const path = require("node:path");
  const engine = require("../engine.cjs");

  // Backwards-compatible exports
  for (const fn of [
    "inspect",
    "runJob",
    "makeNative",
    "sampleDriver",
    "parseInstantCommand",
    "parseHybridCommand",
    "isKnownBrowserApp",
  ]) {
    assert.equal(typeof engine[fn], "function", `engine.cjs must export ${fn}`);
  }

  // inspect() routing preserves LocalCommands first ("open calculator") and classifies Tier A & Tier B cleanly
  const calcInspect = inspect("open calculator");
  assert.equal(calcInspect.kind, "local");
  assert.equal(calcInspect.action, "open");
  assert.equal(calcInspect.description, "Open calculator");

  assert.deepEqual(
    { kind: inspect("volume up").kind, action: inspect("volume up").action },
    { kind: "local", action: "system" },
  );
  assert.deepEqual(
    { kind: inspect("calculate 18% of 245").kind, action: inspect("calculate 18% of 245").action },
    { kind: "local", action: "system" },
  );
  assert.deepEqual(
    { kind: inspect("open downloads").kind, action: inspect("open downloads").action },
    { kind: "local", action: "open" },
  );
  assert.deepEqual(
    { kind: inspect("show downloads").kind, action: inspect("show downloads").action },
    { kind: "local", action: "system" },
  );
  assert.deepEqual(
    { kind: inspect("open home folder").kind, action: inspect("open home folder").action },
    { kind: "local", action: "system" },
  );
  assert.deepEqual(
    {
      kind: inspect("create folder Invoices on Desktop").kind,
      action: inspect("create folder Invoices on Desktop").action,
    },
    { kind: "local", action: "system" },
  );
  assert.deepEqual(
    { kind: inspect("open gmail").kind, action: inspect("open gmail").action },
    { kind: "local", action: "url" },
  );
  assert.deepEqual(
    { kind: inspect("google rust async").kind, action: inspect("google rust async").action },
    { kind: "local", action: "url" },
  );
  assert.deepEqual(
    { kind: inspect("snap top left").kind, action: inspect("snap top left").action },
    { kind: "local", action: "window" },
  );
  assert.deepEqual(
    {
      kind: inspect("write a polite thank you note here").kind,
      action: inspect("write a polite thank you note here").action,
    },
    { kind: "agent", action: "hybrid" },
  );
  assert.equal(inspect("send an email to alex@example.com saying hi").kind, "agent");
  assert.notEqual(
    inspect("send an email to alex@example.com saying hi").action,
    "hybrid",
    "send an email MUST NOT inspect as hybrid",
  );

  // Set up isolated temp home directory for real mkdirPath & folderPath tests
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "zip-tier-a-"));
  fs.mkdirSync(path.join(tmpHome, "Desktop"), { recursive: true });
  fs.mkdirSync(path.join(tmpHome, "Downloads"), { recursive: true });
  try {
    const sysOps = [];
    const openedUrls = [];
    const unexpectedOps = [];
    const mkNative = (extra = {}) => ({
      front: () => ({ pid: 33, name: "Notes" }),
      focus: () => ({ window: "Notes", frame: displayTarget.bounds, field: null }),
      controls: () => null,
      cursor: () => ({ x: 1, y: 1 }),
      permitted: () => true,
      homeDir: tmpHome,
      resolveApp: () => null,
      openUrl: async (u) => openedUrls.push(u),
      driver: { clicks: () => 0, strokes: () => 0, pressing: () => false },
      ...extra,
    });
    const callZeroLlm = async (op, arg) => {
      if (op === "system") {
        sysOps.push(arg);
        const summaries = {
          volume: `Volume set to ${arg.level ?? 50}%.`,
          dark_mode: "Dark mode turned on.",
          media: "Toggled media playback.",
          timer: `Timer set for ${arg.seconds} seconds.`,
          battery: "Battery is at 87% (charging).",
        };
        return { ok: true, summary: summaries[arg.do] || "Done." };
      }
      unexpectedOps.push(op);
      throw Error("Zero-LLM Tier A must not call: " + op);
    };

    // 1. systemOp: volume, dark mode, media, timer, battery
    const sysCases = [
      ["set volume to 50%", { do: "volume", action: "set", level: 50 }, "Volume set to 50%."],
      ["toggle dark mode", { do: "dark_mode", action: "toggle" }, "Dark mode turned on."],
      ["play pause", { do: "media", action: "play_pause" }, "Toggled media playback."],
      [
        "set a timer for 5 minutes for tea",
        { do: "timer", seconds: 300, label: "tea" },
        "Timer set for 300 seconds.",
      ],
      ["what's my battery?", { do: "battery" }, "Battery is at 87% (charging)."],
    ];
    for (const [text, expectedOp, expectedSummary] of sysCases) {
      const res = await runJob(
        { text, model: "live", trust: "auto", target: { ...displayTarget } },
        mkNative(),
        callZeroLlm,
        new AbortController().signal,
        new LocalCommands(),
      );
      assert.equal(res.local, true, text);
      assert.equal(res.applied, 1, text);
      assert.equal(res.text, expectedSummary, text);
      assert.deepEqual(sysOps.at(-1), expectedOp, text);
    }

    // systemOp error propagation when unavailable
    await assert.rejects(
      runJob(
        { text: "mute", model: "live", trust: "auto", target: { ...displayTarget } },
        mkNative(),
        async (op) => {
          if (op === "system") return { ok: false, error: "Could not adjust volume." };
          throw Error("Unexpected op: " + op);
        },
        new AbortController().signal,
        new LocalCommands(),
      ),
      /Could not adjust volume/,
    );

    // 2. localAnswer: math calculator & time (0 host calls, 0 LLM calls)
    const mathRes = await runJob(
      { text: "calculate 18% of 245", model: "live", trust: "auto", target: { ...displayTarget } },
      mkNative(),
      async (op) => {
        throw Error("localAnswer must not call host: " + op);
      },
      new AbortController().signal,
      new LocalCommands(),
    );
    assert.deepEqual(mathRes, { text: "44.1", local: true, applied: 0 });

    const fixedNow = Date.UTC(2026, 11, 26, 15, 30, 0);
    const timeRes = await runJob(
      { text: "what time is it?", model: "live", trust: "auto", target: { ...displayTarget } },
      mkNative({ now: fixedNow, timeZone: "UTC" }),
      async (op) => {
        throw Error("localAnswer must not call host: " + op);
      },
      new AbortController().signal,
      new LocalCommands(),
    );
    assert.equal(timeRes.local, true);
    assert.equal(timeRes.applied, 0);
    assert.match(timeRes.text, /3:30\s*PM/i);

    // 3. folderPath: Downloads & Home via Tier A instant.folderPath
    const folderRes = await runJob(
      { text: "show downloads", model: "live", trust: "auto", target: { ...displayTarget } },
      mkNative(),
      callZeroLlm,
      new AbortController().signal,
      new LocalCommands(),
    );
    assert.equal(folderRes.local, true);
    assert.equal(folderRes.applied, 1);
    assert.equal(openedUrls.at(-1), path.join(tmpHome, "Downloads"));

    const homeRes = await runJob(
      { text: "open home folder", model: "live", trust: "auto", target: { ...displayTarget } },
      mkNative(),
      callZeroLlm,
      new AbortController().signal,
      new LocalCommands(),
    );
    assert.equal(homeRes.local, true);
    assert.equal(homeRes.applied, 1);
    assert.equal(openedUrls.at(-1), tmpHome);

    // 4. mkdirPath: safe folder creation inside allowed Desktop dir
    const mkdirRes = await runJob(
      {
        text: "create folder Q4 Reports on Desktop",
        model: "live",
        trust: "auto",
        target: { ...displayTarget },
      },
      mkNative(),
      callZeroLlm,
      new AbortController().signal,
      new LocalCommands(),
    );
    assert.equal(mkdirRes.local, true);
    assert.equal(mkdirRes.applied, 1);
    assert.equal(
      fs.existsSync(path.join(tmpHome, "Desktop", "Q4 Reports")),
      true,
      "mkdirPath must create the directory inside Desktop",
    );

    // 5. Site shorthand & web search
    const gmailRes = await runJob(
      { text: "open gmail", model: "live", trust: "auto", target: { ...displayTarget } },
      mkNative(),
      callZeroLlm,
      new AbortController().signal,
      new LocalCommands(),
    );
    assert.equal(gmailRes.local, true);
    assert.equal(gmailRes.applied, 1);
    assert.equal(openedUrls.at(-1), "https://mail.google.com");

    const searchRes = await runJob(
      { text: "google rust async", model: "live", trust: "auto", target: { ...displayTarget } },
      mkNative(),
      callZeroLlm,
      new AbortController().signal,
      new LocalCommands(),
    );
    assert.equal(searchRes.local, true);
    assert.equal(searchRes.applied, 1);
    assert.equal(
      openedUrls.at(-1),
      "https://www.google.com/search?q=rust%20async",
    );

    assert.deepEqual(unexpectedOps, [], "Zero inference/frame ops should have run");
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("Tier B Hybrid Fast-Fill integration via runJob: paste_here, transform_clipboard, email_draft, create_note, fallback & safety", async () => {
  const mkNative = (extra = {}) => ({
    front: () => ({ pid: 44, name: "Notes", bundle: "com.apple.Notes" }),
    focus: () => ({ window: "Notes", frame: displayTarget.bounds, field: null }),
    controls: () => null,
    cursor: () => ({ x: 1, y: 1 }),
    permitted: () => true,
    chrome: { listTabs: async () => [] },
    resolveApp: () => null,
    driver: {
      clicks: () => 0,
      strokes: () => 0,
      typing: () => false,
      pressing: () => false,
      move: () => {},
      press: () => {},
      type: () => {},
      click: () => {},
      scroll: () => {},
    },
    ...extra,
  });

  // 1. Inline AI compose & paste -> 1 text-only inference (NO frame, NO tools, reasoning_effort: "none") + atomic paste
  {
    const ops = [];
    const pasted = [];
    const res = await runJob(
      {
        text: "write a polite thank you note here",
        model: "fast-model",
        trust: "auto",
        target: { ...displayTarget },
        hostPid: 999,
      },
      mkNative(),
      async (op, arg) => {
        ops.push(op);
        if (op === "inference") {
          assert.equal(arg.body.model, "fast-model");
          assert.equal(arg.body.reasoning_effort, "none");
          assert.equal(arg.body.stream, false);
          assert.equal(arg.body.tools, undefined, "Tier B must not send tool schemas");
          assert.ok(
            arg.body.messages.every((m) => typeof m.content === "string"),
            "Tier B must send text-only messages with zero image parts",
          );
          return {
            status: 200,
            json: {
              choices: [
                {
                  message: {
                    role: "assistant",
                    content: "Thank you so much for your time and help today!",
                  },
                },
              ],
            },
          };
        }
        if (op === "paste") {
          pasted.push(arg.text);
          return true;
        }
        throw Error("Unexpected op in paste_here: " + op);
      },
      new AbortController().signal,
      new LocalCommands(),
    );
    assert.equal(res.hybrid, true);
    assert.equal(res.local, false);
    assert.equal(res.applied, 1);
    assert.deepEqual(ops, ["inference", "paste"]);
    assert.ok(!ops.includes("frame"), "Tier B must not capture screenshots");
    assert.deepEqual(pasted, ["Thank you so much for your time and help today!"]);
  }

  // 2. Clipboard AI transform -> clipboard(read) + 1 text-only inference + paste
  {
    const ops = [];
    const pasted = [];
    const res = await runJob(
      {
        text: "rewrite my clipboard more formally",
        model: "fast-model",
        trust: "auto",
        target: { ...displayTarget },
        hostPid: 999,
      },
      mkNative(),
      async (op, arg) => {
        ops.push(op);
        if (op === "clipboard") {
          assert.equal(arg.do, "read");
          return { ok: true, text: "yo thanks for fixing that bug super quick" };
        }
        if (op === "inference") {
          assert.equal(arg.body.tools, undefined);
          assert.equal(arg.body.reasoning_effort, "none");
          return {
            status: 200,
            json: {
              choices: [
                {
                  message: {
                    role: "assistant",
                    content: "Thank you for resolving the issue so promptly.",
                  },
                },
              ],
            },
          };
        }
        if (op === "paste") {
          pasted.push(arg.text);
          return true;
        }
        throw Error("Unexpected op in transform_clipboard: " + op);
      },
      new AbortController().signal,
      new LocalCommands(),
    );
    assert.equal(res.hybrid, true);
    assert.equal(res.applied, 1);
    assert.deepEqual(ops, ["clipboard", "inference", "paste"]);
    assert.deepEqual(pasted, ["Thank you for resolving the issue so promptly."]);
  }

  // 2b. Clipboard API-key privacy guard refuses without calling inference or paste
  {
    const ops = [];
    const res = await runJob(
      {
        text: "rewrite my clipboard more formally",
        model: "fast-model",
        trust: "auto",
        target: { ...displayTarget },
        hostPid: 999,
      },
      mkNative(),
      async (op) => {
        ops.push(op);
        if (op === "clipboard") {
          return {
            ok: false,
            error: "Clipboard contains an API key, so Zip refused to read it.",
          };
        }
        throw Error("Must not call inference/paste after API key refusal: " + op);
      },
      new AbortController().signal,
      new LocalCommands(),
    );
    assert.equal(res.blocked, true);
    assert.equal(res.applied, 0);
    assert.match(res.text, /API key/i);
    assert.deepEqual(ops, ["clipboard"]);
  }

  // 3. AI email draft -> 1 text-only inference -> opens pre-filled mailto: URL (NEVER auto-sends!)
  {
    const ops = [];
    const openedUrls = [];
    const res = await runJob(
      {
        text: "draft an email to alex@example.com about tomorrow's demo",
        model: "fast-model",
        trust: "auto",
        target: { ...displayTarget },
        hostPid: 999,
      },
      mkNative({ openUrl: async (u) => openedUrls.push(u) }),
      async (op, arg) => {
        ops.push(op);
        if (op === "inference") {
          assert.equal(arg.body.tools, undefined);
          assert.equal(arg.body.reasoning_effort, "none");
          return {
            status: 200,
            json: {
              choices: [
                {
                  message: {
                    role: "assistant",
                    content: JSON.stringify({
                      subject: "Tomorrow's Demo",
                      body: "Hi Alex,\n\nLooking forward to walking through tomorrow's demo.\n\nBest,",
                    }),
                  },
                },
              ],
            },
          };
        }
        throw Error("Unexpected op in email_draft: " + op);
      },
      new AbortController().signal,
      new LocalCommands(),
    );
    assert.equal(res.hybrid, true);
    assert.equal(res.applied, 1);
    assert.deepEqual(ops, ["inference"]);
    assert.equal(openedUrls.length, 1);
    assert.ok(openedUrls[0].startsWith("mailto:alex@example.com?subject="));
    assert.ok(openedUrls[0].includes("Tomorrow"));
    assert.match(res.text, /not sent/i);
  }

  // 4. AI note creation -> 1 text-only inference -> host("system", { do: "create_note", title, body })
  {
    const ops = [];
    const notePayloads = [];
    const res = await runJob(
      {
        text: "create a note about 3 quick pasta recipes",
        model: "fast-model",
        trust: "auto",
        target: { ...displayTarget },
        hostPid: 999,
      },
      mkNative(),
      async (op, arg) => {
        ops.push(op);
        if (op === "inference") {
          assert.equal(arg.body.tools, undefined);
          assert.equal(arg.body.reasoning_effort, "none");
          return {
            status: 200,
            json: {
              choices: [
                {
                  message: {
                    role: "assistant",
                    content: JSON.stringify({
                      title: "3 Quick Pasta Recipes",
                      body: "1. Aglio e Olio\n2. Cacio e Pepe\n3. Pesto Penne",
                    }),
                  },
                },
              ],
            },
          };
        }
        if (op === "system") {
          notePayloads.push(arg);
          return { ok: true, summary: 'Created note "3 Quick Pasta Recipes" in Notes.' };
        }
        throw Error("Unexpected op in create_note: " + op);
      },
      new AbortController().signal,
      new LocalCommands(),
    );
    assert.equal(res.hybrid, true);
    assert.equal(res.applied, 1);
    assert.deepEqual(ops, ["inference", "system"]);
    assert.deepEqual(notePayloads, [
      {
        do: "create_note",
        title: "3 Quick Pasta Recipes",
        body: "1. Aglio e Olio\n2. Cacio e Pepe\n3. Pesto Penne",
      },
    ]);
    assert.match(res.text, /3 Quick Pasta Recipes/);
  }

  // 4b. Seamless fallback: empty selection in Tier B falls through to runAutonomous
  {
    let sawAutonomousTools = false;
    const res = await runJob(
      {
        text: "polish this selection",
        model: "fast-model",
        trust: "auto",
        target: { ...displayTarget },
        hostPid: 999,
        dualBrain: false,
      },
      mkNative({ copyDelayMs: 0 }),
      async (op, arg) => {
        if (op === "clipboard") return { ok: true, text: "" };
        if (op === "ax_controls") return [];
        if (op === "frame") return "data:image/jpeg;base64,ZmFrZQ==";
        if (op === "ocr") return [];
        if (op === "inference") {
          sawAutonomousTools = Array.isArray(arg.body.tools) && arg.body.tools.length > 0;
          return {
            status: 200,
            json: {
              choices: [
                {
                  finish_reason: "stop",
                  message: { role: "assistant", content: "Handled by autonomous agent." },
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
    assert.equal(sawAutonomousTools, true, "Empty selection must fall through to runAutonomous");
    assert.equal(res.text, "Handled by autonomous agent.");
    assert.notEqual(res.hybrid, true);
  }

  // 5. Safety: "send an email ..." MUST NOT trigger Tier B auto-send; multi-step falls through to runAutonomous
  for (const unsafeOrComplex of [
    "send an email to alex@example.com saying hi",
    "draft a welcome note and then open Slack",
  ]) {
    let sawAutonomousTools = false;
    const openedUrls = [];
    const res = await runJob(
      {
        text: unsafeOrComplex,
        model: "fast-model",
        trust: "auto",
        target: { ...displayTarget },
        hostPid: 999,
        dualBrain: false,
      },
      mkNative({ openUrl: async (u) => openedUrls.push(u) }),
      async (op, arg) => {
        if (op === "ax_controls") return [];
        if (op === "frame") return "data:image/jpeg;base64,ZmFrZQ==";
        if (op === "ocr") return [];
        if (op === "inference") {
          sawAutonomousTools = Array.isArray(arg.body.tools) && arg.body.tools.length > 0;
          return {
            status: 200,
            json: {
              choices: [
                {
                  finish_reason: "stop",
                  message: { role: "assistant", content: "Routed to autonomous agent." },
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
    assert.equal(
      sawAutonomousTools,
      true,
      `Must route through runAutonomous with full tool guardrails: ${unsafeOrComplex}`,
    );
    assert.deepEqual(openedUrls, [], `Must not fire Tier B openUrl for: ${unsafeOrComplex}`);
    assert.notEqual(res.hybrid, true);
  }

  // 5b. job.disableHybrid === true bypasses Tier B and runs runAutonomous
  {
    let sawAutonomousTools = false;
    const res = await runJob(
      {
        text: "write a polite thank you note here",
        model: "fast-model",
        trust: "auto",
        disableHybrid: true,
        target: { ...displayTarget },
        hostPid: 999,
        dualBrain: false,
      },
      mkNative(),
      async (op, arg) => {
        if (op === "ax_controls") return [];
        if (op === "frame") return "data:image/jpeg;base64,ZmFrZQ==";
        if (op === "ocr") return [];
        if (op === "inference") {
          sawAutonomousTools = Array.isArray(arg.body.tools) && arg.body.tools.length > 0;
          return {
            status: 200,
            json: {
              choices: [
                {
                  finish_reason: "stop",
                  message: { role: "assistant", content: "Hybrid disabled." },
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
    assert.equal(sawAutonomousTools, true, "disableHybrid must bypass Tier B");
    assert.notEqual(res.hybrid, true);
  }
});

test("Pre-click label_mismatch aborts cleanly, forces fresh screenshot, withholds done, and lets model recover", async () => {
  const pointerPayloads = [];
  let frameCount = 0;
  let turn = 0;
  let recoverySawMismatch = false;

  const out = await runJob(
    {
      text: "Click Save in SettingsApp",
      model: "live",
      trust: "auto",
      nativePointer: true,
      target: { ...displayTarget, name: "SettingsApp" },
      front: { pid: 91, name: "SettingsApp", bundle: "com.example.SettingsApp" },
      dualBrain: false,
      streamSteps: false,
    },
    {
      front: () => ({ pid: 91, name: "SettingsApp", bundle: "com.example.SettingsApp" }),
      focus: () => ({ window: "Settings", frame: displayTarget.bounds, field: null }),
      controls: () => null,
      cursor: () => ({ x: 1, y: 1 }),
      permitted: () => true,
      chrome: { listTabs: async () => [] },
      driver: { clicks: () => 0, strokes: () => 0, pressing: () => false },
    },
    async (op, arg) => {
      if (op === "ax_controls") return [];
      if (op === "frame") {
        frameCount++;
        return "data:image/jpeg;base64,ZmFrZQ==";
      }
      if (op === "ocr") return [];
      if (op === "screen_mark") return true;
      if (op === "pixel_settle") return { changed: true, changed_since_mark: true, settled: true };
      if (op === "pointer") {
        pointerPayloads.push(arg);
        if (pointerPayloads.length === 1) {
          return {
            ok: false,
            label_mismatch: true,
            expected: "Save",
            actual: "Delete",
            actual_role: "AXButton",
            action: "click",
          };
        }
        return { ok: true, action: "click" };
      }
      if (op === "inference") {
        turn++;
        if (turn === 1) {
          return {
            status: 200,
            json: {
              choices: [
                {
                  finish_reason: "tool_calls",
                  message: {
                    role: "assistant",
                    content: null,
                    tool_calls: [
                      {
                        id: "lm1",
                        type: "function",
                        function: {
                          name: "desktop",
                          arguments: JSON.stringify({
                            steps: [{ action: "click", x: 400, y: 300, label: "Save" }],
                            done: "Saved!",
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
        const toolMsg = arg.body.messages.find((m) => m.role === "tool");
        recoverySawMismatch = /label mismatch/i.test(String(toolMsg?.content || ""));
        if (turn === 2) {
          return {
            status: 200,
            json: {
              choices: [
                {
                  finish_reason: "tool_calls",
                  message: {
                    role: "assistant",
                    content: null,
                    tool_calls: [
                      {
                        id: "lm2",
                        type: "function",
                        function: {
                          name: "desktop",
                          arguments: JSON.stringify({
                            steps: [{ action: "click", x: 520, y: 300, label: "Save" }],
                            done: "Saved on correct button!",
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
      }
      return true;
    },
    new AbortController().signal,
    new LocalCommands(),
  );

  assert.equal(pointerPayloads.length, 2);
  assert.equal(pointerPayloads[0].verify_label, "Save");
  assert.equal(recoverySawMismatch, true, "Recovery turn must see pre-click label mismatch error");
  assert.ok(frameCount >= 2, "Label mismatch must capture a fresh recovery frame");
  assert.equal(out.text, "Saved on correct button!");
});

test("FinishGate blocks premature done on newly opened modal or zero-change mutating action", async () => {
  // 1. Newly opened modal dialog in AX tree blocks premature done
  let state = "open";
  let turn = 0;
  let sawModalGate = false;
  const outModal = await runJob(
    {
      text: "Close the SettingsApp dialog",
      model: "live",
      trust: "auto",
      nativePointer: true,
      target: { ...displayTarget, name: "SettingsApp" },
      front: { pid: 92, name: "SettingsApp", bundle: "com.example.SettingsApp" },
      dualBrain: false,
      streamSteps: false,
    },
    {
      front: () => ({ pid: 92, name: "SettingsApp", bundle: "com.example.SettingsApp" }),
      focus: () => ({ window: "Settings", frame: displayTarget.bounds, field: null }),
      controls: () => null,
      cursor: () => ({ x: 1, y: 1 }),
      permitted: () => true,
      chrome: { listTabs: async () => [] },
      driver: { clicks: () => 0, strokes: () => 0, pressing: () => false },
    },
    async (op, arg) => {
      if (op === "ax_controls") {
        if (state === "open") {
          return [
            { role: "button", name: "Apply", x: 200, y: 200 },
            { role: "button", name: "Reset", x: 300, y: 200 },
            { role: "button", name: "Help", x: 400, y: 200 },
            { role: "button", name: "Done", x: 500, y: 200 },
          ];
        }
        return [
          { role: "dialog", name: "Save Changes?", x: 400, y: 300 },
          { role: "button", name: "Save", x: 460, y: 360 },
          { role: "button", name: "Discard", x: 360, y: 360 },
          { role: "button", name: "Cancel", x: 260, y: 360 },
        ];
      }
      if (op === "screen_mark") return true;
      if (op === "pixel_settle") return { changed: true, changed_since_mark: true, settled: true };
      if (op === "frame") return "data:image/jpeg;base64,ZmFrZQ==";
      if (op === "ocr") return [];
      if (op === "pointer") {
        state = "modal";
        return { ok: true, action: arg.action };
      }
      if (op === "inference") {
        turn++;
        if (turn === 1) {
          return {
            status: 200,
            json: {
              choices: [
                {
                  finish_reason: "tool_calls",
                  message: {
                    role: "assistant",
                    content: null,
                    tool_calls: [
                      {
                        id: "fg1",
                        type: "function",
                        function: {
                          name: "desktop",
                          arguments: JSON.stringify({
                            steps: [{ action: "click", x: 500, y: 200 }],
                            done: "All finished!",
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
        const toolMsg = arg.body.messages.find((m) => m.role === "tool");
        const txt = String(toolMsg?.content || "");
        sawModalGate = txt.includes("[FinishGate]") && txt.includes("Save Changes?") && txt.includes("[Receipt:");
        return {
          status: 200,
          json: {
            choices: [
              { finish_reason: "stop", message: { role: "assistant", content: "Saw Save Changes modal and handled it." } },
            ],
          },
        };
      }
      return true;
    },
    new AbortController().signal,
    new LocalCommands(),
  );
  assert.equal(sawModalGate, true, "FinishGate must withhold done when unexpected modal appears");
  assert.equal(outModal.text, "Saw Save Changes modal and handled it.");

  // 2. Zero-change mutating action (changed_since_mark: false AND unchanged AX) blocks premature done
  let turn2 = 0;
  let sawUnchangedGate = false;
  const staticAx = [
    { role: "button", name: "Submit", x: 200, y: 200 },
    { role: "button", name: "Clear", x: 300, y: 200 },
    { role: "button", name: "Back", x: 400, y: 200 },
    { role: "button", name: "Help", x: 500, y: 200 },
  ];
  const outZero = await runJob(
    {
      text: "Submit form in SettingsApp",
      model: "live",
      trust: "auto",
      nativePointer: true,
      target: { ...displayTarget, name: "SettingsApp" },
      front: { pid: 93, name: "SettingsApp", bundle: "com.example.SettingsApp" },
      dualBrain: false,
      streamSteps: false,
    },
    {
      front: () => ({ pid: 93, name: "SettingsApp", bundle: "com.example.SettingsApp" }),
      focus: () => ({ window: "Settings", frame: displayTarget.bounds, field: null }),
      controls: () => null,
      cursor: () => ({ x: 1, y: 1 }),
      permitted: () => true,
      chrome: { listTabs: async () => [] },
      driver: { clicks: () => 0, strokes: () => 0, pressing: () => false },
    },
    async (op, arg) => {
      if (op === "ax_controls") return staticAx;
      if (op === "screen_mark") return true;
      if (op === "pixel_settle") return { changed: false, changed_since_mark: false, settled: true };
      if (op === "frame") return "data:image/jpeg;base64,ZmFrZQ==";
      if (op === "ocr") return [];
      if (op === "pointer") return { ok: true, action: arg.action };
      if (op === "inference") {
        turn2++;
        if (turn2 === 1) {
          return {
            status: 200,
            json: {
              choices: [
                {
                  finish_reason: "tool_calls",
                  message: {
                    role: "assistant",
                    content: null,
                    tool_calls: [
                      {
                        id: "fg2",
                        type: "function",
                        function: {
                          name: "desktop",
                          arguments: JSON.stringify({
                            steps: [{ action: "click", x: 200, y: 200 }],
                            done: "Submitted!",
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
        const toolMsg = arg.body.messages.find((m) => m.role === "tool");
        sawUnchangedGate = /\[FinishGate\].*Nothing on screen changed/i.test(String(toolMsg?.content || ""));
        return {
          status: 200,
          json: {
            choices: [
              { finish_reason: "stop", message: { role: "assistant", content: "Retried after zero-change FinishGate." } },
            ],
          },
        };
      }
      return true;
    },
    new AbortController().signal,
    new LocalCommands(),
  );
  assert.equal(sawUnchangedGate, true, "FinishGate must withhold done on zero-change mutating action");
  assert.equal(outZero.text, "Retried after zero-change FinishGate.");
});

test("Multi-step LoopBreaker cycle detection in runAutonomous warns and escalates reasoning effort", async () => {
  let turn = 0;
  let sawLoopBreakerWarning = false;
  let escalatedEffort = null;

  const out = await runJob(
    {
      text: "Fix layout in CanvasApp",
      model: "live",
      trust: "auto",
      nativePointer: true,
      target: { ...displayTarget, name: "CanvasApp" },
      front: { pid: 94, name: "CanvasApp", bundle: "com.example.CanvasApp" },
      dualBrain: false,
      streamSteps: false,
    },
    {
      front: () => ({ pid: 94, name: "CanvasApp", bundle: "com.example.CanvasApp" }),
      focus: () => ({ window: "Canvas", frame: displayTarget.bounds, field: null }),
      controls: () => null,
      cursor: () => ({ x: 1, y: 1 }),
      permitted: () => true,
      chrome: { listTabs: async () => [] },
      driver: { clicks: () => 0, strokes: () => 0, pressing: () => false },
    },
    async (op, arg) => {
      if (op === "ax_controls") return [];
      if (op === "frame") return "data:image/jpeg;base64,ZmFrZQ==";
      if (op === "ocr") return [];
      if (op === "pixel_settle") return { changed: true, settled: true };
      if (op === "pointer") return { ok: true, action: arg.action };
      if (op === "inference") {
        turn++;
        // 2-step cycle A -> B -> A -> B with ±8px jitter
        const cyclePts = [
          { x: 200, y: 200 },
          { x: 700, y: 200 },
          { x: 207, y: 196 },
          { x: 694, y: 205 },
        ];
        if (turn <= 4) {
          const pt = cyclePts[turn - 1];
          return {
            status: 200,
            json: {
              choices: [
                {
                  finish_reason: "tool_calls",
                  message: {
                    role: "assistant",
                    content: null,
                    tool_calls: [
                      {
                        id: `lb_${turn}`,
                        type: "function",
                        function: {
                          name: "desktop",
                          arguments: JSON.stringify({
                            steps: [{ action: "click", x: pt.x, y: pt.y }],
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
        // Turn 5: verify [LoopBreaker] warning arrived AND effort escalated to "high"
        escalatedEffort = arg.body.reasoning_effort;
        const toolMsgs = arg.body.messages.filter((m) => m.role === "tool");
        sawLoopBreakerWarning = toolMsgs.some((m) =>
          /\[LoopBreaker\].*2-step/i.test(String(m.content || "")),
        );
        return {
          status: 200,
          json: {
            choices: [
              { finish_reason: "stop", message: { role: "assistant", content: "Broke out of 2-step cycle." } },
            ],
          },
        };
      }
      return true;
    },
    new AbortController().signal,
    new LocalCommands(),
  );

  assert.equal(sawLoopBreakerWarning, true, "Must detect 2-step (state, action) cycle despite ±8px jitter");
  assert.equal(escalatedEffort, "high", "LoopBreaker escalation must raise reasoning_effort via hadError");
  assert.equal(out.text, "Broke out of 2-step cycle.");
});

test("Secret redaction scrubs API keys, SSNs, and Luhn cards from browser preview before inference while keeping image data URLs intact", async () => {
  const sampleImage = "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgc=";
  let seenMessagesStr = "";
  let seenImageUrl = "";

  const out = await runJob(
    {
      text: "Check the screenshot and active page",
      model: "live",
      trust: "auto",
      forceInitialFrame: true,
      target: { ...displayTarget },
      front: { pid: 95, name: "Google Chrome", bundle: "com.google.Chrome" },
      dualBrain: false,
      streamSteps: false,
    },
    {
      front: () => ({ pid: 95, name: "Google Chrome", bundle: "com.google.Chrome" }),
      focus: () => ({ window: "Dashboard", frame: displayTarget.bounds, field: null }),
      controls: () => null,
      cursor: () => ({ x: 1, y: 1 }),
      permitted: () => true,
      chrome: {
        listTabs: async () => [
          {
            id: 1,
            window: 1,
            active: true,
            title: "Secrets Dashboard",
            url: "https://dashboard.example.com/settings",
          },
        ],
        evalJs: async () =>
          JSON.stringify({
            title: "Settings fw_3Z9kLmNoPqRsTuVwXyZ012345",
            url: "https://dashboard.example.com/settings",
            text: "API Key: sk-proj-AbCdEfGhIjKlMnOpQrStUvWx1234 | GitHub: ghp_1234567890abcdefghij1234567890 | Card: 4111-1111-1111-1111 | Non-Luhn: 4111-1111-1111-1112 | SSN: 123-45-6789 | Total: $1,234.56",
            inputs: [{ sel: "#k", label: "Key AIzaSyA1234567890abcdefghij1234567890" }],
            buttons: [{ sel: "#s", label: "Save" }],
          }),
      },
      driver: { clicks: () => 0, strokes: () => 0, pressing: () => false },
    },
    async (op, arg) => {
      if (op === "frame") return sampleImage;
      if (op === "ocr") return [];
      if (op === "inference") {
        seenMessagesStr = JSON.stringify(arg.body.messages);
        const u = arg.body.messages.find((m) => m.role === "user");
        const imgPart = Array.isArray(u?.content)
          ? u.content.find((p) => p.type === "image_url")
          : null;
        seenImageUrl = imgPart?.image_url?.url || "";
        return {
          status: 200,
          json: {
            choices: [
              { finish_reason: "stop", message: { role: "assistant", content: "Checked safely." } },
            ],
          },
        };
      }
      return true;
    },
    new AbortController().signal,
    new LocalCommands(),
  );

  assert.equal(out.text, "Checked safely.");
  assert.ok(!seenMessagesStr.includes("fw_3Z9kLmNoPqRsTuVwXyZ012345"), "Must redact fw_ key");
  assert.ok(!seenMessagesStr.includes("sk-proj-AbCdEfGhIjKlMnOpQrStUvWx1234"), "Must redact sk-proj key");
  assert.ok(!seenMessagesStr.includes("ghp_1234567890abcdefghij1234567890"), "Must redact ghp_ key");
  assert.ok(!seenMessagesStr.includes("AIzaSyA1234567890abcdefghij1234567890"), "Must redact AIza key");
  assert.ok(!seenMessagesStr.includes("4111-1111-1111-1111"), "Must redact Luhn-valid card");
  assert.ok(!seenMessagesStr.includes("123-45-6789"), "Must redact SSN");
  assert.ok(seenMessagesStr.includes("[REDACTED]"), "Must include [REDACTED] markers");
  assert.ok(seenMessagesStr.includes("4111-1111-1111-1112"), "Must preserve Luhn-invalid ID");
  assert.ok(seenMessagesStr.includes("$1,234.56"), "Must preserve normal currency");
  assert.equal(seenImageUrl, sampleImage, "Must never corrupt base64 image data URL");
});

test("Content-heavy native Mac apps (TextEdit/Mail/Finder) capture Turn-0 pixels for content tasks even with 4+ AX controls", async () => {
  const ops = [];
  const out = await runJob(
    {
      text: "Summarize the text in TextEdit",
      model: "live",
      trust: "auto",
      nativePointer: true,
      target: { ...displayTarget, name: "TextEdit" },
      front: { pid: 96, name: "TextEdit", bundle: "com.apple.TextEdit" },
      dualBrain: false,
    },
    {
      front: () => ({ pid: 96, name: "TextEdit", bundle: "com.apple.TextEdit" }),
      focus: () => ({ window: "Document.rtf", frame: displayTarget.bounds, field: null }),
      controls: () => null,
      cursor: () => ({ x: 1, y: 1 }),
      permitted: () => true,
      chrome: { listTabs: async () => [] },
      driver: { clicks: () => 0, strokes: () => 0, pressing: () => false },
    },
    async (op) => {
      ops.push(op);
      if (op === "ax_controls") {
        return [
          { role: "button", name: "Bold", x: 100, y: 60 },
          { role: "button", name: "Italic", x: 140, y: 60 },
          { role: "button", name: "Underline", x: 180, y: 60 },
          { role: "button", name: "Share", x: 860, y: 60 },
        ];
      }
      if (op === "frame") return "data:image/jpeg;base64,ZmFrZQ==";
      if (op === "ocr") return [];
      if (op === "inference") {
        return {
          status: 200,
          json: {
            choices: [
              { finish_reason: "stop", message: { role: "assistant", content: "Summary ready." } },
            ],
          },
        };
      }
      return true;
    },
    new AbortController().signal,
    new LocalCommands(),
  );
  assert.equal(out.text, "Summary ready.");
  assert.ok(ops.includes("frame"), "Content task on TextEdit must capture Turn-0 screenshot even with 4+ AX controls");
});
