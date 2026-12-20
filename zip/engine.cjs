// Zip uses the same modules as Opensky's desktop app and headless CLI.
// Stdout is a private, inherited pipe. No server, shell, provider keys or disk cache.
const { LocalCommands, withoutCommandPrefix } = require("../app/commands");
const { createRunner, supported } = require("../app/headless/runner");
const { bindTarget, keyboard } = require("../app/headless/target");
const { cost, needsHand } = require("../app/controls/cost");
const { question, visible, keyNames } = require("../app/controls/question");
const { controlMap, hit, hints } = require("../app/controls/map");
const ChatCompletions = require("../app/chat-completions");
const { setTimeout: pause } = require("node:timers/promises");
const local = new LocalCommands();
const annotations = new Set(["box", "line", "label"]);
const actVerb =
  /^(?:do\s*:|act\s*:|open\b|launch\b|type\b|label\b|press\b|click\b|(?:double|right)[ -]click\b|move (?:the )?(?:cursor|pointer)\b|scroll\b|select\b|fill\b|go to\b|navigate\b|switch\b|search\b|tap\b|check the box\b|sort\b|change\b|set\b|turn (?:on|off)\b|rename\b|close\b|save\b|expand\b|collapse\b|play\b|pause\b|filter\b|choose\b|copy\b|paste\b|drag\b|submit\b|add\b|send\b|delete\b|remove\b|move\b|find and\b)/i;
const allowed = (steps) => {
  supported(steps);
  for (const s of steps) {
    if (s.text && (typeof s.text !== "string" || s.text.length > 5000))
      throw Error("Invalid text");
    if (
      s.action === "type" &&
      /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(s.text)
    )
      throw Error("Invalid text");
  }
};
const commandText = (text) =>
  text.trimStart().replace(/^(?:hey[, ]+)?zip[, ]+/i, "");
function inspect(text, commands = local) {
  text = commandText(text);
  const step = commands.peek(text);
  if (step) {
    try {
      allowed([step]);
    } catch {
      return {
        kind: "unsupported",
        description: "That command is unavailable in this build.",
      };
    }
    const describe = {
      open: "Open " + step.text,
      type: "Type in the selected window",
      press: "Press " + (step.action === "press" ? keyNames(step.text) : ""),
      label: "Show a label",
      scroll: "Scroll " + (step.dy > 0 ? "down" : "up"),
      click: "Click",
      right_click: "Right-click",
      double_click: "Double-click",
    };
    return {
      kind: "local",
      description: describe[step.action] || step.action,
      action: step.action,
    };
  }
  const q = withoutCommandPrefix(text.trim()).replace(/^zip[, ]+/i, "");
  return actVerb.test(q)
    ? { kind: "agent", description: "Work in the selected window" }
    : { kind: "answer" };
}
class Fireworks extends ChatCompletions {
  static label = "Fireworks";
  static endpoint = "https://api.fireworks.ai/inference/v1/chat/completions";
  payload(messages, dialogue) {
    const body = super.payload(messages, dialogue);
    body.messages = messages.map((m) =>
      m.role === "system"
        ? {
            ...m,
            content: m.content
              .replaceAll("Opensky", "Zip")
              .replace(
                "Use open with a listed app name, otherwise use OS search.",
                "Stay inside the selected window.",
              )
              .replace(
                "copy_region puts an image on clipboard for pasting. record saves a WebM in Videos.",
                "",
              ),
          }
        : m,
    );
    if (body.tools) body.tools = structuredClone(body.tools);
    body.max_tokens = 900;
    body.reasoning_effort = "none";
    if (body.tools) {
      body.tools[0].function.description =
        "Take exactly one desktop action on this window. Coordinates use a top-left 0 to 1000 grid. Inspect the next picture before continuing.";
      const schema = structuredClone(
        body.tools[0].function.parameters.properties.steps,
      );
      schema.maxItems = 1;
      schema.items.properties.action.enum =
        schema.items.properties.action.enum.filter(
          (a) => !["copy_region", "record", "open"].includes(a),
        );
      body.tools[0].function.parameters.properties.steps = schema;
    }
    return body;
  }
}
function makeNative() {
  const { createScreen } = require("../app/headless/capture");
  const { frontApp } = require("../app/controls/front");
  const screen = createScreen();
  const driver = require("../app/native");
  const mac = require("../app/controls/mac");
  const cg = require("koffi").load(
    "/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices",
  );
  const permitted = cg.func("bool AXIsProcessTrusted(void)");
  return {
    driver,
    cursor: () => screen.cursor(),
    front: frontApp,
    focus: () => mac.focus(),
    controls: () => mac.snapshot(),
    permitted,
  };
}
const changed = () => Error("Paused · The target changed. Ask again.");
const tr = (text, values = {}) =>
  text
    .replaceAll("Opensky", "Zip")
    .replace(/\{(\w+)\}/g, (_, k) => values[k] ?? "");
