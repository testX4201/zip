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
    commands = new LocalCommands();
  let cursor = { x: 1, y: 2 },
    focus = "a",
    planned = [click],
    patchDelta = false,
    accept = true,
    n = 0;
  const native = {
    permitted: () => true,
    controls: () => null,
    front: () => ({ pid: 15 }),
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
        1,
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
  const run = (job = question, receiver = call) =>
    runJob(job, native, receiver, controller.signal, commands);
  return {
    takeOver: () => {
      cursor = { x: 120, y: 30 };
    },
    run,
    native,
    inputs,
    events,
    frames,
    call,
    controller,
    change: () => {
      patchDelta = true;
    },
    plan: (s) => {
      planned = s;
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
