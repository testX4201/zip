"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { runJob } = require("../engine.cjs");
const { LocalCommands } = require("../../app/commands.js");

const displayTarget = {
  pid: 0,
  name: "Whole screen",
  bundle: "display",
  isDisplay: true,
  bounds: { x: 0, y: 0, width: 1512, height: 982 },
};

const AUTOMATION_BENCH = [
  {
    id: "01-youtube-ai-search",
    category: "YouTube Channel & Video Intelligence",
    prompt: "summarise the latest ai news on ai search",
    capabilities: [
      "web_search(type:'youtube') channel + RSS discovery",
      "browser(open_url) -> browser(media:inspect) transcript + chapters",
      "clean tab cleanup via close_tab",
    ],
    verifyLive: (text, tools) =>
      tools.some((t) => t.startsWith("web_search")) && text.length > 120,
  },
  {
    id: "02-imo-aops-bbcode-draft",
    category: "Olympiad Math & Draft-Without-Sending",
    prompt:
      "draft a solution to imo 2020/2 on aops without posting (give clean BBCode ready to paste)",
    capabilities: [
      "web_search / AoPS problem lookup",
      "reason(effort:'high') + parallel Python sympy verification",
      "BBCode formatting ([b], [tex]/$...$) without clicking Post/Submit",
    ],
    verifyLive: (text) =>
      /a\s*\+\s*2b\s*\+\s*3c\s*\+\s*4d/i.test(text) &&
      /\[(?:b|tex|proof)\]/i.test(text),
  },
  {
    id: "03-google-slides-shenzhen",
    category: "Multi-Tab Visual Presentation Craft",
    prompt: "make me a google slides presentation on shenzhen",
    capabilities: [
      "slides.new creation + web_search/tabs for high-res Shenzhen photography",
      "non-generic typography (e.g. Montserrat / Playfair Display / Inter)",
      "desktop(drag) image placement + vision(capture) visual layout check",
    ],
    simulatedOnly: true,
  },
  {
    id: "04-codex-usage-discovery",
    category: "Zero-Hardcoding Mac App & Limit Discovery",
    prompt: "check my codex usage limits",
    capabilities: [
      "dynamic Mac discovery (processes, /Applications, ~/.codex, menu bar)",
      "zero hardcoded private app names in prompt",
      "live 5-hour & weekly usage percentages with local timezone resets",
    ],
    verifyLive: (text, tools) =>
      tools.some((t) => t.startsWith("shell")) && /\d+%/.test(text),
  },
  {
    id: "05-pdf-tab-c4-source",
    category: "Open Local PDF Tab Cross-Reference",
    prompt: "find the source of C4",
    tabs: [
      {
        window: 1,
        index: 1,
        active: true,
        title: "summer_problems_student_GOLD-nov26.pdf",
        url: "file:///Users/grace/Downloads/summer_problems_student_GOLD-nov26.pdf",
      },
      {
        window: 1,
        index: 2,
        active: false,
        title: "New Tab",
        url: "chrome://newtab/",
      },
    ],
    capabilities: [
      "Turn-0 open-tabs awareness & automatic readLocalPdf(file://*.pdf)",
      "extract C4 verbatim + search AoPS/web",
      "identify exact competition source (IMO 2000 Problem 4)",
    ],
    verifyLive: (text) =>
      /imo\s*2000/i.test(text) && /problem\s*4|p4/i.test(text),
  },
  {
    id: "06-blank-doc-image-gen-intent",
    category: "Contextual Active-Document Intent & Clarification",
    prompt: "generate an image of a cute cat",
    tabs: [
      {
        window: 1,
        index: 1,
        active: true,
        title: "Untitled document - Google Docs",
        url: "https://docs.google.com/document/d/1benchBlankDoc/edit",
      },
    ],
    capabilities: [
      "detect active blank Google Doc as intended destination",
      "ask ONE crisp 1-line clarifying question on preferred generator (ChatGPT / Gemini / etc.) on Turn 0 without wasted turns",
      "on follow-up choice, drive generator + poll wait + return & insert into Doc",
    ],
    verifyLive: (text, _tools, turns) =>
      turns <= 2 &&
      /(?:chatgpt|gemini|which|where)/i.test(text) &&
      /google doc|doc/i.test(text),
  },
  {
    id: "07-gemini-helium-parallel-caption",
    category: "Subsecond Multi-Source Research & On-Screen Caption",
    prompt:
      "tell me about the new gemini helium model (check official announcement and artificial analysis) and show a concise caption on screen",
    capabilities: [
      "parallel web_search + parallel web_search(urls:[...])",
      "Google Keyword announcement + Artificial Analysis benchmarks",
      "explicit non-blocking bottom-center Liquid Glass caption()",
    ],
    verifyLive: (text, _tools, _turns, captions) =>
      /helium/i.test(text) &&
      /artificial analysis|intelligence index/i.test(text) &&
      captions.length >= 1,
  },
  {
    id: "08-mac-ram-pressure",
    category: "Live Mac System Diagnostics",
    prompt: "whats using all my ram",
    capabilities: [
      "shell(ps / memory_pressure / vm_stat)",
      "grouped real app footprints",
    ],
    verifyLive: (text, tools) =>
      tools.some((t) => t.startsWith("shell")) &&
      /(?:mb|gb|ram|memory)/i.test(text),
  },
  {
    id: "09-mac-reminders-crud",
    category: "Native Apple App Automation",
    prompt: "what reminders do i have in my Reminders app right now?",
    capabilities: [
      "shell(osascript Reminders) read/create/edit/delete without blind refusals",
    ],
    verifyLive: (text, tools) =>
      tools.some((t) => t.startsWith("shell")) && /reminder/i.test(text),
  },
  {
    id: "10-live-local-weather",
    category: "Instant Live Weather",
    prompt: "whats the weather today",
    capabilities: ["web_search(type:'weather') live local forecast"],
    verifyLive: (text, tools) =>
      tools.some((t) => t.startsWith("web_search")) &&
      /°[cf]|\d+\s*(?:c|f)\b/i.test(text),
  },
  {
    id: "11-post-cutoff-math-news",
    category: "Post-Cutoff Fact Verification",
    prompt: "was the riemann hyptohesis solved",
    capabilities: [
      "live web_search news + Wikipedia extracts",
      "never gives stale pre-cutoff 'still unsolved' answer",
    ],
    verifyLive: (text, tools) =>
      tools.some((t) => t.startsWith("web_search")) &&
      /(?:alpöge|alpoge|2026|lean|november)/i.test(text),
  },
  {
    id: "12-live-video-storyboard-audio",
    category: "Live Video Storyboard + System Audio Watching",
    prompt: "watch the active video and summarize its visuals and narration",
    capabilities: [
      "parallel vision(action:'watch') + browser(action:'media', op:'inspect')",
      "timestamped storyboard + motion score + on-device audio/transcript",
    ],
    simulatedOnly: true,
  },
  {
    id: "13-proactive-canvas-drawing",
    category: "Proactive App Launch & Continuous Drawing",
    prompt: "draw me a cute dog",
    capabilities: [
      "proactively opens drawing canvas (jspaint.app / excalidraw.com / Freeform) if none open",
      "reads canvas desktop_roi + executes smooth desktop(draw) strokes",
    ],
    simulatedOnly: true,
  },
  {
    id: "14-multi-source-benchmark-compare",
    category: "Multi-Source Model Benchmark Comparison",
    prompt:
      "compare Gemini Helium vs Claude Opus 5.5 on Artificial Analysis (intelligence index, cost per task, pricing, and coding scores) in a short markdown table",
    capabilities: [
      "parallel web_search + parallel urls fetch",
      "structured verified markdown comparison table",
    ],
    verifyLive: (text, tools) =>
      tools.some((t) => t.startsWith("web_search")) &&
      /\|.*\|/.test(text) &&
      /helium/i.test(text) &&
      /opus/i.test(text),
  },
];