function explain(s, app, item) {
  const a = s.action;
  if (a === "open")
    return {
      title: "Open " + visible(s.text) + "?",
      details: "Launch this app or folder on your Mac.",
    };
  if (a === "scroll")
    return {
      title: s.dy > 0 ? "Scroll down?" : "Scroll up?",
      details: "Scroll " + Math.abs(s.dy) + " pixels in " + app.name + ".",
    };
  if (a === "move")
    return { title: "Move pointer?", details: "In " + app.name + "." };
  const kind = cost(s, { app, item, platform: "darwin" });
  const q = question(
    { step: s, item, kind, app, hand: needsHand(s, kind, item) },
    tr,
  );
  if (a.includes("click") && !item)
    q.title = {
      click: "Click here?",
      right_click: "Right-click here?",
      double_click: "Double-click here?",
    }[a];
  return q;
}
async function runJob(job, native, call, signal, commands = local) {
  const { driver } = native;
  const check = () => signal.throwIfAborted();
  const host = async (op, payload = {}) => {
    check();
    const reply = await call(op, payload);
    check();
    return reply;
  };
  const target = job.target;
  const bounds = target?.bounds;
  let marks = [],
    controls = [],
    applied = 0,
    previousFrame = "",
    lastAction = "",
    frame = "";
  const runner = createRunner({
    driver,
    platform: "darwin",
    screen: {
      cursor: native.cursor,
      bounds: () => bounds || { x: 0, y: 0, width: 1, height: 1 },
    },
    open: native.open,
    onMark: (m) => marks.push(m),
  });
  function focus() {
    const app = native.front();
    if (app?.pid !== target.pid) throw changed();
    const f = native.focus();
    if (
      !f?.window ||
      !f.frame ||
      !["x", "y", "width", "height"].every(
        (k) => Math.abs(f.frame[k] - bounds[k]) <= 1,
      )
    )
      throw changed();
    return f;
  }
  function confirmTarget() {
    if (!target) throw Error("Select a window with + first.");
    if (!native.permitted()) throw Error("Accessibility access is required.");
    return focus();
  }
  async function review(s, item) {
    const app = { id: target?.bundle || "", name: target?.name || "" };
    const q = explain(s, app, item);
    const ok = await host("review", {
      title: q.title,
      details: q.details,
      step: s,
    });
    if (ok !== true) throw Error("Cancelled");
  }
  async function act(batch, manual = false) {
    allowed(batch);
    // A new frame and review for every input. Never start a partial batch.
    if (batch.length !== 1) throw Error("Ask for one action at a time.");
    const s = { ...batch[0] },
      a = s.action;
    if (a === "open") {
      if (!manual) throw Error("Select a window first.");
      await review(s);
      await runner.act([s], { signal });
      return "Opened " + s.text + ".";
    }
    if (annotations.has(a) || a === "wait") {
      await runner.act([s], { signal });
      for (const mark of marks.splice(0)) await host("mark", { mark });
      return a === "wait" ? "Waited." : "Highlighted on your Mac.";
    }
    if (!target) throw Error("Select a window with + first.");
    if ((a.includes("click") || a === "scroll") && s.x == null) {
      if (a !== "scroll") throw Error("Name a visible target for the click.");
      s.x = 500;
      s.y = 500;
    }
    const signature = JSON.stringify([a, s.x, s.y, s.text, s.dy]);
    if (!manual && signature === lastAction && frame === previousFrame)
      throw Error("Paused · No visible change. Check the window.");
    // Snapshot and focus refer only to the chosen window. The Swift host
    // compares local pixels from its ScreenCaptureKit filter on each check.
    await host("activate");
    const initial = confirmTarget();
    // Show the current keyboard or scroll destination in the review, even
    // if the attachment was added several minutes ago. Point clicks remain
    // bound to the image where the person selected the label.
    if (manual && !a.includes("click")) await host("frame");
    const screen = {
      bounds: () => bounds,
      cursor: native.cursor,
      focus: () => JSON.stringify(focus()),
      crop: (r) => host("patch", { region: r }),
    };
    const binding = await bindTarget([s], screen, { signal });
    const item = s.x != null ? hit(controls, s.x, s.y) : null;
    await review(s, item);
    await host("activate");
    const originalClicks = driver.clicks(),
      originalStrokes = driver.strokes();
    const fresh = () => {
      const f = confirmTarget();
      if (
        initial.window !== f.window ||
        driver.clicks() !== originalClicks ||
        driver.strokes() !== originalStrokes ||
        driver.pressing()
      )
        throw changed();
      if (
        keyboard(a) &&
        JSON.stringify(initial.field) !== JSON.stringify(f.field)
      )
        throw changed();
    };
    const verify = async (step, method) => {
      fresh();
      await binding.verify(step, method);
      await host("guard", { step, method });
      check();
      fresh();
    };
    await runner.act(binding.steps, { signal, verify, bounds: binding.bounds });
    applied++;
    previousFrame = frame;
    lastAction = signature;
    await pause(185, undefined, { signal });
    return "Performed " + a + ". Inspect the updated window.";
  }
  if (job.point) {
    if (!Number.isFinite(job.point.x) || !Number.isFinite(job.point.y))
      throw changed();
    return {
      text: await act(
        [{ action: "click", x: job.point.x, y: job.point.y }],
        true,
      ),
      local: true,
      applied,
    };
  }
  const step = commands.match(commandText(job.text));
  if (step) {
    const text = await act([step], true);
    commands.completed(step);
    return { text, local: true, applied };
  }
  if (!target) throw Error("Select a window with + first.");
  if (!job.model) throw Error("Connect Fireworks for this task.");
  let answer, failure;
  const frames = async () => {
    frame = await host("frame");
    if (
      typeof frame !== "string" ||
      !frame.startsWith("data:image/jpeg;base64,")
    )
      throw changed();
    controls = [];
    if (native.permitted() && native.front()?.pid === target.pid) {
      confirmTarget();
      controls = controlMap(native.controls(), bounds);
    }
    return frame;
  };
  const client = new Fireworks(
    null,
    {
      model: job.model,
      provider: "fireworks",
      preferences:
        "Your name is Zip. Only the chosen window is in scope. Use exactly one tool step per image and inspect the next image. Do not launch other apps, record, or copy regions. Stop when done.",
      arm: check,
      status: () => {},
      frame: frames,
      observe: () => hints(controls),
      act: (steps) => act(steps),
      done: (text) => {
        answer = text;
      },
      error: (e) => {
        failure = e;
      },
      cancel: () => {},
    },
    async (_, req) => {
      const result = await host("inference", { body: JSON.parse(req.body) });
      return new Response(JSON.stringify(result.json), {
        status: result.status,
        headers: { "content-type": "application/json" },
      });
    },
  );
  const cancel = () => client.close();
  signal.addEventListener("abort", cancel, { once: true });
  try {
    await client.ask(job.text);
    check();
    if (failure) throw Error(failure);
    if (!answer) throw changed();
    return { text: answer, local: false, applied };
  } finally {
    signal.removeEventListener("abort", cancel);
    client.close();
  }
}
// The opt-in provider check gets a separate interpreter state and an
// in-memory driver. It cannot open a process or dispatch real input.
function sampleDriver() {
  let cursor = { x: 2, y: 2 },
    clicked = false;
  const blocked = () => {
    throw new Error("Unsupported fixture action");
  };
  return {
    permitted: () => true,
    front: () => ({ pid: -1 }),
    focus: () => ({
      window: "demo",
      frame: { x: 0, y: 0, width: 900, height: 500 },
      field: null,
    }),
    controls: () => null,
    cursor: () => cursor,
    open: blocked,
    driver: {
      clicks: () => 0,
      strokes: () => 0,
      typing: () => false,
      pressing: () => false,
      move: (p) => {
        cursor = p;
      },
      type: blocked,
      press: blocked,
      scroll: blocked,
      click: (p, button, n) => {
        if (
          clicked ||
          button !== "left" ||
          n !== 1 ||
          p.x < 662 ||
          p.x > 844 ||
          p.y < 232 ||
          p.y > 306
        )
          throw Error("Invalid position");
        clicked = true;
      },
    },
    didClick: () => clicked,
  };
}
function serve() {
  const rl = require("node:readline").createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });
  let serial = 0,
    current,
    native;
  const pending = new Map();
  const send = (data) => process.stdout.write(JSON.stringify(data) + "\n");
  function cancel() {
    current?.abort();
    current = null;
    for (const { reject } of pending.values()) reject(Error("Cancelled"));
    pending.clear();
  }
  rl.on("close", () => {
    cancel();
    process.exit(0);
  });
  rl.on("line", (line) => {
    let m;
    try {
      m = JSON.parse(line);
    } catch {
      return;
    }
    if (m.op === "reply") {
      const item = pending.get(m.seq);
      if (item?.id !== m.id || !item) return;
      pending.delete(m.seq);
      if (m.failed) item.reject(Error("Cancelled"));
      else item.resolve(m.value);
      return;
    }
    if (m.op === "cancel") {
      cancel();
      return;
    }
    if (m.op === "reset") {
      cancel();
      local.reset();
      return;
    }
    if (typeof m.id !== "string" || typeof m.text !== "string") return;
    const id = m.id;
    if (m.op === "inspect") {
      try {
        send({ id, op: "result", ...inspect(m.text) });
      } catch {
        send({ id, op: "error", text: "Unsupported command." });
      }
      return;
    }
    const demo = m.op === "sample";
    if ((!demo && m.op !== "start") || current) {
      send({ id, op: "error", text: "Another action is pending." });
      return;
    }
    const c = new AbortController();
    current = c;
    function host(op, payload) {
      return new Promise((resolve, reject) => {
        if (current !== c) return reject(Error("Cancelled"));
        const seq = ++serial;
        pending.set(seq, { id, resolve, reject });
        send({ id, op, seq, ...payload });
      });
    }
    let input;
    try {
      input = demo ? sampleDriver() : (native ??= makeNative());
    } catch {
      current = null;
      send({ id, op: "error", text: "Mac input driver could not start." });
      return;
    }
    const request = demo
      ? (op, payload) => host(op, { ...payload, clicked: input.didClick() })
      : host;
    runJob(m, input, request, c.signal, demo ? new LocalCommands() : local)
      .then((result) => {
        if (current === c) send({ id, op: "result", ...result });
      })
      .catch((e) => {
        if (current !== c) return;
        const safe =
          /^(Paused ·|Cancelled$|Select a window|Name a visible|Accessibility access|Connect Fireworks|Fireworks returned|Check your Fireworks|Fireworks needs|Fireworks rate|Ask for one action|Unsupported|Invalid (shortcut|scroll|position)|Could not open)/;
        send({
          id,
          op: "error",
          text: safe.test(e.message)
            ? e.message.slice(0, 170)
            : "Zip stopped. Check the window and request.",
        });
      })
      .finally(() => {
        if (current === c) current = null;
      });
  });
}
if (require.main === module) serve();
module.exports = { inspect, runJob, makeNative, sampleDriver };
