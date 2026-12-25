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
const { runAutonomous, createSteering, resolveMacAppName } = require("./agent.cjs");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const execFileAsync = promisify(execFile);
const { buildSystemPrompt, agentTools } = require("./prompt.cjs");
const lock = require("./lock.cjs");
const local = new LocalCommands();
const annotations = new Set(["box", "line", "label"]);

// Zero-LLM macOS Instant Commands combining Nyx's instant.py + Freefall's instant.py.
// Safe, fixed-grammar reversible commands execute in ~5-30ms without calling any LLM.
// Destructive verbs (close, quit, delete, send, submit, clear, remove) are NEVER instant.
const INSTANT_BROWSER_NAMES = new Set([
  "google chrome",
  "google chrome canary",
  "chromium",
  "safari",
  "safari technology preview",
  "firefox",
  "arc",
  "brave browser",
  "brave",
  "microsoft edge",
  "opera",
  "vivaldi",
  "orion",
  "zen",
  "zen browser",
  "dia",
  "comet",
]);
function isKnownBrowserApp(appName) {
  if (!appName || typeof appName !== "string") return false;
  const low = appName.trim().toLowerCase();
  if (INSTANT_BROWSER_NAMES.has(low)) return true;
  return /^(?:google\s+chrome|chromium|safari|firefox|brave|microsoft\s+edge|opera|arc)\b/.test(
    low,
  );
}
const INSTANT_REPEAT_WINDOW_MS = 15000;
const INSTANT_NUM = { a: 1, one: 1, 1: 1, two: 2, three: 3, four: 4, five: 5 };
const INSTANT_FORBIDDEN =
  /\b(?:close|quit|exit|delete|remove|trash|send|submit|post|publish|pay|buy|purchase|clear|erase|format|kill|shutdown|restart|reboot)\b/i;

const INSTANT_VAGUE_TARGETS = new Set([
  "it",
  "this",
  "that",
  "one",
  "all",
  "file",
  "files",
  "folder",
  "tab",
  "new tab",
  "page",
  "link",
  "menu",
  "window",
  "app",
  "application",
  "browser",
  "document",
  "settings",
]);

const INSTANT_PLACES = {
  "top left": [10, 10],
  "upper left": [10, 10],
  "top right": [990, 10],
  "upper right": [990, 10],
  "bottom left": [10, 990],
  "lower left": [10, 990],
  "bottom right": [990, 990],
  "lower right": [990, 990],
  top: [500, 10],
  bottom: [500, 990],
  dock: [500, 995],
  left: [10, 500],
  right: [990, 500],
  middle: [500, 500],
  center: [500, 500],
  centre: [500, 500],
};

// Cached installed macOS .app lookup (ZeroDive-style zero-LLM app launch without touching disk every keystroke)
let _installedAppCache = null;
function findInstalledMacApp(rawName) {
  const clean = String(rawName || "")
    .trim()
    .replace(/\.app$/i, "");
  if (!clean || clean.length > 64 || /[/\\:\0]/.test(clean)) return null;
  const resolved = resolveMacAppName(clean);
  if (!resolved) return null;
  const now = Date.now();
  if (!_installedAppCache || now - _installedAppCache.at > 60000) {
    const names = new Map();
    const roots = [
      "/Applications",
      "/System/Applications",
      "/System/Applications/Utilities",
      path.join(os.homedir(), "Applications"),
    ];
    for (const root of roots) {
      let entries;
      try {
        entries = fs.readdirSync(root);
      } catch {
        continue;
      }
      for (const e of entries) {
        if (!e.endsWith(".app")) continue;
        const base = e.slice(0, -4);
        names.set(base.toLowerCase().replace(/[^a-z0-9]+/g, ""), base);
      }
    }
    _installedAppCache = { at: now, names };
  }
  const key = resolved.toLowerCase().replace(/[^a-z0-9]+/g, "");
  if (_installedAppCache.names.has(key)) return _installedAppCache.names.get(key);
  const rawKey = clean.toLowerCase().replace(/[^a-z0-9]+/g, "");
  if (_installedAppCache.names.has(rawKey)) return _installedAppCache.names.get(rawKey);
  return null;
}

function parseInstantUrl(raw) {
  const s = String(raw || "").trim();
  if (!s || /\s/.test(s)) return null;
  if (/^https?:\/\/[a-z0-9.-]+\.[a-z]{2,}(?:\/[^\s]*)?$/i.test(s)) return s;
  if (/^(?:www\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|org|net|io|ai|dev|edu|gov|co|app|gg|tv|me|xyz|au|uk|ca|de|jp)(?:\/[^\s]*)?$/i.test(s)) {
    return "https://" + s;
  }
  return null;
}