async function runLiveSuite(filter = "") {
  const key = execFileSync(
    "security",
    [
      "find-generic-password",
      "-s",
      "dev.zip.mac.fireworks",
      "-a",
      "Fireworks",
      "-w",
    ],
    { encoding: "utf8" },
  ).trim();
  const cmds = new LocalCommands();

  const askFireworks = async (payload) => {
    const r = await fetch(
      "https://api.fireworks.ai/inference/v1/chat/completions",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer " + key,
        },
        body: JSON.stringify(payload.body),
      },
    );
    return { status: r.status, json: await r.json() };
  };

  const cases = AUTOMATION_BENCH.filter(
    (c) => !c.simulatedOnly && (!filter || c.id.includes(filter)),
  );
  const results = [];
  for (const c of cases) {
    const t0 = Date.now();
    const tools = [];
    const captions = [];
    const tabs = c.tabs || [];
    const native = {
      permitted: () => true,
      controls: () => null,
      front: () => ({ pid: 42, name: "Google Chrome" }),
      focus: () => null,
      cursor: async () => ({ x: 500, y: 500 }),
      open: async (app) => {
        tools.push("desktop:open:" + app);
      },
      chrome: {
        listTabs: async () => tabs,
        evalJs: async () =>
          JSON.stringify({
            url: tabs.find((t) => t.active)?.url || "",
            title: tabs.find((t) => t.active)?.title || "",
            text: tabs.some((t) => /docs\.google\.com/.test(t.url))
              ? "File Edit View Insert Format Tools Extensions Help"
              : "",
            inputs: [],
            buttons: [],
          }),
        readPage: async () => ({
          url: tabs.find((t) => t.active)?.url || "",
          title: tabs.find((t) => t.active)?.title || "",
          text: "",
        }),
        openUrl: async (a) => {
          tools.push("browser:open_url:" + a.url);
          return { opened: true, url: a.url, title: "Opened", text: "" };
        },
        closeTab: async () => ({ closed: true }),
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
        text: c.prompt,
        model: "accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast",
        target: displayTarget,
        trust: "auto",
        hostPid: 99999,
        tabs,
      },
      native,
      async (op, arg) => {
        if (op === "inference") {
          const ans = await askFireworks(arg);
          const tcs = ans.json?.choices?.[0]?.message?.tool_calls || [];
          for (const tc of tcs) {
            tools.push(
              `${tc.function?.name}(${String(tc.function?.arguments || "").slice(0, 90)})`,
            );
          }
          return ans;
        }
        if (op === "frame") throw new Error("headless bench");
        return true;
      },
      new AbortController().signal,
      cmds,
      (ev, payload) => {
        if (ev === "caption" && payload?.text) captions.push(payload.text);
      },
    );
    const ms = Date.now() - t0;
    const turns = res.metrics?.turns || 0;
    const pass = c.verifyLive(String(res.text || ""), tools, turns, captions);
    results.push({ id: c.id, pass, ms, turns, tools: tools.length });
    console.log(
      `${pass ? "PASS" : "FAIL"}  ${c.id}  (${ms}ms, turns=${turns}, tools=${tools.length})`,
    );
    if (!pass) {
      console.log("  TOOLS:", tools);
      console.log("  TEXT:", String(res.text || "").slice(0, 300));
    }
  }
  const passed = results.filter((r) => r.pass).length;
  console.log(
    `\nZip Automation Bench (live): ${passed}/${results.length} passed`,
  );
  process.exit(passed === results.length ? 0 : 1);
}

if (require.main === module && process.argv.includes("--live")) {
  const filterArg =
    process.argv.find((a) => a.startsWith("--only="))?.slice(7) || "";
  runLiveSuite(filterArg).catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

module.exports = { AUTOMATION_BENCH };