function parseInstantCommand(rawText, opts = {}) {
  if (typeof rawText !== "string") return null;
  let s = commandText(rawText)
    .trim()
    .replace(/^(?:(?:uh+|um+|okay|ok|please|can you|could you|would you|just)\s+)+/i, "")
    .replace(/\s+(?:please|for me|now|right now)[.!]*$/i, "")
    .replace(/[.!]+$/, "")
    .trim();
  if (!s || s.length > 96 || INSTANT_FORBIDDEN.test(s)) return null;
  if (/\b(?:and|then)\b|[;?]/.test(s)) return null;
  const low = s.toLowerCase();
  const winH = Math.max(400, Number(opts.windowHeight) || 900);
  const frontApp = opts.frontApp || "";
  const inBrowser = !frontApp || isKnownBrowserApp(frontApp);

  // Repeat last scroll within 15s (Freefall instant.py)
  const last = opts.lastScroll;
  const now = typeof opts.now === "number" ? opts.now : Date.now();
  if (last && now - last.at <= INSTANT_REPEAT_WINDOW_MS) {
    if (
      /^(?:again|once\s+more|one\s+more\s+time|keep\s+going|keep\s+scrolling|scroll\s+more|more)$/.test(
        low,
      )
    ) {
      return {
        description: `Scroll ${last.dy >= 0 ? "down" : "up"} again`,
        steps: [
          { action: "scroll", x: 500, y: 500, dx: last.dx || 0, dy: last.dy },
        ],
        scrollDelta: { dx: last.dx || 0, dy: last.dy },
      };
    }
    if (/^(?:a\s+)?(?:little|tiny|bit|wee)(?:\s+bit)?\s+more$/.test(low)) {
      const halfY = Math.round(last.dy * 0.5) || (last.dy >= 0 ? 120 : -120);
      const halfX = Math.round((last.dx || 0) * 0.5);
      return {
        description: `Scroll ${halfY >= 0 ? "down" : "up"} a little more`,
        steps: [{ action: "scroll", x: 500, y: 500, dx: halfX, dy: halfY }],
        scrollDelta: { dx: halfX, dy: halfY },
      };
    }
  }

  // Page-sized scrolling (Freefall instant.py)
  const pageM = low.match(
    /^(?:scroll|go|move)\s+(up|down)\s+(?:by\s+)?(?:(half)\s+(?:a\s+|of\s+a\s+)?|(a|one|two|three|four|five|\d{1,2})\s+(?:full\s+|whole\s+|entire\s+)?)(?:page|screen)s?$/,
  );
  if (pageM) {
    const dir = pageM[1] === "up" ? -1 : 1;
    const pages = pageM[2]
      ? 0.5
      : Math.min(
          10,
          Math.max(1, INSTANT_NUM[pageM[3]] || Number(pageM[3]) || 1),
        );
    const dy = Math.round(dir * pages * 0.85 * winH);
    return {
      description: `Scroll ${pageM[1]} ${pages === 0.5 ? "half a page" : `${pages} page${pages === 1 ? "" : "s"}`}`,
      steps: [{ action: "scroll", x: 500, y: 500, dx: 0, dy }],
      scrollDelta: { dx: 0, dy },
    };
  }
  const pageKey = low.match(/^page\s+(up|down)$/);
  if (pageKey) {
    const dy = Math.round((pageKey[1] === "up" ? -1 : 1) * 0.85 * winH);
    return {
      description: `Page ${pageKey[1]}`,
      steps: [{ action: "scroll", x: 500, y: 500, dx: 0, dy }],
      scrollDelta: { dx: 0, dy },
    };
  }
  if (/^(?:another|one\s+more|next)\s+(?:full\s+)?(?:page|screen)$/.test(low)) {
    const dy =
      last && now - last.at <= INSTANT_REPEAT_WINDOW_MS
        ? last.dy
        : Math.round(0.85 * winH);
    return {
      description: "Scroll another page",
      steps: [{ action: "scroll", x: 500, y: 500, dx: 0, dy }],
      scrollDelta: { dx: 0, dy },
    };
  }
  if (
    /^(?:scroll|go|jump)\s+(?:to\s+)?(?:the\s+)?(top|bottom)(?:\s+of\s+(?:the\s+)?page)?$/.test(
      low,
    )
  ) {
    const toTop = /\btop\b/.test(low);
    return {
      description: toTop ? "Scroll to top" : "Scroll to bottom",
      steps: [{ action: "press", text: toTop ? "cmd+up" : "cmd+down" }],
    };
  }

  // Browser-scoped shortcuts (never run outside a browser if front app is known non-browser)
  const browserShortcuts = [
    [/^(?:open\s+)?(?:a\s+)?new\s+tab$/, "cmd+t", "Open new tab", true],
    [
      /^(?:(?:go|switch)\s+to\s+)?(?:the\s+)?next\s+tab$/,
      "ctrl+tab",
      "Next tab",
      true,
    ],
    [
      /^(?:(?:go|switch)\s+to\s+)?(?:the\s+)?(?:previous|prev)\s+tab$/,
      "ctrl+shift+tab",
      "Previous tab",
      true,
    ],
    [
      /^reopen\s+(?:the\s+)?(?:last\s+)?closed\s+tab$/,
      "cmd+shift+t",
      "Reopen closed tab",
      true,
    ],
    [/^(?:go\s+)?back(?:\s+a\s+page)?$/, "cmd+[", "Go back", true],
    [/^go\s+forward$/, "cmd+]", "Go forward", true],
    [
      /^(?:reload|refresh)(?:\s+(?:the|this)\s+page)?$/,
      "cmd+r",
      "Reload page",
      true,
    ],
    [
      /^(?:focus|select)\s+(?:the\s+)?(?:address|url)\s+bar$/,
      "cmd+l",
      "Focus address bar",
      true,
    ],
    [
      /^(?:open\s+|show\s+)?(?:the\s+)?find(?:\s+bar)?$|^find\s+(?:on|in)\s+(?:this|the)\s+page$/,
      "cmd+f",
      "Open Find",
      true,
    ],
    [/^zoom\s+in$/, "cmd+=", "Zoom in", false],
    [/^zoom\s+out$/, "cmd+-", "Zoom out", false],
    [/^(?:reset\s+zoom|actual\s+size)$/, "cmd+0", "Reset zoom", false],
    [/^undo(?:\s+(?:that|it|this))?$/, "cmd+z", "Undo", false],
    [/^redo(?:\s+(?:that|it|this))?$/, "cmd+shift+z", "Redo", false],
    [/^select\s+all$/, "cmd+a", "Select all", false],
    [/^copy(?:\s+(?:that|this|selection))?$/, "cmd+c", "Copy", false],
    [/^paste(?:\s+(?:that|it|here))?$/, "cmd+v", "Paste", false],
  ];
  for (const [rx, chord, description, browserOnly] of browserShortcuts) {
    if (rx.test(low)) {
      if (browserOnly && !inBrowser) return null;
      return {
        description,
        steps: [{ action: "press", text: chord }],
      };
    }
  }

  // "find <query> on this page" (Nyx instant.py)
  const findPage = s.match(
    /^find\s+["']?(.{1,60}?)["']?\s+(?:on|in)\s+(?:this|the)\s+page$/i,
  );
  if (findPage && inBrowser) {
    const q = findPage[1].trim();
    if (q) {
      return {
        description: `Find "${q}" on page`,
        steps: [
          { action: "press", text: "cmd+f" },
          { action: "type", text: q },
          { action: "press", text: "return" },
        ],
      };
    }
  }

  // ZeroDive-style instant cursor placement ("move cursor to top right", "hover dock")
  const mouseM = low.match(
    /^(?:move|put|place|hover|point)\s+(?:the\s+|my\s+)?(?:mouse|cursor|pointer)\s+(?:to\s+|at\s+|onto\s+|on\s+|in\s+)?(?:the\s+)?(top\s+left|upper\s+left|top\s+right|upper\s+right|bottom\s+left|lower\s+left|bottom\s+right|lower\s+right|top|bottom|left|right|middle|center|centre|dock)(?:\s+(?:corner|edge|side|of\s+(?:the\s+)?screen))?$/,
  );
  if (mouseM) {
    const placeKey = mouseM[1].replace(/\s+/g, " ");
    const coords = INSTANT_PLACES[placeKey];
    if (coords) {
      return {
        description: `Move cursor to ${placeKey}`,
        steps: [{ action: "move", x: coords[0], y: coords[1] }],
      };
    }
  }

  // ZeroDive-style zero-LLM window management (minimize, maximize, snap left/right/center, focus/switch)
  const minM = s.match(
    /^minimi[sz]e(?:\s+(?:the\s+|this\s+|current\s+)?(?:window|app))?(?:\s+(.+?))?$/i,
  );
  if (minM) {
    const rawTarget = (minM[1] || "")
      .replace(/^(?:the|my|this|current)\s+/i, "")
      .replace(/\s+(?:app|application|window)$/i, "")
      .trim();
    if (!rawTarget || /^(?:this|current|window|it)$/i.test(rawTarget)) {
      return {
        description: "Minimize window",
        windowOp: { do: "minimize" },
        steps: [],
      };
    }
    if (!INSTANT_VAGUE_TARGETS.has(rawTarget.toLowerCase())) {
      const appName = opts.resolveApp ? opts.resolveApp(rawTarget) : findInstalledMacApp(rawTarget);
      if (appName) {
        return {
          description: `Minimize ${appName}`,
          windowOp: { do: "minimize", app: appName },
          steps: [],
        };
      }
    }
  }

  const maxM = s.match(
    /^(?:maximi[sz]e|full\s*screen)(?:\s+(?:the\s+|this\s+|current\s+)?(?:window|app))?(?:\s+(.+?))?$/i,
  );
  if (maxM) {
    const rawTarget = (maxM[1] || "")
      .replace(/^(?:the|my|this|current)\s+/i, "")
      .replace(/\s+(?:app|application|window)$/i, "")
      .trim();
    if (!rawTarget || /^(?:this|current|window|it)$/i.test(rawTarget)) {
      return {
        description: "Maximize window",
        windowOp: { do: "move", place: "full" },
        steps: [],
      };
    }
    if (!INSTANT_VAGUE_TARGETS.has(rawTarget.toLowerCase())) {
      const appName = opts.resolveApp ? opts.resolveApp(rawTarget) : findInstalledMacApp(rawTarget);
      if (appName) {
        return {
          description: `Maximize ${appName}`,
          windowOp: { do: "move", app: appName, place: "full" },
          steps: [],
        };
      }
    }
  }

  const snapM = s.match(
    /^(?:snap|tile|move)\s+(?:(?:this|the|current)\s+window\s+|(.+?)\s+)?(?:to\s+(?:the\s+)?)?(left|right|center|centre)(?:\s+half|\s+side)?$/i,
  );
  if (snapM) {
    const rawTarget = (snapM[1] || "")
      .replace(/^(?:the|my|this|current)\s+/i, "")
      .replace(/\s+(?:app|application|window)$/i, "")
      .trim();
    const place = snapM[2].toLowerCase() === "centre" ? "center" : snapM[2].toLowerCase();
    if (!rawTarget || /^(?:this|current|window|it)$/i.test(rawTarget)) {
      return {
        description: `Snap window ${place}`,
        windowOp: { do: "move", place },
        steps: [],
      };
    }
    if (!INSTANT_VAGUE_TARGETS.has(rawTarget.toLowerCase())) {
      const appName = opts.resolveApp ? opts.resolveApp(rawTarget) : findInstalledMacApp(rawTarget);
      if (appName) {
        return {
          description: `Snap ${appName} ${place}`,
          windowOp: { do: "move", app: appName, place },
          steps: [],
        };
      }
    }
  }

  const focusM = s.match(
    /^(?:focus|switch\s+to|bring\s+up|show)\s+(?:the\s+|my\s+)?(.+?)(?:\s+(?:app|application|window))?$/i,
  );
  if (focusM) {
    const rawTarget = focusM[1].trim();
    if (rawTarget && !INSTANT_VAGUE_TARGETS.has(rawTarget.toLowerCase())) {
      const appName = opts.resolveApp ? opts.resolveApp(rawTarget) : findInstalledMacApp(rawTarget);
      if (appName) {
        return {
          description: `Switch to ${appName}`,
          windowOp: { do: "focus", app: appName },
          steps: [],
        };
      }
    }
  }

  // ZeroDive-style instant open for any installed macOS app or direct URL (~20ms, 0 LLM tokens)
  const openM = s.match(
    /^(?:open|launch|start)\s+(?:up\s+)?(?:the\s+|my\s+)?(.+?)(?:\s+(?:app|application))?$/i,
  );
  if (openM) {
    const rawTarget = openM[1].trim();
    const url = parseInstantUrl(rawTarget);
    if (url) {
      return {
        description: `Open ${url}`,
        url,
        steps: [],
      };
    }
    if (rawTarget && !INSTANT_VAGUE_TARGETS.has(rawTarget.toLowerCase())) {
      const appName = opts.resolveApp ? opts.resolveApp(rawTarget) : findInstalledMacApp(rawTarget);
      if (appName) {
        return {
          description: `Open ${appName}`,
          macApp: appName,
          steps: [{ action: "open", text: appName }],
        };
      }
    }
  }

  return null;
}

let lastInstantScroll = null;
const actVerb =
  /^(?:do\s*:|act\s*:|open\b|launch\b|type\b|label\b|press\b|click\b|(?:double|right)[ -]click\b|move (?:the )?(?:cursor|pointer)\b|scroll\b|select\b|fill\b|go (?:to|on)\b|navigate\b|visit\b|browse\b|switch\b|search\b|tap\b|check\b|look at\b|inspect\b|read (?:my|the)\b|view\b|sort\b|change\b|set\b|turn (?:on|off)\b|rename\b|close\b|save\b|expand\b|collapse\b|play\b|beat\b|pause\b|filter\b|choose\b|copy\b|paste\b|drag\b|draw\b|sketch\b|paint\b|doodle\b|trace\b|sign\b|hold\b|glide\b|swipe\b|scrub\b|pan\b|orbit\b|lasso\b|circle\b|underline\b|submit\b|add\b|send\b|delete\b|remove\b|move\b|find\b|watch\b|solve\b|write (?:in|into|on|to|a (?:python|bash|shell|swift|js|script|program|file|latex))\b|edit\b|fix\b|compile\b|recompile\b|run\b|execute\b|build\b|test\b|make\b|create\b|recreate\b|start\b|complete\b)/i;
const computerCue =
  /\b(?:chrome|safari|tabs?|browser|discord|youtube|twitch|vimeo|livestream|live stream|video|podcast|audio|overleaf|human ?benchmark|gauntle|geoguessr|lichess|chess|wordle|aim trainer|reaction time|chimp test|number memory|verbal memory|sequence memory|typing test|mouse clicker|cps test|devtools|terminal|finder|notes|reminders?|calendar|weather|slack|gmail|github|website|webpage|https?:\/\/|[a-z0-9-]+\.(?:com|org|io|ai|net|edu|au|dev)\b|my screen|on screen|menu bar|token usage|other apps?|my computer|my mac|my ram|using.*ram|memory usage|cpu usage|disk space|battery|running processes|python script|shell|bash|command line|recompile|cocalc|geogebra|whiteboard|excalidraw|tldraw|figma|freeform|photopea|sketchpad|jspaint|draw(?:ing)?\s*(?:pad|board|app|canvas)|canvas|slider|scrubber|drop (?:the )?file|complete (?:the|this) task|help me (?:with |complete |finish |do )?(?:this|the task))\b/i;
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
const GAME_RX = /\b(?:games?|high ?score|reaction (?:time )?test|aim trainer|flappy|crossy ?road|wordle|2048|chimp test|human ?benchmark|rhythm|typing test|number memory|verbal memory|sequence memory|minesweeper|solitaire|lichess|geoguessr)\b/i;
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
  const instant = parseInstantCommand(text, { lastScroll: lastInstantScroll });
  if (instant) {
    return {
      kind: "local",
      description: instant.description,
      action: instant.windowOp
        ? "window"
        : instant.url
          ? "url"
          : instant.steps[0]?.action || "instant",
    };
  }
  const q = withoutCommandPrefix(text.trim()).replace(/^zip[, ]+/i, "");
  return actVerb.test(q) || computerCue.test(q)
    ? { kind: "agent", description: "Autonomous computer use" }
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
                this.wholeScreen
                  ? "The whole display is in scope. Never act in Zip itself."
                  : "Stay inside the selected window.",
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
      const smart = (this.maxSteps ?? 1) > 1;
      body.tools[0].function.description = smart
        ? "Take up to three low-risk desktop actions in scope. Coordinates use a top-left 0 to 1000 grid. Pause before consequential actions and inspect the next picture before continuing."
        : "Take exactly one desktop action on this window. Coordinates use a top-left 0 to 1000 grid. Inspect the next picture before continuing.";
      const schema = structuredClone(
        body.tools[0].function.parameters.properties.steps,
      );
      schema.maxItems = this.maxSteps ?? 1;
      const blocked = ["copy_region", "record"];
      if (!this.allowOpen) blocked.push("open");
      schema.items.properties.action.enum =
        schema.items.properties.action.enum.filter((a) => !blocked.includes(a));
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
function describeStep(s, item) {
  const a = s.action;
  if (a === "click")
    return item?.name ? `Clicking "${item.name}"…` : "Clicking…";
  if (a === "double_click") return "Double-clicking…";
  if (a === "right_click") return "Right-clicking…";
  if (a === "multi_click")
    return `Rapid-clicking (${s.count || s.repeat || (Array.isArray(s.points) ? s.points.length : 1)}x)…`;
  if (a === "type") return "Typing…";
  if (a === "press") return "Pressing " + keyNames(s.text) + "…";
  if (a === "scroll") return s.dy >= 0 ? "Scrolling down…" : "Scrolling up…";
  if (a === "smooth_scroll")
    return Array.isArray(s.modifiers) && s.modifiers.length
      ? "Zooming smoothly…"
      : "Scrolling smoothly…";
  if (a === "open") return "Opening " + s.text + "…";
  if (a === "move") return "Moving pointer…";
  if (a === "move_path") return "Gliding pointer…";
  if (a === "drag")
    return s.mode === "dnd" || s.dnd === true
      ? "Dragging & dropping…"
      : "Dragging…";
  if (a === "file_drop")
    return `Dropping ${Array.isArray(s.file_paths) ? s.file_paths.length : 1} file(s)…`;
  if (a === "draw")
    return `Drawing ${Array.isArray(s.strokes) ? s.strokes.length : 1} stroke${Array.isArray(s.strokes) && s.strokes.length === 1 ? "" : "s"}…`;
  if (a === "mouse_hold") return "Holding pointer…";
  if (a === "mouse_down") return "Pressing pointer…";
  if (a === "mouse_up") return "Releasing pointer…";
  if (a === "key_hold") return "Holding " + (s.text || "key") + "…";
  if (a === "key_repeat") return "Repeating " + (s.text || "key") + "…";
  return "Working…";
}
async function runJob(
  job,
  native,
  call,
  signal,
  commands = local,
  emit = () => {},
) {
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
  const windowLock = lock.createLock(target);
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
    const app = native.front?.();
    if (target?.display === true) {
      if (app?.pid === (job.hostPid ?? process.ppid)) throw changed();
      const f = typeof native.focus === "function" ? native.focus() : null;
      return {
        window: String(app?.pid ?? f?.window ?? "display"),
        frame: bounds,
        field: f?.field ?? null,
      };
    }
    if (app?.pid !== target.pid) throw changed();
    const f = native.focus();
    const exactFrame =
      f?.window &&
      f.frame &&
      ["x", "y", "width", "height"].every(
        (k) => Math.abs(f.frame[k] - bounds[k]) <= 1,
      );
    const fullscreenSplitFrame =
      !exactFrame &&
      f?.window &&
      f.frame &&
      Math.abs(f.frame.x - bounds.x) <= 1 &&
      Math.abs(f.frame.width - bounds.width) <= 1 &&
      Math.abs(f.frame.y + f.frame.height - (bounds.y + bounds.height)) <= 1 &&
      bounds.y >= f.frame.y &&
      bounds.y - f.frame.y <= 180;
    if (!exactFrame && !fullscreenSplitFrame) throw changed();
    return f;
  }
  function confirmTarget() {
    if (!target) throw Error("Select a window with + first.");
    if (!native.permitted()) throw Error("Accessibility access is required.");
    return focus();
  }
  // The chosen window is the only one Zip may touch. If it is no longer the
  // focused window, or it moved, nothing else is sent: stop and say so.
  function verifyLock() {
    if (!windowLock.locked) return true;
    if (typeof native.focus !== "function") return true;
    let now = null;
    try {
      now = native.focus();
      // A busy app can transiently hit the 40ms AX timeout; retry once before
      // declaring the locked window lost.
      if (now == null && windowLock.anchor?.window != null) {
        now = native.focus();
      }
    } catch {}
    const pid = native.front?.()?.pid;
    // Zip's own panel is often in front just before the first action raises
    // the chosen app. That is "not raised yet", not "window lost".
    if (!windowLock.anchor && pid === (job.hostPid ?? process.ppid))
      return true;
    if (lock.adopt(windowLock, now, pid)) return true;
    const lost = Error(
      "Paused · Zip is locked to the window you chose, and that window is no longer in front. Nothing was sent. Bring it back and ask again.",
    );
    lost.lockLost = true;
    throw lost;
  }
  // After an explicit, lawful window change (opening an app, switching tabs
  // outside a game, or moving/raising a window), re-anchor to the new front window.
  function reanchorLock() {
    if (!windowLock.locked) return;
    let now = null;
    try {
      now = typeof native.focus === "function" ? native.focus() : null;
    } catch {}
    const pid = native.front?.()?.pid;
    if (pid === (job.hostPid ?? process.ppid)) return;
    windowLock.anchor = null;
    if (now && typeof now === "object" && now.window != null) {
      windowLock.anchor = {
        window: now.window,
        frame: now.frame ? { ...now.frame } : null,
        pid: pid == null ? null : Number(pid),
      };
    } else if (pid != null) {
      windowLock.anchor = {
        window: null,
        frame: null,
        pid: Number(pid),
      };
    }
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
    // Nothing that leaves the chosen window, or closes something, goes out.
    const refusal = lock.review(batch, {
      game: GAME_RX.test(String(job.text || "")),
      // Desktop keys go to whatever is in front (typically the browser), so
      // the playing-mode tab rules apply there too.
      browser: true,
    });
    if (refusal) throw Error(refusal);
    const smart = job.trust === "smart";
    // Validate the whole batch before input. Strict mode keeps Zip's original
    // one-action rule; smart mode may chain at most three low-risk steps.
    if (!smart && batch.length !== 1)
      throw Error("Ask for one action at a time.");
    if (smart && batch.length < 1) throw Error("Ask for one action at a time.");
    if (smart && batch.length > 3) throw Error("Too many steps in one batch.");
    const done = [];
    for (const raw of batch) {
      const s = { ...raw },
        a = s.action;
      if (a === "open") {
        if (!manual && !target?.display) throw Error("Select a window first.");
        await review(s);
        verifyLock();
        emit("progress", {
          text: "Opening " + s.text + "…",
          step: applied + 1,
        });
        await runner.act([s], { signal });
        reanchorLock();
        applied++;
        done.push(a);
        continue;
      }
      if (annotations.has(a) || a === "wait") {
        await runner.act([s], { signal });
        for (const mark of marks.splice(0)) await host("mark", { mark });
        done.push(a);
        continue;
      }
      if (!target) throw Error("Select a window with + first.");
      if ((a.includes("click") || a === "scroll") && s.x == null) {
        if (a !== "scroll") throw Error("Name a visible target for the click.");
        s.x = 500;
        s.y = 500;
      }
      const signature = JSON.stringify([a, s.x, s.y, s.text, s.dy]);
      if (
        !manual &&
        batch.length === 1 &&
        signature === lastAction &&
        frame === previousFrame
      )
        throw Error("Paused · No visible change. Check the window.");
      const item = s.x != null ? hit(controls, s.x, s.y) : null;
      const app = { id: target?.bundle || "", name: target?.name || "" };
      const kind = cost(s, { item, app, platform: "darwin" });
      const autoNativeLocal =
        manual && job.trust === "auto" && job.nativePointer === true;
      const willReview = autoNativeLocal
        ? kind !== null
        : !smart || kind !== null;
      emit("progress", { text: describeStep(s, item), step: applied + 1 });
      if (autoNativeLocal && !willReview) {
        if (!native.permitted())
          throw Error("Accessibility access is required.");
        await host("activate", { step: s, fast: true });
        verifyLock();
        await host("pointer", {
          ...s,
          label: item?.name || describeStep(s, item),
          fast: true,
        });
        applied++;
        done.push(a);
        previousFrame = frame;
        lastAction = signature;
        await pause(batch.length > 1 ? 70 : 100, undefined, { signal });
        continue;
      }
      // Snapshot and focus refer to the selected window or, for an explicit
      // whole-display target, to that display. The Swift host checks whether
      // its HUD overlaps this target point before input.
      await host("activate", { step: s });
      const initial = confirmTarget();
      verifyLock();
      // Show the current keyboard or scroll destination in the review, even
      // if the attachment was added several minutes ago. Point clicks remain
      // bound to the image where the person selected the label.
      if (manual && !a.includes("click") && willReview) await host("frame");
      const screen = {
        bounds: () => bounds,
        cursor: native.cursor,
        focus: () => JSON.stringify(focus()),
        crop: (r) => host("patch", { region: r }),
      };
      const binding = await bindTarget([s], screen, {
        signal,
        review: willReview,
      });
      if (willReview) {
        await review(s, item);
        await host("activate", { step: s });
        verifyLock();
      } else if (s.x != null && (a.includes("click") || a === "scroll")) {
        emit("pulse", {
          x: s.x,
          y: s.y,
          label: item?.name || describeStep(s, item),
        });
        await pause(120, undefined, { signal });
      }
      const originalClicks = driver.clicks(),
        originalStrokes = driver.strokes();
      const fresh = () => {
        const f = confirmTarget();
        verifyLock();
        if (
          initial.window !== f.window ||
          driver.clicks() !== originalClicks ||
          driver.strokes() !== originalStrokes ||
          driver.pressing()
        )
          throw changed();
        if (
          !target?.display &&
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
      await runner.act(binding.steps, {
        signal,
        verify,
        bounds: binding.bounds,
      });
      applied++;
      done.push(a);
      previousFrame = frame;
      lastAction = signature;
      await pause(batch.length > 1 ? 95 : 160, undefined, { signal });
    }
    if (batch.length === 1) {
      const only = batch[0],
        a = only.action;
      if (a === "open") return "Opened " + only.text + ".";
      if (annotations.has(a) || a === "wait")
        return a === "wait" ? "Waited." : "Highlighted on your Mac.";
      return "Performed " + a + ". Inspect the updated window.";
    }
    return "Performed " + done.join(", ") + ". Inspect the updated window.";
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
    if (step.action === "scroll") {
      lastInstantScroll = {
        at: Date.now(),
        dx: Number(step.dx) || 0,
        dy: Number(step.dy) || 0,
      };
    }
    return { text, local: true, applied };
  }
  const frontName = target?.name || native.front?.()?.name || "";
  const instant = parseInstantCommand(job.text, {
    lastScroll: lastInstantScroll,
    windowHeight: bounds?.height || 900,
    frontApp: frontName,
    ...(typeof native.resolveApp === "function"
      ? { resolveApp: native.resolveApp }
      : {}),
  });
  if (instant) {
    if (instant.windowOp) {
      emit("progress", { text: instant.description + "…", step: 1 });
      const res = await host("windows", instant.windowOp);
      if (res?.ok === false) throw Error(res.error || "Window action failed.");
      reanchorLock();
      applied++;
      return { text: instant.description + ".", local: true, applied };
    }
    if (instant.url) {
      emit("progress", { text: instant.description + "…", step: 1 });
      if (typeof native.openUrl === "function") {
        await native.openUrl(instant.url);
      } else if (process.platform === "darwin") {
        await execFileAsync("/usr/bin/open", [instant.url], {
          timeout: 8000,
          signal,
        });
      } else {
        throw Error("Could not open URL.");
      }
      reanchorLock();
      applied++;
      return { text: instant.description + ".", local: true, applied };
    }
    if (instant.macApp && job.trust === "auto") {
      emit("progress", { text: instant.description + "…", step: 1 });
      if (typeof native.open === "function") {
        await native.open(instant.macApp);
      } else if (process.platform === "darwin") {
        await execFileAsync("/usr/bin/open", ["-a", instant.macApp], {
          timeout: 8000,
          signal,
        });
      }
      reanchorLock();
      applied++;
      return { text: instant.description + ".", local: true, applied };
    }
    const text = await act(instant.steps, true);
    if (instant.scrollDelta) {
      lastInstantScroll = {
        at: Date.now(),
        dx: instant.scrollDelta.dx,
        dy: instant.scrollDelta.dy,
      };
    }
    return { text: instant.description + ".", local: true, applied };
  }
  if (job.trust === "auto") {
    if (!job.model) throw Error("Connect Fireworks for this task.");
    return runAutonomous(job, native, call, signal, emit, {
      runner,
      allowed,
      describeStep,
      annotations,
      confirmTarget,
      review,
      target,
      verifyLock,
      reanchorLock,
      windowLock,
    });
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
    const frontPid = native.front()?.pid;
    if (
      native.permitted() &&
      frontPid !== (job.hostPid ?? process.ppid) &&
      (target?.display === true || frontPid === target.pid)
    ) {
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
        "Your name is Zip. " +
        (target?.display === true
          ? "The whole display is in scope, except Zip itself. "
          : "Only the chosen window is in scope. ") +
        (job.trust === "smart"
          ? "You may group up to 3 low-risk steps, such as clicking a field and typing, in one turn. Pause before consequential actions. "
          : "Use exactly one tool step per image and inspect the next image. ") +
        "Do not record or copy regions. Stop when done.",
      maxSteps: job.trust === "smart" ? 3 : 1,
      allowOpen: job.trust === "smart" && target?.display === true,
      wholeScreen: target?.display === true,
      arm: check,
      status: (text) => {
        if (typeof text === "string" && text.trim())
          emit("progress", { text: text.trim().slice(0, 120), step: applied });
      },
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
    if (m.op === "stream_step") {
      const item = pending.get(m.seq);
      if (item?.id !== m.id || !item) return;
      if (typeof item.onStreamStep === "function") {
        try {
          item.onStreamStep({
            tool: m.tool,
            index: m.index,
            step: m.step,
          });
        } catch {}
      }
      return;
    }
    if (m.op === "cancel") {
      cancel();
      return;
    }
    // What the person says while a task runs.
    if (m.op === "steer" || m.op === "hold") {
      if (current?.id !== m.id) return;
      if (m.op === "steer") current.steering.push(m.text);
      else current.steering.hold(m.on === true);
      return;
    }
    if (m.op === "reset") {
      cancel();
      local.reset();
      return;
    }
    if (typeof m.id !== "string") return;
    const id = m.id;
    if (m.op === "prefix") {
      send({
        id,
        op: "result",
        system: buildSystemPrompt(true),
        tools: agentTools(),
      });
      return;
    }
    if (typeof m.text !== "string") return;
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
    c.id = id;
    c.steering = createSteering();
    m.steering = c.steering;
    current = c;
    function host(op, payload, opts) {
      const seq = ++serial;
      const reply = new Promise((resolve, reject) => {
        if (current !== c) return reject(Error("Cancelled"));
        pending.set(seq, {
          id,
          resolve,
          reject,
          onStreamStep:
            typeof opts?.onStreamStep === "function" ? opts.onStreamStep : null,
        });
        send({ id, op, seq, ...payload });
      });
      // Nobody needs the answer any more, so the Mac app can stop working on it.
      reply.drop = () => {
        if (pending.delete(seq)) send({ id, op: "drop", seq });
      };
      return reply;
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
    runJob(
      m,
      input,
      request,
      c.signal,
      demo ? new LocalCommands() : local,
      (op, payload) => {
        if (current === c) send({ id, op, ...payload });
      },
    )
      .then((result) => {
        if (current === c) send({ id, op: "result", ...result });
      })
      .catch((e) => {
        if (current !== c) return;
        const safe =
          /^(Paused ·|Cancelled$|Select a window|Name a visible|Accessibility access|Connect Fireworks|Fireworks returned|Check your Fireworks|Fireworks needs|Fireworks rate|Ask for one action|Too many steps|Unsupported|Invalid (shortcut|scroll|position)|Could not open)/;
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
module.exports = {
  inspect,
  runJob,
  makeNative,
  sampleDriver,
  parseInstantCommand,
  isKnownBrowserApp,
};
