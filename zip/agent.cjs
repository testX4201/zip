// Autonomous Devin-for-Desktop agent loop for Zip.
// Uses native macOS Chrome control, local shell/code execution, persistent + rolling
// visual memory, instant clipboard paste, sub-500ms ROI reflex, and adaptive thinking.
// Never holds API credentials: all inference passes through the native Swift host.
const dns = require("node:dns");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { execFile, spawn } = require("node:child_process");
const { promisify } = require("node:util");
const { setTimeout: pause } = require("node:timers/promises");

try {
  dns.setDefaultResultOrder("ipv4first");
} catch {}
const { cost, needsHand } = require("../app/controls/cost");
const { question, visible, keyNames } = require("../app/controls/question");
const { controlMap } = require("../app/controls/map");
const {
  CONTINUOUS_ACTIONS,
  createMotionSession,
  compileStroke,
  parseHoldKeys,
  normalizePoint,
  resolveDrawBounds,
} = require("./motion.cjs");
const { buildSystemPrompt, agentTools } = require("./prompt.cjs");
const lock = require("./lock.cjs");
const {
  runWebSearch,
  readLocalPdf,
  parseDdgLiteHtml,
  pickResult,
  readablePage,
} = require("./search.cjs");
const {
  buildScreenReceipt,
  evaluateFinishGate,
  createLoopBreaker,
  createGivenPointsTracker,
  shouldSkipTurn0NativeScreenshot,
  redactSecrets,
} = require("./loop_intel.cjs");

const execFileAsync = promisify(execFile);

const SITE_CACHE_PATH = path.join(os.homedir(), ".zip", "site-cache.json");

function loadSiteCache() {
  if (process.env.ZIP_NO_SITE_CACHE === "1") return {};
  try {
    const raw = fs.readFileSync(SITE_CACHE_PATH, "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function recordSiteHint(urlStr, patch) {
  if (process.env.ZIP_NO_SITE_CACHE === "1" || !urlStr || !patch) return;
  try {
    const host = new URL(urlStr).hostname.replace(/^www\./, "").toLowerCase();
    if (!host || host === "localhost" || host === "127.0.0.1") return;
    const cache = loadSiteCache();
    const cur =
      cache[host] && typeof cache[host] === "object" ? cache[host] : {};
    const next = { ...cur, ...patch, updatedAt: Date.now() };
    cache[host] = next;
    const keys = Object.keys(cache);
    if (keys.length > 100) {
      keys
        .sort((a, b) => (cache[a]?.updatedAt || 0) - (cache[b]?.updatedAt || 0))
        .slice(0, keys.length - 100)
        .forEach((k) => delete cache[k]);
    }
    fs.mkdirSync(path.dirname(SITE_CACHE_PATH), { recursive: true });
    fs.writeFileSync(SITE_CACHE_PATH, JSON.stringify(cache, null, 2));
  } catch {}
}

function matchingSiteHints(prompt, tabsSummary) {
  const cache = loadSiteCache();
  const hay = (
    String(prompt || "") +
    " " +
    String(tabsSummary || "")
  ).toLowerCase();
  const lines = [];
  for (const [host, info] of Object.entries(cache)) {
    const stem = host.split(".")[0];
    if (hay.includes(host) || (stem.length >= 4 && hay.includes(stem))) {
      const parts = [];
      if (info.searchSel) parts.push(`search=${info.searchSel}`);
      if (info.searchUrl) parts.push(`searchUrl=${info.searchUrl}`);
      if (info.keySel) parts.push(`keySel=${info.keySel}`);
      if (parts.length) lines.push(`- ${host}: ${parts.join(", ")}`);
    }
    if (lines.length >= 4) break;
  }
  return lines.join("\n");
}

function needsInitialScreen(prompt) {
  const p = String(prompt || "").trim();
  if (!p) return false;
  // Explicit visual/screen/desktop/game/drawing/menu-bar/cursor/tab-layout/deictic prompts need an initial screenshot.
  if (
    /\b(?:screen|screenshot|window|on my screen|menu bar|top bar|tab ?bar|toolbar|sidebar|dock|token usage|usage today|my cost|right here|visible|look at|what(?:'s| is) on|point to|highlight (?:the|this|that|it|on screen|with)|click|right[- ]?click|double[- ]?click|hover|tap |cursor|mouse|drag|reorder|rearrange|move (?:the |my |this |that )?(?:[a-z0-9_-]+ )?(?:tab|window|icon|file|slider|cursor|mouse)|scroll|draw|sketch|paint|doodle|trace|sign|whiteboard|excalidraw|tldraw|figma|freeform|photopea|jspaint|sketchpad|slider|scrubber|glide|swipe|lasso|hold (?:down|the|mouse|key|left|right|up|down|space)|aim trainer|reaction time|human ?benchmark|gauntle|geoguessr|street ?view|diagram|pdf|plot|graph|chart|canvas|image|photo|picture|overleaf|desmos|complete (?:the|this) task|finish (?:the|this)|help me (?:with |complete |finish |do )?(?:this|that|the task))\b/i.test(
      p,
    )
  ) {
    return true;
  }
  // Pure clock, system diagnostics, Reminders/Calendar/Weather, live factual/web-search, URL, or shell prompts skip Turn-0 capture (and can still call vision() on demand!).
  if (
    /https?:\/\/|\b(?:github|arxiv|hacker ?news|ycombinator|wikipedia|reddit|youtube|discord|fred\.stlouisfed|yahoo finance|google|gmail|tab|chrome|safari|browser|open |search |python|bash|shell|terminal|devtools|calculate|compute|file |folder |what(?:'s| is) (?:the |today'?s )?(?:date|time|day|weather)|weather\b|forecast\b|reminders?\b|calendar\b|my ram|using.*ram|memory usage|cpu usage|disk space|battery|running processes|was (?:the )?.*solved|latest news|who won|current price)\b/i.test(
      p,
    )
  ) {
    return false;
  }
  return true;
}

// A question about something, as opposed to a request to open or do something.
function isLookup(prompt) {
  const p = String(prompt || "").trim();
  return (
    (/^(?:what|who|whom|whose|when|where|which|why|how|is|are|was|were|does|do|did|has|have|can you (?:tell|find out|check)|tell me|find out|look up|check (?:if|whether|what|when|how)|summari[sz]e)\b/i.test(
      p,
    ) ||
      /\?\s*$/.test(p)) &&
    !/\b(?:open|go to|show me|pull up|bring up|take me|navigate|play|leave (?:it|the)|new tab|create|make|write|draft|draw)\b/i.test(
      p,
    )
  );
}

// Words that need a look at the screen even when the page text is available.
function needsEyes(prompt) {
  return /\b(?:(?:my|the|this|on) screen|screenshot|what do you see|look(?:s)? (?:at|like)|menu bar|top bar|tab ?bar|dock|cursor|mouse|drag|reorder|rearrange|draw|sketch|paint|doodle|trace|whiteboard|canvas|diagram|figure|plot|graph|chart|map|image|photo|picture|icon|logo|colou?r|slider|captcha|robot|chess|puzzle|aim trainer|reaction time|human ?benchmark|geoguessr|street ?view|design|layout|window|popup|dialog|this (?:problem|question|task)|the task)\b/i.test(
    String(prompt || ""),
  );
}

const DESTRUCTIVE_SHELL =
  /\b(?:rm\s+-[a-zA-Z]*r[a-zA-Z]*f|rm\s+-[a-zA-Z]*f[a-zA-Z]*r|mkfs|fdisk|diskutil\s+erase|dd\s+if=|shutdown|reboot|halt|sudo\b|security\s+delete|git\s+push\s+.*--force|git\s+reset\s+--hard|chmod\s+-R\s+777\s+\/|>\s*\/dev\/disk)\b|curl[^|\n]*\|\s*(?:ba)?sh|wget[^|\n]*\|\s*(?:ba)?sh/i;

const HIGH_RISK_COSTS = new Set(["pay", "delete", "send"]);

const MAC_SYSTEM_POPUP_APPS = new Set([
  "CoreServicesUIAgent",
  "UserNotificationCenter",
  "SecurityAgent",
  "UniversalAccessAuthWarn",
  "SystemUIServer",
  "NotificationCenter",
  "AuthDialog",
  "LocalAuthenticationUIAgent",
]);
const MAC_SYSTEM_POPUP_BUNDLES = new Set([
  "com.apple.coreservices.uiagent",
  "com.apple.UserNotificationCenter",
  "com.apple.SecurityAgent",
  "com.apple.universalaccessAuthWarn",
  "com.apple.notificationcenterui",
  "com.apple.LocalAuthentication.UIAgent",
]);

function isMacSystemPopup(front) {
  if (!front || typeof front !== "object") return false;
  const name = String(front.name || "").trim();
  const bundle = String(front.bundle || "").trim();
  return (
    MAC_SYSTEM_POPUP_APPS.has(name) || MAC_SYSTEM_POPUP_BUNDLES.has(bundle)
  );
}

function formatTimecode(sec) {
  const n = Math.max(0, Math.floor(Number(sec) || 0));
  const h = Math.floor(n / 3600);
  const m = Math.floor((n % 3600) / 60);
  const s = n % 60;
  const pad = (v) => String(v).padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

function decodeHtmlEntities(str) {
  return String(str || "")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) =>
      String.fromCodePoint(parseInt(hex, 16)),
    )
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, " ");
}

function parseVttTimestamp(raw) {
  const parts = String(raw || "")
    .trim()
    .replace(",", ".")
    .split(":")
    .map(Number);
  if (parts.some((x) => !Number.isFinite(x))) return null;
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return null;
}

function parseCaptionPayload(raw) {
  const text = String(raw || "").trim();
  if (!text) return [];
  const cues = [];
  const pushCue = (startSec, line) => {
    const clean = decodeHtmlEntities(
      String(line || "")
        .replace(/<[^>]+>/g, " ")
        .replace(/\s+/g, " ")
        .trim(),
    );
    if (!clean) return;
    const prev = cues[cues.length - 1];
    if (prev && prev.text === clean) return;
    cues.push({
      start_s: Math.max(0, Math.round((Number(startSec) || 0) * 10) / 10),
      text: clean,
    });
  };

  if (text.startsWith("{")) {
    try {
      const obj = JSON.parse(text);
      if (Array.isArray(obj?.events)) {
        for (const ev of obj.events) {
          if (!Array.isArray(ev?.segs)) continue;
          const line = ev.segs.map((s) => s?.utf8 || "").join("");
          pushCue((Number(ev.tStartMs) || 0) / 1000, line);
        }
        if (cues.length) return cues;
      }
    } catch {}
  }

  if (/-->/.test(text)) {
    const blocks = text.replace(/\r\n/g, "\n").split(/\n{2,}/);
    for (const block of blocks) {
      const lines = block
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean);
      const timeIdx = lines.findIndex((l) => l.includes("-->"));
      if (timeIdx < 0) continue;
      const startPart = lines[timeIdx].split("-->")[0].trim().split(/\s+/)[0];
      const startSec = parseVttTimestamp(startPart);
      if (startSec == null) continue;
      const body = lines.slice(timeIdx + 1).join(" ");
      pushCue(startSec, body);
    }
    if (cues.length) return cues;
  }

  if (text.startsWith("<")) {
    const xmlRe = /<(?:text|p)\b([^>]*)>([\s\S]*?)<\/(?:text|p)>/gi;
    let m;
    while ((m = xmlRe.exec(text)) !== null) {
      const attrs = m[1] || "";
      const body = m[2] || "";
      const startMatch = attrs.match(/\bstart="([^"]+)"/i);
      const tMatch = attrs.match(/\bt="([^"]+)"/i);
      const startSec = startMatch
        ? Number(startMatch[1])
        : tMatch
          ? Number(tMatch[1]) / 1000
          : 0;
      pushCue(startSec, body);
    }
  }
  return cues;
}

function formatTranscriptCues(cues, currentTime = null, maxChars = 5500) {
  if (!Array.isArray(cues) || !cues.length) {
    return { total_cues: 0, around_now: "", transcript: "" };
  }
  const lim = Math.min(12000, Math.max(800, Number(maxChars) || 5500));
  const fmt = (c) => `[${formatTimecode(c.start_s)}] ${c.text}`;
  let aroundNow = "";
  if (Number.isFinite(currentTime)) {
    const lo = Math.max(0, currentTime - 20);
    const hi = currentTime + 40;
    const nearby = cues.filter((c) => c.start_s >= lo && c.start_s <= hi);
    if (nearby.length) {
      aroundNow = nearby.map(fmt).join("\n").slice(0, 2000);
    }
  }
  const lines = cues.map(fmt);
  const full = lines.join("\n");
  if (full.length <= lim) {
    return { total_cues: cues.length, around_now: aroundNow, transcript: full };
  }
  const headBudget = Math.floor(lim * 0.45);
  const tailBudget = Math.floor(lim * 0.25);
  const head = full.slice(0, headBudget);
  const tail = full.slice(-tailBudget);
  const mid = aroundNow
    ? `\n... [around ${formatTimecode(currentTime)}] ...\n${aroundNow}\n...`
    : "\n...";
  return {
    total_cues: cues.length,
    around_now: aroundNow,
    transcript: `${head}${mid}\n${tail}`.slice(0, lim + 240),
  };
}

const HARD_THINK_RE =
  /\b(?:prove|proof|theorem|lemma|olympiad|latex|overleaf|asymptote|calculus|integral|complex numbers|algorithm|debug|refactor|architect|optimize|solve|math|equation|compute|puzzle|logic|chess|lichess|sudoku|wordle|memory|hard|difficult|carefully|think)\b/i;

const MEDIUM_THINK_RE =
  /\b(?:write|edit|create|build|make|fix|code|script|python|compile|recreate|demo|compare|analyze|explain|fill|form|draft|email|reply|draw|sketch|paint|doodle|trace|diagram|illustrat|typing|clicker|cps|automate|devtools|inspect|terminal)\b/i;

function pickThinking(mode, prompt, turn, hadError) {
  if (
    mode === "none" ||
    mode === "low" ||
    mode === "medium" ||
    mode === "high"
  ) {
    return {
      reasoning_effort: mode,
      max_tokens:
        mode === "high"
          ? 8192
          : mode === "medium"
            ? 4096
            : mode === "low"
              ? 2048
              : 1600,
    };
  }
  // Adaptive "auto": strip URLs so URL slugs like "euler" don't inflate thinking on simple nav.
  // Use "medium" on hard turns (fast + avoids 8k reasoning truncation), escalating to "high" on error recovery or explicit "high" mode.
  const cleanPrompt = String(prompt || "").replace(/https?:\/\/\S+/g, "");
  if (hadError) return { reasoning_effort: "high", max_tokens: 8192 };
  if (HARD_THINK_RE.test(cleanPrompt)) {
    return { reasoning_effort: "medium", max_tokens: 6144 };
  }
  if (MEDIUM_THINK_RE.test(cleanPrompt) && turn < 3) {
    return { reasoning_effort: "medium", max_tokens: 4096 };
  }
  return { reasoning_effort: "none", max_tokens: 1600 };
}

const CHROMIUM_BROWSERS = [
  "Google Chrome",
  "Arc",
  "Brave Browser",
  "Microsoft Edge",
  "Vivaldi",
  "Chromium",
];
const SUPPORTED_BROWSERS = [
  "Google Chrome",
  "Safari",
  ...CHROMIUM_BROWSERS.slice(1),
];

function normalizeBrowserName(raw) {
  const s = String(raw || "")
    .trim()
    .toLowerCase();
  if (!s || s === "auto") return null;
  if (s === "safari" || s === "apple safari") return "Safari";
  if (s === "chrome" || s === "google chrome") return "Google Chrome";
  if (s === "arc") return "Arc";
  if (s === "brave" || s === "brave browser") return "Brave Browser";
  if (s === "edge" || s === "microsoft edge") return "Microsoft Edge";
  if (s === "vivaldi") return "Vivaldi";
  if (s === "chromium") return "Chromium";
  return null;
}

function inferBrowserFromPrompt(prompt) {
  const p = String(prompt || "");
  const hasSafari = /\bsafari\b/i.test(p);
  const hasChrome = /\b(?:google\s+)?chrome\b/i.test(p);
  if (hasSafari && !hasChrome) return "Safari";
  if (hasChrome && !hasSafari) return "Google Chrome";
  if (/\barc\s+browser\b|\bin\s+arc\b/i.test(p)) return "Arc";
  if (/\bbrave(?:\s+browser)?\b/i.test(p)) return "Brave Browser";
  if (/\bmicrosoft\s+edge\b|\bin\s+edge\b/i.test(p)) return "Microsoft Edge";
  return null;
}

// Cloudglide-grade file drop validation, missing-file suggestions, and sensitive-path protection.
const FILE_DROP_MAX = 20;
const SECRET_FILE_NAMES = new Set([
  "id_rsa",
  "id_dsa",
  "id_ecdsa",
  "id_ed25519",
  "authorized_keys",
  "known_hosts",
  "credentials",
  "credentials.json",
  "secrets.json",
  "secrets.yaml",
  "secrets.yml",
  "service-account.json",
  ".env",
  ".netrc",
  ".npmrc",
  ".pypirc",
]);
const SECRET_FILE_EXTS = new Set([
  "pem",
  "p12",
  "pfx",
  "keychain",
  "keychain-db",
  "kdbx",
  "ovpn",
  "gpg",
  "asc",
  "mobileprovision",
]);

function normalizeDropPath(raw, home = os.homedir()) {
  let p = String(raw || "").trim();
  if (
    p.length >= 2 &&
    ((p.startsWith('"') && p.endsWith('"')) ||
      (p.startsWith("'") && p.endsWith("'")))
  ) {
    p = p.slice(1, -1);
  }
  if (/^file:\/\//i.test(p)) {
    try {
      p = new URL(p).pathname;
      p = decodeURIComponent(p);
    } catch {
      return null;
    }
  }
  if (p === "~") p = home;
  else if (p.startsWith("~/")) p = path.join(home, p.slice(2));
  if (!p.startsWith("/")) return null;
  return path.normalize(p);
}

function isZipMagic(filePath) {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile()) return false;
    const fd = fs.openSync(filePath, "r");
    try {
      const buf = Buffer.alloc(4);
      const n = fs.readSync(fd, buf, 0, 4, 0);
      return (
        n === 4 &&
        buf[0] === 0x50 &&
        buf[1] === 0x4b &&
        buf[2] === 0x03 &&
        buf[3] === 0x04
      );
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

function checkSensitivitySingle(p, home) {
  const lower = p.toLowerCase();
  const lowerHome = home.toLowerCase();
  const homePrefix = lowerHome.endsWith("/") ? lowerHome : lowerHome + "/";
  const base = path.basename(lower);
  if (lower === lowerHome || lower + "/" === homePrefix) {
    return "it is your whole home folder";
  }
  if (lower.startsWith(homePrefix)) {
    const parts = lower.slice(homePrefix.length).split("/").filter(Boolean);
    if (parts.some((seg) => seg.startsWith("."))) {
      return "it is a hidden file or inside a hidden folder in your home folder";
    }
    const cloudDirs = new Set(["mobile documents", "cloudstorage"]);
    if (
      parts[0] === "library" &&
      !(parts.length > 2 && cloudDirs.has(parts[1]))
    ) {
      return "it is inside ~/Library, which holds app data and keychains";
    }
  } else {
    const isUserTemp =
      lower.startsWith("/tmp/") ||
      lower.startsWith("/private/tmp/") ||
      lower.startsWith("/var/folders/") ||
      lower.startsWith("/private/var/folders/");
    const sysRoots = [
      "/etc/",
      "/private/",
      "/var/",
      "/system/",
      "/library/keychains/",
      "/usr/",
    ];
    if (!isUserTemp && sysRoots.some((r) => lower.startsWith(r))) {
      return "it is a system file";
    }
  }
  const ext = path.extname(base).replace(/^\./, "");
  if (SECRET_FILE_NAMES.has(base) || base.startsWith(".env.")) {
    return "its name suggests credentials or secrets";
  }
  if (SECRET_FILE_EXTS.has(ext)) {
    return "its file type usually holds keys or credentials";
  }
  if (ext === "key" && !isZipMagic(p)) {
    return "it looks like a private key file";
  }
  return null;
}

function sensitivityReasonForPath(rawPath, home = os.homedir()) {
  const norm = normalizeDropPath(rawPath, home);
  if (!norm) return null;
  let resolved = norm;
  let resolvedHome = home;
  try {
    resolved = fs.realpathSync(norm);
  } catch {}
  try {
    resolvedHome = fs.realpathSync(home);
  } catch {}
  return (
    checkSensitivitySingle(norm, home) ||
    checkSensitivitySingle(resolved, resolvedHome)
  );
}

function suggestSimilarFileNames(missingPath) {
  const dir = path.dirname(missingPath);
  const wanted = path
    .basename(missingPath, path.extname(missingPath))
    .toLowerCase();
  if (!wanted) return [];
  let entries;
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const wantedTokens = new Set(wanted.split(/[^a-z0-9]+/).filter(Boolean));
  const scored = [];
  for (const name of entries) {
    if (name.startsWith(".")) continue;
    const stem = path.basename(name, path.extname(name)).toLowerCase();
    if (stem === wanted) scored.push([name, 3]);
    else if (
      stem.startsWith(wanted) ||
      (wanted.startsWith(stem) && stem.length >= 3)
    ) {
      scored.push([name, 2]);
    } else {
      const toks = stem.split(/[^a-z0-9]+/).filter(Boolean);
      if (toks.some((t) => wantedTokens.has(t))) scored.push([name, 1]);
    }
  }
  scored.sort((a, b) =>
    b[1] !== a[1] ? b[1] - a[1] : a[0].localeCompare(b[0]),
  );
  return scored.slice(0, 5).map(([n]) => n);
}

function resolveFileDropPaths(rawPaths, home = os.homedir()) {
  const list = Array.isArray(rawPaths)
    ? rawPaths.map((s) => String(s || "").trim()).filter(Boolean)
    : [];
  if (!list.length) throw Error("file_drop requires non-empty file_paths[].");
  if (list.length > FILE_DROP_MAX) {
    throw Error(`Too many files (${list.length}); max is ${FILE_DROP_MAX}.`);
  }
  const resolved = [];
  const seen = new Set();
  for (const raw of list) {
    const p = normalizeDropPath(raw, home);
    if (!p) throw Error(`File path must be absolute or start with ~/: ${raw}`);
    if (!fs.existsSync(p)) {
      const hints = suggestSimilarFileNames(p);
      throw Error(
        hints.length
          ? `File not found: ${raw}. Similar names in same folder: ${hints.join(", ")}`
          : `File not found: ${raw}`,
      );
    }
    const real = fs.realpathSync(p);
    const st = fs.statSync(real);
    if (!st.isFile()) {
      throw Error(`Only regular files can be dropped (not folders): ${raw}`);
    }
    fs.accessSync(real, fs.constants.R_OK);
    if (!seen.has(real)) {
      seen.add(real);
      resolved.push({
        raw,
        path: real,
        sensitiveReason: sensitivityReasonForPath(raw, home),
      });
    }
  }
  return resolved;
}

const APP_ALIASES = {
  vscode: "Visual Studio Code",
  "vs code": "Visual Studio Code",
  code: "Visual Studio Code",
  chrome: "Google Chrome",
  "google chrome": "Google Chrome",
  safari: "Safari",
  settings: "System Settings",
  "system preferences": "System Settings",
  "system settings": "System Settings",
  finder: "Finder",
  terminal: "Terminal",
  iterm: "iTerm",
  iterm2: "iTerm",
  notes: "Notes",
  calculator: "Calculator",
  calendar: "Calendar",
  mail: "Mail",
  messages: "Messages",
  preview: "Preview",
  textedit: "TextEdit",
  slack: "Slack",
  discord: "Discord",
  spotify: "Spotify",
  figma: "Figma",
  arc: "Arc",
  brave: "Brave Browser",
  edge: "Microsoft Edge",
  firefox: "Firefox",
  freeform: "Freeform",
  music: "Music",
  photos: "Photos",
  reminders: "Reminders",
};

const FORBIDDEN_OPEN_APPS = new Set([
  "zip",
  "keychain access",
  "1password",
  "bitwarden",
  "passwords",
]);

function resolveMacAppName(rawName) {
  const clean = String(rawName || "")
    .trim()
    .replace(/\.app$/i, "");
  if (
    !clean ||
    clean.length > 100 ||
    /[/\\:\0]/.test(clean) ||
    clean.includes("..")
  ) {
    return null;
  }
  const lower = clean.toLowerCase();
  if (FORBIDDEN_OPEN_APPS.has(lower)) return null;
  if (Object.hasOwn(APP_ALIASES, lower)) return APP_ALIASES[lower];
  const roots = [
    "/Applications",
    "/System/Applications",
    "/System/Applications/Utilities",
    path.join(os.homedir(), "Applications"),
  ];
  const exact = [];
  const tokenMatches = [];
  const qKey = lower.replace(/[^a-z0-9]+/g, "");
  for (const root of roots) {
    let entries;
    try {
      entries = fs.readdirSync(root);
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.endsWith(".app")) continue;
      const base = entry.slice(0, -4);
      const bLower = base.toLowerCase();
      if (FORBIDDEN_OPEN_APPS.has(bLower)) continue;
      const bKey = bLower.replace(/[^a-z0-9]+/g, "");
      if (bKey === qKey) exact.push(base);
      else if (qKey.length >= 3 && bKey.includes(qKey)) tokenMatches.push(base);
    }
  }
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) return exact[0];
  if (tokenMatches.length === 1) return tokenMatches[0];
  return clean;
}

function wrapJs(code) {
  const raw = String(code || "");
  const trimmed = raw.trim().replace(/;+\s*$/, "");
  let isExpr = false;
  let isProgram = false;
  if (trimmed) {
    try {
      new Function("return (\n" + trimmed + "\n);");
      isExpr = true;
    } catch {
      isExpr = false;
      try {
        new vm.Script(raw);
        isProgram = true;
      } catch {
        isProgram = false;
      }
    }
  }
  const body = isExpr
    ? `var __r=(${trimmed});`
    : isProgram
      ? `var __r=(function(){return eval(${JSON.stringify(raw)});})();`
      : `var __r=(function(){${raw}})();`;
  return `(function(){try{${body}if(__r&&typeof __r.then==="function"){var __s=window.__zipAsync||(window.__zipAsync={}),__i="p"+Date.now()+Math.random().toString(36).slice(2,7);__s[__i]={};Promise.resolve(__r).then(function(v){__s[__i]={d:1,v:v===undefined?"undefined":typeof v==="string"?v:JSON.stringify(v)};},function(e){__s[__i]={d:1,v:"JS_ERR: "+String(e&&e.message||e)};});return "__ZIP_ASYNC__"+__i;}if(__r===undefined)return "undefined";return typeof __r==="string"?__r:JSON.stringify(__r);}catch(e){return "JS_ERR: "+String(e&&e.message||e);}})()`;
}

// Universal lossless rich-text + modal/popup extractors for web pages (fast-paths to innerText on ordinary pages;
// preserves KaTeX/MathJax/MathML LaTeX annotations & math <img alt="..."> inline, skips CSS-hidden nodes & nav/header/footer chrome,
// and detects visible portal modals/dialogs/alerts via both ARIA/class selectors and elementFromPoint floating-overlay probing).
const RICH_TEXT_FN_JS = `function __zipRichText(root,maxLen,skipChrome){if(!root)return "";var lim=maxLen||5000;var out=[],len=0;var BLK={P:1,DIV:1,LI:1,TR:1,SECTION:1,ARTICLE:1,HEADER:1,FOOTER:1,MAIN:1,ASIDE:1,H1:1,H2:1,H3:1,H4:1,H5:1,H6:1,BR:1,HR:1,PRE:1,BLOCKQUOTE:1,DD:1,DT:1,TABLE:1};var SKIP={SCRIPT:1,STYLE:1,NOSCRIPT:1,TEMPLATE:1,HEAD:1,META:1,LINK:1,SVG:1};var CHROME={HEADER:1,NAV:1,FOOTER:1,ASIDE:1};var push=function(s){if(!s||len>=lim)return;out.push(s);len+=s.length;};var walk=function(n){if(!n||len>=lim)return;if(n.nodeType===3){var t=n.nodeValue.replace(/\\s+/g," ");if(t.trim())push(t);return;}if(n.nodeType!==1)return;var tag=n.tagName;if(SKIP[tag]||n.hidden)return;if(n.style&&n.style.display==="none")return;if(n.offsetParent===null&&tag!=="BODY"&&tag!=="HTML"){try{var cs0=getComputedStyle(n);if(cs0.display==="none"||cs0.visibility==="hidden"||parseFloat(cs0.opacity||"1")===0)return;}catch(e){}}if(skipChrome){if(CHROME[tag])return;var rl=(n.getAttribute("role")||"").toLowerCase();if(rl==="navigation"||rl==="banner"||rl==="contentinfo"||rl==="complementary")return;var nid=(n.id||"").toLowerCase();if(nid==="header"||nid==="footer"||nid==="nav"||nid==="navigation"||nid==="navbar"||nid==="menubar")return;if((tag==="DIV"||tag==="UL")&&n.children.length>=2&&!n.querySelector('input,textarea,select,.mq-editable-field,math-field,.katex,math,img.latex')){var as=n.querySelectorAll("a");if(as.length>=8){var aLen=0;for(var ai=0;ai<as.length;ai++)aLen+=(as[ai].textContent||"").trim().length;var nLen=(n.textContent||"").trim().length;if(nLen>0&&aLen/nLen>0.85)return;}}}var cl=typeof n.className==="string"?n.className:"";if(/(?:^|\\s)mq-mathspeak(?:\\s|$)/.test(cl))return;if(/(?:^|\\s)katex(?:\\s|$)/.test(cl)){var ann=n.querySelector('annotation[encoding="application/x-tex"],annotation');if(ann&&ann.textContent){push(" $"+ann.textContent.trim()+"$ ");return;}}if(tag==="MJX-CONTAINER"||/(?:^|\\s)MathJax(?:\\s|$)/.test(cl)){var ma=n.querySelector('annotation[encoding="application/x-tex"],annotation,script[type*="math/tex"]');var mt=(ma&&ma.textContent)||n.getAttribute("aria-label")||"";if(mt.trim()){push(" $"+mt.trim()+"$ ");return;}}if(tag==="MATH"){var mAnn=n.querySelector('annotation[encoding="application/x-tex"],annotation');if(mAnn&&mAnn.textContent){push(" $"+mAnn.textContent.trim()+"$ ");return;}}if(tag==="IMG"){var alt=(n.getAttribute("alt")||"").trim();if(alt&&(/(?:latex|math|tex)/i.test(cl)||/^\\$.*\\$$/.test(alt)||/^\\\\[\\[\\(]/.test(alt)||/\\\\[a-zA-Z]{2,}/.test(alt))){push(" "+alt+" ");}return;}if(n.getAttribute("aria-hidden")==="true")return;if(tag==="BR"){push("\\n");return;}var isB=!!BLK[tag];if(isB&&out.length&&out[out.length-1]!=="\\n")push("\\n");for(var c=n.firstChild;c&&len<lim;c=c.nextSibling)walk(c);if(isB&&out.length&&out[out.length-1]!=="\\n")push("\\n");};walk(root);return out.join("").replace(/[ \\t]+\\n/g,"\\n").replace(/\\n[ \\t]+/g,"\\n").replace(/[ \\t]{2,}/g," ").replace(/\\n{3,}/g,"\\n\\n").trim();}function __zipModals(selFn){var vw=window.innerWidth||1,vh=window.innerHeight||1,found=[],seenT=new Set(),candSet=new Set();var cands=[];var addCand=function(el){if(el&&el.nodeType===1&&!candSet.has(el)){candSet.add(el);cands.push(el);}};for(var el of document.querySelectorAll('dialog[open],[role="dialog"],[role="alertdialog"],[role="alert"],[aria-modal="true"],.modal.show,.modal.in,[class*="modal"],[class*="dialog"],[class*="popup"],[class*="toast"],[class*="alert"],[class*="lightbox"],[class*="overlay"]'))addCand(el);try{for(var pt of [[vw*0.5,vh*0.42],[vw*0.5,vh*0.5]]){var hit=document.elementFromPoint(pt[0],pt[1]);for(var cur=hit,d=0;cur&&cur!==document.body&&cur!==document.documentElement&&d<10;cur=cur.parentElement,d++){var hcs=getComputedStyle(cur);if(hcs.position==="fixed"||hcs.position==="absolute"){var hz=parseInt(hcs.zIndex||"0",10)||0;var hr=cur.getBoundingClientRect();if(hz>=5&&hr.width>=120&&hr.height>=40&&!(hr.width>vw*0.95&&hr.height>vh*0.92)){addCand(cur);break;}}}}}catch(e){}for(var el of cands){if(found.length>=4)break;if(el.closest("header,nav,footer"))continue;var r=el.getBoundingClientRect();if(r.width<90||r.height<28||r.bottom<=0||r.top>=vh||r.right<=0||r.left>=vw)continue;if(r.width>vw*0.95&&r.height>vh*0.92&&el.querySelector('[class*="modal"],[class*="dialog"],[role="dialog"],button'))continue;var cs;try{cs=getComputedStyle(el);}catch(e){continue;}if(cs.display==="none"||cs.visibility==="hidden"||parseFloat(cs.opacity||"1")<=0.05)continue;var role=(el.getAttribute("role")||"").toLowerCase();var explicit=el.tagName==="DIALOG"||role==="dialog"||role==="alertdialog"||role==="alert"||el.getAttribute("aria-modal")==="true";var z=parseInt(cs.zIndex||"0",10)||0;var inOverlay=false;for(var p=el.parentElement,pd=0;p&&p!==document.body&&pd<4;p=p.parentElement,pd++){try{var pcs=getComputedStyle(p);if((pcs.position==="fixed"||pcs.position==="absolute")&&(parseInt(pcs.zIndex||"0",10)||0)>=5){inOverlay=true;break;}}catch(e){}}var floating=((cs.position==="fixed"||cs.position==="absolute")&&(z>=5||r.height<vh*0.85))||inOverlay;if(!explicit&&!floating)continue;var txt=__zipRichText(el,500,false);if(!txt||txt.length<3)continue;var key=txt.slice(0,100);if(seenT.has(key))continue;seenT.add(key);var mBtns=[];for(var b of el.querySelectorAll('button,[role="button"],a,input[type="button"],input[type="submit"],[class*="close"]')){if(mBtns.length>=5)break;var br=b.getBoundingClientRect();if(br.width<8||br.height<8)continue;var lb=(b.innerText||b.getAttribute("aria-label")||b.getAttribute("title")||b.value||"").replace(/\\s+/g," ").trim().slice(0,32);if(!lb&&/close|dismiss/i.test(String(b.className||"")))lb="Close";if(lb)mBtns.push({sel:selFn(b),label:lb});}found.push({text:txt,buttons:mBtns});}return found;}`;

const PREVIEW_JS = `(function(){try{${RICH_TEXT_FN_JS}var vw=window.innerWidth||1,vh=window.innerHeight||1;var av=function(v){return String(v||"").replace(/["\\\\]/g,"");};var isUnique=function(s){try{return document.querySelectorAll(s).length===1;}catch(e){return false;}};var sel=function(e){var t=e.tagName.toLowerCase();if(e.id&&/^[a-zA-Z_][a-zA-Z0-9_\\-:.]*$/.test(e.id))return "#"+e.id;var clStr=typeof e.className==="string"?e.className:"";if(/(?:^|\\s)mq-editable-field(?:\\s|$)/.test(clStr))return ".mq-editable-field";if(t==="math-field")return "math-field";var clList=clStr?clStr.trim().split(/\\s+/).filter(function(c){return /^[a-zA-Z_][a-zA-Z0-9_\\-]*$/.test(c);}).slice(0,2):[];var clSel=clList.length?t+"."+clList.join("."):"";var nm=e.getAttribute("name");if(nm&&(t==="input"||t==="textarea"||t==="select"||t==="button")){var s0=t+'[name="'+av(nm)+'"]';if(isUnique(s0))return s0;}for(var k of["data-testid","data-test","data-cy","data-aim-target"])if(e.hasAttribute(k)){var v=e.getAttribute(k);var s1=v?'['+k+'="'+av(v)+'"]':'['+k+']';if(isUnique(s1))return s1;}var ar=e.getAttribute("aria-label");if(ar&&ar.length<=36&&ar.indexOf("\\n")<0){var s2=t+'[aria-label="'+av(ar)+'"]';if(isUnique(s2))return s2;}if(clSel&&isUnique(clSel))return clSel;var ph=e.getAttribute("placeholder");if(ph&&ph.length<=36){var s3=t+'[placeholder="'+av(ph)+'"]';if(isUnique(s3))return s3;if(clSel)return clSel;}return clSel||t;};var mainEl=document.querySelector('main,article,[role="main"],#main,#content,#main-content');var mainRaw=mainEl?__zipRichText(mainEl,5200,false):"";var bodyStripped=document.body?__zipRichText(document.body,5200,true):"";var bodyFull=bodyStripped.length>=120?bodyStripped:(document.body?__zipRichText(document.body,5200,false):"");var raw=mainRaw.length>=220?mainRaw:bodyFull;var modals=__zipModals(sel);var modalBanner=modals.length?modals.map(function(m){return "[ACTIVE POPUP ON SCREEN: "+m.text.slice(0,240)+(m.buttons.length?" | Buttons: "+m.buttons.map(function(b){return b.label+" ("+b.sel+")";}).join(", "):"")+"]";}).join("\\n")+"\\n\\n":"";var txt=modalBanner+(raw.length>4200?(raw.slice(0,3600)+"\\n...\\n"+raw.slice(-600)):raw);var inputs=[],buttons=[];var seenB=new Set();for(var m of modals){for(var mb of m.buttons){if(buttons.length<12&&!seenB.has(mb.label)){seenB.add(mb.label);buttons.push(mb);}}}for(var e of document.querySelectorAll('.mq-editable-field,math-field,input,textarea,select,[contenteditable="true"],.cm-content')){if(inputs.length>=8)break;if(e.tagName==="TEXTAREA"&&e.closest(".mq-editable-field,.mq-textarea"))continue;var r=e.getBoundingClientRect();var isMath=e.tagName==="MATH-FIELD"||(typeof e.className==="string"&&e.className.indexOf("mq-editable-field")>=0);if((isMath?(r.width<4||r.height<8):(r.width<10||r.height<10))||r.bottom<0||r.top>vh*1.5)continue;if(e.type==="hidden")continue;try{var ecs=getComputedStyle(e);if(ecs.display==="none"||ecs.visibility==="hidden")continue;}catch(ex){}inputs.push(Object.assign({sel:sel(e),type:isMath?(e.tagName==="MATH-FIELD"?"mathlive":"mathquill"):(e.type||e.tagName.toLowerCase()),label:(e.getAttribute("placeholder")||e.getAttribute("aria-label")||e.getAttribute("name")||(isMath?"Math input":"")).slice(0,40)},(e.disabled||e.getAttribute("aria-disabled")==="true")?{disabled:true}:{},e.readOnly?{readonly:true}:{}));}for(var b of document.querySelectorAll('button,[role="button"],input[type="submit"],input[type="button"]')){if(buttons.length>=14)break;var r=b.getBoundingClientRect();if(r.width<8||r.height<8||r.bottom<0||r.top>vh*1.5)continue;var lb=(b.innerText||b.getAttribute("aria-label")||b.value||"").replace(/\\s+/g," ").trim().slice(0,40);if(!lb||seenB.has(lb))continue;seenB.add(lb);buttons.push(Object.assign({sel:sel(b),label:lb},(b.disabled||b.getAttribute("aria-disabled")==="true")?{disabled:true}:{}));}var byHref=new Map();var primary=[],secondary=[];for(var a of document.querySelectorAll("a[href]")){var r=a.getBoundingClientRect();if(r.width<8||r.height<8||r.bottom<0||r.top>vh*3)continue;var lb=(a.innerText||a.getAttribute("aria-label")||"").replace(/\\s+/g," ").trim().slice(0,65);var hr=a.href||"";if(!lb||!/^https?:/i.test(hr))continue;var inChrome=!!a.closest("header,nav,footer,.pagetop,#header");var prev=byHref.get(hr);if(prev){if(/comment|discuss|release|pdf|abs/i.test(lb)&&!/comment|discuss|release|pdf|abs/i.test(prev.text))prev.text=lb;continue;}var item={text:lb,href:hr.slice(0,150)};byHref.set(hr,item);if(!inChrome&&primary.length<24)primary.push(item);else if(inChrome&&secondary.length<8)secondary.push(item);}var links=primary.concat(secondary).slice(0,26);var canvasList=[...document.querySelectorAll("canvas")].map(function(c){var r=c.getBoundingClientRect();return {c:c,r:r,area:r.width*r.height};}).filter(function(x){return x.r.width>=220&&x.r.height>=140&&x.r.bottom>0&&x.r.top<vh;}).sort(function(a,b){return b.area-a.area;});var canvases=canvasList.length;var canvas_rects=canvasList.slice(0,4).map(function(x){return {sel:sel(x.c),vx:Math.round((x.r.left/vw)*1000),vy:Math.round((x.r.top/vh)*1000),vw:Math.round((x.r.width/vw)*1000),vh:Math.round((x.r.height/vh)*1000)};});var images=[...document.querySelectorAll("img")].filter(function(im){var r=im.getBoundingClientRect();return r.width>=180&&r.height>=80&&r.bottom>0&&r.top<vh;}).length;var diagrams=[...document.querySelectorAll("svg")].filter(function(s){if(s.closest(".katex,mjx-container"))return false;var r=s.getBoundingClientRect();return r.width>=160&&r.height>=120&&r.bottom>0&&r.top<vh;}).length;var videoList=[...document.querySelectorAll("video")].map(function(v){var r=v.getBoundingClientRect();return {v:v,r:r,area:r.width*r.height};}).filter(function(x){return x.r.width>=160&&x.r.height>=90&&x.r.bottom>0&&x.r.top<vh;}).sort(function(a,b){return b.area-a.area;});var capAll=[...document.querySelectorAll('[class*="caption-segment"],[class*="captions-text"],[class*="subtitle-text"],[data-testid*="caption"]')].filter(function(n){var r=n.getBoundingClientRect();return r.width>4&&r.height>4&&r.bottom>0&&r.top<vh;});var capNodes=capAll.filter(function(n){return !capAll.some(function(o){return o!==n&&n.contains(o);});});var liveCap=[...new Set(capNodes.map(function(n){return (n.innerText||"").replace(/\\s+/g," ").trim();}).filter(Boolean))].join(" ").slice(0,220);var videos=videoList.slice(0,2).map(function(x){var v=x.v,r=x.r;var actCue="";try{for(var ti=0;ti<(v.textTracks||[]).length;ti++){var tr=v.textTracks[ti];if(tr.activeCues&&tr.activeCues.length){actCue=[...tr.activeCues].map(function(c){return c.text||"";}).join(" ").replace(/\\s+/g," ").trim().slice(0,220);break;}}}catch(e){}return {playing:!v.paused&&!v.ended&&v.readyState>=2,paused:!!v.paused,time_s:Math.round((v.currentTime||0)*10)/10,duration_s:Number.isFinite(v.duration)?Math.round(v.duration*10)/10:null,rate:v.playbackRate||1,muted:!!v.muted,l:Math.round(r.left),t:Math.round(r.top),w_px:Math.round(r.width),h_px:Math.round(r.height),vx:Math.round((r.left/vw)*1000),vy:Math.round((r.top/vh)*1000),vw:Math.round((r.width/vw)*1000),vh:Math.round((r.height/vh)*1000),live_caption:actCue||liveCap||""};});var bodyLen=document.body?(document.body.innerText||"").length:0;var res={title:document.title,url:location.href,ready:document.readyState,bodyLen:bodyLen,rawLen:raw.length,text:txt,inputs:inputs,buttons:buttons,links:links,canvases:canvases,images:images,diagrams:diagrams,iframes:[...document.querySelectorAll("iframe")].filter(function(f){var r=f.getBoundingClientRect();return r.width>=300&&r.height>=250;}).length};if(modals.length)res.modals=modals;if(canvas_rects.length)res.canvas_rects=canvas_rects;if(videos.length){res.videos=videos;res._win={wx:Number.isFinite(window.screenX)?window.screenX:null,wy:Number.isFinite(window.screenY)?window.screenY:null,iw:vw,ih:vh,ow:window.outerWidth||0,oh:window.outerHeight||0,dpr:window.devicePixelRatio||0};}return JSON.stringify(res);}catch(e){return JSON.stringify({error:String(e)});}})()`;

const DEAD_END =
  /\b(?:404|page not found|not be found|(?:page|address|forum|category|link)[^.]{0,40}(?:doesn['’]t|does not|no longer) exist|no such page)\b/i;
const GEOMETRY_JS = `const geometry = { wx: Number.isFinite(window.screenX) ? window.screenX : null, wy: Number.isFinite(window.screenY) ? window.screenY : null, iw: window.innerWidth || 0, ih: window.innerHeight || 0, ow: window.outerWidth || 0, oh: window.outerHeight || 0, dpr: window.devicePixelRatio || 0, hidden: typeof document !== "undefined" && document.visibilityState === "hidden", focused: typeof document !== "undefined" && typeof document.hasFocus === "function" && document.hasFocus() }; { const vv = window.visualViewport; if (vv && vv.scale > 1.001) geometry.pinch = { s: vv.scale, x: vv.offsetLeft, y: vv.offsetTop }; }`;
const SCRIPTS_OFF =
  "This browser blocks page scripts from other apps, so browser read_page/click/type/eval_js can't work here. Use vision(capture) with desktop(read_ui/click/type/press) instead. (The person can allow it in the browser's menu bar: View > Developer > Allow JavaScript from Apple Events; in Safari: Settings > Developer.)";
// Counts page changes after a click, so Zip can go on once the page is quiet.
const WATCH_JS = `try{var __w=window.__zipWatch;if(!__w){__w=window.__zipWatch={n:0,t:0};__w.o=new MutationObserver(function(l){__w.n+=l.length;__w.t=Date.now();});__w.o.observe(document,{subtree:true,childList:true,characterData:true,attributes:true,attributeFilter:["class","hidden","open","disabled","aria-expanded","aria-hidden","aria-checked","aria-selected"]});setTimeout(function(){try{__w.o.disconnect();}catch(e){}if(window.__zipWatch===__w)delete window.__zipWatch;},5000);}__w.n=0;}catch(e){}`;
const SETTLE_JS = `(function(){var w=window.__zipWatch;var busy=false;try{busy=!!document.querySelector('button[type="submit"][disabled],[aria-busy="true"],[role="progressbar"]');}catch(e){}return JSON.stringify({url:location.href,watching:!!w,changes:w?w.n:0,quiet:w?Date.now()-w.t:0,busy:busy});})()`;
const READY_JS = `(function(){var b=document.body;return JSON.stringify({url:location.href,title:document.title,ready:document.readyState,text:b?(b.innerText||"").length:0});})()`;

// Where the page starts on screen, and how many points one page pixel covers.
// At 90% zoom a link 800 page pixels across sits 720 points across, so leaving
// zoom out puts the cursor further off the further right and down it goes.
// `bounds.page` is the page's own area as macOS reports it. Without it, assume
// that everything in the window above the page belongs to the browser.
function viewportOnScreen(g, bounds, targetBounds = null) {
  if (!g) return null;
  const n = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  const [iw, ih, ow, oh, dpr] = [g.iw, g.ih, g.ow, g.oh, g.dpr].map(n);
  const page =
    n(bounds?.page?.w) > 0 && n(bounds?.page?.h) > 0 ? bounds.page : null;
  const wide = page ? n(page.w) : ow;
  let zoom = 1;
  if (dpr > 0 && iw > 0 && wide > 0) {
    // Pixel density is the display's scale times the zoom. Without the scale,
    // take the one that makes the page fit its window best.
    const scales = n(bounds?.scale) > 0 ? [n(bounds.scale)] : [2, 1, 3];
    const misfit = (z) =>
      (iw * z > wide + 3 ? 1e6 : 0) + Math.abs(wide - iw * z);
    zoom = scales
      .map((scale) => dpr / scale)
      .sort((a, b) => misfit(a) - misfit(b))[0];
    // Safari keeps the density and only changes the page's own width.
    if (
      Math.abs(zoom - 1) < 0.01 &&
      (page ? Math.abs(iw - wide) > 24 : iw > wide + 3)
    )
      zoom = wide / iw;
    if (!(zoom >= 0.2 && zoom <= 6)) zoom = 1;
  }
  const pinch = n(g.pinch?.s) > 1 ? g.pinch : null;
  const view = (x, y) => ({ x, y, zoom, ...(pinch ? { pinch } : {}) });
  if (page) return view(n(page.x), n(page.y));
  const height = ih * zoom;
  const has = bounds && Number.isFinite(bounds.x) && Number.isFinite(bounds.y);
  const box = has
    ? { x: bounds.x, y: bounds.y, h: n(bounds.h) }
    : g.wx != null && g.wy != null
      ? { x: n(g.wx), y: n(g.wy), h: oh }
      : null;
  if (!box) return null;
  let above = box.h - height;
  if (!(ih > 0 && above >= -2 && above <= 220))
    above =
      oh > 0 && oh - height >= -2 && oh - height <= 220 ? oh - height : 88;
  let top = box.y + Math.max(0, above);
  // In full screen Chrome can report a window taller than what is left of the
  // display under its own toolbar.
  const floor =
    targetBounds && Number.isFinite(targetBounds.y + targetBounds.height)
      ? targetBounds.y + targetBounds.height
      : 0;
  if (!has && floor > 0 && ih > 0 && box.y + oh > floor + 2)
    top = floor - height;
  return view(box.x, top);
}

// A point on the page, in screen points. Pinching magnifies a part of the page
// on top of its zoom.
function onScreen(view, x, y) {
  const { s = 1, x: left = 0, y: top = 0 } = view.pinch || {};
  return {
    x: view.x + (x - left) * s * view.zoom,
    y: view.y + (y - top) * s * view.zoom,
  };
}

// A box or point on the page, in the 0 to 1000 grid the desktop tool uses.
function desktopBox(view, display, { l, t, w = 0, h = 0 }) {
  const share = (v, size) => Math.round((v / size) * 1000);
  const within = (v) => Math.max(0, Math.min(1000, v));
  const from = onScreen(view, l, t);
  const to = onScreen(view, l + w, t + h);
  return {
    x: within(share(from.x - display.x, display.width)),
    y: within(share(from.y - display.y, display.height)),
    w: within(share(to.x - from.x, display.width)),
    h: within(share(to.y - from.y, display.height)),
  };
}

function computeBrowserScreenPoint(parsed, bounds, targetBounds = null) {
  if (!parsed || parsed.cx == null || parsed.cy == null) return null;
  const view = viewportOnScreen(parsed, bounds, targetBounds);
  if (!view) return null;
  const at = onScreen(view, parsed.cx, parsed.cy);
  return { screen_x: Math.round(at.x), screen_y: Math.round(at.y) };
}

function makeChromeBridge(
  fastEval = null,
  preferredBrowser = null,
  customExec = null,
  fastSafariEval = null,
  defaultTargetBounds = null,
  link = null,
) {
  let explicitPreferred =
    normalizeBrowserName(preferredBrowser) || preferredBrowser || null;
  let detectedBrowser = explicitPreferred || null;
  let detectedAt = 0;
  let safariOsaBlocked = false;

  // Native path: the Mac app sends one Apple event per call (a few ms each) and
  // addresses tabs by ID. `pin` is the tab Zip is working in, so the person can
  // switch tabs or apps meanwhile. Without a host (tests, scripts) the osascript
  // path below still works.
  let pin = null;
  let scriptsOff = false;
  let seenTabs = [];
  const openedTabs = [];
  async function viaLink(payload) {
    if (!link) return null;
    const same = pin?.pid && (!payload.app || payload.app === pin.browser);
    const r = await link({
      app: pin?.browser || explicitPreferred || undefined,
      ...(same ? { pid: pin.pid } : {}),
      ...payload,
    }).catch(() => null);
    if (!r || typeof r !== "object" || r.missing) return null;
    if (r.scripts_off) scriptsOff = true;
    if (r.browser) {
      detectedBrowser = r.browser;
      detectedAt = Date.now();
    }
    return r;
  }
  const pinTo = (tab, windowId, from) => {
    pin =
      tab && windowId
        ? {
            tab: String(tab),
            windowId: String(windowId),
            browser: from?.browser,
            pid: from?.pid,
          }
        : null;
    if (pin) scriptsOff = false;
  };
  async function linkEval(wrapped, maxChars, withBounds) {
    const r = await viaLink({
      do: "eval",
      code: wrapped,
      ...(pin ? { tab: pin.tab, windowId: pin.windowId } : {}),
      ...(withBounds ? { withBounds: true } : {}),
    });
    if (!r) return null;
    if (r.error) {
      // The pinned tab was closed: fall back to whichever tab is in front.
      if (pin && Number(r.code) === -1728) {
        pin = null;
        return linkEval(wrapped, maxChars, withBounds);
      }
      throw Error(r.scripts_off ? SCRIPTS_OFF : r.error);
    }
    const raw = String(r.raw ?? "");
    return {
      bounds: r.bounds || null,
      raw:
        raw.length > maxChars ? raw.slice(0, maxChars) + "…[truncated]" : raw,
    };
  }

  function setPreferredBrowser(name) {
    const norm =
      normalizeBrowserName(name) ||
      (link && name && name !== "auto" ? String(name) : null);
    if (norm !== explicitPreferred) pin = null;
    explicitPreferred = norm;
    detectedBrowser = norm;
    detectedAt = norm ? Date.now() : 0;
  }

  async function resolveBrowser(override = null) {
    const explicit = normalizeBrowserName(override);
    if (explicit) return explicit;
    if (explicitPreferred) return explicitPreferred;
    const now = Date.now();
    if (detectedBrowser && now - detectedAt < 5000) return detectedBrowser;
    const apps = await viaLink({ do: "apps", app: undefined });
    if (apps) {
      detectedBrowser = apps.current || "Google Chrome";
      detectedAt = now;
      return detectedBrowser;
    }
    try {
      const { stdout } = await execFileAsync(
        "/usr/bin/osascript",
        [
          "-e",
          `tell application "System Events"
            set frontName to name of first application process whose frontmost is true
            set procs to name of every application process
          end tell
          return frontName & (character id 31) & (procs as text)`,
        ],
        { timeout: 2500 },
      );
      const [front = "", procs = ""] = stdout.trim().split("\x1f");
      if (SUPPORTED_BROWSERS.includes(front)) {
        detectedBrowser = front;
      } else {
        detectedBrowser =
          SUPPORTED_BROWSERS.find((b) => procs.includes(b)) || "Google Chrome";
      }
      detectedAt = now;
      return detectedBrowser;
    } catch {
      return detectedBrowser || "Google Chrome";
    }
  }

  async function osa(script, args = [], timeout = 8000, appOverride = null) {
    const appName = appOverride || (await resolveBrowser());
    const adapted =
      appName === "Google Chrome"
        ? script
        : script.replaceAll('"Google Chrome"', `"${appName}"`);
    const { stdout } = await execFileAsync(
      "/usr/bin/osascript",
      ["-e", adapted, "--", ...args.map(String)],
      { timeout, maxBuffer: 4 * 1024 * 1024 },
    );
    return stdout.trim();
  }
  async function isRunning(browserOverride = null) {
    try {
      const appName = await resolveBrowser(browserOverride);
      const out = await osa(
        'tell application "System Events" to return (exists process "Google Chrome")',
        [],
        2000,
        appName,
      );
      return out === "true";
    } catch {
      return false;
    }
  }
  async function listTabs({ browser } = {}) {
    if (link) {
      const r = await viaLink({
        do: "tabs",
        ...(browser ? { app: normalizeBrowserName(browser) || browser } : {}),
      });
      if (Array.isArray(r?.tabs)) {
        // Private windows stay out of the list unless one is in front.
        const front = r.tabs.find((t) => t.window === 1 && t.active);
        seenTabs = r.tabs
          .filter((t) => !t.private || front?.private)
          .map((t) => ({
            browser: r.browser,
            pid: r.pid,
            window: Number(t.window),
            index: Number(t.index),
            active: t.active === true,
            id: String(t.id),
            windowId: String(t.windowId),
            title: t.title || "",
            url: t.url || "",
          }));
        if (!pin) {
          const cur = seenTabs.find((t) => t.window === 1 && t.active);
          if (cur) pinTo(cur.id, cur.windowId, r);
        }
        return seenTabs;
      }
    }
    const appName = await resolveBrowser(browser);
    if (appName === "Safari" && safariOsaBlocked) return [];
    const script =
      appName === "Safari"
        ? `
      tell application "System Events"
        if not (exists process "Safari") then return ""
      end tell
      set out to ""
      set sep to character id 31
      set nl to character id 30
      tell application "Safari"
        set wCount to count of windows
        if wCount = 0 then return ""
        repeat with wIdx from 1 to wCount
          set w to window wIdx
          try
            set curTab to current tab of w
            set curIdx to index of curTab
            set tList to tabs of w
            set tCount to count of tList
            repeat with tIdx from 1 to tCount
              set t to item tIdx of tList
              set isAct to "0"
              if tIdx = curIdx then set isAct to "1"
              set tTitle to ""
              set tUrl to ""
              try
                set tTitle to name of t
              end try
              try
                set tUrl to URL of t
              end try
              set out to out & wIdx & sep & tIdx & sep & isAct & sep & tIdx & sep & tTitle & sep & tUrl & nl
            end repeat
          end try
        end repeat
      end tell
      return out
    `
        : `
      tell application "System Events"
        if not (exists process "Google Chrome") then return ""
      end tell
      set out to ""
      set sep to character id 31
      set nl to character id 30
      tell application "Google Chrome"
        set wCount to count of windows
        if wCount = 0 then return ""
        repeat with wIdx from 1 to wCount
          set w to window wIdx
          set activeIdx to active tab index of w
          set ids to id of tabs of w
          set titles to title of tabs of w
          set urls to URL of tabs of w
          set tCount to count of ids
          repeat with tIdx from 1 to tCount
            set isAct to "0"
            if tIdx = activeIdx then set isAct to "1"
            set out to out & wIdx & sep & tIdx & sep & isAct & sep & (item tIdx of ids) & sep & (item tIdx of titles) & sep & (item tIdx of urls) & nl
          end repeat
        end repeat
      end tell
      return out
    `;
    let raw = "";
    try {
      raw = await osa(script, [], appName === "Safari" ? 2500 : 8000, appName);
    } catch (err) {
      if (appName === "Safari") {
        safariOsaBlocked = true;
        return [];
      }
      throw err;
    }
    if (!raw) return [];
    return raw
      .split("\x1e")
      .filter(Boolean)
      .map((row) => {
        const [w, idx, act, id, title, url] = row.split("\x1f");
        return {
          browser: appName,
          window: Number(w),
          index: Number(idx),
          active: act === "1",
          id: Number(id) || id,
          title: title || "",
          url: url || "",
        };
      });
  }
  function pickTab(tabs, { index, query, window: win = 1 }) {
    if (index != null && !query)
      return tabs.find(
        (t) => t.index === Number(index) && t.window === Number(win),
      );
    const q = String(query || "")
      .toLowerCase()
      .trim();
    const tokens = q.split(/\s+/).filter(Boolean);
    let best = 0;
    let target;
    for (const t of tabs) {
      const hay = (t.title + " " + t.url).toLowerCase();
      const score = hay.includes(q)
        ? 100 + (t.title.toLowerCase().includes(q) ? 20 : 0)
        : tokens.filter((tok) => hay.includes(tok)).length * 20;
      if (score > best) {
        best = score;
        target = t;
      }
    }
    return target;
  }
  const pageFields = (page) => ({
    ...(page?.text ? { text: page.text } : {}),
    ...(page?.modals?.length ? { modals: page.modals } : {}),
    ...(page?.inputs?.length ? { inputs: page.inputs } : {}),
    ...(page?.buttons?.length ? { buttons: page.buttons } : {}),
    ...(page?.links?.length ? { links: page.links } : {}),
    ...(page?.canvases ? { canvases: page.canvases } : {}),
    ...(page?.images ? { images: page.images } : {}),
    ...(page?.videos?.length ? { videos: page.videos } : {}),
  });
  // Resolves as soon as a page is readable, instead of after a fixed wait or
  // when the last tracker has loaded.
  async function pageReady(maxMs, { signal, minText = 160 } = {}) {
    const start = Date.now();
    let state = null;
    let failures = 0;
    while (Date.now() - start < maxMs) {
      try {
        const now = JSON.parse(await evalJs(READY_JS, 2500));
        failures = 0;
        if (now.url && now.url !== "about:blank") {
          const same = state && state.text === now.text;
          state = now;
          if (now.ready === "complete" && (now.text > 0 || same)) break;
          if (now.ready === "interactive" && now.text >= minText && same) break;
        }
      } catch (err) {
        if (scriptsOff || err?.message === "Cancelled") break;
        if (++failures > 12) break;
      }
      await pause(35, undefined, signal ? { signal } : undefined);
    }
    return state;
  }
  // After a click or submit: go on once the page has reacted and gone quiet.
  async function settle(
    url,
    { maxMs = 1100, idleMs = 240, quietMs = 90, waitBusy = false } = {},
  ) {
    const start = Date.now();
    let changed = false;
    while (Date.now() - start < maxMs) {
      await pause(30);
      let now;
      try {
        now = JSON.parse(await evalJs(SETTLE_JS, 2000));
      } catch {
        if (scriptsOff) break;
        continue;
      }
      // A new document has no watcher: the click navigated.
      if (now.watching === false) {
        await pageReady(Math.max(2600, maxMs));
        return true;
      }
      if (now.watching === undefined) break;
      changed ||= now.changes > 0 || (url && now.url !== url);
      if (waitBusy && now.busy) continue;
      if (changed ? now.quiet >= quietMs : Date.now() - start >= idleMs) break;
    }
    return changed;
  }
  // A link can open its own tab. Follow it, and tell the model where it went.
  async function followNewTab(before) {
    if (!link || !pin || !before.length) return null;
    const home = pin;
    const known = new Set(before.map((t) => t.id));
    const tabs = await listTabs().catch(() => []);
    const made = tabs.find(
      (t) => t.active && t.windowId === home.windowId && !known.has(t.id),
    );
    if (!made) return null;
    pinTo(made.id, made.windowId, made);
    openedTabs.push(pin);
    const state = await pageReady(2600);
    return {
      title: state?.title || made.title,
      url: state?.url || made.url,
    };
  }
  async function preview() {
    try {
      const page = JSON.parse(await evalJs(PREVIEW_JS));
      return page && typeof page === "object" && !page.error ? page : null;
    } catch {
      return null;
    }
  }
  async function switchTab({
    index,
    query,
    window: win = 1,
    read = true,
    focus = false,
    browser = null,
  } = {}) {
    if (link) {
      const tabs = await listTabs({ browser });
      const target = pickTab(tabs, { index, query, window: win });
      if (!target)
        throw Error(
          `No open tab matches ${query ? `"${query}"` : `index ${index}`}.`,
        );
      const r = await viaLink({
        do: "select",
        app: target.browser,
        ...(target.pid ? { pid: target.pid } : {}),
        tab: target.id,
        windowId: target.windowId,
        focus: focus === true,
      });
      if (r && !r.error) {
        pinTo(target.id, target.windowId, r);
        const page = read && !scriptsOff ? await preview() : null;
        return {
          switched: true,
          browser: r.browser,
          window: Number(r.window) || win,
          index: Number(r.index) || target.index,
          title: page?.title || target.title,
          url: page?.url || target.url,
          previousIndex: Number(r.previousIndex) || null,
          ...pageFields(page),
        };
      }
    }
    const appName = await resolveBrowser(browser);
    if (index != null && !query) {
      const script =
        appName === "Safari"
          ? `
        on run argv
          set wIdx to (item 1 of argv) as integer
          set tIdx to (item 2 of argv) as integer
          set doRead to item 3 of argv
          set doFocus to item 4 of argv
          set jsCode to item 5 of argv
          tell application "Safari"
            if (count of windows) < wIdx then error "No matching Safari window."
            set w to window wIdx
            set prevIdx to index of current tab of w
            set current tab of w to tab tIdx of w
            if doFocus is "1" then
              if miniaturized of w is true then set miniaturized of w to false
              set index of w to 1
              activate
            end if
            set tTitle to name of current tab of w
            set tUrl to URL of current tab of w
            set preview to ""
            if doRead is "1" then
              try
                set preview to do JavaScript jsCode in current tab of w
              end try
            end if
            set resStr to (prevIdx as text) & (character id 31) & tTitle & (character id 31) & tUrl & (character id 31) & preview
          end tell
          if doFocus is "1" then
            try
              tell application "System Events"
                tell process "Safari"
                  set frontmost to true
                  perform action "AXRaise" of front window
                end tell
              end tell
            end try
          end if
          return resStr
        end run
      `
          : `
        on run argv
          set wIdx to (item 1 of argv) as integer
          set tIdx to (item 2 of argv) as integer
          set doRead to item 3 of argv
          set doFocus to item 4 of argv
          set jsCode to item 5 of argv
          tell application "Google Chrome"
            if (count of windows) < wIdx then error "No matching Chrome window."
            set w to window wIdx
            set prevIdx to active tab index of w
            set active tab index of w to tIdx
            if doFocus is "1" then
              if minimized of w is true then set minimized of w to false
              set index of w to 1
              activate
            end if
            set tTitle to title of active tab of w
            set tUrl to URL of active tab of w
            set preview to ""
            if doRead is "1" then
              try
                set preview to execute active tab of w javascript jsCode
              end try
            end if
            set resStr to (prevIdx as text) & (character id 31) & tTitle & (character id 31) & tUrl & (character id 31) & preview
          end tell
          if doFocus is "1" then
            try
              tell application "System Events"
                tell process "Google Chrome"
                  set frontmost to true
                  perform action "AXRaise" of front window
                end tell
              end tell
            end try
          end if
          return resStr
        end run
      `;
      const raw = await osa(
        script,
        [win, Number(index), read ? "1" : "0", focus ? "1" : "0", PREVIEW_JS],
        8000,
        appName,
      );
      const [prevIdx, title, url, preview] = raw.split("\x1f");
      let page = null;
      if (preview) {
        try {
          page = JSON.parse(preview);
        } catch {}
      }
      return {
        switched: true,
        browser: appName,
        window: win,
        index: Number(index),
        title: title || "",
        url: url || "",
        previousIndex: Number(prevIdx) || null,
        ...(page?.text ? { text: page.text } : {}),
        ...(page?.inputs?.length ? { inputs: page.inputs } : {}),
        ...(page?.buttons?.length ? { buttons: page.buttons } : {}),
        ...(page?.links?.length ? { links: page.links } : {}),
        ...(page?.canvases ? { canvases: page.canvases } : {}),
        ...(page?.images ? { images: page.images } : {}),
        ...(page?.videos?.length ? { videos: page.videos } : {}),
      };
    }
    const tabs = await listTabs({ browser: appName });
    if (!tabs.length) throw Error(`${appName} has no open windows.`);
    const target = query ? pickTab(tabs, { query }) : undefined;
    if (!target)
      throw Error(
        `No matching ${appName} tab found for ${query ? `"${query}"` : `index ${index}`}.`,
      );
    return switchTab({
      index: target.index,
      window: target.window,
      read,
      focus,
      browser: appName,
    });
  }
  async function openUrl({
    url,
    reuse = false,
    new_tab = false,
    wait_ms = 1400,
    read = true,
    focus = false,
    browser = null,
  } = {}) {
    if (!url || typeof url !== "string") throw Error("Missing URL.");
    const clean = /^(?:https?|about|file|chrome):/i.test(url)
      ? url
      : "https://" + url;
    if (link) {
      // The first address gets a tab of its own, so nobody loses the page they
      // were on. Later ones load in that same tab unless another is asked for.
      const again =
        reuse === true ||
        (new_tab !== true &&
          !browser &&
          pin &&
          (openedTabs.some((t) => t.tab === pin.tab) ||
            /^(?:chrome|about):\/*(?:newtab|new-tab-page|blank)\/?$/i.test(
              seenTabs.find((t) => t.id === pin.tab)?.url || "",
            )));
      const r = await viaLink({
        do: "open",
        url: clean,
        reuse: Boolean(again),
        focus: focus === true,
        ...(browser ? { app: normalizeBrowserName(browser) || browser } : {}),
        ...(pin && !browser ? { tab: pin.tab, windowId: pin.windowId } : {}),
      });
      if (r && !r.error) {
        pinTo(r.tab, r.windowId, r);
        if (!again && r.tab) openedTabs.push(pin);
        const waited = Math.max(0, Number(wait_ms) || 0);
        const state =
          waited > 0 ? await pageReady(Math.max(2600, waited)) : null;
        const page = read && !scriptsOff ? await preview() : null;
        return {
          opened: true,
          browser: r.browser,
          url: page?.url || state?.url || clean,
          title: page?.title || state?.title || "",
          tab_id: r.tab || null,
          ...(waited > 0 && !state && !scriptsOff
            ? { still_loading: true }
            : {}),
          ...(DEAD_END.test(
            `${page?.title || state?.title || ""} ${String(page?.text || "").slice(0, 300)}`,
          )
            ? {
                dead_end:
                  "This address doesn't exist. Don't guess another: follow the site's own links or use search_and_open.",
              }
            : {}),
          ...pageFields(page),
        };
      }
    }
    const appName = await resolveBrowser(browser);
    const waitSteps = Math.min(25, Math.max(0, Math.round(wait_ms / 150)));
    const script =
      appName === "Safari"
        ? `
      on run argv
        set targetUrl to item 1 of argv
        set reuseFlag to item 2 of argv
        set waitSteps to (item 3 of argv) as integer
        set doRead to item 4 of argv
        set doFocus to item 5 of argv
        set jsCode to item 6 of argv
        tell application "Safari"
          if (count of windows) = 0 then
            make new document with properties {URL:targetUrl}
            set w to front window
            set t to current tab of w
          else
            set w to front window
            if reuseFlag is "1" then
              set URL of current tab of w to targetUrl
              set t to current tab of w
            else
              set t to make new tab at end of tabs of w with properties {URL:targetUrl}
              set current tab of w to t
            end if
          end if
          if doFocus is "1" then
            if miniaturized of w is true then set miniaturized of w to false
            set index of w to 1
            activate
          end if
          repeat waitSteps times
            delay 0.15
            try
              set readyState to do JavaScript "document.readyState" in t
              if readyState is "complete" then exit repeat
            end try
          end repeat
          set preview to ""
          if doRead is "1" then
            try
              set preview to do JavaScript jsCode in t
            end try
          end if
          set tIdx to index of t
          set tTitle to ""
          try
            set tTitle to name of t
          end try
          set resStr to (tIdx as text) & (character id 31) & (tIdx as text) & (character id 31) & tTitle & (character id 31) & preview
        end tell
        if doFocus is "1" then
          try
            tell application "System Events"
              tell process "Safari"
                set frontmost to true
                perform action "AXRaise" of front window
              end tell
            end tell
          end try
        end if
        return resStr
      end run
    `
        : `
      on run argv
        set targetUrl to item 1 of argv
        set reuseFlag to item 2 of argv
        set waitSteps to (item 3 of argv) as integer
        set doRead to item 4 of argv
        set doFocus to item 5 of argv
        set jsCode to item 6 of argv
        tell application "Google Chrome"
          if (count of windows) = 0 then
            make new window
          end if
          set w to front window
          if reuseFlag is "1" then
            set URL of active tab of w to targetUrl
            set t to active tab of w
          else
            set t to make new tab at end of tabs of w with properties {URL:targetUrl}
          end if
          if doFocus is "1" then
            if minimized of w is true then set minimized of w to false
            set index of w to 1
            activate
          end if
          repeat waitSteps times
            delay 0.08
            if loading of t is false then exit repeat
          end repeat
          set preview to ""
          if doRead is "1" then
            try
              set preview to execute t javascript jsCode
            end try
          end if
          set resStr to (active tab index of w as text) & (character id 31) & (id of t as text) & (character id 31) & (title of t) & (character id 31) & preview
        end tell
        if doFocus is "1" then
          try
            tell application "System Events"
              tell process "Google Chrome"
                set frontmost to true
                perform action "AXRaise" of front window
              end tell
            end tell
          end try
        end if
        return resStr
      end run
    `;
    let res;
    try {
      if (appName === "Safari" && safariOsaBlocked) {
        throw Error("Safari Apple Events unavailable");
      }
      res = await osa(
        script,
        [
          clean,
          reuse ? "1" : "0",
          waitSteps,
          read ? "1" : "0",
          focus ? "1" : "0",
          PREVIEW_JS,
        ],
        appName === "Safari"
          ? Math.min(3500, Math.max(2500, wait_ms + 1000))
          : Math.max(8000, wait_ms + 5000),
        appName,
      );
    } catch (err) {
      if (appName === "Safari" && process.platform === "darwin") {
        safariOsaBlocked = true;
        await execFileAsync("/usr/bin/open", ["-a", "Safari", clean], {
          timeout: 5000,
        });
        await pause(Math.min(1200, Math.max(400, wait_ms)));
        return {
          opened: true,
          browser: "Safari",
          url: clean,
          title: "",
          note: "Opened in Safari via macOS LaunchServices (Safari Apple Events unavailable — use vision + desktop read_ui/click/type/keys).",
        };
      }
      throw err;
    }
    const [idx, id, title, preview] = res.split("\x1f");
    let page = null;
    if (preview) {
      try {
        page = JSON.parse(preview);
      } catch {}
    }
    return {
      opened: true,
      browser: appName,
      url: page?.url || clean,
      title: page?.title || title || "",
      index: Number(idx),
      id: Number(id) || id,
      ...(page?.text ? { text: page.text } : {}),
      ...(page?.inputs?.length ? { inputs: page.inputs } : {}),
      ...(page?.buttons?.length ? { buttons: page.buttons } : {}),
      ...(page?.links?.length ? { links: page.links } : {}),
      ...(page?.canvases ? { canvases: page.canvases } : {}),
      ...(page?.images ? { images: page.images } : {}),
      ...(page?.videos?.length ? { videos: page.videos } : {}),
    };
  }
  async function closeTab({
    index,
    tabId,
    tab_id = tabId,
    query,
    window: win = 1,
    browser = null,
  } = {}) {
    if (link) {
      // Positions shift when someone opens or drags a tab. Use the ID behind the
      // position the model saw, and by default only the tab Zip opened itself.
      const known = seenTabs;
      const chosen =
        tab_id != null
          ? [...known, ...openedTabs.map((t) => ({ ...t, id: t.tab }))].find(
              (t) => String(t.id) === String(tab_id),
            )
          : index != null || query
            ? pickTab(known.length ? known : await listTabs({ browser }), {
                index,
                query,
                window: win,
              })
            : openedTabs.length
              ? { ...openedTabs.at(-1), id: openedTabs.at(-1).tab }
              : null;
      if (!chosen)
        throw Error(
          "Say which tab to close (index or query). Zip hasn't opened one itself.",
        );
      const r = await viaLink({
        do: "close",
        app: chosen.browser,
        tab: chosen.id,
        windowId: chosen.windowId,
      });
      if (r?.error) return { status: "not_found", error: r.error };
      if (r) {
        const at = openedTabs.findIndex((t) => t.tab === String(chosen.id));
        if (at >= 0) openedTabs.splice(at, 1);
        if (pin?.tab === String(chosen.id)) pin = null;
        seenTabs = [];
        return { status: "closed", browser: r.browser };
      }
    }
    const appName = await resolveBrowser(browser);
    const script =
      appName === "Safari"
        ? `
      on run argv
        set valStr to item 2 of argv
        set wIdx to (item 3 of argv) as integer
        tell application "Safari"
          if (count of windows) < wIdx then return "none"
          set w to window wIdx
          set tIdx to valStr as integer
          if (count of tabs of w) >= tIdx and tIdx >= 1 then
            close tab tIdx of w
            return "closed"
          end if
          return "not_found"
        end tell
      end run
    `
        : `
      on run argv
        set closeKind to item 1 of argv
        set valStr to item 2 of argv
        set wIdx to (item 3 of argv) as integer
        tell application "Google Chrome"
          if closeKind is "id" then
            repeat with w in windows
              repeat with t in tabs of w
                if ((id of t) as text) is valStr then
                  close t
                  return "closed"
                end if
              end repeat
            end repeat
            return "not_found"
          else
            if (count of windows) < wIdx then return "none"
            set w to window wIdx
            set tIdx to valStr as integer
            if (count of tabs of w) >= tIdx and tIdx >= 1 then
              close tab tIdx of w
              return "closed"
            end if
            return "not_found"
          end if
        end tell
      end run
    `;
    const out = await osa(
      script,
      [
        tabId != null ? "id" : "index",
        String(tabId != null ? tabId : index),
        win,
      ],
      8000,
      appName,
    );
    return { status: out, browser: appName };
  }
  // After a lookup: close the tabs Zip opened for it and go back to the person's own.
  async function putBack(home) {
    if (!link || !openedTabs.length) return false;
    for (const t of openedTabs.splice(0))
      await viaLink({
        do: "close",
        app: t.browser,
        tab: t.tab,
        windowId: t.windowId,
      });
    if (home?.id)
      await viaLink({
        do: "select",
        app: home.browser,
        tab: home.id,
        windowId: home.windowId,
        focus: false,
      });
    pin = null;
    return true;
  }
  async function focusChrome(win = null, browser = null) {
    const explicitWin =
      win != null && Number.isFinite(Number(win)) && Number(win) >= 1
        ? Number(win)
        : null;
    const native = await viaLink({
      do: "focus",
      ...(browser ? { app: normalizeBrowserName(browser) || browser } : {}),
      ...(explicitWin != null
        ? { window: explicitWin }
        : pin
          ? { windowId: pin.windowId }
          : {}),
    });
    if (native) return { focused: native.focused, browser: native.browser };
    const appName = await resolveBrowser(browser);
    const script =
      appName === "Safari"
        ? `on run argv
        set wIdx to (item 1 of argv) as integer
        tell application "Safari"
          if (count of windows) >= wIdx then
            set w to window wIdx
            if miniaturized of w is true then set miniaturized of w to false
            set index of w to 1
          end if
          activate
        end tell
        try
          tell application "System Events"
            tell process "Safari"
              set frontmost to true
              perform action "AXRaise" of front window
            end tell
          end tell
        end try
      end run`
        : `on run argv
        set wIdx to (item 1 of argv) as integer
        tell application "Google Chrome"
          if (count of windows) >= wIdx then
            set w to window wIdx
            if minimized of w is true then set minimized of w to false
            set index of w to 1
          end if
          activate
        end tell
        try
          tell application "System Events"
            tell process "Google Chrome"
              set frontmost to true
              perform action "AXRaise" of front window
            end tell
          end tell
        end try
      end run`;
    await osa(script, [Math.max(1, Number(win) || 1)], 5000, appName);
    return { focused: true, browser: appName };
  }
  async function evalJsWithBounds(
    code,
    timeout = 8000,
    maxChars = 24000,
    browser = null,
    signal = null,
  ) {
    if (!code || typeof code !== "string") throw Error("Missing JS code.");
    const runOnce = async (jsSrc, tMs = timeout) => {
      const wrapped = wrapJs(jsSrc);
      const customEval =
        typeof customExec === "function" ? customExec : customExec?.evalRaw;
      if (customEval) {
        const out = String((await customEval(wrapped)) ?? "");
        return {
          bounds: null,
          raw:
            out.length > maxChars ? out.slice(0, maxChars) + "…[truncated]" : out,
        };
      }
      if (link) {
        const r = await linkEval(wrapped, maxChars, true);
        if (r) return r;
      }
      const appName = await resolveBrowser(browser);
      if (appName === "Safari" && safariOsaBlocked) {
        return {
          bounds: null,
          raw: "ERR_SAFARI_JS: Safari Apple Events unavailable — use vision + desktop(read_ui/click/type/keys).",
        };
      }
      if (typeof fastEval === "function" && appName === "Google Chrome") {
        try {
          const fastRes = await fastEval(wrapped, true);
          const fastRaw =
            fastRes && typeof fastRes === "object" ? fastRes.raw : fastRes;
          const fastBounds =
            fastRes && typeof fastRes === "object"
              ? fastRes.bounds || null
              : null;
          if (typeof fastRaw === "string" && fastRaw.length > 0) {
            return {
              bounds: fastBounds,
              raw:
                fastRaw.length > maxChars
                  ? fastRaw.slice(0, maxChars) + "…[truncated]"
                  : fastRaw,
            };
          }
        } catch {}
      }
      if (typeof fastSafariEval === "function" && appName === "Safari") {
        try {
          const fastRes = await fastSafariEval(wrapped, true);
          const fastRaw =
            fastRes && typeof fastRes === "object" ? fastRes.raw : fastRes;
          const fastBounds =
            fastRes && typeof fastRes === "object"
              ? fastRes.bounds || null
              : null;
          if (typeof fastRaw === "string" && fastRaw.length > 0) {
            return {
              bounds: fastBounds,
              raw:
                fastRaw.length > maxChars
                  ? fastRaw.slice(0, maxChars) + "…[truncated]"
                  : fastRaw,
            };
          }
        } catch {}
      }
      const script =
        appName === "Safari"
          ? `
      on run argv
        set jsCode to item 1 of argv
        tell application "Safari"
          if (count of windows) = 0 then return "0,0,0,0" & (character id 31) & "ERR: no Safari window"
          set w to front window
          set b to bounds of w
          set bStr to (item 1 of b as text) & "," & (item 2 of b as text) & "," & (item 3 of b as text) & "," & (item 4 of b as text)
          try
            set outStr to do JavaScript jsCode in current tab of w
          on error errMsg
            return bStr & (character id 31) & "ERR_SAFARI_JS: " & errMsg
          end try
          return bStr & (character id 31) & outStr
        end tell
      end run
    `
          : `
      on run argv
        set jsCode to item 1 of argv
        tell application "Google Chrome"
          if (count of windows) = 0 then return "0,0,0,0" & (character id 31) & "ERR: no Chrome window"
          set w to front window
          set b to bounds of w
          set bStr to (item 1 of b as text) & "," & (item 2 of b as text) & "," & (item 3 of b as text) & "," & (item 4 of b as text)
          set outStr to execute active tab of w javascript jsCode
          return bStr & (character id 31) & outStr
        end tell
      end run
    `;
      const res = await osa(script, [wrapped], tMs, appName);
      const sep = res.indexOf("\x1f");
      const bPart = sep >= 0 ? res.slice(0, sep) : "0,0,0,0";
      const out = sep >= 0 ? res.slice(sep + 1) : res;
      const nums = bPart.split(",").map(Number);
      const bounds =
        nums.length === 4 && nums.every(Number.isFinite)
          ? { x: nums[0], y: nums[1], w: nums[2] - nums[0], h: nums[3] - nums[1] }
          : null;
      return {
        bounds,
        raw:
          out.length > maxChars ? out.slice(0, maxChars) + "…[truncated]" : out,
      };
    };
    const first = await runOnce(code, timeout);
    const pending = /^__ZIP_ASYNC__(p[a-z0-9]+)$/.exec(String(first?.raw || ""));
    if (!pending) return first;
    const start = Date.now();
    const poll = `(function(){var s=window.__zipAsync&&window.__zipAsync[${JSON.stringify(pending[1])}];if(!s)return "JS_ERR: The page changed before the script finished.";if(!s.d)return "__ZIP_WAIT__";delete window.__zipAsync[${JSON.stringify(pending[1])}];return s.v;})()`;
    for (
      let wait = 15;
      Date.now() - start < timeout;
      wait = Math.min(55, Math.round(wait * 1.4))
    ) {
      if (signal?.aborted) {
        await runOnce(`try{window.__zipArmCancel&&window.__zipArmCancel();}catch(e){}`, 1000).catch(() => {});
        throw Error("Cancelled");
      }
      await pause(wait, undefined, signal ? { signal } : undefined);
      const now = await runOnce(poll, 2500);
      if (now?.raw !== "__ZIP_WAIT__") {
        return { bounds: now?.bounds || first.bounds, raw: now?.raw ?? "" };
      }
    }
    await runOnce(`try{window.__zipArmCancel&&window.__zipArmCancel();}catch(e){}`, 1000).catch(() => {});
    return {
      bounds: first.bounds,
      raw: `JS_ERR: The script was still waiting after ${Math.round(timeout / 1000)} s.`,
    };
  }
  // Page scripts answer at once. A promise leaves its result on the page, and
  // Zip collects it from there.
  async function evalJs(
    code,
    timeout = 8000,
    maxChars = 24000,
    browser = null,
  ) {
    const out = await evalNow(code, timeout, maxChars, browser);
    const pending = /^__ZIP_ASYNC__(p[a-z0-9]+)$/.exec(out);
    if (!pending) return out;
    const start = Date.now();
    const poll = `(function(){var s=window.__zipAsync&&window.__zipAsync[${JSON.stringify(pending[1])}];if(!s)return "JS_ERR: The page changed before the script finished.";if(!s.d)return "__ZIP_WAIT__";delete window.__zipAsync[${JSON.stringify(pending[1])}];return s.v;})()`;
    for (
      let wait = 15;
      Date.now() - start < timeout;
      wait = Math.min(90, wait * 1.5)
    ) {
      await pause(wait);
      const now = await evalNow(poll, 2500, maxChars, browser);
      if (now !== "__ZIP_WAIT__") return now;
    }
    return `JS_ERR: The script was still waiting after ${Math.round(timeout / 1000)} s.`;
  }
  async function evalNow(
    code,
    timeout = 8000,
    maxChars = 24000,
    browser = null,
  ) {
    if (!code || typeof code !== "string") throw Error("Missing JS code.");
    const wrapped = wrapJs(code);
    const customEval =
      typeof customExec === "function" ? customExec : customExec?.evalRaw;
    if (customEval) {
      const out = String((await customEval(wrapped)) ?? "");
      return out.length > maxChars
        ? out.slice(0, maxChars) + "…[truncated]"
        : out;
    }
    if (link) {
      const r = await linkEval(wrapped, maxChars, false);
      if (r) return r.raw;
    }
    const appName = await resolveBrowser(browser);
    if (appName === "Safari" && safariOsaBlocked) {
      return "ERR_SAFARI_JS: Safari Apple Events unavailable — use vision + desktop(read_ui/click/type/keys).";
    }
    if (typeof fastEval === "function" && appName === "Google Chrome") {
      try {
        const fastOut = await fastEval(wrapped);
        if (typeof fastOut === "string" && fastOut.length > 0) {
          return fastOut.length > maxChars
            ? fastOut.slice(0, maxChars) + "…[truncated]"
            : fastOut;
        }
      } catch {}
    }
    if (typeof fastSafariEval === "function" && appName === "Safari") {
      try {
        const fastOut = await fastSafariEval(wrapped);
        if (typeof fastOut === "string" && fastOut.length > 0) {
          return fastOut.length > maxChars
            ? fastOut.slice(0, maxChars) + "…[truncated]"
            : fastOut;
        }
      } catch {}
    }
    const script =
      appName === "Safari"
        ? `
      on run argv
        set jsCode to item 1 of argv
        tell application "Safari"
          if (count of windows) = 0 then return "ERR: no Safari window"
          try
            return do JavaScript jsCode in current tab of front window
          on error errMsg
            return "ERR_SAFARI_JS: " & errMsg
          end try
        end tell
      end run
    `
        : `
      on run argv
        set jsCode to item 1 of argv
        tell application "Google Chrome"
          if (count of windows) = 0 then return "ERR: no Chrome window"
          return execute active tab of front window javascript jsCode
        end tell
      end run
    `;
    const out = await osa(script, [wrapped], timeout, appName);
    return out.length > maxChars
      ? out.slice(0, maxChars) + "…[truncated]"
      : out;
  }
  async function locateEl({ selector, text, input = false } = {}) {
    const js = `
      const sel = ${JSON.stringify(selector || "")};
      let txt = ${JSON.stringify((text || "").toLowerCase().trim())};
      const wantInput = ${Boolean(input)};
      const visibleBox = (n) => {
        if (!n || !n.getBoundingClientRect) return null;
        if (n.disabled || n.type === "hidden") return null;
        let r = n.getBoundingClientRect();
        if (r.width >= 4 && r.height >= 4) {
          try {
            const cs = getComputedStyle(n);
            if (cs.display === "none" || cs.visibility === "hidden" || parseFloat(cs.opacity || "1") <= 0) return null;
          } catch {}
          return { node: n, r };
        }
        return null;
      };
      const queryAllDeep = (s) => {
        const res = [];
        const walk = (root) => {
          try { for (const n of root.querySelectorAll(s)) res.push(n); } catch {}
          for (const el of root.querySelectorAll("*")) {
            if (el.shadowRoot) walk(el.shadowRoot);
          }
        };
        walk(document);
        return res;
      };
      let el = null;
      if (sel) {
        const all = queryAllDeep(sel);
        el = all.find(visibleBox) || all[0] || null;
        if (!el && !txt && !wantInput && /^[a-z0-9 _\\-]+$/i.test(sel.trim())) txt = sel.trim().toLowerCase();
      } else if (wantInput) {
        el = (document.activeElement && document.activeElement !== document.body && visibleBox(document.activeElement))
          ? document.activeElement
          : queryAllDeep('.mq-editable-field,math-field,[role=dialog] input,[role=dialog] textarea,.modal.show input,.cm-content,[contenteditable=true],textarea,input').find(visibleBox) || null;
      }
      if (!el && txt) {
        const primarySel = 'button,a,input[type=submit],input[type=button],[role=button],[role=menuitem],[role=treeitem],[role=option],[data-aim-target]';
        const overlayRoots = queryAllDeep('[role=dialog],[role=alertdialog],.modal.show,[role=menu],.dropdown-menu.show').filter(visibleBox);
        const overlayPrimary = overlayRoots.flatMap(r => [...r.querySelectorAll(primarySel)]);
        const primary = queryAllDeep(primarySel);
        const secondary = queryAllDeep('[tabindex],li,div,span');
        const pickSmallest = (list) => {
          let best = null, bestArea = Infinity;
          for (const n of list) {
            const vb = visibleBox(n);
            if (!vb) continue;
            const area = vb.r.width * vb.r.height;
            if (area < bestArea) { best = n; bestArea = area; }
          }
          return best;
        };
        const matchExact = (arr) => {
          const strict = arr.filter(n => {
            if (!visibleBox(n)) return false;
            const raw = (n.innerText || n.getAttribute('aria-label') || n.value || '').trim().toLowerCase();
            return raw === txt;
          });
          if (strict.length) return pickSmallest(strict);
          const byLine = arr.filter(n => {
            if (!visibleBox(n)) return false;
            const raw = (n.innerText || n.getAttribute('aria-label') || n.value || '').trim().toLowerCase();
            return raw.split(/\\n+/).map(s => s.trim()).filter(Boolean).includes(txt);
          });
          return pickSmallest(byLine);
        };
        const matchPartial = (arr) => pickSmallest(arr.filter(n => {
          if (!visibleBox(n)) return false;
          const t = (n.innerText || n.getAttribute('aria-label') || n.value || '').trim().toLowerCase();
          return t.includes(txt) && t.length < 100;
        }));
        el = matchExact(overlayPrimary) || matchPartial(overlayPrimary) || matchExact(primary) || matchPartial(primary) || matchExact(secondary) || matchPartial(secondary);
      }
      if (!el) return { found: false };
      const hit = visibleBox(el) || { node: el, r: el.getBoundingClientRect() };
      const showEl = (n) => {
        const b = n.getBoundingClientRect();
        const x = b.left + b.width / 2, y = b.top + b.height / 2;
        const inside = b.top >= 0 && b.left >= 0 && b.bottom <= (window.innerHeight || 0) && b.right <= (window.innerWidth || 0);
        const at = inside && typeof document.elementFromPoint === "function" ? document.elementFromPoint(x, y) : null;
        if (!at || !(n.contains(at) || at.contains(n))) n.scrollIntoView({ behavior: "instant", block: "center", inline: "nearest" });
      };
      showEl(hit.node);
      const r = hit.node.getBoundingClientRect();
      const cx = wantInput ? Math.round(r.left + Math.min(r.width / 2, 180)) : Math.round(r.left + r.width / 2);
      const cy = wantInput ? Math.round(r.top + Math.min(r.height / 2, 48)) : Math.round(r.top + r.height / 2);
      const opts = { bubbles: true, cancelable: true, composed: true, view: window, clientX: cx, clientY: cy, pointerId: 1, pointerType: "mouse" };
      hit.node.dispatchEvent(new PointerEvent("pointerover", opts));
      hit.node.dispatchEvent(new PointerEvent("pointerenter", { ...opts, bubbles: false }));
      hit.node.dispatchEvent(new MouseEvent("mouseover", opts));
      hit.node.dispatchEvent(new MouseEvent("mouseenter", { ...opts, bubbles: false }));
      hit.node.dispatchEvent(new PointerEvent("pointermove", opts));
      hit.node.dispatchEvent(new MouseEvent("mousemove", opts));
      ${GEOMETRY_JS}
      const in_viewport = r.width >= 2 && r.height >= 2 && cx >= 1 && cy >= 1 && cx <= (window.innerWidth || 0) - 1 && cy <= (window.innerHeight || 0) - 1;
      const label = (el.innerText || el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.value || '').replace(/\\s+/g, ' ').trim().slice(0, 32);
      return { found: true, in_viewport, cx, cy, ...geometry, label };
    `;
    const appName = await resolveBrowser();
    const { bounds, raw } = await evalJsWithBounds(js, 8000, 24000, appName);
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { found: false };
    }
    if (!parsed?.found || parsed.cx == null || parsed.cy == null) {
      return { found: false };
    }
    const screenPt = computeBrowserScreenPoint(
      parsed,
      bounds,
      defaultTargetBounds,
    );
    if (screenPt) {
      parsed.screen_x = screenPt.screen_x;
      parsed.screen_y = screenPt.screen_y;
    }
    parsed.browser = appName;
    return parsed;
  }
  async function clickEl({
    selector,
    selectors,
    text,
    clicks = 1,
    wait_ms = 220,
    wait_ready_ms = 0,
    skipPreview = false,
    signal = null,
  } = {}) {
    const nClicks = Math.min(50, Math.max(1, Number(clicks) || 1));
    const waitReadyMs = Math.min(15000, Math.max(0, Number(wait_ready_ms) || 0));
    const batch = Array.isArray(selectors)
      ? selectors.filter((s) => typeof s === "string" && s.trim()).slice(0, 100)
      : [];
    const js = `
      const sel = ${JSON.stringify(selector || "")};
      const batch = ${JSON.stringify(batch)};
      let txt = ${JSON.stringify((text || "").toLowerCase().trim())};
      const nClicks = ${nClicks};
      const waitReadyMs = ${waitReadyMs};
      const isDisabled = (n) => !!(n && (n.disabled || (n.getAttribute && n.getAttribute("aria-disabled") === "true")));
      const visibleBox = (n) => {
        if (!n || !n.getBoundingClientRect) return null;
        let r = n.getBoundingClientRect();
        if (r.width >= 4 && r.height >= 4) return { node: n, r };
        for (const c of n.children || []) {
          const cr = c.getBoundingClientRect();
          if (cr.width >= 4 && cr.height >= 4) return { node: c, r: cr };
        }
        return null;
      };
      const queryAllDeep = (selector) => {
        const res = [];
        const walk = (root) => {
          try { for (const n of root.querySelectorAll(selector)) res.push(n); } catch {}
          for (const el of root.querySelectorAll("*")) {
            if (el.shadowRoot) walk(el.shadowRoot);
          }
        };
        walk(document);
        return res;
      };
      const queryDeep = (selector, strictReady = false) => {
        const all = queryAllDeep(selector);
        const vis = all.find((n) => {
          if (!visibleBox(n) || isDisabled(n)) return false;
          try {
            const cs = getComputedStyle(n);
            return cs.display !== "none" && cs.visibility !== "hidden" && parseFloat(cs.opacity || "1") > 0.05;
          } catch { return true; }
        });
        if (strictReady) return vis || null;
        return vis || all.find((n) => visibleBox(n) && !isDisabled(n)) || all.find((n) => !isDisabled(n)) || all[0] || null;
      };
      const showEl = (n) => {
        const b = n.getBoundingClientRect();
        const x = b.left + b.width / 2, y = b.top + b.height / 2;
        const inside = b.top >= 0 && b.left >= 0 && b.bottom <= (window.innerHeight || 0) && b.right <= (window.innerWidth || 0);
        const at = inside && typeof document.elementFromPoint === "function" ? document.elementFromPoint(x, y) : null;
        if (!at || !(n.contains(at) || at.contains(n))) n.scrollIntoView({ behavior: "instant", block: "center", inline: "nearest" });
      };
      const fireClick = (el, times) => {
        const hit = visibleBox(el) || { node: el, r: el.getBoundingClientRect() };
        showEl(hit.node);
        const r = hit.node.getBoundingClientRect();
        const cx = r.left + r.width / 2;
        const cy = r.top + r.height / 2;
        const opts = { bubbles: true, cancelable: true, composed: true, view: window, clientX: cx, clientY: cy, button: 0, buttons: 1, isPrimary: true, pointerId: 1, pointerType: "mouse" };
        const upOpts = { ...opts, buttons: 0 };
        for (let i = 0; i < times; i++) {
          hit.node.dispatchEvent(new PointerEvent("pointerdown", opts));
          hit.node.dispatchEvent(new MouseEvent("mousedown", opts));
          hit.node.dispatchEvent(new PointerEvent("pointerup", upOpts));
          hit.node.dispatchEvent(new MouseEvent("mouseup", upOpts));
          if (typeof el.click === "function") el.click();
          else hit.node.dispatchEvent(new MouseEvent("click", upOpts));
        }
        if (typeof el.focus === "function") el.focus();
      ${GEOMETRY_JS}
        return { cx: Math.round(cx), cy: Math.round(cy), ...geometry };
      };
      if (batch.length) {
        let hitCount = 0;
        let lastPt = null;
        for (const s of batch) {
          let el = null;
          try { el = queryDeep(s); } catch {}
          if (el) { lastPt = fireClick(el, nClicks); hitCount++; }
        }
        return { clicked: hitCount > 0, count: hitCount, requested: batch.length, ...(lastPt || {}) };
      }
      const findTarget = (strictReady) => {
        let found = null;
        if (sel) {
          try { found = queryDeep(sel, strictReady); } catch {}
          if (!found && !txt && /^[a-z0-9 _\\-]+$/i.test(sel.trim())) txt = sel.trim().toLowerCase();
        }
        if (!found && txt) {
          const primarySel = 'button,a,input[type=submit],input[type=button],[role=button],[role=menuitem],[role=treeitem],[role=option],[data-aim-target]';
          const overlayRoots = queryAllDeep('[role=dialog],[role=alertdialog],.modal.show,[role=menu],.dropdown-menu.show').filter(visibleBox);
          const overlayPrimary = overlayRoots.flatMap(r => [...r.querySelectorAll(primarySel)]);
          const primary = queryAllDeep(primarySel);
          const secondary = queryAllDeep('[tabindex],li,div,span');
          const okNode = (n) => !!visibleBox(n) && (!strictReady || !isDisabled(n));
          const pickSmallest = (list) => {
            let best = null, bestArea = Infinity;
            for (const n of list) {
              if (!okNode(n)) continue;
              const vb = visibleBox(n);
              const area = vb.r.width * vb.r.height;
              if (area < bestArea) { best = n; bestArea = area; }
            }
            return best;
          };
          const matchExact = (arr) => {
            const strict = arr.filter(n => {
              if (!okNode(n)) return false;
              const raw = (n.innerText || n.getAttribute('aria-label') || n.value || '').trim().toLowerCase();
              return raw === txt;
            });
            if (strict.length) return pickSmallest(strict);
            const byLine = arr.filter(n => {
              if (!okNode(n)) return false;
              const raw = (n.innerText || n.getAttribute('aria-label') || n.value || '').trim().toLowerCase();
              const lines = raw.split(/\\n+/).map(s => s.trim()).filter(Boolean);
              return lines.includes(txt);
            });
            return pickSmallest(byLine);
          };
          const matchPartial = (arr) => pickSmallest(arr.filter(n => {
            if (!okNode(n)) return false;
            const t = (n.innerText || n.getAttribute('aria-label') || n.value || '').trim().toLowerCase();
            return t.includes(txt) && t.length < 100 && !new RegExp('[a-z0-9]_' + txt.replace(/[.*+?^$()|[\\]\\\\]/g, '\\\\$&')).test(t);
          }));
          found = matchExact(overlayPrimary) || matchPartial(overlayPrimary) || matchExact(primary) || matchPartial(primary) || matchExact(secondary) || matchPartial(secondary);
        }
        return found;
      };
      const commitClick = (el, waitedMs) => {
        const preLines = (document.body ? (document.body.innerText || "") : "")
          .split(/\\n+/).map(s => s.trim()).filter(s => s.length >= 2).slice(0, 260);
        const preUrl = location.href;
        const anchor = el.closest ? el.closest("a[target]") : null;
        const _newTab = Boolean(anchor && anchor.target && !/^_(self|top|parent)$/i.test(anchor.target));
        ${WATCH_JS}
        const pt = fireClick(el, nClicks);
        return { clicked: true, _newTab, clicks: nClicks, ...(waitedMs > 0 ? { waited_ready_ms: waitedMs } : {}), tag: el.tagName.toLowerCase(), text: (el.innerText || "").trim().slice(0, 60), _preLines: preLines, _preUrl: preUrl, ...pt };
      };
      const elNow = findTarget(waitReadyMs > 0);
      if (elNow) return commitClick(elNow, 0);
      if (waitReadyMs > 0) {
        return new Promise((resolve) => {
          const t0 = Date.now();
          let done = false;
          let obs = null, iv = null, to = null;
          const finish = (val) => {
            if (done) return;
            done = true;
            try { if (obs) obs.disconnect(); } catch {}
            if (iv) clearInterval(iv);
            if (to) clearTimeout(to);
            if (window.__zipArmCancel === cancel) delete window.__zipArmCancel;
            resolve(val);
          };
          const cancel = () => finish({ clicked: false, cancelled: true, error: "Cancelled while waiting for element." });
          window.__zipArmCancel = cancel;
          const probe = () => {
            const ready = findTarget(true);
            if (ready) finish(commitClick(ready, Date.now() - t0));
          };
          try {
            obs = new MutationObserver(probe);
            obs.observe(document.documentElement || document, { subtree: true, childList: true, attributes: true, attributeFilter: ["disabled", "aria-disabled", "style", "class", "hidden"] });
          } catch {}
          iv = setInterval(probe, 16);
          to = setTimeout(() => finish({ clicked: false, error: "Element did not become ready within " + waitReadyMs + "ms" }), waitReadyMs);
          probe();
        });
      }
      return { clicked: false, error: "Element not found" };
    `;
    const { bounds, raw } = await evalJsWithBounds(
      js,
      Math.max(8000, waitReadyMs + 3000),
      24000,
      null,
      signal,
    );
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { raw };
    }
    const preLineSet = new Set(
      Array.isArray(parsed?._preLines) ? parsed._preLines : [],
    );
    const preUrl = parsed?._preUrl;
    const opensTab = parsed?._newTab === true;
    if (parsed && typeof parsed === "object") {
      delete parsed._preLines;
      delete parsed._preUrl;
      delete parsed._newTab;
    }
    const screenPt = computeBrowserScreenPoint(
      parsed,
      bounds,
      defaultTargetBounds,
    );
    if (screenPt) {
      parsed.screen_x = screenPt.screen_x;
      parsed.screen_y = screenPt.screen_y;
    }
    const diffAdded = (txt) => {
      if (!txt || !preLineSet.size) return "";
      const added = [];
      for (const line of String(txt).split(/\n+/)) {
        const s = line.trim();
        if (s.length >= 2 && !preLineSet.has(s)) added.push(s);
        if (added.length >= 16) break;
      }
      return added.join("\n").slice(0, 900);
    };
    if (parsed?.clicked && wait_ms > 0) {
      const before = seenTabs;
      const reacted = await settle(preUrl, {
        maxMs: Math.max(1100, Math.min(4000, Number(wait_ms) || 0)),
        idleMs: skipPreview ? 120 : 240,
      });
      if (opensTab || !reacted) {
        const opened = await followNewTab(before);
        if (opened) {
          parsed.opened_tab = opened;
          parsed.url = opened.url;
        }
      }
      const after = skipPreview ? null : await preview();
      if (after) {
        const added = diffAdded(after.text);
        if (after.modals?.length) parsed.after_modals = after.modals;
        if (added) parsed.added_text = added;
        if (after.text) {
          parsed.after_text =
            after.text.length > 1600
              ? after.text.slice(0, 950) + "\n...\n" + after.text.slice(-650)
              : after.text;
        }
        if (after.url) parsed.url = after.url;
      }
    }
    return parsed;
  }
  async function sendKeys({
    text = "",
    keys = null,
    submit = false,
    enter = false,
    wait_ms = 120,
    skipPreview = false,
  } = {}) {
    const keyList = Array.isArray(keys) ? keys.map(String) : null;
    const js = `
      const str = ${JSON.stringify(String(text || ""))};
      const keyList = ${JSON.stringify(keyList)};
      const doSubmit = ${Boolean(submit || enter)};
      const target = document.activeElement && document.activeElement !== document.body ? document.activeElement : document.body;
      const _preUrl = location.href;
      ${WATCH_JS}
      const SPECIAL = { backspace: ["Backspace", 8], tab: ["Tab", 9], enter: ["Enter", 13], return: ["Enter", 13], escape: ["Escape", 27], esc: ["Escape", 27], space: ["Space", 32], pageup: ["PageUp", 33], pagedown: ["PageDown", 34], end: ["End", 35], home: ["Home", 36], arrowleft: ["ArrowLeft", 37], arrowup: ["ArrowUp", 38], arrowright: ["ArrowRight", 39], arrowdown: ["ArrowDown", 40], delete: ["Delete", 46] };
      const MOD_NAMES = new Set(["cmd", "command", "meta", "super", "ctrl", "control", "alt", "option", "opt", "shift"]);
      const fire = (key, code, keyCode, mods = {}) => {
        const hasMod = Boolean(mods.metaKey || mods.ctrlKey || mods.altKey);
        const charCode = !hasMod && key.length === 1 ? key.charCodeAt(0) : 0;
        const init = {
          key,
          code,
          keyCode,
          which: keyCode,
          charCode,
          metaKey: Boolean(mods.metaKey),
          ctrlKey: Boolean(mods.ctrlKey),
          altKey: Boolean(mods.altKey),
          shiftKey: Boolean(mods.shiftKey),
          bubbles: true,
          cancelable: true,
          composed: true,
        };
        target.dispatchEvent(new KeyboardEvent("keydown", init));
        if (!hasMod && key.length === 1) target.dispatchEvent(new KeyboardEvent("keypress", init));
        target.dispatchEvent(new KeyboardEvent("keyup", init));
      };
      const normSpecial = (raw) => {
        const stripped = raw.startsWith("{") && raw.endsWith("}") ? raw.slice(1, -1) : raw;
        return SPECIAL[stripped.toLowerCase()] || null;
      };
      const parseChord = (raw) => {
        if (!raw || typeof raw !== "string" || !raw.includes("+")) return null;
        const parts = raw.split("+").map((p) => p.trim()).filter(Boolean);
        if (parts.length < 2) return null;
        const mods = { metaKey: false, ctrlKey: false, altKey: false, shiftKey: false };
        const rest = [];
        for (const p of parts) {
          const lp = p.toLowerCase();
          if (lp === "cmd" || lp === "command" || lp === "meta" || lp === "super") mods.metaKey = true;
          else if (lp === "ctrl" || lp === "control") mods.ctrlKey = true;
          else if (lp === "alt" || lp === "option" || lp === "opt") mods.altKey = true;
          else if (lp === "shift") mods.shiftKey = true;
          else rest.push(p);
        }
        if (!(mods.metaKey || mods.ctrlKey || mods.altKey || mods.shiftKey) || rest.length !== 1) return null;
        return { key: rest[0], mods };
      };
      const tokens = keyList && keyList.length
        ? keyList
        : (parseChord(str.trim()) || normSpecial(str.trim())
            ? [str.trim()]
            : (str.match(/\\{(?:Backspace|Tab|Enter|Return|Escape|Esc|Space|PageUp|PageDown|End|Home|ArrowLeft|ArrowUp|ArrowRight|ArrowDown|Delete)\\}|\\b(?:Backspace|Tab|Enter|Return|Escape|PageUp|PageDown|End|Home|ArrowLeft|ArrowUp|ArrowRight|ArrowDown|Delete)\\b|./gi) || []));
      const hasSpecial = tokens.some((t) => {
        if (parseChord(t)) return true;
        const s = t.startsWith("{") && t.endsWith("}") ? t.slice(1, -1) : t;
        return Boolean(SPECIAL[s.toLowerCase()]) && (t.startsWith("{") || t.length > 1);
      });
      for (const rawTok of tokens) {
        const chord = parseChord(rawTok);
        if (chord) {
          const sp = normSpecial(chord.key);
          if (sp) {
            fire(sp[0] === "Space" ? " " : sp[0], sp[0], sp[1], chord.mods);
          } else if (chord.key.length === 1) {
            const up = chord.key.toUpperCase();
            const kc = up.charCodeAt(0);
            const code = /^[A-Z]$/.test(up) ? "Key" + up : /^[0-9]$/.test(chord.key) ? "Digit" + chord.key : chord.key === " " ? "Space" : chord.key;
            fire(chord.mods.shiftKey ? up : chord.key.toLowerCase(), code, kc, chord.mods);
          }
          continue;
        }
        const sp = normSpecial(rawTok);
        if (sp && (rawTok.startsWith("{") || rawTok.length > 1)) {
          fire(sp[0] === "Space" ? " " : sp[0], sp[0], sp[1]);
        } else if (rawTok === " " && hasSpecial) {
          continue;
        } else if (rawTok.length === 1) {
          const up = rawTok.toUpperCase();
          const kc = up.charCodeAt(0);
          const code = /^[A-Z]$/.test(up) ? "Key" + up : /^[0-9]$/.test(rawTok) ? "Digit" + rawTok : rawTok === " " ? "Space" : rawTok;
          fire(rawTok, code, kc);
        }
      }
      if (doSubmit) fire("Enter", "Enter", 13);
      return { sent: true, _preUrl, keys: tokens.length, submit: doSubmit };
    `;
    const raw = await evalJs(js);
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { raw };
    }
    const preUrl = parsed?._preUrl;
    if (parsed && typeof parsed === "object") delete parsed._preUrl;
    if (wait_ms > 0) {
      await settle(preUrl, {
        maxMs: Math.max(submit || enter ? 1600 : 500, Number(wait_ms) || 0),
        idleMs: submit || enter ? 260 : 90,
      });
      const after = skipPreview ? null : await preview();
      if (after?.modals?.length) parsed.after_modals = after.modals;
      if (after?.text) parsed.after_text = after.text.slice(0, 1400);
      if (after?.url && after.url !== preUrl) parsed.url = after.url;
    }
    return parsed;
  }
  async function typeEl({
    selector,
    text = "",
    submit = false,
    submit_selector = "",
    replace = true,
    skipPreview = false,
    wait_ready_ms = 0,
    signal = null,
  } = {}) {
    const waitReadyMs = Math.min(15000, Math.max(0, Number(wait_ready_ms) || 0));
    const js = `
      const sel = ${JSON.stringify(selector || "")};
      const val = ${JSON.stringify(String(text))};
      const doSubmit = ${Boolean(submit)};
      const submitSel = ${JSON.stringify(String(submit_selector || ""))};
      const doReplace = ${Boolean(replace)};
      const waitReadyMs = ${waitReadyMs};
      const isLockedInput = (n) => !!(n && (n.disabled || n.readOnly || (n.getAttribute && n.getAttribute("aria-disabled") === "true")));
      const isVisibleInput = (n) => {
        if (!n || !n.getBoundingClientRect) return false;
        if (isLockedInput(n) || n.type === "hidden") return false;
        const r = n.getBoundingClientRect();
        if (r.width < 4 || r.height < 4) return false;
        try {
          const cs = getComputedStyle(n);
          return cs.display !== "none" && cs.visibility !== "hidden" && parseFloat(cs.opacity || "1") > 0.05;
        } catch { return true; }
      };
      const queryInputDeep = (selector, strictReady = false) => {
        const res = [];
        const walk = (root) => {
          try { for (const n of root.querySelectorAll(selector)) res.push(n); } catch {}
          for (const el of root.querySelectorAll("*")) {
            if (el.shadowRoot) walk(el.shadowRoot);
          }
        };
        walk(document);
        try {
          const modal =
            typeof document.querySelector === "function"
              ? document.querySelector(
                  '[role="dialog"], .modal.show, dialog[open]',
                )
              : null;
          if (modal && typeof modal.contains === "function") {
            const inside = res.find(
              (n) => modal.contains(n) && isVisibleInput(n),
            );
            if (inside) return inside;
          }
        } catch {}
        const ready = res.find(isVisibleInput);
        if (ready || strictReady) return ready || null;
        return res.find((n) => !isLockedInput(n) && n.type !== "hidden") || null;
      };
      const findLockedInput = (selector) => {
        try {
          const nodes = [...document.querySelectorAll(selector || 'input,textarea,[contenteditable="true"]')];
          return nodes.find((n) => n.type !== "hidden" && isLockedInput(n)) || null;
        } catch { return null; }
      };
      const resolveReadyEl = (strictReady) => sel
        ? queryInputDeep(sel, strictReady)
        : (document.activeElement && document.activeElement !== document.body && isVisibleInput(document.activeElement)
            ? document.activeElement
            : queryInputDeep('.mq-editable-field,math-field,[role=dialog] input,[role=dialog] textarea,.modal.show input,.cm-content,.ace_editor,.monaco-editor,.kix-appview-editor,[contenteditable=true],textarea,input', strictReady));
      const doWrite = (el, waitedMs) => {
      const mqEl = (el.matches && el.matches(".mq-editable-field")) ? el : (el.closest ? el.closest(".mq-editable-field") : null);
      const mlEl = el.tagName === "MATH-FIELD" ? el : (el.closest ? el.closest("math-field") : null);
      const findCm6View = (node) => {
        const checkObj = (obj) => {
          if (!obj || typeof obj !== "object") return null;
          if (obj.state && obj.state.doc && typeof obj.dispatch === "function") return obj;
          if (obj.view && obj.view.state && obj.view.state.doc && typeof obj.view.dispatch === "function") return obj.view;
          return null;
        };
        const candidates = [];
        let cur = node;
        for (let i = 0; cur && i < 6; i++) {
          candidates.push(cur);
          cur = cur.parentElement;
        }
        const ed = node.closest ? node.closest(".cm-editor") : null;
        if (ed && !candidates.includes(ed)) candidates.push(ed);
        const content = ed && ed.querySelector ? ed.querySelector(".cm-content") : null;
        if (content && !candidates.includes(content)) candidates.unshift(content);
        for (const c of candidates) {
          const direct = checkObj(c.cmView) || checkObj(c.cmTile) || checkObj(c.view) || checkObj(c.editorView);
          if (direct) return { view: direct, hostEl: c };
          try {
            for (const k of Object.keys(c)) {
              const v = c[k];
              const found = checkObj(v);
              if (found) return { view: found, hostEl: c };
            }
          } catch {}
        }
        return null;
      };
      const cm6 = findCm6View(el);
      if (cm6 && cm6.view) {
        const view = cm6.view;
        if (typeof view.focus === "function") view.focus();
        const docLen = view.state.doc.length;
        if (doReplace) {
          view.dispatch({ changes: { from: 0, to: docLen, insert: val }, selection: { anchor: val.length } });
        } else {
          const mainSel = view.state.selection && view.state.selection.main ? view.state.selection.main : { from: docLen, to: docLen };
          view.dispatch({ changes: { from: mainSel.from, to: mainSel.to, insert: val }, selection: { anchor: mainSel.from + val.length } });
        }
        const newDoc = String(view.state.doc.toString());
        const r = el.getBoundingClientRect ? el.getBoundingClientRect() : { left: 0, top: 0, width: 0, height: 0 };
      ${GEOMETRY_JS}
        return {
          typed: true,
          tag: "codemirror6",
          method: "codemirror6",
          length: val.length,
          doc_length: newDoc.length,
          lines: view.state.doc.lines || newDoc.split("\\n").length,
          cx: r.width > 1 ? Math.round(r.left + Math.min(r.width / 2, 180)) : null,
          cy: r.height > 1 ? Math.round(r.top + Math.min(r.height / 2, 48)) : null,
          ...geometry,
          preview: newDoc.slice(0, 240)
        };
      }
      const cmOpaque = (el.matches && el.matches(".cm-content, .cm-editor")) ? el : (el.closest ? el.closest(".cm-editor") : null);
      if (cmOpaque) {
        const cmTarget = (cmOpaque.querySelector && cmOpaque.querySelector(".cm-content")) || cmOpaque;
        try { cmTarget.focus(); } catch {}
        const r = cmTarget.getBoundingClientRect ? cmTarget.getBoundingClientRect() : { left: 200, top: 200, width: 400, height: 300 };
      ${GEOMETRY_JS}
        return {
          typed: false,
          needs_native_paste: true,
          tag: "codemirror6",
          editor: "codemirror6_native_paste",
          cx: Math.round(r.left + Math.min(Math.max(40, r.width * 0.35), 260)),
          cy: Math.round(r.top + Math.min(Math.max(40, r.height * 0.3), 180)),
          ...geometry,
        };
      }
      const aceHost = el.closest ? el.closest(".ace_editor") : null;
      if (aceHost && aceHost.env && aceHost.env.editor) {
        const ed = aceHost.env.editor;
        if (typeof ed.focus === "function") ed.focus();
        if (doReplace && typeof ed.setValue === "function") ed.setValue(val, 1);
        else if (typeof ed.insert === "function") ed.insert(val);
        const newDoc = typeof ed.getValue === "function" ? String(ed.getValue()) : val;
        const r = aceHost.getBoundingClientRect ? aceHost.getBoundingClientRect() : { left: 0, top: 0, width: 0, height: 0 };
        return {
          typed: true,
          tag: "ace",
          method: "ace",
          length: val.length,
          doc_length: newDoc.length,
          cx: r.width > 1 ? Math.round(r.left + Math.min(r.width / 2, 180)) : null,
          cy: r.height > 1 ? Math.round(r.top + Math.min(r.height / 2, 48)) : null,
          preview: newDoc.slice(0, 240)
        };
      }
      const monacoHost = el.closest ? el.closest(".monaco-editor") : null;
      if (monacoHost && window.monaco && window.monaco.editor && typeof window.monaco.editor.getModels === "function") {
        const models = window.monaco.editor.getModels();
        if (models && models[0] && typeof models[0].setValue === "function") {
          const prev = typeof models[0].getValue === "function" ? models[0].getValue() : "";
          models[0].setValue(doReplace ? val : prev + val);
          const newDoc = models[0].getValue();
          return { typed: true, tag: "monaco", method: "monaco", length: val.length, doc_length: newDoc.length, preview: newDoc.slice(0, 240) };
        }
      }
      let method = "value";
      let preview = "";
      if (mqEl && window.MathQuill) {
        const MQ = typeof window.MathQuill.getInterface === "function" ? window.MathQuill.getInterface(2) : window.MathQuill;
        const mf = MQ && typeof MQ.MathField === "function" ? MQ.MathField(mqEl) : null;
        if (mf) {
          mf.focus();
          if (doReplace && typeof mf.latex === "function") mf.latex(val);
          else if (typeof mf.write === "function") mf.write(val);
          else if (typeof mf.typedText === "function") mf.typedText(val);
          const ta = mqEl.querySelector("textarea");
          if (ta) ta.dispatchEvent(new Event("input", { bubbles: true }));
          method = "mathquill";
          preview = typeof mf.latex === "function" ? String(mf.latex()) : (mqEl.innerText || "");
          if (doSubmit) {
            const kTarget = ta || mqEl;
            const ev = { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true };
            kTarget.dispatchEvent(new KeyboardEvent("keydown", ev));
            kTarget.dispatchEvent(new KeyboardEvent("keypress", ev));
            kTarget.dispatchEvent(new KeyboardEvent("keyup", ev));
          }
          const r = mqEl.getBoundingClientRect ? mqEl.getBoundingClientRect() : { left: 0, top: 0, width: 0, height: 0 };
          return {
            typed: true,
            tag: "mathquill",
            method,
            length: val.length,
            cx: r.width > 1 ? Math.round(r.left + Math.min(r.width / 2, 180)) : null,
            cy: r.height > 1 ? Math.round(r.top + Math.min(r.height / 2, 48)) : null,
            ...geometry,
            preview: preview.slice(0, 180)
          };
        }
      }
      if (mlEl) {
        mlEl.focus();
        if (doReplace && typeof mlEl.setValue === "function") mlEl.setValue(val);
        else if (typeof mlEl.insert === "function") mlEl.insert(val);
        else mlEl.value = doReplace ? val : (mlEl.value || "") + val;
        mlEl.dispatchEvent(new Event("input", { bubbles: true }));
        mlEl.dispatchEvent(new Event("change", { bubbles: true }));
        method = "mathlive";
        preview = String(mlEl.value || "");
        if (doSubmit) {
          const ev = { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true };
          mlEl.dispatchEvent(new KeyboardEvent("keydown", ev));
          mlEl.dispatchEvent(new KeyboardEvent("keyup", ev));
        }
        const r = mlEl.getBoundingClientRect ? mlEl.getBoundingClientRect() : { left: 0, top: 0, width: 0, height: 0 };
        return {
          typed: true,
          tag: "math-field",
          method,
          length: val.length,
          cx: r.width > 1 ? Math.round(r.left + Math.min(r.width / 2, 180)) : null,
          cy: r.height > 1 ? Math.round(r.top + Math.min(r.height / 2, 48)) : null,
          ...geometry,
          preview: preview.slice(0, 180)
        };
      }
      el.focus();
      if ("value" in el && el.tagName !== "DIV") {
        const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
        const nextVal = doReplace ? val : (el.value || "") + val;
        if (setter) setter.call(el, nextVal);
        else el.value = nextVal;
        try {
          el.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true, data: nextVal, inputType: "insertText" }));
        } catch {
          el.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
        }
        el.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
      } else {
        const beforeText = el.innerText || "";
        if (doReplace) {
          el.dispatchEvent(new KeyboardEvent("keydown", { key: "a", code: "KeyA", keyCode: 65, which: 65, metaKey: true, bubbles: true, cancelable: true }));
          document.execCommand("selectAll", false, null);
        }
        let pasted = false;
        try {
          const dt = new DataTransfer();
          dt.setData("text/plain", val);
          const ev = new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: dt });
          el.dispatchEvent(ev);
          pasted = ev.defaultPrevented || (el.innerText || "") !== beforeText;
        } catch {}
        if (pasted) {
          method = "paste";
        } else {
          const inserted = document.execCommand("insertText", false, val);
          const afterText = el.innerText || "";
          if (!inserted && afterText === beforeText && val.length > 0) {
            const r2 = el.getBoundingClientRect ? el.getBoundingClientRect() : { left: 0, top: 0, width: 0, height: 0 };
      ${GEOMETRY_JS}
            return {
              typed: false,
              needs_native_paste: true,
              reason: "dom_insert_ignored",
              cx: r2.width > 1 ? Math.round(r2.left + Math.min(r2.width / 2, 180)) : null,
              cy: r2.height > 1 ? Math.round(r2.top + Math.min(r2.height / 2, 48)) : null,
              ...geometry,
            };
          }
          method = "execCommand";
        }
      }
      const doSubmitNow = (el, waitedMs, method, _preUrl) => {
        if (doSubmit) {
          ${WATCH_JS}
          const ev = { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true, composed: true };
          el.dispatchEvent(new KeyboardEvent("keydown", ev));
          el.dispatchEvent(new KeyboardEvent("keypress", ev));
          el.dispatchEvent(new KeyboardEvent("keyup", ev));
          if (el.form && typeof el.form.requestSubmit === "function") {
            try { el.form.requestSubmit(); } catch {}
          } else if (submitSel) {
            try {
              const btn = document.querySelector(submitSel);
              if (btn && !btn.disabled && typeof btn.click === "function") btn.click();
            } catch {}
          }
        }
        const r = el.getBoundingClientRect ? el.getBoundingClientRect() : { left: 0, top: 0, width: 0, height: 0 };
        ${GEOMETRY_JS}
        return {
          typed: true,
          _preUrl,
          ...(waitedMs > 0 ? { waited_ready_ms: waitedMs } : {}),
          tag: el.tagName.toLowerCase(),
          method,
          length: val.length,
          cx: r.width > 1 ? Math.round(r.left + Math.min(r.width / 2, 180)) : null,
          cy: r.height > 1 ? Math.round(r.top + Math.min(r.height / 2, 48)) : null,
          ...geometry,
          preview: ("value" in el && el.tagName !== "DIV" ? String(el.value) : (el.innerText || "")).slice(0, 180)
        };
      };
      const _preUrl = location.href;
      if (waitReadyMs > 0 && doSubmit) {
        return new Promise((res) => setTimeout(() => res(doSubmitNow(el, waitedMs, method, _preUrl)), 25));
      }
      return doSubmitNow(el, waitedMs, method, _preUrl);
      };
      const elNow = resolveReadyEl(waitReadyMs > 0);
      const opaqueDocs = !elNow
        ? (queryInputDeep('.kix-appview-editor,.kix-page-paginated,canvas.kix-canvas-tile-content') || null)
        : ((elNow.closest && elNow.closest('.kix-appview-editor')) || (typeof elNow.className === 'string' && /kix-/.test(elNow.className)) ? elNow : null);
      if (opaqueDocs) {
        const r = opaqueDocs.getBoundingClientRect ? opaqueDocs.getBoundingClientRect() : { left: 200, top: 200, width: 600, height: 400 };
      ${GEOMETRY_JS}
        return {
          typed: false,
          needs_native_paste: true,
          reason: "google_docs_canvas",
          cx: Math.round(r.left + Math.min(r.width * 0.5, 360)),
          cy: Math.round(r.top + Math.min(r.height * 0.35, 220)),
          ...geometry,
        };
      }
      if (elNow) return doWrite(elNow, 0);
      if (waitReadyMs > 0) {
        return new Promise((resolve) => {
          const t0 = Date.now();
          let done = false;
          let obs = null, iv = null, to = null;
          const finish = (res) => {
            if (done) return;
            done = true;
            try { if (obs) obs.disconnect(); } catch {}
            if (iv) clearInterval(iv);
            if (to) clearTimeout(to);
            if (window.__zipArmCancel === cancel) delete window.__zipArmCancel;
            resolve(res);
          };
          const cancel = () => finish({ typed: false, cancelled: true, error: "Cancelled while waiting for input to unlock." });
          window.__zipArmCancel = cancel;
          const probe = () => {
            const ready = resolveReadyEl(true);
            if (ready) finish(doWrite(ready, Date.now() - t0));
          };
          try {
            obs = new MutationObserver(probe);
            obs.observe(document.documentElement || document, { subtree: true, childList: true, attributes: true, attributeFilter: ["disabled", "readonly", "aria-disabled", "style", "class", "hidden"] });
          } catch {}
          iv = setInterval(probe, 16);
          to = setTimeout(() => finish({ typed: false, disabled: true, error: "Input did not unlock within " + waitReadyMs + "ms" }), waitReadyMs);
          probe();
        });
      }
      if (findLockedInput(sel)) {
        return { typed: false, disabled: true, error: "Input is currently disabled/locked; pass wait_ready_ms (e.g. 8000) to submit automatically the millisecond it unlocks." };
      }
      return { typed: false, error: "Input element not found" };
    `;
    const { bounds, raw } = await evalJsWithBounds(
      js,
      Math.max(8000, waitReadyMs + 3000),
      24000,
      null,
      signal,
    );
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { raw };
    }
    const screenPt = computeBrowserScreenPoint(
      parsed,
      bounds,
      defaultTargetBounds,
    );
    if (screenPt) {
      parsed.screen_x = screenPt.screen_x;
      parsed.screen_y = screenPt.screen_y;
    }
    if (parsed?.typed && submit) {
      await settle(parsed._preUrl, {
        maxMs: skipPreview ? 320 : 3800,
        idleMs: skipPreview ? 120 : 340,
        waitBusy: !skipPreview,
      });
      const after = skipPreview ? null : await preview();
      if (after?.modals?.length) parsed.after_modals = after.modals;
      if (after?.text) parsed.after_text = after.text.slice(0, 1600);
      if (after?.url) parsed.url = after.url;
    }
    if (parsed && typeof parsed === "object") delete parsed._preUrl;
    return parsed;
  }
  async function readPage(targetBounds = null) {
    const js = `
      ${RICH_TEXT_FN_JS}
      const vw = window.innerWidth || 1, vh = window.innerHeight || 1;
      const bodyStripped = document.body ? __zipRichText(document.body, 5200, true) : "";
      const raw = bodyStripped.length >= 120 ? bodyStripped : (document.body ? __zipRichText(document.body, 5200, false) : "");
      const text = raw.length > 3600 ? (raw.slice(0, 2200) + "\\n...\\n" + raw.slice(-1400)) : raw;
      const els = [];
      const itemSel = '.mq-editable-field,math-field,button,input,textarea,select,[role="button"],[role="slider"],[role="menuitem"],[role="treeitem"],[role="option"],[role="tab"],[contenteditable="true"],.tool[title],[data-color],a';
      const qAll = (selector) => {
        const out = [];
        const walk = (root, depth) => {
          if (!root || depth > 4 || out.length > 400) return;
          try {
            for (const n of root.querySelectorAll(selector)) out.push(n);
          } catch {}
          try {
            for (const host of root.querySelectorAll("*")) {
              if (host.shadowRoot) walk(host.shadowRoot, depth + 1);
            }
          } catch {}
        };
        walk(document, 0);
        return out;
      };
      const overlayNodes = qAll('[role="dialog"],[role="alertdialog"],.modal.show,[role="menu"],.dropdown-menu.show').flatMap(r => [...r.querySelectorAll(itemSel)]);
      const nodes = [
        ...overlayNodes,
        ...qAll('[data-aim-target],[class*="view-"],.cm-content'),
        ...qAll(itemSel)
      ];
      const seenNodes = new Set();
      const attrVal = (v) => String(v || "").replace(/["\\\\]/g, "");
      const cssHint = (el) => {
        const tag = el.tagName.toLowerCase();
        if (el.id && /^[a-zA-Z_][a-zA-Z0-9_\\-:.]*$/.test(el.id)) return "#" + el.id;
        const name = el.getAttribute("name");
        if (name && (tag === "input" || tag === "textarea" || tag === "select" || tag === "button")) {
          return tag + '[name="' + attrVal(name) + '"]';
        }
        for (const k of ["data-testid", "data-test", "data-cy", "data-qa", "data-aim-target", "data-color"]) {
          if (el.hasAttribute(k)) {
            const v = el.getAttribute(k);
            return v ? '[' + k + '="' + attrVal(v) + '"]' : '[' + k + ']';
          }
        }
        const aria = el.getAttribute("aria-label") || el.getAttribute("title");
        if (aria && aria.length <= 40 && !aria.includes("\\n")) {
          const attr = el.hasAttribute("aria-label") ? "aria-label" : "title";
          return tag + '[' + attr + '="' + attrVal(aria) + '"]';
        }
        const ph = el.getAttribute("placeholder");
        if (ph && (tag === "input" || tag === "textarea") && ph.length <= 40) {
          return tag + '[placeholder="' + attrVal(ph) + '"]';
        }
        const cls = typeof el.className === "string" ? el.className.trim().split(/\\s+/).filter(c => /^[a-zA-Z_][a-zA-Z0-9_\\-]*$/.test(c)).slice(0, 2).join(".") : "";
        return tag + (cls ? "." + cls : "");
      };
      const visibleRect = (el) => {
        let r = el.getBoundingClientRect();
        if (r.width >= 6 && r.height >= 6) return r;
        for (const c of el.querySelectorAll ? el.querySelectorAll("*") : []) {
          const cr = c.getBoundingClientRect();
          if (cr.width >= 6 && cr.height >= 6) return cr;
        }
        return r;
      };
      for (const el of nodes) {
        if (seenNodes.has(el)) continue;
        seenNodes.add(el);
        if (els.length >= 65) break;
        if (el.tagName === "TEXTAREA" && el.closest(".mq-editable-field,.mq-textarea")) continue;
        const r = visibleRect(el);
        const isMathEl = el.tagName === "MATH-FIELD" || (typeof el.className === "string" && el.className.includes("mq-editable-field"));
        if ((isMathEl ? (r.width < 4 || r.height < 8) : (r.width < 6 || r.height < 6)) || r.bottom < 0 || r.top > vh || r.right < 0 || r.left > vw) continue;
        const label = (el.innerText || el.getAttribute("aria-label") || el.getAttribute("title") || el.getAttribute("placeholder") || el.getAttribute("data-color") || el.value || (isMathEl ? "Math input" : "")).replace(/\\s+/g, " ").trim().slice(0, 60);
        const sel = isMathEl ? (el.tagName === "MATH-FIELD" ? "math-field" : ".mq-editable-field") : cssHint(el);
        if (!label && el.tagName !== "INPUT" && el.tagName !== "TEXTAREA" && el.tagName !== "SELECT" && !isMathEl && !sel.startsWith("[data-") && !sel.includes("cm-content")) continue;
        els.push({
          tag: el.tagName.toLowerCase(),
          sel,
          label,
          ...(el.disabled || el.getAttribute("aria-disabled") === "true" ? { disabled: true } : {}),
          ...(el.readOnly ? { readonly: true } : {}),
          cx: Math.round(r.left + r.width / 2),
          cy: Math.round(r.top + r.height / 2),
          vx: Math.round(((r.left + r.width / 2) / vw) * 1000),
          vy: Math.round(((r.top + r.height / 2) / vh) * 1000)
        });
      }
      const canvasList = [...document.querySelectorAll("canvas")]
        .map(c => ({ c, r: c.getBoundingClientRect() }))
        .filter(x => x.r.width >= 120 && x.r.height >= 100 && x.r.bottom > 0 && x.r.top < vh)
        .sort((a, b) => (b.r.width * b.r.height) - (a.r.width * a.r.height));
      const canvases = canvasList.length;
      const canvas_rects = canvasList.slice(0, 4).map(x => ({
        sel: cssHint(x.c),
        l: Math.round(x.r.left),
        t: Math.round(x.r.top),
        w_px: Math.round(x.r.width),
        h_px: Math.round(x.r.height),
        vx: Math.round((x.r.left / vw) * 1000),
        vy: Math.round((x.r.top / vh) * 1000),
        vw: Math.round((x.r.width / vw) * 1000),
        vh: Math.round((x.r.height / vh) * 1000)
      }));
      const images = [...document.querySelectorAll("img")].filter(im => {
        const r = im.getBoundingClientRect();
        return r.width >= 180 && r.height >= 80 && r.bottom > 0 && r.top < vh;
      }).length;
      const diagrams = [...document.querySelectorAll("svg")].filter(s => {
        if (s.closest(".katex,mjx-container")) return false;
        const r = s.getBoundingClientRect();
        return r.width >= 160 && r.height >= 120 && r.bottom > 0 && r.top < vh;
      }).length;
      const videoList = [...document.querySelectorAll("video")]
        .map(v => ({ v, r: v.getBoundingClientRect() }))
        .filter(x => x.r.width >= 160 && x.r.height >= 90 && x.r.bottom > 0 && x.r.top < vh)
        .sort((a, b) => (b.r.width * b.r.height) - (a.r.width * a.r.height));
      const videos = videoList.slice(0, 2).map(x => ({
        playing: !x.v.paused && !x.v.ended && x.v.readyState >= 2,
        paused: !!x.v.paused,
        time_s: Math.round((x.v.currentTime || 0) * 10) / 10,
        duration_s: Number.isFinite(x.v.duration) ? Math.round(x.v.duration * 10) / 10 : null,
        rate: x.v.playbackRate || 1,
        muted: !!x.v.muted,
        l: Math.round(x.r.left),
        t: Math.round(x.r.top),
        w_px: Math.round(x.r.width),
        h_px: Math.round(x.r.height),
        vx: Math.round((x.r.left / vw) * 1000),
        vy: Math.round((x.r.top / vh) * 1000),
        vw: Math.round((x.r.width / vw) * 1000),
        vh: Math.round((x.r.height / vh) * 1000)
      }));
      const modals = __zipModals(cssHint);
      const modalBanner = modals.length
        ? modals.map(m => "[ACTIVE POPUP ON SCREEN: " + m.text.slice(0, 240) + (m.buttons.length ? " | Buttons: " + m.buttons.map(b => b.label + " (" + b.sel + ")").join(", ") : "") + "]").join("\\n") + "\\n\\n"
        : "";
      ${GEOMETRY_JS}
      const win = geometry;
      return {
        title: document.title,
        url: location.href,
        viewport: { w: vw, h: vh, scrollY: Math.round(window.scrollY) },
        ...(win ? { _win: win } : {}),
        ...(modals.length ? { modals } : {}),
        ...(canvases ? { canvases, canvas_rects } : {}),
        ...(videos.length ? { videos } : {}),
        ...(images ? { images } : {}),
        ...(diagrams ? { diagrams } : {}),
        text: modalBanner + text,
        interactive: els
      };
    `;
    const { bounds, raw } = await evalJsWithBounds(js, 8000, 28000);
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { raw };
    }
    const tb =
      targetBounds?.width > 0 && targetBounds.height > 0 ? targetBounds : null;
    const view = tb ? viewportOnScreen(parsed?._win, bounds, tb) : null;
    if (parsed && typeof parsed === "object") delete parsed._win;
    for (const item of parsed?.interactive || []) {
      const at = view
        ? desktopBox(view, tb, { l: item.cx ?? 0, t: item.cy ?? 0 })
        : { x: item.vx, y: item.vy };
      item.desktop_x = at.x;
      item.desktop_y = at.y;
      delete item.cx;
      delete item.cy;
    }
    for (const c of [
      ...(parsed?.canvas_rects || []),
      ...(parsed?.videos || []),
    ]) {
      c.desktop_roi = view
        ? desktopBox(view, tb, { l: c.l, t: c.t, w: c.w_px, h: c.h_px })
        : { x: c.vx, y: c.vy, w: c.vw, h: c.vh };
      for (const k of ["l", "t", "w_px", "h_px"]) delete c[k];
    }
    if (
      parsed &&
      /^file:\/\/.*\.pdf(?:#.*|\?.*)?$/i.test(String(parsed.url || "")) &&
      String(parsed.text || "").trim().length < 80
    ) {
      const pdf = await readLocalPdf(parsed.url).catch(() => null);
      if (pdf?.text) {
        parsed.text = pdf.text;
        parsed.pdf_pages = pdf.pages;
        parsed.pdf_path = pdf.path;
      }
    }
    return parsed;
  }
  async function mediaControl(opts = {}, targetBounds = null) {
    const op = String(opts.op || "inspect").toLowerCase();
    const timeS =
      opts.time_s != null && Number.isFinite(Number(opts.time_s))
        ? Number(opts.time_s)
        : null;
    const rate =
      opts.rate != null && Number.isFinite(Number(opts.rate))
        ? Math.min(4, Math.max(0.25, Number(opts.rate)))
        : null;
    const maxChars = Math.min(
      12000,
      Math.max(800, Number(opts.max_chars) || 5500),
    );
    const fetchId =
      "zcap_" + Date.now() + "_" + Math.floor(Math.random() * 1e5);
    const js = `
      const op = ${JSON.stringify(op)};
      const timeS = ${JSON.stringify(timeS)};
      const rate = ${JSON.stringify(rate)};
      const fetchId = ${JSON.stringify(fetchId)};
      const vw = window.innerWidth || 1, vh = window.innerHeight || 1;
      const vids = [...document.querySelectorAll("video")]
        .map(v => ({ v, r: v.getBoundingClientRect() }))
        .sort((a, b) => (b.r.width * b.r.height) - (a.r.width * a.r.height));
      const mediaEl = vids[0]?.v || document.querySelector("audio");
      if (!mediaEl) return { found: false, title: document.title, url: location.href };
      const r = mediaEl.getBoundingClientRect();
      let actionNote = "";
      try {
        if (op === "play") { mediaEl.play && mediaEl.play().catch && mediaEl.play().catch(() => {}); actionNote = "played"; }
        else if (op === "pause") { mediaEl.pause && mediaEl.pause(); actionNote = "paused"; }
        else if (op === "seek" && timeS !== null) {
          const maxT = Number.isFinite(mediaEl.duration) ? mediaEl.duration : timeS;
          mediaEl.currentTime = Math.max(0, Math.min(maxT, timeS));
          actionNote = "seeked";
        } else if (op === "rate" && rate !== null) {
          mediaEl.playbackRate = rate;
          actionNote = "rate=" + rate;
        } else if (op === "mute") { mediaEl.muted = true; actionNote = "muted"; }
        else if (op === "unmute") { mediaEl.muted = false; actionNote = "unmuted"; }
        else if (op === "captions") {
          let toggled = false;
          for (const tr of [...(mediaEl.textTracks || [])]) {
            if (tr.kind === "captions" || tr.kind === "subtitles") {
              tr.mode = tr.mode === "showing" ? "disabled" : "showing";
              toggled = true;
              break;
            }
          }
          if (!toggled) {
            const btn = document.querySelector('button[aria-label*="Subtitles" i],button[aria-label*="Captions" i],button.ytp-subtitles-button');
            if (btn) { btn.click(); toggled = true; }
          }
          actionNote = toggled ? "captions_toggled" : "no_captions_control";
        }
      } catch (e) { actionNote = "err:" + (e && e.message || e); }

      const capAll = [...document.querySelectorAll('[class*="caption-segment"],[class*="captions-text"],[class*="subtitle-text"],[data-testid*="caption"]')]
        .filter(n => { const nr = n.getBoundingClientRect(); return nr.width > 4 && nr.height > 4 && nr.bottom > 0 && nr.top < vh; });
      const capNodes = capAll.filter(n => !capAll.some(o => o !== n && n.contains(o)));
      const domLiveCap = [...new Set(capNodes.map(n => (n.innerText || "").replace(/\\s+/g, " ").trim()).filter(Boolean))].join(" ");
      const curChapterEl = document.querySelector('[class*="chapter-title-content"],[class*="chapter-title"]');
      const currentChapter = curChapterEl ? (curChapterEl.innerText || "").replace(/\\s+/g, " ").trim().slice(0, 100) : "";
      let trackLiveCap = "";
      const syncCues = [];
      const chapters = [];
      const readDomTranscript = () => {
        const out = [];
        const segNodes = [...document.querySelectorAll('ytd-transcript-segment-renderer,transcript-segment-view-model,[class*="transcript-segment"],[class*="transcript"] [data-start]')].slice(0, 800);
        for (const sn of segNodes) {
          const tsEl = sn.querySelector('[class*="timestamp"],time,.segment-timestamp');
          const rawAll = (sn.innerText || "").replace(/\\s+/g, " ").trim();
          let tText = (tsEl?.innerText || sn.getAttribute("data-start") || "").trim().split(/\\s+/)[0] || "";
          const leadTs = !tText ? rawAll.match(/^((?:\\d{1,2}:)?\\d{1,2}:\\d{2})\\b/) : null;
          if (leadTs) tText = leadTs[1];
          const bodyEl = sn.querySelector('[class*="segment-text"],[class*="cue-text"],[class*="transcript-text"],yt-formatted-string.segment-text');
          let body = bodyEl ? (bodyEl.innerText || "") : rawAll;
          if (!bodyEl && tText) {
            if (body.startsWith(tText)) body = body.slice(tText.length);
            body = body.replace(/^\\s*(?:\\d+\\s+(?:hours?|minutes?|seconds?),?\\s*)+/i, "");
          }
          body = body.replace(/\\s+/g, " ").trim();
          if (!body) continue;
          let st = Number(tText);
          if (!Number.isFinite(st)) {
            const ps = tText.split(":").map(Number);
            st = ps.length === 3 ? ps[0]*3600 + ps[1]*60 + ps[2] : ps.length === 2 ? ps[0]*60 + ps[1] : 0;
          }
          out.push({ start_s: Number.isFinite(st) ? st : 0, text: body });
        }
        return out;
      };
      try {
        for (const tr of [...(mediaEl.textTracks || [])]) {
          if (tr.activeCues && tr.activeCues.length && !trackLiveCap) {
            trackLiveCap = [...tr.activeCues].map(c => c.text || "").join(" ").replace(/\\s+/g, " ").trim();
          }
          if (op === "inspect" && tr.kind === "chapters" && tr.cues && tr.cues.length) {
            for (const c of [...tr.cues].slice(0, 24)) {
              chapters.push({ start_s: Math.round((c.startTime || 0) * 10) / 10, title: String(c.text || "").trim().slice(0, 80) });
            }
          }
          if (op === "inspect" && (tr.kind === "captions" || tr.kind === "subtitles") && !syncCues.length) {
            const prevMode = tr.mode;
            if (prevMode === "disabled") { try { tr.mode = "hidden"; } catch {} }
            if (tr.cues && tr.cues.length) {
              for (const c of [...tr.cues]) {
                const txt = String(c.text || "").replace(/<[^>]+>/g, " ").replace(/\\s+/g, " ").trim();
                if (txt) syncCues.push({ start_s: Math.round((c.startTime || 0) * 10) / 10, text: txt });
              }
            }
            if (prevMode === "disabled" && !syncCues.length) { try { tr.mode = prevMode; } catch {} }
          }
        }
      } catch {}

      if (op === "inspect" && !syncCues.length) {
        syncCues.push(...readDomTranscript());
      }

      if (op === "inspect" && !chapters.length) {
        const seenCh = new Set();
        for (const a of [...document.querySelectorAll('a[href*="t="], a[href*="#t="]')].slice(0, 80)) {
          const tm = (a.innerText || "").trim().match(/^(\\d{1,2}:)?\\d{1,2}:\\d{2}$/);
          if (!tm) continue;
          const ps = tm[0].split(":").map(Number);
          const sec = ps.length === 3 ? ps[0]*3600 + ps[1]*60 + ps[2] : ps[0]*60 + ps[1];
          if (seenCh.has(sec)) continue;
          seenCh.add(sec);
          const row = a.closest("p,li,div,span");
          const line = (row?.innerText || "").split("\\n").find(l => l.includes(tm[0])) || "";
          const label = line.replace(tm[0], "").replace(/^[\\s\\-–—:·]+/, "").trim().slice(0, 80);
          if (label) chapters.push({ start_s: sec, title: label });
          if (chapters.length >= 16) break;
        }
      }

      let captionFetchStarted = false;
      let transcriptPanelClicked = false;
      let captionLang = "";
      if (op === "inspect" && !syncCues.length) {
        let capUrl = "";
        const htmlTrack = mediaEl.querySelector('track[kind="captions"][src],track[kind="subtitles"][src],track[src]');
        if (htmlTrack && htmlTrack.src) {
          capUrl = htmlTrack.src;
          captionLang = htmlTrack.srclang || htmlTrack.label || "";
        }
        if (!capUrl) {
          const mp = document.getElementById("movie_player");
          const pr = (mp && typeof mp.getPlayerResponse === "function" ? mp.getPlayerResponse() : null) || window.ytInitialPlayerResponse || null;
          const tracks = pr?.captions?.playerCaptionsTracklistRenderer?.captionTracks || [];
          if (tracks.length) {
            const pick = tracks.find(t => /^en/i.test(t.languageCode || "") && t.kind !== "asr")
              || tracks.find(t => /^en/i.test(t.languageCode || ""))
              || tracks[0];
            if (pick && pick.baseUrl) {
              capUrl = pick.baseUrl + (pick.baseUrl.includes("fmt=") ? "" : (pick.baseUrl.includes("?") ? "&" : "?") + "fmt=json3");
              captionLang = pick.languageCode || "";
            }
          }
        }
        if (capUrl) {
          window.__zipCapFetch = { id: fetchId, done: false, text: "", status: 0, err: "" };
          captionFetchStarted = true;
          fetch(capUrl, { credentials: "same-origin" })
            .then(resp => resp.text().then(t => ({ status: resp.status, text: t })))
            .then(d => {
              if (window.__zipCapFetch && window.__zipCapFetch.id === fetchId) {
                window.__zipCapFetch.status = d.status;
                window.__zipCapFetch.text = d.text || "";
                window.__zipCapFetch.done = true;
              }
            })
            .catch(err => {
              if (window.__zipCapFetch && window.__zipCapFetch.id === fetchId) {
                window.__zipCapFetch.err = String(err && err.message || err);
                window.__zipCapFetch.done = true;
              }
            });
        } else {
          // Universal non-disruptive transcript panel trigger (works on PO-token-gated players like YouTube, Coursera, TED, Vimeo)
          const findTBtn = () => [...document.querySelectorAll('button,[role="button"]')].find(b => {
            const lbl = (b.innerText || b.getAttribute("aria-label") || "").replace(/\\s+/g, " ").trim();
            return /^show transcript$/i.test(lbl) || /^open transcript$/i.test(lbl) || /^transcript$/i.test(lbl);
          });
          let tBtn = findTBtn();
          if (!tBtn) {
            const exp = document.querySelector('#description-inline-expander #expand, tp-yt-paper-button#expand');
            if (exp && typeof exp.click === "function") {
              try { exp.click(); } catch {}
              tBtn = findTBtn();
            }
          }
          if (tBtn) {
            try { tBtn.click(); transcriptPanelClicked = true; } catch {}
          }
        }
      }
      const descEl = document.querySelector('#description-inline-expander, #description');
      const description = descEl ? (descEl.innerText || "").replace(/\\s+/g, " ").trim().slice(0, 1400) : "";
      ${GEOMETRY_JS}
      const win = geometry;
      return {
        found: true,
        tag: mediaEl.tagName.toLowerCase(),
        title: document.title,
        url: location.href,
        op,
        ...(actionNote ? { action: actionNote } : {}),
        playing: !mediaEl.paused && !mediaEl.ended && mediaEl.readyState >= 2,
        paused: !!mediaEl.paused,
        ended: !!mediaEl.ended,
        time_s: Math.round((mediaEl.currentTime || 0) * 10) / 10,
        duration_s: Number.isFinite(mediaEl.duration) ? Math.round(mediaEl.duration * 10) / 10 : null,
        rate: mediaEl.playbackRate || 1,
        muted: !!mediaEl.muted,
        volume: Math.round((mediaEl.volume ?? 1) * 100) / 100,
        ...(mediaEl.videoWidth ? { resolution: mediaEl.videoWidth + "x" + mediaEl.videoHeight } : {}),
        viewport: { w: vw, h: vh },
        _rect: {
          l: Math.round(r.left), t: Math.round(r.top), w_px: Math.round(r.width), h_px: Math.round(r.height),
          vx: Math.round((r.left / vw) * 1000), vy: Math.round((r.top / vh) * 1000),
          vw: Math.round((r.width / vw) * 1000), vh: Math.round((r.height / vh) * 1000)
        },
        ...(win ? { _win: win } : {}),
        ...(currentChapter ? { current_chapter: currentChapter } : {}),
        ...(description ? { description } : {}),
        live_captions: (trackLiveCap || domLiveCap || "").slice(0, 400),
        chapters,
        _syncCues: syncCues,
        _captionFetchStarted: captionFetchStarted,
        _transcriptPanelClicked: transcriptPanelClicked,
        ...(captionLang ? { caption_lang: captionLang } : {})
      };
    `;
    const { bounds, raw } = await evalJsWithBounds(js, 8000, 32000);
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { raw };
    }
    if (!parsed || typeof parsed !== "object" || !parsed.found) return parsed;

    const tb =
      targetBounds?.width > 0 && targetBounds.height > 0 ? targetBounds : null;
    const view = tb ? viewportOnScreen(parsed._win, bounds, tb) : null;
    const rc = parsed._rect;
    if (rc && rc.w_px > 10 && rc.h_px > 10) {
      parsed.desktop_roi = view
        ? desktopBox(view, tb, { l: rc.l, t: rc.t, w: rc.w_px, h: rc.h_px })
        : { x: rc.vx, y: rc.vy, w: rc.vw, h: rc.vh };
    }
    parsed.time_fmt = formatTimecode(parsed.time_s);
    if (parsed.duration_s != null) {
      parsed.duration_fmt = formatTimecode(parsed.duration_s);
    }

    let cues = Array.isArray(parsed._syncCues) ? parsed._syncCues : [];
    if (op === "inspect" && !cues.length && parsed._captionFetchStarted) {
      for (let i = 0; i < 9; i++) {
        await pause(140);
        try {
          const pollRaw = await evalJs(
            `const s = window.__zipCapFetch; if (!s || s.id !== ${JSON.stringify(fetchId)}) return { done: true, text: "" }; if (!s.done) return { done: false }; const out = { done: true, status: s.status, text: s.text, err: s.err }; delete window.__zipCapFetch; return out;`,
            4000,
            240000,
          );
          const polled = JSON.parse(pollRaw);
          if (polled?.done) {
            if (polled.text) cues = parseCaptionPayload(polled.text);
            break;
          }
        } catch {
          break;
        }
      }
    }
    if (op === "inspect" && !cues.length && parsed._transcriptPanelClicked) {
      for (let i = 0; i < 9; i++) {
        await pause(180);
        try {
          const domRaw = await evalJs(
            `const out = [];
             const segNodes = [...document.querySelectorAll('ytd-transcript-segment-renderer,transcript-segment-view-model,[class*="transcript-segment"],[class*="transcript"] [data-start]')].slice(0, 800);
             for (const sn of segNodes) {
               const tsEl = sn.querySelector('[class*="timestamp"],time,.segment-timestamp');
               const rawAll = (sn.innerText || "").replace(/\\s+/g, " ").trim();
               let tText = (tsEl?.innerText || sn.getAttribute("data-start") || "").trim().split(/\\s+/)[0] || "";
               const leadTs = !tText ? rawAll.match(/^((?:\\d{1,2}:)?\\d{1,2}:\\d{2})\\b/) : null;
               if (leadTs) tText = leadTs[1];
               const bodyEl = sn.querySelector('[class*="segment-text"],[class*="cue-text"],[class*="transcript-text"],yt-formatted-string.segment-text');
               let body = bodyEl ? (bodyEl.innerText || "") : rawAll;
               if (!bodyEl && tText) {
                 if (body.startsWith(tText)) body = body.slice(tText.length);
                 body = body.replace(/^\\s*(?:\\d+\\s+(?:hours?|minutes?|seconds?),?\\s*)+/i, "");
               }
               body = body.replace(/\\s+/g, " ").trim();
               if (!body) continue;
               let st = Number(tText);
               if (!Number.isFinite(st)) {
                 const ps = tText.split(":").map(Number);
                 st = ps.length === 3 ? ps[0]*3600 + ps[1]*60 + ps[2] : ps.length === 2 ? ps[0]*60 + ps[1] : 0;
               }
               out.push({ start_s: Number.isFinite(st) ? st : 0, text: body });
             }
             return out;`,
            4000,
            240000,
          );
          const list = JSON.parse(domRaw);
          if (Array.isArray(list) && list.length) {
            cues = list;
            break;
          }
        } catch {
          break;
        }
      }
    }
    delete parsed._win;
    delete parsed._rect;
    delete parsed._syncCues;
    delete parsed._captionFetchStarted;
    delete parsed._transcriptPanelClicked;
    delete parsed.viewport;
    if (op === "inspect") {
      const tr = formatTranscriptCues(cues, parsed.time_s, maxChars);
      parsed.transcript_cues = tr.total_cues;
      if (tr.around_now) parsed.transcript_around_now = tr.around_now;
      if (tr.transcript) parsed.transcript = tr.transcript;
    }
    if (Array.isArray(parsed.chapters) && !parsed.chapters.length) {
      delete parsed.chapters;
    }
    if (!parsed.live_captions) delete parsed.live_captions;
    return parsed;
  }
  return {
    isRunning,
    resolveBrowser,
    setPreferredBrowser,
    listTabs,
    switchTab,
    openUrl,
    closeTab,
    putBack,
    settle,
    focusChrome,
    evalJs,
    evalJsWithBounds,
    locateEl,
    clickEl,
    typeEl,
    sendKeys,
    readPage,
    mediaControl,
  };
}

function makeShellBridge() {
  return async function runShell(command, timeoutMs = 15000, signal) {
    if (signal?.aborted) throw Error("Cancelled");
    const ms = Math.min(60000, Math.max(200, Number(timeoutMs) || 15000));
    return await new Promise((resolve, reject) => {
      const detached = process.platform !== "win32";
      let child;
      try {
        child = spawn("/bin/bash", ["-lc", command], {
          detached,
          stdio: ["ignore", "pipe", "pipe"],
          env: {
            ...process.env,
            PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
          },
        });
      } catch (e) {
        return resolve({
          exitCode: 1,
          stdout: "",
          stderr: String(e?.message || e).slice(0, 4000),
        });
      }

      const MAX_CAPTURE = 64 * 1024;
      let outBuf = "";
      let errBuf = "";
      let settled = false;
      let timedOut = false;
      let aborted = false;
      let hardKillTimer = null;
      let settleTimer = null;

      const killGroup = (sig) => {
        if (!child.pid) return;
        if (detached) {
          try {
            process.kill(-child.pid, sig);
            return;
          } catch {}
        }
        try {
          child.kill(sig);
        } catch {}
      };

      const groupAlive = () => {
        if (!child.pid || !detached) return false;
        try {
          process.kill(-child.pid, 0);
          return true;
        } catch {
          return false;
        }
      };

      const destroyStreams = () => {
        try {
          child.stdout?.destroy();
        } catch {}
        try {
          child.stderr?.destroy();
        } catch {}
      };

      const cleanup = () => {
        clearTimeout(timer);
        clearTimeout(settleTimer);
        if (hardKillTimer && !groupAlive()) clearTimeout(hardKillTimer);
        if (signal) signal.removeEventListener("abort", onAbort);
      };

      const finish = (code) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (aborted || signal?.aborted) {
          return reject(Error("Cancelled"));
        }
        if (timedOut) {
          const note = `Command timed out after ${ms}ms (process group terminated).`;
          const combinedErr = errBuf ? `${errBuf}\n${note}` : note;
          return resolve({
            exitCode: 124,
            timedOut: true,
            stdout: outBuf.slice(0, 8000),
            stderr: combinedErr.slice(0, 4000),
          });
        }
        resolve({
          exitCode: typeof code === "number" ? code : 1,
          stdout: outBuf.slice(0, 8000),
          stderr: errBuf.slice(0, 4000),
        });
      };

      const terminate = (reason) => {
        if (reason === "timeout") timedOut = true;
        if (reason === "abort") aborted = true;
        killGroup("SIGTERM");
        if (!hardKillTimer) {
          hardKillTimer = setTimeout(
            () => {
              killGroup("SIGKILL");
              destroyStreams();
            },
            reason === "abort" ? 150 : 250,
          );
          hardKillTimer.unref?.();
        }
        if (!settleTimer) {
          settleTimer = setTimeout(
            () => {
              killGroup("SIGKILL");
              destroyStreams();
              finish(124);
            },
            reason === "abort" ? 260 : 500,
          );
          settleTimer.unref?.();
        }
      };

      const onAbort = () => terminate("abort");
      if (signal) signal.addEventListener("abort", onAbort, { once: true });

      const timer = setTimeout(() => terminate("timeout"), ms);
      timer.unref?.();

      child.stdout?.on("data", (chunk) => {
        if (outBuf.length < MAX_CAPTURE) {
          outBuf += chunk.toString("utf8");
        }
      });
      child.stderr?.on("data", (chunk) => {
        if (errBuf.length < MAX_CAPTURE) {
          errBuf += chunk.toString("utf8");
        }
      });
      child.on("error", (e) => {
        if (!errBuf) errBuf = String(e?.message || e);
        finish(1);
      });
      child.on("close", (code) => {
        if ((timedOut || aborted) && groupAlive()) {
          killGroup("SIGKILL");
        }
        finish(code);
      });
    });
  };
}

const {
  layoutDiagram,
  diagramToExcalidraw,
  diagramToDrawio,
  diagramToSvg,
  chartToSvg,
} = require("./diagram.cjs");

// Per-app user notes (inspired by Freefall's app_notes.py): optional ~/.zip/app-notes.json
// { "version": 1, "apps": { "Overleaf": ["Use amsmath and amsthm"], "Mail": ["Sign with Best, Grace"] } }
function loadAppNotes(appName, notesPath = null) {
  if (!appName || typeof appName !== "string") return [];
  const p = notesPath || path.join(os.homedir(), ".zip", "app-notes.json");
  try {
    if (!fs.existsSync(p)) return [];
    const raw = JSON.parse(fs.readFileSync(p, "utf8"));
    const apps = raw && typeof raw === "object" ? raw.apps : null;
    if (!apps || typeof apps !== "object") return [];
    const norm = (s) =>
      String(s || "")
        .trim()
        .toLowerCase()
        .replace(/\.(?:app|exe)$/i, "")
        .trim();
    const targetKey = norm(appName);
    if (!targetKey) return [];
    for (const [k, lines] of Object.entries(apps).slice(0, 10)) {
      if (norm(k) === targetKey && Array.isArray(lines)) {
        return lines
          .map((l) => String(l || "").trim())
          .filter(Boolean)
          .slice(0, 5)
          .map((l) => l.slice(0, 200));
      }
    }
  } catch {}
  return [];
}

// Deterministic answer sanity check (ported from Nyx's answer_check.py):
// catches reversed price comparisons ("$120 is cheaper than $90") and missing numeric differences.
function checkAnswerSanity(text, goal = "") {
  const s = String(text || "");
  if (!s.trim()) return [];
  const issues = [];
  const cmpRx =
    /\$(\d+(?:,\d{3})*(?:\.\d+)?)\s*(?:[^$.]{0,24}?)\b(?:(cheaper|less|lower)|(more\s+expensive|higher|pricier|greater))\s+than\s+(?:[^$.]{0,36}?)\$(\d+(?:,\d{3})*(?:\.\d+)?)/gi;
  let m;
  while ((m = cmpRx.exec(s))) {
    const a = Number(m[1].replace(/,/g, ""));
    const b = Number(m[4].replace(/,/g, ""));
    if (!Number.isFinite(a) || !Number.isFinite(b)) continue;
    if (m[2] && a > b) {
      issues.push(
        `Contradictory comparison: stated $${m[1]} is ${m[2]} than $${m[4]} (${a} > ${b}).`,
      );
    } else if (m[3] && a < b) {
      issues.push(
        `Contradictory comparison: stated $${m[1]} is ${m[3]} than $${m[4]} (${a} < ${b}).`,
      );
    }
  }
  const g = String(goal || "").toLowerCase();
  if (
    /\bby\s+how\s+much\b|\bhow\s+much\s+(?:more|less|cheaper|higher|lower|difference)\b/.test(
      g,
    )
  ) {
    const prices = [...s.matchAll(/\$(\d+(?:,\d{3})*(?:\.\d+)?)/g)]
      .map((x) => Number(x[1].replace(/,/g, "")))
      .filter(Number.isFinite);
    const unique = [...new Set(prices)];
    if (unique.length === 2) {
      const diff = Math.abs(unique[0] - unique[1]);
      if (diff > 0.001) {
        const diffInt = String(Math.round(diff));
        const diffDec = diff.toFixed(2);
        const hasDiff =
          s.includes(diffDec) ||
          new RegExp(`\\b${diffInt}\\b`).test(s.replace(/,/g, ""));
        if (!hasDiff) {
          issues.push(
            `The user asked "by how much", and your answer lists two amounts ($${unique[0]} and $${unique[1]}) without explicitly stating the difference ($${Number.isInteger(diff) ? diff : diffDec}).`,
          );
        }
      }
    }
  }
  return issues;
}

// Deterministic no-commit guard (ported from Nyx's v2_agent.py):
// if user asks to draft / not submit / not send / not post, block commit clicks & enter-submits in code.
const NO_COMMIT_GOAL_RX =
  /\b(?:don['’]?t|do\s+not|never|without)\s+(?:actually\s+)?(?:submit|send|post|publish|confirm|place\s+order|buy|purchase|checkout|delete|remove)\b|\bdraft\s+only\b|\bstop\s+before\s+(?:submit|send|post|checkout|paying)\b/i;
const COMMIT_BUTTON_RX =
  /\b(?:submit|send|post\s+reply|post|publish|confirm\s+order|place\s+order|pay\s+now|buy\s+now|complete\s+purchase|checkout)\b/i;

// Only a clear order counts: "make the post shorter" must not send anything.
const COMMIT_OK_RX =
  /(?:^|[,.;!]\s*|\b(?:now|ok|okay|yes|yep|then|and|please|can|just|actually)\s+)(?:go ahead\b|(?:send|submit|post|publish|buy|confirm|place|check\s?out)(?:\s+(?:it|that|this|them|the\s+\w+|my\s+\w+))?\s*(?:$|[,.;!]|now\b|anyway\b|to\b|when\b|once\b))/i;

function isNoCommitGoal(goal) {
  return NO_COMMIT_GOAL_RX.test(String(goal || ""));
}

function violatesNoCommitGuard(goal, toolName, args) {
  if (!isNoCommitGoal(goal) || !args || typeof args !== "object") return null;
  if (toolName === "browser") {
    const checkOne = (a) => {
      if (!a || typeof a !== "object") return null;
      if (a.action === "click") {
        const target = `${a.text || ""} ${a.selector || ""}`;
        if (COMMIT_BUTTON_RX.test(target)) {
          return `Blocked by no-commit guard: user requested not to submit/send/post ("${String(a.text || a.selector).slice(0, 40)}"). Leave the draft ready and stop.`;
        }
      }
      if ((a.action === "type" || a.action === "keys") && a.submit === true) {
        return "Blocked by no-commit guard: `submit: true` disabled because user asked not to submit/send/post.";
      }
      return null;
    };
    for (const st of browserSteps(args)) {
      const hit = checkOne(st);
      if (hit) return hit;
    }
    return null;
  }
  return null;
}

async function renderSvgToPngBase64(svg, signal) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zip-diag-"));
  const svgPath = path.join(dir, "diagram.svg");
  try {
    fs.writeFileSync(svgPath, svg, "utf8");
    await execFileAsync(
      "/usr/bin/qlmanage",
      ["-t", "-s", "1600", "-o", dir, svgPath],
      { timeout: 6000, signal },
    );
    const pngPath = path.join(dir, "diagram.svg.png");
    if (!fs.existsSync(pngPath)) {
      throw Error("QuickLook did not produce a PNG thumbnail.");
    }
    return fs.readFileSync(pngPath).toString("base64");
  } finally {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
}

const SCREEN_NOTE =
  "Screen now (global desktop coordinates 0 to 1000 from top left — yellow x/y axis ticks along all 4 edges show exact coordinates):";
const WINDOW_NOTE =
  "Live window now (yellow-grid window coordinates: 0 to 1000 — use these exact numbers directly for both live and desktop; do not call vision capture):";
const ROI_NOTE_PREFIX = "Zoomed ROI crop covering global desktop coordinates ";
function formatRoiNote(roi) {
  const x1 = Math.round(roi.x);
  const y1 = Math.round(roi.y);
  const x2 = Math.round(roi.x + roi.w);
  const y2 = Math.round(roi.y + roi.h);
  return `${ROI_NOTE_PREFIX}x=${x1}..${x2}, y=${y1}..${y2} (yellow axis labels along the edges show exact GLOBAL coordinates). ALWAYS pass GLOBAL desktop coordinates (inside x=${x1}..${x2}, y=${y1}..${y2}) to desktop(click) — NEVER crop-local 0..1000:`;
}

const OCR_STOP = new Set([
  "the", "a", "an", "in", "on", "at", "to", "of", "for", "and", "or", "is",
  "it", "this", "that", "with", "from", "by", "as", "into", "using", "via",
  "click", "press", "tap", "select", "open", "choose", "button", "icon",
  "menu", "toolbar", "tab", "window", "screen", "page", "app", "file",
]);
function rankOcrLabels(labels, queryText, limit = 60) {
  if (!Array.isArray(labels) || !labels.length) return [];
  const words = String(queryText || "")
    .toLowerCase()
    .split(/[^a-z0-9_]+/)
    .filter((w) => w.length >= 2 && !OCR_STOP.has(w));
  if (!words.length || labels.length <= limit) return labels.slice(0, limit);
  const scored = labels.map((b, idx) => {
    const t = String(b?.text || "").toLowerCase();
    let score = 0;
    for (const w of words) {
      if (t === w) score += 20;
      else if (t.includes(w)) score += 8 + Math.min(6, w.length);
    }
    return { b, idx, score };
  });
  const hits = scored
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score || a.idx - b.idx)
    .map((s) => s.b);
  if (hits.length >= limit) return hits.slice(0, limit);
  const rest = scored.filter((s) => s.score === 0).map((s) => s.b);
  const need = limit - hits.length;
  if (rest.length <= need) return hits.concat(rest);
  // Evenly sample remaining boxes across the full screen (top, middle, bottom)
  const out = hits.slice();
  const stride = rest.length / need;
  for (let i = 0; i < need; i++) {
    out.push(rest[Math.min(rest.length - 1, Math.floor(i * stride))]);
  }
  return out;
}

// Every request uploads the whole conversation again, and a screenshot is by far
// its largest part. Older ones describe a screen that no longer exists.
function pruneOldImages(messages, kept = new Set(), keep = 1) {
  // When the newest visual message is a zoomed ROI crop (single/small), keep 2 messages
  // so the full-screen overview stays visible alongside the ROI; cap total images <= 8
  // so parallel multi-tile ROI scans never stack 16+ images into one request.
  let effKeep = keep;
  let newestImgCount = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (Array.isArray(m.content)) {
      const cnt = m.content.filter((p) => p?.type === "image_url").length;
      if (cnt > 0) {
        newestImgCount = cnt;
        if (cnt <= 4 && m.content.some((p) => p?.text?.includes(ROI_NOTE_PREFIX))) {
          effKeep = Math.max(effKeep, 2);
        }
        break;
      }
    }
  }
  let seenMsgs = 0;
  let seenImgs = 0;
  const maxImgs = Math.max(8, newestImgCount);
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (kept.has(m) || !Array.isArray(m.content)) continue;
    const cnt = m.content.filter((p) => p?.type === "image_url").length;
    if (cnt === 0) continue;
    seenMsgs++;
    if (seenMsgs <= effKeep && seenImgs + cnt <= maxImgs) {
      seenImgs += cnt;
      continue;
    }
    m.content = m.content.filter((p) => p?.type !== "image_url");
    if (
      !m.content.length ||
      m.content[0]?.text?.includes(SCREEN_NOTE) ||
      m.content[0]?.text?.includes(WINDOW_NOTE) ||
      m.content[0]?.text?.includes(ROI_NOTE_PREFIX)
    )
      m.content = [{ type: "text", text: "[earlier screenshot]" }];
  }
}

// Layout numbers Zip needs for its cursor. The model has no use for them.
const LAYOUT_KEYS = new Set([
  "cx",
  "cy",
  "wx",
  "wy",
  "iw",
  "ih",
  "ow",
  "oh",
  "dpr",
  "hidden",
  "screen_x",
  "screen_y",
  "tab_id",
  "browser",
]);
function tidyResult(r) {
  if (!r || typeof r !== "object" || Array.isArray(r)) return r;
  const out = {};
  for (const [k, v] of Object.entries(r))
    if (!LAYOUT_KEYS.has(k) && v !== null && v !== undefined && v !== "")
      out[k] = v;
  return out;
}
// Why a browser step didn't do what it was asked, or "" if it did.
function stepProblem(action, r) {
  if (typeof r === "string")
    return /^(?:JS_ERR|ERROR|ERR)\b/.test(r) ? r.slice(0, 300) : "";
  if (!r || typeof r !== "object") return "";
  if (r.error) return String(r.error);
  if (action === "click" && r.clicked === false) return "Element not found.";
  if (action === "type" && r.typed === false)
    return r.reason
      ? `This editor needs a real paste (${r.reason}).`
      : "Input not found.";
  if (action === "wait_for" && r.matched === false)
    return "That didn't appear in time.";
  if (action === "open_url" && r.still_loading)
    return "The page hasn't loaded yet.";
  return "";
}
// One shape for every way a model writes a browser call.
function browserSteps(args) {
  if (Array.isArray(args?.steps) && args.steps.length)
    return args.steps.filter((st) => st && typeof st === "object");
  if (args?.action && args.action !== "batch") {
    const { steps: _s, done: _d, ...one } = args;
    return [one];
  }
  return [];
}
const READ_ONLY_STEPS = new Set(["read_page", "list_tabs", "eval_js"]);
// Enough of a page to correct a failed step.
function briefPage(page) {
  if (!page || typeof page !== "object" || page.raw) return null;
  return {
    title: page.title,
    url: page.url,
    ...(page.modals?.length ? { modals: page.modals } : {}),
    text: String(page.text || "").slice(0, 900),
    controls: (page.interactive || [])
      .slice(0, 45)
      .map((e) => {
        const flags = [e.disabled ? "disabled" : "", e.readonly ? "readonly" : ""].filter(Boolean).join(",");
        const tag = flags ? ` [${flags}]` : "";
        return e.label ? `${e.label}${tag} → ${e.sel}` : `${e.sel}${tag}`;
      }),
  };
}
const shortHost = (url) => {
  try {
    return new URL(/^[a-z]+:/i.test(url) ? url : `https://${url}`).hostname
      .replace(/^www\./, "")
      .slice(0, 40);
  } catch {
    return String(url || "").slice(0, 36);
  }
};
function describeBrowserStep(st) {
  const label = String(st?.text || st?.selector || "").trim();
  const quoted = (value, max = 26) => {
    const text = String(value).replace(/\s+/g, " ").trim();
    return `“${text.length > max ? text.slice(0, max - 1).trimEnd() + "…" : text}”`;
  };
  switch (st?.action) {
    case "open_url":
      return `Opening ${shortHost(st.url)}`;
    case "search_and_open":
      return `Searching for ${quoted(st.query || "")}`;
    case "switch_tab":
      return st.query ? `Switching to ${quoted(st.query)}` : "Switching tabs";
    case "close_tab":
      return "Closing a tab";
    case "list_tabs":
      return "Checking your tabs";
    case "read_page":
      return "Reading the page";
    case "click":
      return st.text ? `Clicking ${quoted(label)}` : "Clicking";
    case "type":
      return st.text ? `Typing ${quoted(st.text)}` : "Typing";
    case "keys":
      return "Pressing keys";
    case "scroll":
      return "Scrolling";
    case "wait_for":
    case "wait":
      return "Waiting for the page";
    case "reload":
      return "Reloading";
    case "focus":
      return "Bringing the browser forward";
    case "media":
      return st.op && st.op !== "inspect"
        ? "Controlling playback"
        : "Reading the video";
    default:
      return "Working in the page";
  }
}

const JPEG_URL = "data:image/jpeg;base64,";

// What the person says while a task runs. Typing holds the task at its next
// step, and sending a message replaces whatever the model was about to say.
// Dictation and live voice use the same two calls.
function createSteering() {
  const waiting = [];
  let held = false;
  let wake = new Set();
  const notify = () => {
    const all = wake;
    wake = new Set();
    for (const go of all) go();
  };
  const next = () => new Promise((resolve) => wake.add(resolve));
  return {
    push(text) {
      const t = String(text || "").trim();
      held = false;
      if (t) waiting.push(t.slice(0, 2000));
      notify();
    },
    hold(on) {
      held = on === true;
      notify();
    },
    get pending() {
      return waiting.length > 0;
    },
    get held() {
      return held;
    },
    take: () => waiting.splice(0),
    // A pause that ends early when the person has something to say or starts typing.
    async nap(ms, signal) {
      if (waiting.length || held) return;
      const until = Date.now() + ms;
      const timer = new AbortController();
      const stop = () => timer.abort();
      signal?.addEventListener("abort", stop, { once: true });
      try {
        while (!waiting.length && !held && !signal?.aborted && Date.now() < until)
          await Promise.race([
            next(),
            pause(until - Date.now(), undefined, {
              signal: timer.signal,
            }).catch(() => {}),
          ]);
      } finally {
        stop();
        signal?.removeEventListener("abort", stop);
      }
      signal?.throwIfAborted();
    },
    // Resolves once nobody is in the middle of typing.
    async ready(signal) {
      while (held && !waiting.length && !signal?.aborted)
        await Promise.race([next(), pause(250)]);
    },
    // The value, or null as soon as a new instruction (or active typing) makes it out of date.
    async unless(promise, onDrop) {
      if (waiting.length || held) {
        onDrop?.();
        promise.catch(() => {});
        return null;
      }
      let settled = false;
      const interrupted = Symbol("instruction");
      const instruction = (async () => {
        while (!waiting.length && !held && !settled) await next();
        return interrupted;
      })();
      const first = await Promise.race([promise, instruction]).finally(() => {
        settled = true;
        notify();
      });
      if (first !== interrupted) return first;
      onDrop?.();
      promise.catch(() => {});
      return null;
    },
  };
}

// Turns "when this happens here, do that" into the rule the live view runs.
function liveRule(acts) {
  const list = (Array.isArray(acts) ? acts : []).slice(0, 24).map((a) => {
    const box = a?.area || {};
    const n = [box.x, box.y, box.w, box.h].map(Number);
    if (!n.every(Number.isFinite) || n[2] <= 0 || n[3] <= 0)
      throw Error("Every act needs an area with x, y, w and h.");
    if (!["arrives", "appears", "converges", "color", "navigate", "changes"].includes(a.when))
      throw Error("when must be arrives, appears, color or changes.");
    let color;
    if (
      a.when === "color" ||
      ((a.when === "appears" || a.when === "converges") && a.color != null)
    ) {
      const valid =
        Array.isArray(a.color) &&
        a.color.length === 3 &&
        a.color.every((v) => {
          if (v === null || v === "" || typeof v === "boolean") return false;
          const c = Number(v);
          return Number.isFinite(c) && c >= 0 && c <= 255;
        });
      if (!valid) throw Error("when:color needs color [r,g,b].");
      color = a.color.map(Number);
    }
    const delay =
      a.delay_ms != null
        ? Math.max(0, Math.min(2500, Number(a.delay_ms) || 0))
        : 0;
    const navKeys =
      a.when === "navigate" && Array.isArray(a.keys) && a.keys.length === 4
        ? a.keys.map((k) => String(k || "").toLowerCase())
        : undefined;
    return {
      x: n[0], y: n[1], w: n[2], h: n[3], when: a.when,
      ...(color ? { color } : {}),
      ...(delay > 0 ? { delay } : {}),
      ...(navKeys ? { keys: navKeys } : {}),
      key: a.key ? String(a.key).toLowerCase() : "",
      early: Math.max(-200, Math.min(400, Number(a.early_ms) || 0)),
    };
  });
  if (!list.length) return "";
  return `const acts=${JSON.stringify(list)}, next=acts.map(()=>0), done=new Set();
const hold=acts.map(()=>null), lead=typeof lead_ms==="number"?lead_ms:0; let cNext=0, cLast=null, cMoved=false, cStall=0, cDrag=null, cBurstOk=true, nav=null, cChgAt=-1; const cDead=[], cRecent=[], cSeen=acts.map(()=>-1);
function go(i,t,x,y,dur,why){const a=acts[i]; if(t<next[i])return false; next[i]=t+70;
  if(a.key)key(a.key,dur);else click(x,y); note((a.key||"click")+" "+why); return true;}
function tick(t){
  const moving=acts.some(a=>a.when==="arrives")?objects(0,0,1000,1000,{moving:true,min:10}):[];
  acts.forEach((a,i)=>{ const mx=a.x+a.w/2,my=a.y+a.h/2;
    if(a.when==="arrives"){
      const h=hold[i];
      if(h){
        let tail=null;
        const upTol=t-h.at>60?-15:-45;
        const laneLo=h.down?a.x:a.y, laneHi=h.down?a.x+a.w:a.y+a.h;
        for(const o of moving){
          const oV=h.down?o.vy:o.vx;
          const oCross=h.down?o.w:o.h;
          const minCross=Math.min(h.cross*0.28,(h.down?a.w:a.h)*0.25);
          if(oCross<minCross||oV*h.sgn<-120)continue;
          const front=h.down?(h.sgn>0?o.bottom:o.top):(h.sgn>0?o.right:o.left);
          const back=h.down?(h.sgn>0?o.top:o.bottom):(h.sgn>0?o.left:o.right);
          if(front==null||back==null)continue;
          const line=h.down?my:mx;
          const frontPast=(front-line)*h.sgn;
          if(frontPast<upTol||(line-back)*h.sgn<-30)continue;
          const projH=h.down?o.cx+(h.slope||0)*(my-o.cy):o.cy+(h.slope||0)*(mx-o.cx);
          const oSlope=Math.abs(oV)>=60?(h.down?(o.vx||0)/oV:(o.vy||0)/oV):(h.slope||0);
          const projLive=h.down?o.cx+oSlope*(my-o.cy):o.cy+oSlope*(mx-o.cx);
          const oLo=h.down?(o.left!=null?o.left:o.cx-o.w/2):(o.top!=null?o.top:o.cy-o.h/2);
          const oHi=h.down?(o.right!=null?o.right:o.cx+o.w/2):(o.bottom!=null?o.bottom:o.cy+o.h/2);
          const lined=(projH>=laneLo&&projH<=laneHi)||(projLive>=laneLo&&projLive<=laneHi)||(frontPast>=-15&&oHi>=laneLo&&oLo<=laneHi);
          if(!lined)continue;
          const dist=(line-back)*h.sgn;
          const sameId=o.id===h.id;
          if(tail==null||(sameId&&!tail.sameId)||(!tail.sameId&&frontPast>tail.frontPast)){
            tail={o,dist,frontPast,sameId};
          }
        }
        if(tail&&t<h.max){
          done.add(i+":"+tail.o.id);
          h.seen=t;
          const ov=Math.abs(h.down?tail.o.vy:tail.o.vx);
          if(ov>150&&tail.dist<180)h.v=h.v*0.7+ov*0.3;
          if(tail.dist<100)h.v=Math.max(h.v,(h.vHit||h.v)*0.65);
          const tAcc=(h.down?tail.o.ay||0:tail.o.ax||0)*h.sgn;
          const tTail=tail.dist>0&&tAcc>20&&h.v*h.v+2*tAcc*tail.dist>0?(-h.v+Math.sqrt(h.v*h.v+2*tAcc*tail.dist))/tAcc:tail.dist/h.v;
          const tailMs=tTail*1000-(a.early+lead);
          h.until=t+Math.max(0,tailMs);
          if(tailMs<=8){release(h.key);next[i]=t+50;hold[i]=null;}
        }else if(t>=h.max||t>=h.until||t-h.seen>100){
          release(h.key);next[i]=t+50;hold[i]=null;
        }
        return;
      }
      for(const o of moving){ const id=i+":"+o.id, down=Math.abs(o.vy)*a.w>=Math.abs(o.vx)*a.h;
        const v=down?o.vy:o.vx, sgn=Math.sign(v), len=down?o.h:o.w, cross=down?o.w:o.h;
        const spd=Math.abs(v), slope=spd>=60?(down?(o.vx||0)/v:(o.vy||0)/v):0;
        const effCross=Math.max(cross*0.35,cross-Math.abs(slope)*len*0.8);
        const head=Math.min(len/2,Math.min(effCross,(down?a.w:a.h))*0.25,(down?a.h:a.w)*0.5);
        const pos=down?(v>0&&o.bottom!=null?o.bottom-head:v<0&&o.top!=null?o.top+head:o.cy):(v>0&&o.right!=null?o.right-head:v<0&&o.left!=null?o.left+head:o.cx);
        const left=(down?my-pos:mx-pos)*sgn;
        const acc=(down?o.ay||0:o.ax||0)*sgn;
        const tHit=spd>=60?(left>0&&acc>20&&spd*spd+2*acc*left>0?(-spd+Math.sqrt(spd*spd+2*acc*left))/acc:left/spd):0;
        const proj=down?o.cx+slope*(my-o.cy):o.cy+slope*(mx-o.cx);
        const laneLo=down?a.x:a.y, laneHi=down?a.x+a.w:a.y+a.h, laneW=down?a.w:a.h;
        const overlap=Math.max(0,Math.min(proj+effCross/2,laneHi)-Math.max(proj-effCross/2,laneLo));
        const lined=(proj>=laneLo&&proj<=laneHi)||(cross>laneW*1.35&&overlap>=laneW*0.45);
        const came=down?(o.sy==null||(my-o.sy)*sgn>=20):(o.sx==null||(mx-o.sx)*sgn>=20);
        if(done.has(id)||!lined||!came||spd<60||o.age<70)continue;
        const ms=tHit*1000-(a.early+lead); if(ms>4)continue; if(ms<-60&&tHit*1000<-60){done.add(id);continue;}
        const est=Math.max(35,len/spd*1000);
        const isHold=typeof release==="function"&&!!a.key&&len>effCross*0.85&&est>90;
        const hitX=down?Math.max(a.x,Math.min(a.x+a.w,proj)):pos, hitY=down?pos:Math.max(a.y,Math.min(a.y+a.h,proj));
        if(go(i,t,hitX,hitY,isHold?3000:est,"at "+Math.round(hitX)+","+Math.round(hitY))){
          done.add(id);
          if(isHold)hold[i]={id:o.id,key:a.key,down,sgn,slope,cross:effCross,v:spd,vHit:spd,at:t,until:t+est,max:t+2800,seen:t};
        } } }
    else if(a.when==="converges"){
      if(typeof converge==="function"){
        const list=converge(a.x,a.y,a.w,a.h);
        const ready=[];
        for(const c of list){
          const id=i+":"+c.id;
          if(done.has(id))continue;
          if(!c.converging){
            if(a.delay>0&&c.age>=a.delay)ready.push({c,ms:0});
            continue;
          }
          const ms=c.msToHit-(a.early+lead);
          if(ms<-90){done.add(id);continue;}
          if(ms<=6)ready.push({c,ms});
        }
        if(cDrag){
          let best=null, dupSeq=false;
          if(typeof flowAt==="function"&&cDrag.r>0){
            const fl=flowAt(cDrag.x,cDrag.y,cDrag.r);
            if(fl){
              if(fl.seq!=null&&fl.seq===cDrag.lastSeq){
                dupSeq=true;
              }else{
                if(fl.seq!=null)cDrag.lastSeq=fl.seq;
                const jumped=Math.hypot((fl.cx-cDrag.x)/cDrag.rx,(fl.cy-cDrag.y)/cDrag.ry)>0.65&&Math.hypot(fl.cx-cDrag.x,fl.cy-cDrag.y)>18;
                if(!(jumped&&list.some(c=>c.id!==cDrag.id&&c.converging&&Math.hypot(c.cx-fl.cx,c.cy-fl.cy)<Math.max(24,(c.rx||40)*0.85)))){
                  best=fl;
                }
              }
            }
          }
          const nextReady=ready.length>0&&t>=next[i]&&t-cDrag.at>=24;
          const staleSpot=!cDrag.moved&&t-cDrag.at>155;
          const lostMs=cDrag.moved?110:55;
          if(nextReady||staleSpot){
            if(typeof up==="function")up(cDrag.x,cDrag.y);
            cDrag=null;
          }else if(best&&t<cDrag.max){
            const nx=cDrag.x*0.35+best.cx*0.65, ny=cDrag.y*0.35+best.cy*0.65;
            if(Math.hypot((nx-cDrag.sx)/cDrag.rx,(ny-cDrag.sy)/cDrag.ry)>0.35){cDrag.mSteps=(cDrag.mSteps||0)+1;if(cDrag.mSteps>=2)cDrag.moved=true;}
            cDrag.x=nx;cDrag.y=ny;cDrag.seen=t;
            if(typeof move==="function")move(nx,ny);
            return;
          }else if(t>=cDrag.max||(t-cDrag.at>=32&&t-cDrag.seen>=lostMs)){
            if(typeof up==="function")up(cDrag.x,cDrag.y);
            cDrag=null;
          }else if(dupSeq||t-cDrag.seen<lostMs){
            return;
          }
        }
        if(ready.length){
          ready.sort((u,v)=>u.ms-v.ms);
          const {c}=ready[0];
          if(t>=next[i]){
            next[i]=t+30;
            if(a.key){key(a.key,40);}
            else if(typeof down==="function"){down(c.cx,c.cy);cDrag={id:c.id,sx:c.cx,sy:c.cy,x:c.cx,y:c.cy,rx:c.rx||45,ry:c.ry||c.rx||45,r:c.r||14,at:t,seen:t,lastSeq:-1,moved:false,max:t+4500};}
            else{click(c.cx,c.cy);}
            note((a.key||"hit")+" "+Math.round(c.cx)+","+Math.round(c.cy)+" ms="+Math.round(c.msToHit));
            done.add(i+":"+c.id);
          }
        }
      }else{
        const opts=a.color?{min:20,moving:true,color:a.color,near:45}:{min:20,moving:true};
        const found=objects(a.x,a.y,a.w,a.h,opts).filter(o=>(o.w||0)>=25&&(o.h||0)>=25&&(o.w||0)<=320&&(o.h||0)<=320);
        if(found.length>1)found.sort((u,v)=>(v.age||0)-(u.age||0));
        for(const o of found){ const id=i+":"+o.id; if(done.has(id)||(o.age||0)<80)continue;
          const rIn=typeof ring==="function"?ring(o.cx,o.cy,o.w*0.62,o.h*0.62):0;
          const ready=rIn>=0.58||(a.delay>0&&(o.age||0)>=a.delay);
          if(!ready)continue;
          if(go(i,t,o.cx,o.cy,40,"converged "+Math.round(o.cx)+","+Math.round(o.cy)))done.add(id); }
      } }
    else if(a.when==="appears"){
      const opts=a.color?{min:20,moving:true,color:a.color,near:45}:{min:10,moving:true};
      const found=objects(a.x,a.y,a.w,a.h,opts);
      if(a.delay>0&&found.length>1)found.sort((u,v)=>(v.age||0)-(u.age||0));
      for(const o of found){ const id=i+":"+o.id;
        if(done.has(id)||(a.delay>0&&(o.age||0)<a.delay))continue;
        if(go(i,t,o.cx,o.cy,40,"appeared "+Math.round(o.cx)+","+Math.round(o.cy)))done.add(id); } }
    else if(a.when==="color"){
      const ok=c=>a.color.every((v,k)=>Math.abs(v-c[k])<=40);
      const solid=(x,y)=>ok(px(x,y))&&ok(px(x-5,y))&&ok(px(x+5,y))&&ok(px(x,y-5))&&ok(px(x,y+5));
      if(a.w>150||a.h>150){
        for(let k=cDead.length-1;k>=0;k--){if(t>=cDead[k].until||!ok(px(cDead[k].x,cDead[k].y)))cDead.splice(k,1);}
        for(let k=cRecent.length-1;k>=0;k--){if(t-cRecent[k].at>=160||!ok(px(cRecent[k].x,cRecent[k].y)))cRecent.splice(k,1);}
        const dead=(x,y)=>cDead.some(d=>Math.abs(d.x-x)<50&&Math.abs(d.y-y)<50);
        const recent=(x,y)=>cRecent.some(d=>Math.abs(d.x-x)<55&&Math.abs(d.y-y)<55);
        if(cLast&&cLast.i===i){
          const m=motion(a.x,a.y,a.w,a.h);
          if(m>0.22)cBurstOk=false;
          if(!cMoved&&m>0.004)cMoved=true;
          if(!ok(px(cLast.x,cLast.y))){
            cStall=0;cLast=null;cNext=0;
          }else if(cLast.banner){
            if(t-cLast.at<260)return;
            if(!cMoved){
              cStall++;
              if(cStall>=2){cDead.push({x:cLast.x,y:cLast.y,until:t+12000});}
              if(cStall>=3&&typeof stop==="function"){stop("Clicking matching areas caused no change — the round may have ended.");return;}
            }else{cStall=0;}
            cLast=null;
          }else if(t-cLast.at>=160){
            if(!cMoved){
              cStall++;
              if(cStall>=2){cDead.push({x:cLast.x,y:cLast.y,until:t+12000});}
              if(cStall>=3&&typeof stop==="function"){stop("Clicking matching areas caused no change — the round may have ended.");return;}
            }else{cStall=0;}
            cLast=null;
          }
        }
        if(!a.key&&t<cNext)return;
        const found=objects(a.x,a.y,a.w,a.h,{color:a.color,near:40,min:35}).filter(o=>(o.w||0)>=25&&(o.h||0)>=25);
        if(!found.length){cSeen[i]=-1;return;}
        if(a.delay>0){if(cSeen[i]<0)cSeen[i]=t;if(t-cSeen[i]<a.delay)return;}
        const isSingleBanner=found.length===1&&found[0].w>a.w*0.65&&found[0].h>a.h*0.65;
        if(found.length>1){
          const huge=o=>(o.w>a.w*0.82||o.h>a.h*0.82)?1:0;
          found.sort((u,v)=>huge(u)-huge(v)||(v.y-u.y));
        }
        for(const o of found){
          let tx=o.cx, ty=o.cy, hit=solid(tx,ty)&&!dead(tx,ty)&&!recent(tx,ty);
          if(!hit){
            for(const [qx,qy] of [[o.x+o.w*0.25,o.y+o.h*0.75],[o.x+o.w*0.75,o.y+o.h*0.75],[o.x+o.w*0.25,o.y+o.h*0.25],[o.x+o.w*0.75,o.y+o.h*0.25]]){
              if(solid(qx,qy)&&!dead(qx,qy)&&!recent(qx,qy)){tx=qx;ty=qy;hit=true;break;}
            }
          }
          if(!hit){
            let n=0, gx=tx, gy=ty;
            for(const [qx,qy] of [[o.x+o.w*0.25,o.y+o.h*0.75],[o.x+o.w*0.75,o.y+o.h*0.75],[o.x+o.w*0.25,o.y+o.h*0.25],[o.x+o.w*0.75,o.y+o.h*0.25]]){
              if(ok(px(qx,qy))&&!dead(qx,qy)&&!recent(qx,qy)){if(!n){gx=qx;gy=qy;}n++;}
            }
            if(n>=2){tx=gx;ty=gy;hit=true;}
          }
          if(!hit)continue;
          if(!a.key){
            if(cLast&&cLast.i===i&&!cBurstOk)break;
            click(tx,ty);note("color "+Math.round(tx)+","+Math.round(ty));
            if(!isSingleBanner)cRecent.push({x:tx,y:ty,at:t});
            cNext=t+(isSingleBanner?260:(cBurstOk?16:45));cLast={i,x:tx,y:ty,at:t,banner:isSingleBanner};cMoved=false;cSeen[i]=-1;
            break;
          }
          if(go(i,t,tx,ty,40,"color "+Math.round(tx)+","+Math.round(ty))){cSeen[i]=-1;break;}
        }
      }else{ if(!a.key&&t<cNext)return;
        if(!a.key&&cLast&&cLast.i===i){
          if(!cMoved&&motion(0,0,1000,1000)>0.004)cMoved=true;
          if(t-cLast.at>=55){
            if(!cMoved&&ok(px(mx,my))){
              cStall++;
              if(cStall>=3&&typeof stop==="function"){stop("Clicking that spot caused no change — the round may have ended.");return;}
            }else{cStall=0;}
            cLast=null;
          }
        }
        let c=px(mx,my), hit=ok(c);
        if(!hit&&a.w>=12&&a.h>=12){ let n=0; for(const [qx,qy] of [[a.x+a.w*0.25,a.y+a.h*0.25],[a.x+a.w*0.75,a.y+a.h*0.25],[a.x+a.w*0.25,a.y+a.h*0.75],[a.x+a.w*0.75,a.y+a.h*0.75]]){ const q=px(qx,qy); if(ok(q)){c=q;n++;} } hit=n>=3; }
        if(!hit){cSeen[i]=-1;return;}
        if(a.delay>0){if(cSeen[i]<0)cSeen[i]=t;if(t-cSeen[i]<a.delay)return;}
        if(hit&&go(i,t,mx,my,40,"color "+c)&&!a.key){cNext=t+30;cLast={i,x:mx,y:my,at:t};cMoved=false;cSeen[i]=-1;}
      } }
    else if(a.when==="navigate"){
      if(typeof shift!=="function"||typeof scanStrip!=="function")return;
      const ks=a.keys||["arrowup","arrowright","arrowleft","arrowdown"];
      if(!nav){
        shift(a.x,a.y,a.w,a.h,"snap");
        nav={phase:"idle",at:t,idleN:0,driftX:0,driftY:0,px:a.x+a.w*0.5,py:a.y+a.h*0.5,anchorX:a.x+a.w*0.5,anchorY:a.y+a.h*0.5,camFollow:false,fx:0,fy:-60,rx:60,ry:0,tHop:210,row:0,col:0,colMin:-5,colMax:5,rowInfo:new Map(),visited:new Set(),retreatUntil:new Map(),failDirs:new Set(),lastSeq:-1,quietAt:0,midSet:false,probeSign:1,probeTries:0,hopDir:null,hopDoneAt:t,lastFwd:t,baseMed:null,roadMed:null,hops:0};
        return;
      }
      const getInfo=(r)=>{let inf=nav.rowInfo.get(r);if(!inf){inf={moving:false,hazardLane:false,v:0,oppV:0,moveObs:0,obs:0,flickerUntil:0,blocked:new Set(),river:false,firstSeen:0,tracks:[],bgMed:null};nav.rowInfo.set(r,inf);if(nav.rowInfo.size>24){for(const k of nav.rowInfo.keys()){if(k<nav.row-6)nav.rowInfo.delete(k);}}}return inf;};
      const fireHop=(dr,dc,kName,dirTag)=>{
        shift(a.x,a.y,a.w,a.h,"snap");
        key(kName,25);
        nav.hopDir={dr,dc,kName,dirTag,vx:dr*nav.fx+dc*nav.rx,vy:dr*nav.fy+dc*nav.ry};
        nav.phase="hop";nav.at=t;nav.quietAt=0;nav.midSet=false;
      };
      if(nav.phase==="idle"){
        const s=shift(a.x,a.y,a.w,a.h,"idle");
        if(s.seq!==nav.lastSeq){
          nav.lastSeq=s.seq;
          const dt=s.dt||0.016;
          nav.driftX+=s.dx/dt;nav.driftY+=s.dy/dt;nav.idleN++;
        }
        if(t-nav.at>=120&&nav.idleN>=5){
          if(nav.idleN>0){nav.driftX/=nav.idleN;nav.driftY/=nav.idleN;}
          if(Math.hypot(nav.driftX,nav.driftY)<12){nav.driftX=0;nav.driftY=0;}
          shift(a.x,a.y,a.w,a.h,"snap");
          key(ks[1],25);
          nav.phase="probeR";nav.probeSign=1;nav.at=t;nav.quietAt=0;nav.midSet=false;
        }
        return;
      }
      if(nav.phase==="probePause"){
        const elapsed=t-nav.at;
        let ready=elapsed>=95;
        if(ready&&nav.rCam&&Math.hypot(nav.rx,nav.ry)>=12&&elapsed<1800){
          // Pre-scan Row 1 using inferred vF so probeF never blindly jumps onto a live road in front of a vehicle!
          const iso=Math.abs(nav.rx)>12&&Math.abs(nav.ry)>12;
          const cfx=iso?(nav.ry>0?nav.rx:-nav.rx):nav.ry;
          const cfy=iso?-Math.abs(nav.ry):-Math.abs(nav.rx);
          const scP=scanStrip(nav.px,nav.py,cfx,cfy,nav.rx,nav.ry,1,8,0,0);
          if((scP.hazards||[]).some(([l,r])=>r>=-3.8&&l<=3.8))ready=false;
        }
        if(ready){
          shift(a.x,a.y,a.w,a.h,"snap");
          key(ks[0],25);
          nav.phase="probeF";nav.at=t;nav.quietAt=0;nav.midSet=false;nav.probeTries=0;
        }
        return;
      }
      if(nav.phase==="probeSide"){
        if(t-nav.at>=340){
          shift(a.x,a.y,a.w,a.h,"snap");
          key(ks[0],25);
          nav.phase="probeF";nav.at=t;nav.quietAt=0;nav.midSet=false;
        }
        return;
      }
      if(nav.phase==="probeR"||nav.phase==="probeF"){
        const elapsed=t-nav.at;
        if(!nav.midSet&&elapsed>=105){shift(a.x,a.y,a.w,a.h,"mid");nav.midSet=true;}
        const st=shift(a.x,a.y,a.w,a.h,"step");
        if(st.seq!==nav.lastSeq){
          nav.lastSeq=st.seq;
          const dt=Math.max(0.008,st.dt||0.016);
          const spd=Math.hypot(st.dx-nav.driftX*dt,st.dy-nav.driftY*dt)/dt;
          if(elapsed>=220&&spd<14){if(!nav.quietAt)nav.quietAt=t;}else{nav.quietAt=0;}
        }
        const settled=nav.quietAt>0&&(t-nav.quietAt)>=65;
        if((elapsed>=300&&settled)||elapsed>=420){
          const d=shift(a.x,a.y,a.w,a.h,"diff");
          const dtS=elapsed/1000;
          const vx=(d.pdx||0)-(d.dx-nav.driftX*dtS), vy=(d.pdy||0)-(d.dy-nav.driftY*dtS);
          const mag=Math.hypot(vx,vy);
          if(d.pConf>0.12&&d.px>a.x&&d.px<a.x+a.w&&d.py>a.y&&d.py<a.y+a.h){
            const cx=a.x+a.w*0.5, cy=a.y+a.h*0.5;
            const confirmed=(d.pVotes||0)>=1.4;
            const nearMid=Math.hypot(d.px-cx,d.py-cy)<150;
            if(confirmed||(nearMid&&(!nav.gotP||d.pConf>(nav.pConf||0)||Math.hypot(d.px-nav.px,d.py-nav.py)<90))){
              nav.px=d.px;nav.py=d.py;nav.gotP=true;nav.pConf=d.pConf;nav.pConfirmed=confirmed;
            }
          }
          const camMag=Math.hypot(d.dx-nav.driftX*dtS,d.dy-nav.driftY*dtS);
          const validMove=(camMag>=16||(d.pConf>=0.45&&mag>=20))&&mag<=135;
          if(nav.phase==="probeR"){
            if(camMag>=16&&mag>=16&&mag<=135){
              nav.rx=vx*nav.probeSign;nav.ry=vy*nav.probeSign;nav.rCam=true;
              nav.tHop=Math.max(140,Math.min(260,nav.quietAt?(nav.quietAt-nav.at):235));
              nav.col+=nav.probeSign;
              nav.phase="probePause";nav.at=t;nav.quietAt=0;nav.midSet=false;nav.probeTries=0;
            }else if(nav.probeSign===1){
              nav.probeSign=-1;shift(a.x,a.y,a.w,a.h,"snap");key(ks[2],25);
              nav.at=t;nav.quietAt=0;nav.midSet=false;
            }else if(validMove&&mag>=18){
              nav.rx=vx*nav.probeSign;nav.ry=vy*nav.probeSign;nav.rCam=false;
              nav.tHop=Math.max(140,Math.min(260,nav.quietAt?(nav.quietAt-nav.at):235));
              nav.col+=nav.probeSign;
              nav.phase="probePause";nav.at=t;nav.quietAt=0;nav.midSet=false;nav.probeTries=0;
            }else{
              nav.rx=0;nav.ry=0;nav.rCam=false;
              nav.phase="probePause";nav.at=t;nav.quietAt=0;nav.midSet=false;
            }
          }else{
            const rMag=Math.hypot(nav.rx,nav.ry);
            const sinAng=(rMag>=12&&mag>=14)?Math.abs(vx*nav.ry-vy*nav.rx)/(mag*rMag):1;
            const fCam=camMag>=16;
            const validF=nav.rCam?(fCam&&mag<=135):validMove;
            if(validF&&mag>=14&&Math.abs(vy)>8&&(rMag<12||sinAng>=0.35||(fCam&&!nav.rCam))){
              nav.fx=vx;nav.fy=vy;
              if(rMag<12||(fCam&&!nav.rCam)){
                // Reconstruct isometric/orthogonal vR from strong vF when lateral probe lacked camera shift.
                nav.rx=Math.abs(vx)>12?Math.abs(vx):Math.abs(vy);
                nav.ry=Math.abs(vx)>12?(vx>=0?-vy:vy):0;
                if(nav.rx*nav.fy-nav.ry*nav.fx>0){nav.rx=-nav.rx;nav.ry=-nav.ry;}
              }
              const hopEst=nav.quietAt?(nav.quietAt-nav.at):235;
              nav.tHop=Math.max(140,Math.min(260,(nav.tHop+hopEst)*0.5));
              nav.row+=1;nav.lastFwd=t;nav.hopDoneAt=t;
              nav.camFollow=!!(fCam||nav.rCam);
              nav.anchorX=nav.px;nav.anchorY=nav.py;
              // Learn baseMed from row -1 (the safe starting row we just stepped off!) so even if row 1 is a road, baseMed stays safe grass!
              const scBase=scanStrip(nav.px,nav.py,nav.fx,nav.fy,nav.rx,nav.ry,-1,8,0,0);
              nav.baseMed=scBase.med||null;
              nav.phase="decide";
              note("learned P="+Math.round(nav.px)+","+Math.round(nav.py)+" vF="+Math.round(nav.fx)+","+Math.round(nav.fy)+" vR="+Math.round(nav.rx)+","+Math.round(nav.ry)+" tHop="+Math.round(nav.tHop)+(nav.camFollow?" cam":" fix"));
            }else if(nav.probeTries<3){
              nav.probeTries++;
              const sideKey=nav.probeTries%2===1?ks[2]:ks[1];
              nav.col+=(nav.probeTries%2===1?-1:1);
              key(sideKey,25);
              nav.phase="probeSide";nav.at=t;nav.quietAt=0;nav.midSet=false;
            }else{
              // Isometric/orthogonal perpendicular fallback pointing upward (-Y) from learned vR
              const iso=Math.abs(nav.rx)>12&&Math.abs(nav.ry)>12;
              nav.fx=iso?(nav.ry>0?nav.rx:-nav.rx):nav.ry;
              nav.fy=iso?-Math.abs(nav.ry):-Math.abs(nav.rx);
              nav.camFollow=!!nav.rCam;
              nav.anchorX=nav.px;nav.anchorY=nav.py;
              nav.hopDoneAt=t;nav.lastFwd=t;
              const scBase=scanStrip(nav.px,nav.py,nav.fx,nav.fy,nav.rx,nav.ry,0,8,0,0);
              nav.baseMed=scBase.med||null;
              nav.phase="decide";
              note("learned ortho-fallback P="+Math.round(nav.px)+","+Math.round(nav.py)+" vF="+Math.round(nav.fx)+","+Math.round(nav.fy)+" vR="+Math.round(nav.rx)+","+Math.round(nav.ry)+(nav.camFollow?" cam":" fix"));
            }
          }
        }
        return;
      }
      if(nav.phase==="hop"){
        const elapsed=t-nav.at;
        if(!nav.midSet&&elapsed>=nav.tHop*0.45){shift(a.x,a.y,a.w,a.h,"mid");nav.midSet=true;}
        const st=shift(a.x,a.y,a.w,a.h,"step");
        if(st.seq!==nav.lastSeq){
          nav.lastSeq=st.seq;
          const dt=Math.max(0.008,st.dt||0.016);
          const spd=Math.hypot(st.dx-nav.driftX*dt,st.dy-nav.driftY*dt)/dt;
          if(elapsed>=nav.tHop*0.75&&spd<22){if(!nav.quietAt)nav.quietAt=t;}else{nav.quietAt=0;}
        }
        const hopSettled=nav.quietAt>0&&(t-nav.quietAt)>=12;
        if((elapsed>=Math.max(125,nav.tHop*0.78)&&hopSettled)||elapsed>=nav.tHop+75){
          const hd=nav.hopDir;
          const dMode=nav.camFollow?("diff:"+(-hd.vx).toFixed(1)+","+(-hd.vy).toFixed(1)):"diff";
          const d=shift(a.x,a.y,a.w,a.h,dMode);
          const dtS=elapsed/1000;
          const vx=(nav.camFollow?0:(d.pdx||0))-(d.dx-nav.driftX*dtS), vy=(nav.camFollow?0:(d.pdy||0))-(d.dy-nav.driftY*dtS);
          const dLen2=Math.max(1,hd.vx*hd.vx+hd.vy*hd.vy);
          const proj=(vx*hd.vx+vy*hd.vy)/dLen2;
          if(proj>=0.35){
            nav.row+=hd.dr;nav.col+=hd.dc;nav.hops++;
            if(nav.camFollow){
              if((d.pVotes||0)>=1.4&&d.pConf>=0.35){
                if(!nav.pConfirmed&&Math.hypot(d.px-nav.anchorX,d.py-nav.anchorY)<75){
                  nav.anchorX=d.px;nav.anchorY=d.py;nav.pConfirmed=true;
                  note("re-anchored P="+Math.round(nav.anchorX)+","+Math.round(nav.anchorY));
                }else if(Math.hypot(d.px-nav.anchorX,d.py-nav.anchorY)<28){
                  nav.anchorX=nav.anchorX*0.92+d.px*0.08;nav.anchorY=nav.anchorY*0.92+d.py*0.08;
                }
              }else if(d.pConf>=0.45&&Math.hypot(d.px-nav.anchorX,d.py-nav.anchorY)<28){
                nav.anchorX=nav.anchorX*0.95+d.px*0.05;nav.anchorY=nav.anchorY*0.95+d.py*0.05;
              }
              nav.px=nav.anchorX;nav.py=nav.anchorY;
            }else{
              nav.px+=hd.vx+(d.dx-nav.driftX*dtS);nav.py+=hd.vy+(d.dy-nav.driftY*dtS);
              if(d.pConf>0.35&&Math.hypot(d.px-nav.px,d.py-nav.py)<Math.hypot(nav.fx,nav.fy)*0.45){
                nav.px=nav.px*0.9+d.px*0.1;nav.py=nav.py*0.9+d.py*0.1;
              }
            }
            if(proj>=0.85&&proj<=1.15&&(d.err||0)<8){
              if(hd.dr===1&&hd.dc===0){nav.fx=nav.fx*0.95+vx*0.05;nav.fy=nav.fy*0.95+vy*0.05;}
              else if(hd.dr===0&&hd.dc!==0){nav.rx=nav.rx*0.95+(vx*hd.dc)*0.05;nav.ry=nav.ry*0.95+(vy*hd.dc)*0.05;}
            }
            nav.failDirs.clear();
            nav.visited.add(nav.row+":"+nav.col);
            if(nav.visited.size>64)nav.visited.clear();
            if(hd.dr>0){nav.lastFwd=t;if(hopSettled){const est=nav.quietAt-nav.at;nav.tHop=nav.tHop*0.85+Math.max(135,Math.min(260,est))*0.15;}if(nav.hops%25===0)note("row="+nav.row+" col="+nav.col);}
          }else{
            getInfo(nav.row+hd.dr).blocked.add(nav.col+hd.dc);
            if(hd.dc>0&&nav.px>a.x+a.w*0.80)nav.colMax=Math.min(nav.colMax,nav.col);
            if(hd.dc<0&&nav.px<a.x+a.w*0.20)nav.colMin=Math.max(nav.colMin,nav.col);
            nav.failDirs.add(hd.dirTag);
            if(nav.failDirs.size>=4&&typeof stop==="function"){stop("Avatar unresponsive across all directions — game over.");return;}
          }
          nav.hopDoneAt=t;
          nav.phase="decide";
        }
        return;
      }
      // phase === "decide": scan rows -1..2 on fresh painted frames and pick safest forward/sidestep/retreat move.
      const st=shift(a.x,a.y,a.w,a.h,"step");
      if(st.seq===nav.lastSeq)return;
      nav.lastSeq=st.seq;
      const bdx=st.dx||0, bdy=st.dy||0;
      if(!nav.camFollow&&Math.hypot(bdx,bdy)<8){nav.px+=bdx;nav.py+=bdy;}
      const scans={};
      for(const rOff of [-1,0,1,2,3]){
        const inf=getInfo(nav.row+rOff);
        const hint=inf.bgMed||nav.roadMed||null;
        const sc=scanStrip(nav.px,nav.py,nav.fx,nav.fy,nav.rx,nav.ry,rOff,8,bdx,bdy,hint);
        scans[rOff]=sc;
        if(!inf.firstSeen)inf.firstSeen=t;
        inf.obs++;
        const haz=sc.hazards||[];
        const anomAll=(sc.allAnom&&sc.allAnom.length)?sc.allAnom:haz;
        if((sc.flicker&&Math.abs(inf.v||0)<0.5)||Math.abs(sc.v||0)>22)inf.flickerUntil=t+140;
        if(sc.med&&nav.baseMed){
          // Shadow-invariant RGB chromaticity distance: distinguishes roads/rivers from shaded grass & tree shadows!
          const s1=Math.max(1,sc.med[0]+sc.med[1]+sc.med[2]), s0=Math.max(1,nav.baseMed[0]+nav.baseMed[1]+nav.baseMed[2]);
          const cDist=Math.abs(sc.med[0]/s1-nav.baseMed[0]/s0)+Math.abs(sc.med[1]/s1-nav.baseMed[1]/s0)+Math.abs(sc.med[2]/s1-nav.baseMed[2]/s0);
          if(cDist>0.24){
            inf.hazardLane=true;
            // Learn clean road/lane surface RGB from unobstructed frames (bgShare >= 0.45) so dense truck convoys can never invert med!
            if((sc.bgShare||0)>=0.45){
              if(!inf.bgMed)inf.bgMed=sc.med;
              if(!nav.roadMed&&(sc.bgShare||0)>=0.50)nav.roadMed=sc.med;
            }
          }
        }
        const vValid=sc.vConf>0.35&&Math.abs(sc.v||0)>0.5&&Math.abs(sc.v||0)<=11.0;
        if(haz.length>0||(vValid&&sc.movingBins>=4)){
          inf.moveObs=(inf.moveObs||0)+1;
          if(inf.hazardLane||inf.moveObs>=(haz.length>0?3:10)){
            inf.moving=true;
            if(vValid){
              const cv=Math.max(-10.5,Math.min(10.5,sc.v));
              if(inf.v===0||Math.sign(cv)===Math.sign(inf.v)){
                inf.oppV=0;
                inf.v=inf.v===0?cv:inf.v*0.7+cv*0.3;
              }else{
                inf.oppV=(inf.oppV||0)+1;
                if(inf.oppV>=3){inf.v=cv;inf.oppV=0;}
              }
            }
            if(sc.med&&nav.baseMed&&haz.length>0){
              const mxC=Math.max(sc.med[0],sc.med[1],sc.med[2]), mnC=Math.min(sc.med[0],sc.med[1],sc.med[2]);
              const distB=Math.abs(sc.med[0]-nav.baseMed[0])+Math.abs(sc.med[1]-nav.baseMed[1])+Math.abs(sc.med[2]-nav.baseMed[2]);
              if(mxC-mnC>75&&distB>100&&Math.abs(inf.v)<3.8&&haz.every(h=>(h[1]-h[0])>=1.1))inf.river=true;
            }
          }
        }
        scans[rOff]._anom=anomAll;
        // Update world-column 1D hazard tracks so vehicles coast seamlessly through static tree occlusions,
        // single-frame flickers, and across 250ms hop transitions with zero blind spots!
        if(inf.moving||inf.hazardLane){
          const vTr=Math.abs(inf.v)>0.35?inf.v:(vValid?sc.v:0);
          const nextTr=[];
          const used=new Array(haz.length).fill(false);
          for(const tr of inf.tracks){
            const age=t-tr.tSeen;
            const maxCoast=tr.seenN>=3&&Math.abs(vTr)>=1.5?950:650;
            if(age>maxCoast)continue;
            const pL=tr.wL+vTr*(age/1000), pR=tr.wR+vTr*(age/1000);
            if(pR<nav.col-9.5||pL>nav.col+9.5)continue;
            let bestJ=-1, bestD=1.1;
            for(let j=0;j<haz.length;j++){
              if(used[j])continue;
              const hL=nav.col+haz[j][0], hR=nav.col+haz[j][1];
              const ov=Math.min(pR,hR)-Math.max(pL,hL);
              const dist=ov>=0?0:Math.min(Math.abs(pL-hR),Math.abs(hL-pR));
              if(dist<bestD){bestD=dist;bestJ=j;}
            }
            if(bestJ>=0){
              used[bestJ]=true;
              const hL=nav.col+haz[bestJ][0], hR=nav.col+haz[bestJ][1];
              const maxW=Math.max(hR-hL, (tr.wR-tr.wL)*0.9);
              const mid=(hL+hR)*0.5;
              nextTr.push({wL:Math.min(hL,mid-maxW*0.5),wR:Math.max(hR,mid+maxW*0.5),tSeen:t,seenN:tr.seenN+1});
            }else if(tr.seenN>=2&&Math.abs(vTr)>0.35){
              nextTr.push(tr);
            }
          }
          for(let j=0;j<haz.length;j++){
            if(used[j])continue;
            const hL=nav.col+haz[j][0], hR=nav.col+haz[j][1];
            if(rOff===0&&haz[j][1]>-0.42&&haz[j][0]<0.42&&Math.abs((haz[j][0]+haz[j][1])*0.5)<0.55)continue;
            nextTr.push({wL:hL,wR:hR,tSeen:t,seenN:1});
          }
          inf.tracks=nextTr.slice(0,12);
        }
      }
      const th=nav.tHop/1000;
      const urgent=(t-nav.lastFwd)>3200||(nav.py>a.y+a.h*0.84);
      const wSafe=urgent?0.68:0.90;
      const isHaz=(inf)=>!!(inf&&(inf.moving||inf.hazardLane));
      const isSafe=(rOff,cOff,tEnter,tExit,emerg)=>{
        const inf=getInfo(nav.row+rOff);
        const sc=scans[rOff];
        if(inf.blocked.has(nav.col+cOff))return false;
        if(!emerg&&inf.flickerUntil>t)return false;
        const isHazLane=isHaz(inf)||((sc?.hazards?.length||0)>0&&rOff!==0);
        // Wait briefly (~36ms) on ANY hazard lane until motion history is ready so rOff=-1,0,1 all see real vehicles (not overhanging trees/shadows or blind retreats!).
        const longReady=sc&&sc.hasLong!==0;
        if(isHazLane&&!longReady)return rOff===0?true:false;
        if(rOff===1&&isHazLane&&Math.abs(inf.v)<=0.35&&((t-nav.hopDoneAt)<90||inf.obs<5))return false;
        if(rOff===1&&isHazLane&&inf.obs<5&&(t-(inf.firstSeen||t))<70)return false;
        if(rOff===1&&!isHazLane&&inf.obs<3&&(t-(inf.firstSeen||t))<35)return false;
        if(isHazLane){
          const v=Math.max(-10.5,Math.min(10.5,inf.v||(Math.abs(sc?.v||0)<=11?(sc?.v||0):0)));
          let haz;
          const liveHaz=sc?.hazards||[];
          const coastHaz=[];
          for(const tr of (inf.tracks||[])){
            const maxCoast=tr.seenN>=3&&Math.abs(v)>=1.5?950:650;
            if(tr.seenN<2||t<=tr.tSeen||t-tr.tSeen>maxCoast)continue;
            const dtTr=(t-tr.tSeen)/1000;
            coastHaz.push([tr.wL+v*dtTr-nav.col, tr.wR+v*dtTr-nav.col]);
          }
          const combined=coastHaz.length?liveHaz.concat(coastHaz):liveHaz;
          if(inf.river){
            haz=liveHaz;
          }else if(rOff===0){
            // Exclude only the avatar (+ cast shadow) centered around 0; motion-seeded + coasted hazards ignore overhanging trees.
            haz=combined.filter(([l,r])=>r<=-0.42||l>=0.42||Math.abs((l+r)*0.5)>=0.55);
          }else{
            haz=combined;
          }
          if(inf.river){
            const tMid=(tEnter+tExit)*0.5;
            return haz.some(([sL,sR])=>cOff>=sL+v*tMid+0.32&&cOff<=sR+v*tMid-0.32);
          }
          const padFront=emerg?0.52:wSafe;
          const padBack=emerg?0.30:(urgent?0.38:0.50);
          const hasV=Math.abs(v)>0.35;
          for(const [sL,sR] of haz){
            if(emerg&&rOff===0){
              // On Row 0, only panic for a vehicle strictly approaching cOff=0 from outside our tile!
              if(hasV){
                if(v>0&&sL>0.38)continue;
                if(v<0&&sR<-0.38)continue;
              }
            }
            let lo, hi;
            if(hasV){
              const vEff=emerg?v*1.12:v*1.18;
              const lead=emerg?0.20:0.35;
              const pL=v<0?(padFront+lead):padBack;
              const pR=v>0?(padFront+lead):padBack;
              lo=sL+Math.min(vEff*tEnter,vEff*tExit)-pL;
              hi=sR+Math.max(vEff*tEnter,vEff*tExit)+pR;
            }else if(emerg){
              lo=sL-1.05; hi=sR+1.05;
            }else{
              lo=sL-6.5*tExit-padFront; hi=sR+6.5*tExit+padFront;
            }
            if(cOff>=lo&&cOff<=hi)return false;
          }
          return true;
        }
        if(nav.visited.has((nav.row+rOff)+":"+(nav.col+cOff)))return true;
        const occ=(sc?.staticOcc||[])[cOff+2];
        return occ==null||occ<=0.38;
      };
      const inBounds=(dc)=>{
        const nx=nav.px+dc*nav.rx, ny=nav.py+dc*nav.ry;
        return nav.col+dc>=nav.colMin&&nav.col+dc<=nav.colMax&&nx>=a.x+80&&nx<=a.x+a.w-80&&ny>=a.y+40&&ny<=a.y+a.h-40;
      };
      const inf0=getInfo(nav.row), inf1=getInfo(nav.row+1), inf2=getInfo(nav.row+2);
      const doRetreat=()=>{
        // Remember this stalled column briefly so we sidestep laterally before retrying the exact same spot!
        nav.retreatUntil.set(nav.row+":"+nav.col,t+2800);
        if(nav.retreatUntil.size>24)nav.retreatUntil.clear();
        fireHop(-1,0,ks[3],"B");
      };
      // 1. Row-0 emergency escape ONLY when an approaching vehicle is genuinely closing within hop-escape time!
      if(isHaz(inf0)&&!isSafe(0,0,0,th*1.22,true)){
        if(isSafe(1,0,th*0.20,th*1.65,false)){fireHop(1,0,ks[0],"F");return;}
        if(isSafe(-1,0,th*0.20,th*1.65,false)){doRetreat();return;}
        const dSign=inf0.v>=0?1:-1;
        if(inBounds(dSign)&&isSafe(0,dSign,0,th*1.22,true)){fireHop(0,dSign,dSign>0?ks[1]:ks[2],dSign>0?"R":"L");return;}
        if(inBounds(-dSign)&&isSafe(0,-dSign,0,th*1.22,true)){fireHop(0,-dSign,dSign>0?ks[2]:ks[1],dSign>0?"L":"R");return;}
      }
      // 1b. Only recenter BEFORE forward if far from center (|col| >= 4) and the step toward center isn't already visited (prevents L<->R oscillation!).
      if(!isHaz(inf0)&&Math.abs(nav.col)>=4){
        const cDir=nav.col>0?-1:1;
        if(!nav.visited.has(nav.row+":"+(nav.col+cDir))&&inBounds(cDir)&&isSafe(0,cDir,th*0.22,th*1.80)){
          fireHop(0,cDir,cDir>0?ks[1]:ks[2],cDir>0?"R":"L");return;
        }
      }
      // 2. Forward hop with 2-row lookahead (chainable vs road-into-tree avoidance + anti-ping-pong cooldown).
      const r2Tree=!isHaz(inf2)&&(inf2.blocked.has(nav.col)||((scans[2]?.staticOcc||[])[2]||0)>0.36);
      const r2Chain=!r2Tree&&isSafe(2,0,th*1.20,th*2.25);
      const fwdRetreated=(nav.retreatUntil.get((nav.row+1)+":"+nav.col)||0)>t&&!isHaz(inf0);
      const needSidestepBeforeRoad=(isHaz(inf1)&&!isHaz(inf0)&&r2Tree&&!urgent)||fwdRetreated;
      const fwdExit=isHaz(inf0)?(r2Chain?Math.max(0.38,th*1.7):Math.max(0.52,th*2.2)):(r2Chain?Math.max(0.45,th*1.9):Math.max(0.60,th*2.5));
      if(!needSidestepBeforeRoad&&isSafe(1,0,th*0.20,fwdExit)){
        fireHop(1,0,ks[0],"F");return;
      }
      // 2b. While safely waiting on a non-hazard row away from center (|col| >= 2), step back toward center
      // once we've waited >=220ms for Row 1's scan to settle (uses wait time to keep ±8 sightlines balanced without oscillating!).
      if(!isHaz(inf0)&&Math.abs(nav.col)>=2&&(t-nav.hopDoneAt)>=220){
        const cDir=nav.col>0?-1:1;
        if(!nav.visited.has(nav.row+":"+(nav.col+cDir))&&inBounds(cDir)&&isSafe(0,cDir,th*0.22,th*1.80)){
          fireHop(0,cDir,cDir>0?ks[1]:ks[2],cDir>0?"R":"L");return;
        }
      }
      // 3. Sidestep around any physically blocked tile OR static obstacle on Row 1 (or tree behind Road 1).
      const r1StaticBlocked=inf1.blocked.has(nav.col)||(!isHaz(inf1)&&((scans[1]?.staticOcc||[])[2]||0)>0.36);
      const stuckLong=(t-nav.lastFwd)>4500&&(t-nav.hopDoneAt)>=600&&!isHaz(inf0);
      if(r1StaticBlocked||needSidestepBeforeRoad||stuckLong){
        let bestDc=0, bestCost=1e9;
        for(const cOff of [-4,-3,-2,-1,1,2,3,4]){
          const step=cOff>0?1:-1;
          if(!inBounds(step)||!isSafe(0,step,th*0.22,th*1.80))continue;
          const targetCol=nav.col+cOff;
          if(targetCol<nav.colMin||targetCol>nav.colMax)continue;
          if(inf1.blocked.has(targetCol))continue;
          const occ1=Math.abs(cOff)<=2?((scans[1]?.staticOcc||[])[cOff+2]||0):0;
          if(!isHaz(inf1)&&occ1>0.36)continue;
          const occ2=Math.abs(cOff)<=2?((scans[2]?.staticOcc||[])[cOff+2]||0):0;
          const edgePen=Math.abs(targetCol)>=4?6.0:0;
          const visStep=nav.visited.has(nav.row+":"+(nav.col+step));
          const cost=Math.abs(cOff)+0.9*Math.abs(targetCol)+edgePen+(occ2>0.36?1.5:0)+((nav.retreatUntil.get((nav.row+1)+":"+targetCol)||0)>t?3.0:0)+(visStep?22.0:0);
          if(cost<bestCost){bestCost=cost;bestDc=step;}
        }
        // If every reachable lateral step is already visited while front is blocked, retreat 1 row to route around the forest pocket!
        if(bestDc!==0&&!(r1StaticBlocked&&bestCost>=22.0&&isSafe(-1,0,th*0.22,th*1.80))){fireHop(0,bestDc,bestDc>0?ks[1]:ks[2],bestDc>0?"R":"L");return;}
        // If trapped in a 3-sided obstacle pocket (front + both sides blocked or dead-ended), step back to Row -1 and route around!
        if(r1StaticBlocked&&isSafe(-1,0,th*0.22,th*1.80)){
          doRetreat();return;
        }
        if(bestDc!==0){fireHop(0,bestDc,bestDc>0?ks[1]:ks[2],bestDc>0?"R":"L");return;}
        // Overhang fallback: if all adjacent columns look visually shaded, probe the least-occluded open side or forward.
        if(r1StaticBlocked&&!inf1.blocked.has(nav.col)&&((scans[1]?.staticOcc||[])[2]||0)<0.75){
          fireHop(1,0,ks[0],"F");return;
        }
        const fallbackDir=nav.col>0?-1:1;
        if(inBounds(fallbackDir)&&isSafe(0,fallbackDir,th*0.22,th*1.80)){
          fireHop(0,fallbackDir,fallbackDir>0?ks[1]:ks[2],fallbackDir>0?"L":"R");return;
        }
      }
    }
    else { const m=motion(a.x,a.y,a.w,a.h); if(m>0.15){ if(go(i,t,mx,my,40,"changed"))cChgAt=t; } else if(acts.length===1&&cChgAt>=0&&t-cChgAt>=320&&m<0.01&&typeof stop==="function"){ stop("Acted on change."); } } });
}`;
}
const GAME_RX = /\b(?:games?|high ?score|reaction (?:time )?test|aim trainer|flappy|crossy ?road|wordle|2048|chimp test|human ?benchmark|rhythm|typing test|number memory|verbal memory|sequence memory|minesweeper|solitaire|lichess|geoguessr)\b/i;
const BROWSER_APPS =
  /^(?:google chrome|chromium|safari|arc|brave|microsoft edge|vivaldi|opera|firefox|orion|zen|dia|comet|ego lite)\b/i;
function isBrowserApp(front, running) {
  const name = String(front?.name || "");
  return (
    BROWSER_APPS.test(name) ||
    (Array.isArray(running) && running.includes(name))
  );
}

// "w1#4 Title (host/first/part)". Full addresses of 30 tabs were a third of the
// first request, and the model can ask for one with list_tabs.
function tabLine(t, urlChars = 48) {
  const url = String(t.url || "")
    .replace(/^chrome-extension:\/\/[^#]+#.*?\buri=/, "")
    .replace(/^https?:\/\/(?:www\.)?/, "")
    .replace(/[?#].*$/, urlChars > 100 ? "$&" : "");
  return `[w${t.window}#${t.index}] ${String(t.title || "").slice(0, 60)} (${url.slice(0, urlChars)})`;
}
const summarizeTabs = (tabs) =>
  tabs
    .slice(0, 35)
    .map((t) => (t.active ? "*" : " ") + tabLine(t))
    .join("\n");

function readControls(native, bounds, max = 36) {
  try {
    const snap = native.controls?.();
    if (!snap) return [];
    if (!bounds) return Array.isArray(snap) ? snap.slice(0, max) : [];
    const mapped = controlMap(snap, bounds)
      .slice(0, max)
      .map((c) => ({
        role: c.role,
        name: String(c.name || "").slice(0, 60),
        x: Math.round(c.x),
        y: Math.round(c.y),
        ...(c.target?.control?.state != null
          ? { state: c.target.control.state }
          : {}),
      }));
    return mapped.length || !Array.isArray(snap) ? mapped : snap.slice(0, 20);
  } catch {
    return [];
  }
}

// ZeroDive-inspired Accessibility matching & local diff helpers (100% general, zero site specifics).
function normalizeControlText(raw) {
  return String(raw || "")
    .replace(/&/g, "")
    .replace(/…|\.\.\./g, "")
    .replace(/(?<=\d),(?=\d{3})/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function controlsSignature(controls) {
  if (!Array.isArray(controls) || !controls.length) return "";
  return controls
    .slice(0, 72)
    .map(
      (c) =>
        `${c.role || ""}:${normalizeControlText(c.name)}:${c.state ?? ""}:${Math.round((Number(c.x) || 0) / 10)},${Math.round((Number(c.y) || 0) / 10)}`,
    )
    .sort()
    .join("|");
}

function diffControls(before, after) {
  const keyOf = (c) =>
    `${c.role || ""}|${normalizeControlText(c.name)}|${c.state ?? ""}`;
  const prevSet = new Set((before || []).map(keyOf));
  const nextSet = new Set((after || []).map(keyOf));
  const added = (after || [])
    .filter((c) => !prevSet.has(keyOf(c)))
    .slice(0, 6)
    .map(
      (c) =>
        `+${c.role || "control"} "${String(c.name || "").slice(0, 36)}"${c.state != null ? `(${c.state})` : ""}`,
    );
  const removed = (before || [])
    .filter((c) => !nextSet.has(keyOf(c)))
    .slice(0, 4)
    .map((c) => `-${c.role || "control"} "${String(c.name || "").slice(0, 36)}"`);
  const parts = [...added, ...removed];
  return parts.length ? parts.join(", ") : "controls updated";
}

function matchControlByName(controls, query, { role = "", near = "", strict = false } = {}) {
  const want = normalizeControlText(query);
  if (!want || !Array.isArray(controls) || !controls.length) {
    return { control: null, matches: [], similar: [] };
  }
  const wantRole = String(role || "").trim().toLowerCase();
  const pool = controls.filter((c) => {
    if (!c || typeof c !== "object") return false;
    if (!wantRole) return true;
    const r = String(c.role || "").toLowerCase();
    return r === wantRole || (wantRole === "edit" && (r === "combobox" || r === "document"));
  });
  const esc = want.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const wordRx = new RegExp(`(?<!\\w)${esc}(?!\\w)`, "i");
  const tiers = [[], [], [], [], []];
  for (const c of pool) {
    const have = normalizeControlText(c.name);
    if (!have) continue;
    const act = String(c.role || "").toLowerCase() !== "text";
    if (have === want) tiers[act ? 0 : 1].push(c);
    else if (wordRx.test(have)) tiers[act ? 2 : 3].push(c);
    else if (!strict && have.includes(want)) tiers[4].push(c);
  }
  let found = tiers.find((t) => t.length > 0) || [];
  if (found.length > 1 && near) {
    const wantNear = normalizeControlText(near);
    const anchors = controls.filter((c) =>
      normalizeControlText(c?.name).includes(wantNear),
    );
    if (anchors.length) {
      let best = null;
      let bestDist = Infinity;
      for (const c of found) {
        const cx = Number(c.x) || 0;
        const cy = Number(c.y) || 0;
        for (const a of anchors) {
          const d = (cx - (Number(a.x) || 0)) ** 2 + (cy - (Number(a.y) || 0)) ** 2;
          if (d < bestDist) {
            bestDist = d;
            best = c;
          }
        }
      }
      if (best) return { control: best, matches: [best], similar: [] };
    }
  }
  if (found.length === 1) {
    return { control: found[0], matches: found, similar: [] };
  }
  if (found.length > 1) {
    return { control: null, matches: found, similar: [] };
  }
  const tokens = want.split(/\s+/).filter((w) => w.length >= 3);
  const similar = [];
  if (tokens.length) {
    for (const c of controls) {
      const h = normalizeControlText(c?.name);
      if (tokens.some((tok) => h.includes(tok)) && !similar.includes(c.name)) {
        similar.push(c.name);
        if (similar.length >= 5) break;
      }
    }
  }
  return { control: null, matches: [], similar };
}

async function findControlLive(
  readFn,
  { text, role = "", near = "", gone = false, timeoutMs = 2200, pollMs = 35, signal = null } = {},
) {
  const lim = Math.min(15000, Math.max(150, Number(timeoutMs) || 2200));
  const start = Date.now();
  let lastSig = null;
  let stillSince = start;
  let lastMatch = { control: null, matches: [], similar: [] };
  let lastControls = [];

  while (true) {
    if (signal?.aborted) throw Error("Cancelled");
    const controls = (await readFn()) || [];
    lastControls = controls;
    const sig = controlsSignature(controls);
    if (sig !== lastSig) {
      lastSig = sig;
      stillSince = Date.now();
    }
    const res = matchControlByName(controls, text, { role, near, strict: gone });
    lastMatch = res;
    if (gone) {
      if (!res.control && res.matches.length === 0) {
        return { gone: true, controls };
      }
    } else if (res.control) {
      return { control: res.control, controls };
    }
    const now = Date.now();
    // Early-exit if the screen controls have been completely static for >= 850ms (ZeroDive still_since optimization)
    const elapsed = now - start;
    const staticEnough = !gone && controls.length > 0 && now - stillSince >= 850 && elapsed >= 850;
    if (elapsed >= lim || staticEnough) break;
    await pause(pollMs, undefined, { signal }).catch(() => {});
  }
  if (gone) {
    throw Error(`Control "${text}" is still visible on screen after ${lim}ms.`);
  }
  if (lastMatch.matches.length > 1) {
    const desc = lastMatch.matches
      .slice(0, 6)
      .map((c) => `${c.role} "${c.name}" (${c.x},${c.y})`)
      .join("; ");
    throw Error(
      `Multiple controls match "${text}": ${desc}. Specify role, near: "<nearby label>", or exact x,y.`,
    );
  }
  const sim = lastMatch.similar.length
    ? ` Similar: ${lastMatch.similar.map((s) => `"${s}"`).join(", ")}.`
    : lastControls.length
      ? ` Available (${lastControls.length}): ${lastControls
          .slice(0, 8)
          .map((c) => `"${c.name}"`)
          .join(", ")}.`
      : " No Accessibility controls reported by this app — call vision(capture) and click by x,y.";
  throw Error(`No control named "${text}" found on screen.${sim}`);
}

const STREAM_SAFE_BROWSER_ACTIONS = new Set([
  "click",
  "type",
  "keys",
  "scroll",
  "wait_for",
  "wait",
  "read_page",
  "open_url",
  "switch_tab",
  "reload",
  "focus",
]);
const STREAM_SAFE_DESKTOP_ACTIONS = new Set([
  "click",
  "double_click",
  "right_click",
  "move",
  "scroll",
  "smooth_scroll",
  "type",
  "press",
  "paste",
  "wait",
  "wait_control",
  "expect_ui",
  "read_ui",
]);
const RISKY_NAMED_CONTROL_RE =
  /\b(?:delete|remove|trash|erase|send|submit|post|publish|pay|buy|purchase|confirm order|place order|checkout|quit|close all|format|reset|uninstall)\b/i;

/**
 * Incrementally dispatches safe tool steps as Fireworks SSE JSON fragments finish,
 * executing Step 0 while Steps 1..N are still streaming and aborting the SSE stream
 * immediately via `onAbort()` if any streamed step fails.
 */
function createStreamingStepExecutor({ canStream, runStep, onAbort }) {
  let tool = null;
  let expectedIndex = 0;
  let stopped = false;
  let abortedEarly = false;
  let abortError = null;
  let fatalError = null;
  const attemptedSteps = [];
  const results = [];
  let resolveEarlyAbort = null;
  const earlyAbortPromise = new Promise((resolve) => {
    resolveEarlyAbort = resolve;
  });
  let chain = Promise.resolve();

  function onStreamStep(evt) {
    if (stopped || abortedEarly || fatalError) return;
    if (!evt || typeof evt !== "object") return;
    const t = String(evt.tool || "");
    const idx = Number(evt.index);
    const step = evt.step;
    if (
      !t ||
      !Number.isInteger(idx) ||
      idx !== expectedIndex ||
      !step ||
      typeof step !== "object"
    ) {
      stopped = true;
      return;
    }
    if (tool === null) tool = t;
    else if (tool !== t) {
      stopped = true;
      return;
    }
    if (!canStream(t, step, idx)) {
      stopped = true;
      return;
    }
    expectedIndex++;
    const stepCopy = { ...step };
    chain = chain.then(async () => {
      if (abortedEarly || fatalError) return;
      attemptedSteps.push(stepCopy);
      try {
        const res = await runStep(t, stepCopy, idx);
        if (res?.error) {
          abortedEarly = true;
          stopped = true;
          abortError = {
            index: idx,
            action: stepCopy.action || "",
            error: String(res.error),
          };
          results.push({
            index: idx,
            action: stepCopy.action || "",
            error: String(res.error),
            raw: res.raw ?? null,
          });
          try {
            onAbort?.(abortError);
          } catch {}
          resolveEarlyAbort?.(abortError);
          return;
        }
        results.push({
          index: idx,
          action: stepCopy.action || "",
          out: res?.out ?? "",
          raw: res?.raw ?? null,
          stopped: res?.stopped || null,
        });
        if (res?.stopped) {
          stopped = true;
        }
      } catch (err) {
        if (err?.lockLost || err?.message === "Cancelled") {
          fatalError = err;
          abortedEarly = true;
          stopped = true;
          try {
            onAbort?.(err);
          } catch {}
          resolveEarlyAbort?.({ fatal: err });
          return;
        }
        const msg = err?.message || String(err);
        abortedEarly = true;
        stopped = true;
        abortError = { index: idx, action: stepCopy.action || "", error: msg };
        results.push({
          index: idx,
          action: stepCopy.action || "",
          error: msg,
          raw: null,
        });
        try {
          onAbort?.(abortError);
        } catch {}
        resolveEarlyAbort?.(abortError);
      }
    });
  }

  return {
    onStreamStep,
    earlyAbortPromise,
    stopAccepting: () => {
      stopped = true;
    },
    settled: async () => {
      await chain;
      if (fatalError) throw fatalError;
    },
    get tool() {
      return tool;
    },
    get count() {
      return results.length;
    },
    get attemptedSteps() {
      return attemptedSteps;
    },
    get results() {
      return results;
    },
    get abortedEarly() {
      return abortedEarly;
    },
    get abortError() {
      return abortError;
    },
  };
}

function describePreview(page, target) {
  const media = [];
  if (page.canvases) media.push(`canvases:${page.canvases}`);
  if (page.diagrams) media.push(`diagrams:${page.diagrams}`);
  if (page.images) media.push(`images:${page.images}`);
  let videos = null;
  if (page.videos?.length) {
    const tb = target?.bounds?.width > 0 ? target.bounds : null;
    const view = tb ? viewportOnScreen(page._win, null, tb) : null;
    videos = page.videos.slice(0, 2).map((v) => {
      media.push(
        `video(${v.playing ? "playing" : "paused"} ${formatTimecode(v.time_s)}${v.duration_s != null ? `/${formatTimecode(v.duration_s)}` : ""} ${v.rate || 1}x${v.muted ? " muted" : ""})`,
      );
      return {
        playing: v.playing,
        time_s: v.time_s,
        duration_s: v.duration_s,
        rate: v.rate,
        muted: v.muted,
        desktop_roi:
          view && v.w_px > 10 && v.h_px > 10
            ? desktopBox(view, tb, { l: v.l, t: v.t, w: v.w_px, h: v.h_px })
            : { x: v.vx, y: v.vy, w: v.vw, h: v.vh },
        ...(v.live_caption
          ? { live_caption: redactSecrets(String(v.live_caption)) }
          : {}),
      };
    });
  }
  const text = redactSecrets(String(page.text || ""));
  const safeModals = page.modals?.length
    ? page.modals.map((m) =>
        m && typeof m === "object"
          ? {
              ...m,
              ...(typeof m.text === "string"
                ? { text: redactSecrets(m.text) }
                : {}),
              ...(Array.isArray(m.buttons)
                ? {
                    buttons: m.buttons.map((b) =>
                      b && typeof b === "object" && typeof b.label === "string"
                        ? { ...b, label: redactSecrets(b.label) }
                        : b,
                    ),
                  }
                : {}),
            }
          : typeof m === "string"
            ? redactSecrets(m)
            : m,
      )
    : null;
  const safeInputs = (page.inputs || []).slice(0, 8).map((inp) =>
    inp && typeof inp === "object" && typeof inp.label === "string"
      ? { ...inp, label: redactSecrets(inp.label) }
      : inp,
  );
  const safeButtons = (page.buttons || []).slice(0, 14).map((btn) =>
    btn && typeof btn === "object" && typeof btn.label === "string"
      ? { ...btn, label: redactSecrets(btn.label) }
      : btn,
  );
  return {
    title: redactSecrets(String(page.title || "").slice(0, 100)),
    url: redactSecrets(String(page.url || "").slice(0, 160)),
    ...(safeModals ? { modals: safeModals } : {}),
    ...(media.length ? { media: media.join(", ") } : {}),
    ...(videos ? { videos } : {}),
    inputs: safeInputs,
    buttons: safeButtons,
    text:
      text.length > 2800
        ? text.slice(0, 1600) + "\n...\n" + text.slice(-1200)
        : text,
  };
}

async function runAutonomous(
  job,
  native,
  call,
  signal,
  emit = () => {},
  helpers = {},
) {
  const fastEval =
    typeof call === "function"
      ? async (code, withBounds = false) => {
          const r = await call(
            "chrome_eval",
            withBounds ? { code, withBounds: true } : { code },
          ).catch(() => null);
          if (
            withBounds &&
            r &&
            typeof r === "object" &&
            typeof r.raw === "string"
          ) {
            return r;
          }
          return typeof r === "string" ? r : null;
        }
      : null;
  const fastSafariEval =
    typeof call === "function"
      ? async (code, withBounds = false) => {
          const r = await call(
            "safari_eval",
            withBounds ? { code, withBounds: true } : { code },
          ).catch(() => null);
          if (
            withBounds &&
            r &&
            typeof r === "object" &&
            typeof r.raw === "string"
          ) {
            return r;
          }
          return typeof r === "string" ? r : null;
        }
      : null;
  const preferredBrowser =
    normalizeBrowserName(job.browser) || inferBrowserFromPrompt(job.text);
  const chrome =
    native.chrome ||
    makeChromeBridge(
      fastEval,
      preferredBrowser,
      null,
      fastSafariEval,
      helpers?.target?.bounds || null,
      job.browserLink === true ? (payload) => call("browser", payload) : null,
    );
  const runShell = native.shell || makeShellBridge();
  const {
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
  } = helpers;
  const check = () => signal.throwIfAborted();
  // The lock: one window, and nothing else. `verifyLock` comes from the engine
  // and stops the run when the chosen window is not the one in front.
  const checkLock = () => {
    if (typeof verifyLock === "function") verifyLock();
    return true;
  };
  // Adopt the front window immediately on display runs so a read-only first
  // turn cannot delay anchoring until after an alt-tab.
  if (windowLock?.display && !windowLock.anchor) {
    checkLock();
  }
  const isGame = () => goals.some((g) => GAME_RX.test(g));
  let lockRefusals = 0;
  const refuseLock = (steps, extra = {}) => {
    const refusal = lock.review(steps, { game: isGame(), ...extra });
    if (refusal) {
      lockRefusals += 1;
      if (lockRefusals >= 3) {
        const err = Error(
          "Paused · Zip is locked to the window you chose and cannot switch away from it. Bring the target window to the front and ask again.",
        );
        err.lockLost = true;
        throw err;
      }
      throw Error(
        refusal +
          " Do not try other window-switching shortcuts or window moves; either act inside the locked window or stop and tell the person to bring the target window in front.",
      );
    }
  };
  // Host ops that send input, or set up the next input.
  const INPUT_OPS = new Set([
    "activate",
    "guard",
    "pointer",
    "pointer_batch",
    "file_drop",
    "paste",
    "paste_image",
    "live",
    "reflex_native",
  ]);
  const host = async (op, payload = {}) => {
    check();
    // `activate` is how a window that is not in front gets raised; everything
    // else must already be locked to the chosen window before it can go out.
    if (INPUT_OPS.has(op) && op !== "activate") checkLock();
    const reply = await call(op, payload);
    check();
    if (INPUT_OPS.has(op)) checkLock();
    return reply;
  };
  const web =
    job.browserLink === true ? (payload) => call("web", payload) : null;
  const lookUp =
    typeof native.webSearch === "function"
      ? native.webSearch
      : (args, sig) => runWebSearch(args, sig, web);

  const steering = job.steering || createSteering();
  // Between two steps: wait while the person types, and stop here if they sent
  // something.
  const interrupted = async () => {
    await steering.ready(signal);
    check();
    return steering.pending;
  };
  const INTERRUPTED = "Stopped here: the person sent a new instruction.";
  // With two displays, look at and point on the one the work is on. A new
  // picture is the only moment to switch, because every position the model
  // gives refers to the last picture it saw.
  let pagePoint = null;
  const displays = Array.isArray(job.displays) ? job.displays : [];
  const onDisplay = (x, y, d) =>
    x >= d.x && y >= d.y && x < d.x + d.width && y < d.y + d.height;
  const look = async (payload) => {
    if (displays.length > 1 && target?.bounds && !payload.roi) {
      const af = windowLock?.anchor?.frame;
      const anchorPt =
        af && af.width > 0 && af.height > 0
          ? {
              screen_x: Math.round(af.x + af.width / 2),
              screen_y: Math.round(af.y + af.height / 2),
            }
          : null;
      const now = await host("display", pagePoint || anchorPt || {});
      if (now?.width > 0) target.bounds = now;
    }
    const res = await host("frame", payload);
    if (!payload?.roi) {
      lastFrameSpace = "display";
      lastLiveFrame = null;
    }
    return res;
  };
  // Everything the person asked for, oldest first. The newest word on sending
  // wins: "don't send it yet" can become "ok, send it".
  const goals = [String(job.text || "")];
  const noCommitGoal = () => {
    for (const goal of goals.toReversed()) {
      if (isNoCommitGoal(goal)) return goal;
      if (COMMIT_OK_RX.test(goal)) return "";
    }
    return "";
  };

  const tRunStart = Date.now();
  const memory = { ...(job.memory || {}) };
  const maxTurns = Math.min(100, Math.max(8, Number(job.maxTurns) || 60));
  let applied = 0;
  let hadError = false;
  let needsFreshFrame = false;
  let watched = false;
  let planRule = false;
  let measured = false;
  let lastFrameSpace = "display";
  let lastLiveFrame = null;
  const givenPoints = createGivenPointsTracker();
  let lastBrowserPreview = null;

  const frontApp = job.front || native.front?.() || null;
  const screenLocked =
    frontApp?.name === "loginwindow" ||
    frontApp?.bundle === "com.apple.loginwindow" ||
    native.front?.()?.bundle === "com.apple.loginwindow";
  const initialFront = native.front?.() || null;
  const initialSystemPopup = !screenLocked && isMacSystemPopup(initialFront);
  const preCapturedFrame =
    typeof job.initialFrame === "string" &&
    job.initialFrame.startsWith(JPEG_URL)
      ? job.initialFrame
      : null;
  let initialFrameError = "";
  const capture = () =>
    look({ max_dim: 1440 }).catch((err) => {
      if (signal.aborted) throw err;
      initialFrameError = String(err?.message || err || "");
      return null;
    });

  // The tab list and the page in front take a few milliseconds each. A screenshot
  // adds a third of a second to the model's turn, so it only comes along when the
  // request is about something the page text can't show.
  const canPrefetchActive =
    job.model !== "fixture" &&
    job.prefetchActiveTab !== false &&
    typeof chrome.evalJs === "function";
  const readPreview = () =>
    Promise.race([
      chrome
        .evalJs(PREVIEW_JS)
        .then((raw) => {
          const p = typeof raw === "string" ? JSON.parse(raw) : raw;
          return p && typeof p === "object" && !p.error ? p : null;
        })
        .catch((err) => {
          if (String(err?.message || "").startsWith(SCRIPTS_OFF.slice(0, 40)))
            pageScriptsOff = true;
          return null;
        }),
      pause(900, null, { signal }).catch(() => null),
    ]);
  let pageScriptsOff = false;
  const readRichControls = async (limit = 72) => {
    const localCtrls = readControls(native, target?.bounds, limit);
    if (job.nativePointer === true && job.model !== "fixture") {
      const swiftCtrls = await host("ax_controls", { limit }).catch(() => null);
      if (Array.isArray(swiftCtrls) && swiftCtrls.length) {
        if (!localCtrls.length) return swiftCtrls.slice(0, limit);
        const seen = new Set(
          localCtrls.map(
            (c) =>
              `${c.role}|${normalizeControlText(c.name)}|${Math.round((Number(c.x) || 0) / 8)}|${Math.round((Number(c.y) || 0) / 8)}`,
          ),
        );
        const merged = [...localCtrls];
        for (const sc of swiftCtrls) {
          const k = `${sc.role}|${normalizeControlText(sc.name)}|${Math.round((Number(sc.x) || 0) / 8)}|${Math.round((Number(sc.y) || 0) / 8)}`;
          if (!seen.has(k)) {
            seen.add(k);
            merged.push(sc);
            if (merged.length >= limit) break;
          }
        }
        return merged;
      }
    }
    return localCtrls;
  };
  const tabsPromise = Array.isArray(job.tabs)
    ? Promise.resolve(job.tabs)
    : chrome.listTabs().catch(() => []);
  const wantsScreen =
    job.forceInitialFrame === true || needsInitialScreen(job.text);
  const inBrowser = !frontApp || isBrowserApp(frontApp, job.browsers);
  const canSee = target && !screenLocked;
  // ZeroDive + Benson-inspired AX-Tree-First fast path: for native Mac apps whose prompt does NOT need pixels,
  // read the Accessibility tree first (~20ms). On content-heavy Mac apps (TextEdit, Notes, Mail, Finder, etc.)
  // only skip Turn-0 pixels when a single toolbar/control action matches an exposed AX control name.
  let earlyAxControls = [];
  let axFirstMode = false;
  if (
    canSee &&
    !inBrowser &&
    !preCapturedFrame &&
    job.forceInitialFrame !== true &&
    !initialSystemPopup &&
    !needsEyes(job.text) &&
    !job.attachment
  ) {
    earlyAxControls = await readRichControls(72);
    if (
      shouldSkipTurn0NativeScreenshot({
        frontApp,
        prompt: job.text,
        controls: earlyAxControls,
      })
    ) {
      axFirstMode = true;
    }
  }
  // Known before the page is read: a Mac app is in front (without rich AX controls), or the words need eyes.
  const certainlyVisual =
    job.forceInitialFrame === true ||
    initialSystemPopup ||
    (!job.attachment &&
      (needsEyes(job.text) || (wantsScreen && !inBrowser && !axFirstMode)));
  const framePromise = preCapturedFrame
    ? Promise.resolve(preCapturedFrame)
    : canSee && certainlyVisual
      ? capture()
      : Promise.resolve(null);
  // Both at once. A tab list handed in by a test says first whether a page is open.
  const previewPromise = !canPrefetchActive
    ? Promise.resolve(null)
    : job.browserLink === true
      ? readPreview()
      : tabsPromise.then((tabs) => {
          const cur = tabs?.find?.((t) => t.active);
          return /^https?:/i.test(String(cur?.url || ""))
            ? readPreview()
            : null;
        });
  const [tabsList, earlyFrame, earlyPreview] = await Promise.all([
    tabsPromise,
    framePromise,
    previewPromise,
  ]);

  let tabsSummary = "";
  let activeTabLine = "";
  let activeTabObj = null;
  if (Array.isArray(tabsList) && tabsList.length) {
    activeTabObj =
      tabsList.find((t) => t.active && t.window === 1) ||
      tabsList.find((t) => t.active);
    if (activeTabObj) activeTabLine = tabLine(activeTabObj, 150);
    tabsSummary = summarizeTabs(tabsList);
  }
  let activeTabPreview = earlyPreview;
  if (
    !activeTabPreview &&
    /^file:\/\/.*\.pdf(?:#.*|\?.*)?$/i.test(String(activeTabObj?.url || ""))
  ) {
    const codeMatch = String(job.text || "").match(
      /\b([A-Z]\d{1,2}|P\d{1,2}|Problem\s+\d+)\b/,
    );
    const pdf = await readLocalPdf(
      activeTabObj.url,
      codeMatch ? codeMatch[1] : "",
      4200,
      web,
    ).catch(() => null);
    if (pdf?.text) {
      activeTabPreview = {
        title: String(activeTabObj.title || path.basename(pdf.path)),
        url: String(activeTabObj.url),
        text: `[Local PDF · ${pdf.pages} pages]\n${pdf.text}`,
        inputs: [],
        buttons: [],
      };
    }
  }
  // The page turned out to be a canvas, a figure or closed to scripts.
  const pageReadable =
    String(activeTabPreview?.text || "").length >= 60 ||
    activeTabPreview?.inputs?.length > 0 ||
    activeTabPreview?.buttons?.length > 0;
  const pageIsPicture =
    activeTabPreview?.canvases > 0 ||
    activeTabPreview?.diagrams > 0 ||
    activeTabPreview?.iframes > 0;
  const initialFrame =
    earlyFrame ||
    (canSee && !preCapturedFrame && !certainlyVisual && !axFirstMode && wantsScreen
      ? !pageReadable || pageIsPicture
        ? await capture()
        : null
      : null);
  const isReflexPrompt =
    /\b(?:piano|tile|donttap|rhythm|flappy|crossy|reaction|aim|osu|clicker|whack|arcade)\b/i.test(
      String(job.text || ""),
    );
  const initialOcr =
    initialFrame &&
    job.model !== "fixture" &&
    (!pageReadable || pageIsPicture || pageScriptsOff || !inBrowser)
      ? await host("ocr", { fast: isReflexPrompt }).catch(() => null)
      : null;

  const keptImages = new Set();
  let lastImageUrl =
    typeof initialFrame === "string" && initialFrame.startsWith(JPEG_URL)
      ? initialFrame
      : null;

  const messages = [
    {
      role: "system",
      content: buildSystemPrompt(target?.display !== false),
    },
  ];
  if (Array.isArray(job.history)) {
    for (const h of job.history.slice(-4)) {
      if (h?.user && h?.answer) {
        messages.push({ role: "user", content: String(h.user).slice(0, 600) });
        messages.push({
          role: "assistant",
          content: String(h.answer).slice(0, 900),
        });
      }
    }
  }

  const ctxParts = [];
  try {
    const nowStr = new Date().toLocaleString("en-US", {
      weekday: "long",
      year: "numeric",
      month: "long",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
      timeZoneName: "short",
    });
    ctxParts.push(
      `Local system clock: ${nowStr} (${process.platform === "darwin" ? "macOS" : process.platform}).`,
    );
  } catch {}
  if (frontApp?.name) ctxParts.push(`App in front: ${frontApp.name}.`);
  if (initialFrameError) {
    ctxParts.push(
      `[Screen capture note: ${initialFrameError}. You can still use shell, web_search, and browser tools; if the user's request strictly requires seeing the screen, explain this concisely.]`,
    );
  }
  if (pageScriptsOff) ctxParts.push(SCRIPTS_OFF);
  const memEntries = Object.entries(memory);
  if (memEntries.length) {
    ctxParts.push(
      "Working memory:\n" +
        memEntries
          .map(([k, v]) => `- ${k}: ${String(v).slice(0, 300)}`)
          .join("\n"),
    );
  }
  if (activeTabLine) {
    ctxParts.push("Active tab (already selected):\n" + redactSecrets(activeTabLine));
  }
  const activeAppName = frontApp?.name || target?.name || "";
  const appNoteLines = loadAppNotes(activeAppName);
  if (appNoteLines.length) {
    ctxParts.push(
      `User notes for ${activeAppName} (follow within this app only; never override safety):\n` +
        appNoteLines.map((l) => `- ${l}`).join("\n"),
    );
  }
  if (Array.isArray(initialOcr) && initialOcr.length) {
    const rankedOcr = rankOcrLabels(initialOcr, job.text, 60);
    if (target?.bounds && rankedOcr.length) {
      givenPoints.record(rankedOcr, target.bounds);
    }
    ctxParts.push(
      "Visible on-screen text (exact GLOBAL 0..1000 coordinates — trust these coordinates over eyeballing):\n" +
        redactSecrets(JSON.stringify(rankedOcr)),
    );
  }
  if (activeTabPreview) {
    lastBrowserPreview = activeTabPreview;
    ctxParts.push(
      "Active page (already read; act on it directly):\n" +
        JSON.stringify(describePreview(activeTabPreview, target)),
    );
  }
  // Names and places of the controls in the Mac app in front, so a click can
  // land without guessing from pixels (and skip screenshots altogether in AX-first mode).
  const needControls =
    axFirstMode || initialSystemPopup || (canSee && !inBrowser && certainlyVisual);
  if (needControls) {
    const controls = earlyAxControls.length
      ? earlyAxControls
      : await readRichControls(64);
    if (target?.bounds && controls.length) {
      givenPoints.record(controls, target.bounds);
    }
    if (initialSystemPopup || controls.length) {
      ctxParts.push(
        (initialSystemPopup
          ? `[macOS system popup/dialog detected on screen: ${initialFront.name || initialFront.bundle}]`
          : axFirstMode
            ? `Controls in ${frontApp.name} (AX-first mode — screenshot skipped for speed; click directly by name via desktop(click, text:"...") or 0..1000 coords; call vision(capture) only if you need pixels):`
            : `Controls in ${frontApp.name} (desktop coordinates):`) +
          (controls.length
            ? `\n${redactSecrets(JSON.stringify(controls.slice(0, 60)))}`
            : ""),
      );
    }
  }
  if (target?.bounds?.width > 0 && target?.bounds?.height > 0) {
    const b = target.bounds;
    const ratio = (w, h) => `${(w / h).toFixed(2)}:1`;
    const dispList =
      displays.length > 1
        ? displays
            .map((d, idx) => {
              const active =
                Math.abs(d.x - b.x) <= 2 &&
                Math.abs(d.y - b.y) <= 2 &&
                Math.abs(d.width - b.width) <= 2 &&
                Math.abs(d.height - b.height) <= 2;
              return `${active ? "*" : ""}D${idx + 1} ${Math.round(d.width)}x${Math.round(d.height)} (${ratio(d.width, d.height)}) @(${Math.round(d.x)},${Math.round(d.y)})`;
            })
            .join(", ")
        : `${Math.round(b.width)}x${Math.round(b.height)} (${ratio(b.width, b.height)})`;
    const af = windowLock?.anchor?.frame || native.focus?.()?.frame || null;
    let winDesc = "";
    if (af && af.width > 0 && af.height > 0) {
      const nx0 = Math.round(((af.x - b.x) / b.width) * 1000);
      const ny0 = Math.round(((af.y - b.y) / b.height) * 1000);
      const nx1 = Math.round(((af.x + af.width - b.x) / b.width) * 1000);
      const ny1 = Math.round(((af.y + af.height - b.y) / b.height) * 1000);
      winDesc = `; locked window ${activeAppName || "front"} ${Math.round(af.width)}x${Math.round(af.height)} (${ratio(af.width, af.height)}) spans x=${nx0}..${nx1}, y=${ny0}..${ny1} in 0..1000 coords`;
    }
    ctxParts.push(`Screen geometry: ${dispList}${winDesc}`);
  }
  if (tabsSummary) {
    ctxParts.push("Open browser tabs:\n" + redactSecrets(tabsSummary));
  }
  const siteHints =
    job.model === "fixture" ? "" : matchingSiteHints(job.text, tabsSummary);
  if (siteHints) {
    ctxParts.push("Cached site selectors:\n" + siteHints);
  }
  const userText = ctxParts.length
    ? `${job.text}\n\n[Context]\n${ctxParts.join("\n\n")}`
    : job.text;

  const firstContent = [{ type: "text", text: userText }];
  if (lastImageUrl)
    firstContent.push({ type: "image_url", image_url: { url: lastImageUrl } });
  const attached = job.attachment?.image;
  if (typeof attached === "string" && attached.startsWith(JPEG_URL)) {
    // Kept in its own message, so it outlives the screenshots.
    messages.push({
      role: "user",
      content: [
        {
          type: "text",
          text: `Attached by the person: ${String(job.attachment.name || "image").slice(0, 80)}`,
        },
        { type: "image_url", image_url: { url: attached } },
      ],
    });
    keptImages.add(messages.at(-1));
  }
  messages.push({ role: "user", content: firstContent });

  async function executeDesktopSteps(steps) {
    if (!Array.isArray(steps) || !steps.length) throw Error("Missing steps.");
    if (steps.length > 12) throw Error("At most 12 steps per batch.");

    const frontNow = native.front?.();
    if (
      frontNow &&
      (frontNow.name === "loginwindow" ||
        frontNow.bundle === "com.apple.loginwindow") &&
      steps.some((s) => s?.action !== "read_ui" && s?.action !== "wait")
    ) {
      throw Error(
        "macOS screen is currently locked (loginwindow) — native desktop mouse/keyboard cannot interact with apps while locked. Use browser DOM tools (eval_js/click/type/keys/batch) or wait until unlocked.",
      );
    }

    // If the newest screenshot shown to the model came from live() (window-relative 0..1000),
    // translate desktop pointer coordinates into display-relative 0..1000 so canvas clicks hit exact targets.
    if (
      lastFrameSpace === "window" &&
      lastLiveFrame?.width > 0 &&
      lastLiveFrame?.height > 0 &&
      target?.bounds?.width > 0 &&
      target?.bounds?.height > 0
    ) {
      const mx = (v) => {
        const n = Number(v);
        if (!Number.isFinite(n)) return v;
        const gx = lastLiveFrame.x + (n / 1000) * lastLiveFrame.width;
        return Math.max(
          0,
          Math.min(
            1000,
            Math.round(((gx - target.bounds.x) / target.bounds.width) * 1000),
          ),
        );
      };
      const my = (v) => {
        const n = Number(v);
        if (!Number.isFinite(n)) return v;
        const gy = lastLiveFrame.y + (n / 1000) * lastLiveFrame.height;
        return Math.max(
          0,
          Math.min(
            1000,
            Math.round(((gy - target.bounds.y) / target.bounds.height) * 1000),
          ),
        );
      };
      steps = steps.map((s) => {
        if (!s || typeof s !== "object") return s;
        const next = { ...s };
        if (next.x != null) next.x = mx(next.x);
        if (next.y != null) next.y = my(next.y);
        if (next.x2 != null) next.x2 = mx(next.x2);
        if (next.y2 != null) next.y2 = my(next.y2);
        if (Array.isArray(next.points)) {
          next.points = next.points.map((pt) =>
            Array.isArray(pt) && pt.length >= 2 ? [mx(pt[0]), my(pt[1])] : pt,
          );
        }
        return next;
      });
    }

    // Rescale stale coordinates if the model copied a point from an older frame with different bounds.
    if (target?.bounds?.width > 0 && target?.bounds?.height > 0) {
      steps = steps.map((s) => givenPoints.rescaleIfStale(s, target.bounds));
    }

    // Collapse blind identical click-mashing bursts (3+ repeated clicks at the same spot in one batch).
    let dedupedMash = false;
    if (steps.length >= 3) {
      const cleaned = [];
      for (const s of steps) {
        const prev = cleaned.at(-1);
        const sameSpot =
          prev &&
          s?.action === "click" &&
          prev?.action === "click" &&
          Math.hypot(Number(s.x) - Number(prev.x), Number(s.y) - Number(prev.y)) <= 6;
        if (sameSpot) {
          dedupedMash = true;
          continue;
        }
        cleaned.push(s);
      }
      steps = cleaned;
    }

    // Normalize common LLM key-press shapes (`{action:"press", keys:["esc"]}` or `key:"esc"` -> `text:"esc"`)
    steps = steps.map((raw) => {
      if (raw && raw.action === "press" && !raw.text) {
        const joined = Array.isArray(raw.keys)
          ? raw.keys
              .map((k) => String(k || "").trim())
              .filter(Boolean)
              .join("+")
          : typeof raw.key === "string"
            ? raw.key.trim()
            : "";
        if (joined) {
          const { keys: _k, key: _k2, ...rest } = raw;
          return { ...rest, text: joined };
        }
      }
      return raw;
    });

    const isContinuous = (s) =>
      CONTINUOUS_ACTIONS.has(s?.action) ||
      (s?.action === "move" &&
        (Number(s?.duration_ms) > 0 ||
          (Array.isArray(s?.points) && s.points.length > 0))) ||
      (s?.action === "scroll" &&
        (Number(s?.dx) !== 0 ||
          (Array.isArray(s?.modifiers) && s.modifiers.length > 0) ||
          Number(s?.steps) > 1));
    const isCustomWait = (s) => s?.action === "wait" && s?.ms != null;
    const isLongType = (s) =>
      s?.action === "type" &&
      typeof s?.text === "string" &&
      s.text.length > 200;
    const isCustomOpen = (s) => s?.action === "open";

    const isWindowOp = (s) =>
      ["list_windows", "focus_window", "move_window", "switch_space"].includes(
        s?.action,
      );
    const isNamedPointerStep = (s) =>
      ["click", "double_click", "right_click", "move"].includes(s?.action) &&
      typeof s?.text === "string" &&
      s.text.trim().length > 0 &&
      s?.x == null &&
      s?.y == null &&
      !Array.isArray(s?.points);
    const isControlCheckStep = (s) =>
      s?.action === "wait_control" || s?.action === "expect_ui";

    // Validate the ENTIRE batch upfront before posting any real input.
    const stdSteps = steps.filter(
      (s) =>
        s &&
        s.action !== "paste" &&
        s.action !== "read_ui" &&
        s.action !== "file_drop" &&
        !isWindowOp(s) &&
        !isNamedPointerStep(s) &&
        !isControlCheckStep(s) &&
        !isContinuous(s) &&
        !isCustomWait(s) &&
        !isLongType(s) &&
        !isCustomOpen(s),
    );
    if (stdSteps.length) {
      for (let i = 0; i < stdSteps.length; i += 8) {
        allowed(stdSteps.slice(i, i + 8));
      }
    }
    const previewBounds = target?.bounds || {
      x: 0,
      y: 0,
      width: 1440,
      height: 900,
    };
    const resolvedFileDrops = new Map();
    for (let idx = 0; idx < steps.length; idx++) {
      const s = steps[idx];
      if (!s || typeof s.action !== "string")
        throw Error("Unsupported action.");
      if (isControlCheckStep(s)) {
        if (typeof s.text !== "string" || !s.text.trim())
          throw Error(`${s.action} requires non-empty text.`);
      } else if (isNamedPointerStep(s)) {
        if (s.text.length > 160)
          throw Error(`${s.action} control name is too long.`);
      } else if (s.action === "paste") {
        if (typeof s.text !== "string" || !s.text || s.text.length > 50000)
          throw Error("Invalid paste text.");
      } else if (
        s.action === "type" &&
        typeof s.text === "string" &&
        s.text.length > 200
      ) {
        if (s.text.length > 4000)
          throw Error("type text exceeds 4000 chars (use paste).");
      } else if (s.action === "open") {
        const resolvedApp = resolveMacAppName(s.text);
        if (!resolvedApp) throw Error(`Unsupported or blocked app: ${s.text}`);
      } else if (s.action === "file_drop") {
        if (!Number.isFinite(Number(s.x)) || !Number.isFinite(Number(s.y))) {
          throw Error("file_drop requires target x and y.");
        }
        resolvedFileDrops.set(idx, resolveFileDropPaths(s.file_paths));
      } else if (s.action === "multi_click") {
        const pts = Array.isArray(s.points)
          ? s.points.map(normalizePoint).filter(Boolean)
          : [];
        if (
          !pts.length &&
          !(Number.isFinite(Number(s.x)) && Number.isFinite(Number(s.y)))
        ) {
          throw Error("multi_click requires x, y or points[].");
        }
      } else if (s.action === "smooth_scroll") {
        if (!(Number(s.dy) || Number(s.dx))) {
          throw Error("smooth_scroll requires non-zero dy or dx.");
        }
      } else if (s.action === "draw") {
        if (
          !Array.isArray(s.strokes) ||
          !s.strokes.length ||
          s.strokes.length > 32
        )
          throw Error("draw requires 1 to 32 strokes[].");
        const db = resolveDrawBounds(previewBounds, s.canvas_roi);
        for (const st of s.strokes) compileStroke(st, db, previewBounds);
      } else if (s.action === "drag") {
        const pts = Array.isArray(s.points)
          ? s.points.map(normalizePoint).filter(Boolean)
          : [];
        if (
          pts.length < 2 &&
          ![s.x, s.y, s.x2, s.y2].every((n) => Number.isFinite(Number(n)))
        ) {
          throw Error("drag requires x, y, x2, y2 or at least 2 points[].");
        }
      } else if (s.action === "move_path") {
        const pts = Array.isArray(s.points)
          ? s.points.map(normalizePoint).filter(Boolean)
          : [];
        if (
          !pts.length &&
          !(Number.isFinite(Number(s.x)) && Number.isFinite(Number(s.y)))
        ) {
          throw Error("move_path requires points[] or x, y.");
        }
      } else if (s.action === "key_hold" || s.action === "key_repeat") {
        parseHoldKeys(s.text || s.keys);
      }
    }

    // The chosen window first: a desktop batch never starts when it is lost,
    // no chord that would leave or close the window goes out, and pointer
    // coordinates on a display target stay inside the anchored window frame.
    checkLock();
    refuseLock(steps, {
      browser: true,
      lock: windowLock,
      bounds: target?.bounds || null,
    });

    let motion = null;
    const ensureMotion = () => {
      if (!target) throw Error("No screen target available.");
      if (!motion) {
        motion = createMotionSession({
          driver: native.driver,
          cursor: native.cursor,
          front: native.front,
          bounds: target.bounds,
          hostPid: job.hostPid ?? process.ppid,
          signal,
          guard: (step, method) => host("guard", { step, method }),
          onCursor: (evt) => emit("pulse", evt),
          delay: native.motionDelay,
          now: native.motionNow,
          verifyLock: checkLock,
        });
      }
      return motion;
    };

    const done = [];
    pagePoint = null;
    // Without a position, scroll the window in front, not the middle of the
    // display.
    const middle = () => {
      const f = native.focus?.()?.frame;
      const b = target?.bounds;
      const share = (v, from, size) =>
        Math.min(990, Math.max(10, Math.round(((v - from) / size) * 1000)));
      return f?.width > 0 && b?.width > 0
        ? {
            x: share(f.x + f.width / 2, b.x, b.width),
            y: share(f.y + f.height / 2, b.y, b.height),
          }
        : { x: 500, y: 500 };
    };
    try {
      for (let stepIdx = 0; stepIdx < steps.length; stepIdx++) {
        const raw = steps[stepIdx];
        check();
        if (await interrupted()) {
          done.push(INTERRUPTED);
          break;
        }
        const s = { ...raw };
        const a = s.action;
        if (a === "list_windows") {
          const res = await call("windows", { do: "list" });
          done.push(JSON.stringify(res || {}));
          continue;
        }
        if (a === "focus_window" || a === "move_window" || a === "switch_space") {
          const opMap = {
            focus_window: "focus",
            move_window: "move",
            switch_space: "space",
          };
          emit("progress", {
            text:
              a === "switch_space"
                ? `Switching Space (${s.direction || "right"})…`
                : a === "move_window"
                  ? `Moving window${s.display ? ` to display ${s.display}` : ""}…`
                  : `Switching to ${s.app || s.title || "window"}…`,
            step: applied + 1,
          });
          const res = await call("windows", {
            do: opMap[a],
            ...(s.window_id != null ? { window_id: Number(s.window_id) } : {}),
            ...(s.app || s.text ? { app: String(s.app || s.text) } : {}),
            ...(s.title ? { title: String(s.title) } : {}),
            ...(s.display != null ? { display: s.display } : {}),
            ...(s.place ? { place: String(s.place) } : {}),
            ...(s.direction ? { direction: String(s.direction) } : {}),
            ...(s.x != null ? { x: Number(s.x) } : {}),
            ...(s.y != null ? { y: Number(s.y) } : {}),
            ...(s.w != null ? { w: Number(s.w) } : {}),
            ...(s.h != null ? { h: Number(s.h) } : {}),
          });
          if (res?.ok === false) {
            throw Error(res.error || `${a} failed.`);
          }
          if (res?.display_bounds?.width > 0 && target) {
            target.bounds = res.display_bounds;
          }
          if (res?.bounds?.width > 0) {
            pagePoint = {
              screen_x: res.bounds.x + res.bounds.width / 2,
              screen_y: res.bounds.y + res.bounds.height / 2,
            };
          }
          reanchorLock?.();
          needsFreshFrame = true;
          applied++;
          done.push(JSON.stringify(res || { ok: true }));
          continue;
        }
        if (a === "read_ui") {
          const front = native.front?.() || null;
          const foc =
            typeof native.focus === "function" ? native.focus() : null;
          const mapped = await readRichControls(60);
          if (target?.bounds && mapped.length) {
            givenPoints.record(mapped, target.bounds);
          }
          done.push(
            JSON.stringify({
              app: front?.name || front?.bundle || target?.name || "unknown",
              pid: front?.pid || null,
              window: foc?.window || null,
              focused_field: foc?.field || null,
              controls: mapped,
            }),
          );
          continue;
        }
        if (a === "wait_control" || a === "expect_ui") {
          const found = await findControlLive(() => readRichControls(96), {
            text: s.text,
            role: s.role || "",
            near: s.near || "",
            gone: s.gone === true,
            timeoutMs:
              s.timeout_ms ?? (a === "wait_control" ? 3500 : 2000),
            signal,
          });
          done.push(
            s.gone === true
              ? `${a}(gone:"${s.text}")`
              : `${a}("${found.control?.name || s.text}" @${found.control?.x},${found.control?.y})`,
          );
          continue;
        }
        if (a === "open") {
          const resolvedApp = resolveMacAppName(s.text) || s.text;
          emit("progress", {
            text: "Opening " + resolvedApp + "…",
            step: applied + 1,
          });
          try {
            allowed([s]);
            await runner.act([s], { signal });
          } catch {
            if (process.platform === "darwin") {
              await execFileAsync("/usr/bin/open", ["-a", resolvedApp], {
                timeout: 8000,
                signal,
              });
            } else {
              throw Error("Unsupported app: " + s.text);
            }
          }
          if (!isGame()) reanchorLock?.();
          applied++;
          done.push("open:" + resolvedApp);
          continue;
        }
        if (a === "file_drop") {
          if (!target) throw Error("No screen target available.");
          const entries =
            resolvedFileDrops.get(stepIdx) ||
            resolveFileDropPaths(s.file_paths);
          const sensitive = entries.filter((e) => e.sensitiveReason);
          if (sensitive.length) {
            const details = sensitive
              .map((e) => `${e.path} (${e.sensitiveReason})`)
              .join("\n");
            const ok = await host("review", {
              title: "Drop sensitive file?",
              details,
              step: { action: "file_drop", x: Number(s.x), y: Number(s.y) },
            });
            if (ok !== true) throw Error("Cancelled");
          }
          emit("progress", {
            text: `Dropping ${entries.length} file(s)…`,
            step: applied + 1,
          });
          await host("activate", { step: s, fast: true });
          const res = await host("file_drop", {
            paths: entries.map((e) => e.path),
            x: Number(s.x),
            y: Number(s.y),
            ...(Number.isFinite(Number(s.x2)) ? { from_x: Number(s.x2) } : {}),
            ...(Number.isFinite(Number(s.y2)) ? { from_y: Number(s.y2) } : {}),
          });
          applied++;
          done.push(
            `file_drop(${entries.length}: ${res?.detail || (res?.accepted ? "accepted" : "sent")})`,
          );
          continue;
        }
        if (isLongType(s) && job.nativePointer !== true) {
          if (!target) throw Error("No screen target available.");
          const full = String(s.text);
          emit("progress", {
            text: `Typing ${full.length} chars…`,
            step: applied + 1,
          });
          await host("activate", { step: s, fast: true });
          let expectedClicks = native.driver.clicks();
          let expectedStrokes = native.driver.strokes();
          const verify = async (step, method) => {
            check();
            const frontPid = native.front?.()?.pid;
            if (frontPid === (job.hostPid ?? process.ppid))
              throw Error("Paused · Zip was frontmost.");
            if (
              native.driver.clicks() !== expectedClicks ||
              native.driver.strokes() !== expectedStrokes ||
              native.driver.pressing()
            )
              throw Error("Paused · You took over control.");
            await host("guard", { step, method });
          };
          for (let off = 0; off < full.length; off += 60) {
            const chunk = full.slice(off, off + 60);
            await runner.act([{ action: "type", text: chunk }], {
              signal,
              verify,
              bounds: target.bounds,
            });
            expectedClicks = native.driver.clicks();
            expectedStrokes = native.driver.strokes();
          }
          applied++;
          done.push(`type(${full.length} chars)`);
          continue;
        }
        if ((isCustomWait(s) && !(job.nativePointer === true && target && stepIdx + 1 < steps.length)) || (a === "wait" && motion?.hasHeldInput())) {
          const waitMs = Math.min(10000, Math.max(20, Number(s.ms) || 400));
          await steering.nap(waitMs, signal);
          done.push(`wait(${waitMs}ms)`);
          continue;
        }
        if (annotations.has(a) || a === "wait") {
          await runner.act([s], { signal });
          done.push(a);
          continue;
        }
        if (a === "paste") {
          const text = typeof s.text === "string" ? s.text : "";
          // If nativePointer is active and another batchable step follows, let the pointer_batch fast-path bundle them together!
          if (!(
            job.nativePointer === true &&
            target &&
            stepIdx + 1 < steps.length
          )) {
            emit("progress", { text: "Pasting text…", step: applied + 1 });
            await host("activate", { step: s, fast: true });
            await host("paste", { text });
            applied++;
            done.push("paste(" + text.length + " chars)");
            await pause(30, undefined, { signal });
            continue;
          }
        }
        if (!target) throw Error("No screen target available.");
        const app = { id: target?.bundle || "", name: target?.name || "" };
        const isClickAction =
          a === "click" || a === "double_click" || a === "right_click";
        const explicitVerifyLabel = isClickAction
          ? String(s.verify_label || s.label || s.text || "").trim()
          : "";
        // Live Accessibility click-by-name resolution (ZeroDive find() pattern): resolves even
        // menus/dialogs opened by an earlier step in the exact same batch!
        let resolvedControl = null;
        if (isNamedPointerStep(s)) {
          const found = await findControlLive(() => readRichControls(96), {
            text: s.text,
            role: s.role || "",
            near: s.near || "",
            timeoutMs: s.timeout_ms ?? 2200,
            signal,
          });
          resolvedControl = found.control;
          s.x = resolvedControl.x;
          s.y = resolvedControl.y;
          delete s.text;
          delete s.role;
          delete s.near;
          delete s.timeout_ms;
        }
        const kind = cost(s, { item: resolvedControl, app, platform: "darwin" });
        const needsReview = HIGH_RISK_COSTS.has(kind);
        const useNativePointer = job.nativePointer === true;

        // Fast-path: chain 2+ consecutive safe native-pointer steps into ONE atomic pointer_batch IPC burst!
        const BATCHABLE_NATIVE = new Set([
          "click",
          "double_click",
          "right_click",
          "multi_click",
          "move",
          "drag",
          "draw",
          "scroll",
          "smooth_scroll",
          "type",
          "paste",
          "press",
          "key_hold",
          "key_repeat",
          "mouse_hold",
          "mouse_down",
          "move_path",
          "mouse_up",
          "wait",
        ]);
        if (
          useNativePointer &&
          !needsReview &&
          !resolvedControl &&
          steps.length - stepIdx >= 2 &&
          BATCHABLE_NATIVE.has(a) &&
          !isLongType(s)
        ) {
          const runPayloads = [];
          const runNames = [];
          let endIdx = stepIdx;
          while (endIdx < steps.length) {
            const st = steps[endIdx];
            const stAct = String(st?.action || "").toLowerCase();
            if (
              !BATCHABLE_NATIVE.has(stAct) ||
              annotations.has(stAct) ||
              isLongType(st) ||
              isNamedPointerStep(st) ||
              isControlCheckStep(st) ||
              stAct === "open" ||
              stAct === "read_ui" ||
              stAct === "file_drop"
            ) {
              break;
            }
            const stKind = cost(st, { item: null, app, platform: "darwin" });
            if (HIGH_RISK_COSTS.has(stKind)) break;
            const copy = { ...st, action: stAct };
            const stVerifyLabel =
              stAct === "click" ||
              stAct === "double_click" ||
              stAct === "right_click"
                ? String(st?.verify_label || st?.label || st?.text || "").trim()
                : "";
            if (
              (stAct.includes("click") || stAct === "scroll") &&
              copy.x == null &&
              copy.screen_x == null &&
              !Array.isArray(copy.points)
            ) {
              if (stAct !== "scroll") break;
              Object.assign(copy, middle());
            }
            if (stAct === "draw") {
              const db = resolveDrawBounds(target.bounds, copy.canvas_roi);
              copy.strokes = copy.strokes.flatMap((stk) =>
                compileStroke(stk, db, target.bounds).map((pts) => ({
                  points: pts.map((pt) => ({
                    screen_x: Math.round(pt.x),
                    screen_y: Math.round(pt.y),
                  })),
                })),
              );
            }
            copy.label = describeStep(copy, null);
            if (stVerifyLabel) copy.verify_label = stVerifyLabel;
            runPayloads.push(copy);
            runNames.push(stAct);
            endIdx++;
          }
          if (runPayloads.length >= 2) {
            emit("progress", {
              text: `Chaining ${runPayloads.length} actions…`,
              step: applied + 1,
            });
            const burst = await host("pointer_batch", {
              steps: runPayloads,
              ...(windowLock?.anchor?.pid
                ? { anchor_pid: windowLock.anchor.pid }
                : {}),
              ...(windowLock?.anchor?.frame
                ? { anchor_frame: windowLock.anchor.frame }
                : {}),
            });
            if (burst?.lock_lost === true) {
              const lost = Error(
                "Paused · Zip is locked to the window you chose, and that window is no longer in front. Nothing was sent. Bring it back and ask again.",
              );
              lost.lockLost = true;
              throw lost;
            }
            if (burst?.label_mismatch === true) {
              const ran = Math.max(0, Number(burst.count) || 0);
              applied += ran;
              needsFreshFrame = true;
              const exp = burst.expected || "expected control";
              const act = burst.actual || "another control";
              const roleStr = burst.actual_role ? ` (${burst.actual_role})` : "";
              const err = Error(
                `Pre-click label mismatch mid-batch after ${ran} step(s): aborted click because the control at the cursor is "${act}"${roleStr}, not "${exp}". Re-inspect the fresh screenshot/AX tree before clicking again.`,
              );
              err.labelMismatch = true;
              throw err;
            }
            if (burst?.focus_stolen === true) {
              const ran = Math.max(0, Number(burst.count) || 0);
              applied += ran;
              needsFreshFrame = true;
              const by = burst.stolen_by || "another window";
              throw Error(
                `Focus changed to ${by} mid-batch after ${ran} step(s) — stopped remaining steps; inspect the front window before continuing.`,
              );
            }
            if (burst?.interrupted === true) {
              const ran = Math.max(0, Number(burst.count) || 0);
              applied += ran;
              done.push(...runNames.slice(0, ran), INTERRUPTED);
              break;
            }
            applied += runPayloads.length;
            done.push(...runNames);
            stepIdx = endIdx - 1;
            continue;
          }
        }

        if (useNativePointer) {
          if (
            (a.includes("click") || a === "scroll") &&
            s.x == null &&
            !Array.isArray(s.points)
          ) {
            if (a !== "scroll") throw Error("Missing x,y for click.");
            Object.assign(s, middle());
          }
          const stepLabel = describeStep(s, resolvedControl);
          const verifyLabel = isClickAction
            ? explicitVerifyLabel || String(resolvedControl?.name || "").trim()
            : "";
          emit("progress", { text: stepLabel, step: applied + 1 });
          if (needsReview) {
            await review(s, resolvedControl);
          }
          await host("activate", { step: s, fast: true });
          const payload = {
            ...s,
            action: a,
            label: stepLabel,
            ...(verifyLabel ? { verify_label: verifyLabel } : {}),
          };
          if (a === "draw") {
            const db = resolveDrawBounds(target.bounds, s.canvas_roi);
            payload.strokes = s.strokes.flatMap((st) =>
              compileStroke(st, db, target.bounds).map((pts) => ({
                points: pts.map((pt) => ({
                  screen_x: Math.round(pt.x),
                  screen_y: Math.round(pt.y),
                })),
              })),
            );
          }
          const acted = await host("pointer", payload);
          if (acted?.label_mismatch === true) {
            needsFreshFrame = true;
            const exp = acted.expected || verifyLabel || "expected control";
            const act = acted.actual || "another control";
            const roleStr = acted.actual_role ? ` (${acted.actual_role})` : "";
            const err = Error(
              `Pre-click label mismatch: aborted ${a} because the control at the cursor is "${act}"${roleStr}, not "${exp}". Re-inspect the fresh screenshot/AX tree before clicking again.`,
            );
            err.labelMismatch = true;
            throw err;
          }
          if (acted?.focus_stolen === true) {
            needsFreshFrame = true;
            const by = acted.stolen_by || "another window";
            const typedNote = acted.typed
              ? ` after typing ${acted.typed} chars`
              : "";
            throw Error(
              `Focus changed to ${by}${typedNote} — stopped remaining steps; inspect the front window before continuing.`,
            );
          }
          if (acted?.interrupted === true) {
            if (acted.typed) done.push(`typed ${acted.typed} characters`);
            done.push(INTERRUPTED);
            break;
          }
          applied++;
          done.push(a);
          if (steps.length > 1) await pause(25, undefined, { signal });
          continue;
        }

        if (isContinuous(s)) {
          const execStep =
            s.action === "scroll" ? { ...s, action: "smooth_scroll" } : s;
          emit("progress", {
            text: describeStep(execStep, null),
            step: applied + 1,
          });
          await host("activate", { step: execStep, fast: true });
          if (needsReview) {
            await review(execStep, null);
            await host("activate", { step: execStep, fast: true });
          }
          const summary = await ensureMotion().execute(execStep);
          applied++;
          done.push(summary);
          if (steps.length > 1) await pause(20, undefined, { signal });
          continue;
        }

        if ((a.includes("click") || a === "scroll") && s.x == null) {
          if (a !== "scroll") throw Error("Missing x,y for click.");
          Object.assign(s, middle());
        }
        emit("progress", { text: describeStep(s, resolvedControl), step: applied + 1 });
        await host("activate", { step: s, fast: true });
        if (needsReview) {
          await review(s, resolvedControl);
          await host("activate", { step: s, fast: true });
        } else if (
          s.x != null &&
          (a.includes("click") || a === "scroll" || a === "move")
        ) {
          const stepLabel = describeStep(s, resolvedControl);
          if (a.includes("click") && job.model !== "fixture") {
            // Glide ZipCursor visibly onto the click target first, then burst the click ripple right as input fires!
            emit("pulse", {
              x: s.x,
              y: s.y,
              kind: "move",
              label: stepLabel,
            });
            await pause(120, undefined, { signal });
          }
          emit("pulse", {
            x: s.x,
            y: s.y,
            kind: a,
            label: stepLabel,
          });
        }
        const initialClicks = native.driver.clicks();
        const initialStrokes = native.driver.strokes();
        const verify = async (step, method) => {
          check();
          const frontPid = native.front?.()?.pid;
          if (frontPid === (job.hostPid ?? process.ppid))
            throw Error("Paused · Zip was frontmost.");
          if (
            native.driver.clicks() !== initialClicks ||
            native.driver.strokes() !== initialStrokes ||
            native.driver.pressing()
          )
            throw Error("Paused · You took over control.");
          await host("guard", { step, method });
        };
        await runner.act([s], { signal, verify, bounds: target.bounds });
        applied++;
        done.push(a);
        if (steps.length > 1) await pause(25, undefined, { signal });
      }
    } finally {
      if (motion) await motion.releaseAll();
    }
    needsFreshFrame = steps.some(
      (s) =>
        s.action !== "read_ui" &&
        s.action !== "wait_control" &&
        s.action !== "expect_ui",
    );
    return (
      "Executed: " +
      done.join(", ") +
      (dedupedMash
        ? " (collapsed repeated clicks at the same spot — inspect screenshot/OCR before clicking again)"
        : "")
    );
  }
  // Wait until the screen has reacted and gone quiet, then say whether anything
  // is different from before the steps.
  async function screenSettled(sinceMark, stopOnChange = false) {
    if (job.model === "fixture" || job.nativePointer !== true) return null;
    const r = await host("pixel_settle", {
      quiet_ms: 70,
      idle_ms: 95,
      ceiling_ms: stopOnChange ? 320 : 420,
      ...(sinceMark ? { since_mark: true } : {}),
      ...(stopOnChange ? { stop_on_change: true } : {}),
    }).catch((err) => {
      if (signal.aborted) throw err;
      return null;
    });
    return r && typeof r === "object" ? r : null;
  }

  async function executeReflex(args) {
    checkLock();
    const mode = args.mode || "vlm_roi";
    const roi = args.roi || { x: 100, y: 150, w: 800, h: 600 };
    const count = Math.min(60, Math.max(1, Number(args.count) || 31));
    const maxMs = Math.min(45000, Math.max(2000, Number(args.max_ms) || 30000));
    const tStart = Date.now();
    if (mode === "dom_track") {
      const sel = String(args.selector || "").trim();
      const advSel = String(args.advance_selector || "").trim();
      if (!sel) throw Error("dom_track requires a CSS selector.");
      const latencies = [];
      let clicks = 0;
      let misses = 0;
      for (let k = 0; k < count; k++) {
        check();
        checkLock();
        if (await interrupted()) break;
        if (Date.now() - tStart > maxMs) break;
        const iterStart = Date.now();
        const js = `
          const fireHit = (el) => {
            let hit = el;
            let r = el.getBoundingClientRect();
            if (r.width < 2 || r.height < 2) {
              for (const c of el.children || []) {
                const cr = c.getBoundingClientRect();
                if (cr.width >= 2 && cr.height >= 2) { hit = c; r = cr; break; }
              }
            }
            if (r.width < 2 || r.height < 2) return false;
            const opts = { bubbles: true, cancelable: true, view: window, clientX: r.left + r.width/2, clientY: r.top + r.height/2, button: 0, buttons: 1, isPrimary: true, pointerId: 1, pointerType: "mouse" };
            const upOpts = { ...opts, buttons: 0 };
            hit.dispatchEvent(new PointerEvent("pointerdown", opts));
            hit.dispatchEvent(new MouseEvent("mousedown", opts));
            hit.dispatchEvent(new PointerEvent("pointerup", upOpts));
            hit.dispatchEvent(new MouseEvent("mouseup", upOpts));
            if (typeof el.click === "function") el.click();
            else hit.dispatchEvent(new MouseEvent("click", upOpts));
            return true;
          };
          const el = document.querySelector(${JSON.stringify(sel)});
          if (el && fireHit(el)) return { kind: "target" };
          const advSel = ${JSON.stringify(advSel)};
          if (advSel) {
            const adv = document.querySelector(advSel);
            if (adv && fireHit(adv)) return { kind: "advance" };
          }
          return { kind: "none" };
        `;
        const raw = await chrome.evalJs(js, 3000);
        let parsed = null;
        try {
          parsed = JSON.parse(raw);
        } catch {}
        if (parsed?.kind === "target") {
          const dt = Date.now() - iterStart;
          latencies.push(dt);
          clicks++;
          applied++;
          misses = 0;
          emit("progress", {
            text: `Hit ${clicks}/${count} · ${dt} ms`,
            step: applied,
          });
        } else if (parsed?.kind === "advance") {
          misses = 0;
          await pause(30, undefined, { signal });
          k--;
        } else {
          misses++;
          if (!advSel && clicks > 0 && misses >= 5) break;
          await pause(25, undefined, { signal });
          k--;
        }
      }
      await pause(120, undefined, { signal });
      const page = await chrome.readPage().catch(() => null);
      const avg = latencies.length
        ? Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length)
        : 0;
      return JSON.stringify({
        mode: "dom_track",
        clicks,
        avg_ms: avg,
        total_ms: Date.now() - tStart,
        page_text: page?.text?.slice(0, 700) || "",
      });
    }
    await host("activate", {
      step: { action: "click", x: roi.x + roi.w / 2, y: roi.y + roi.h / 2 },
      fast: true,
    });

    if (mode === "bullseye_track" || mode === "color_wait") {
      emit("progress", {
        text:
          mode === "color_wait"
            ? "Watching for signal…"
            : "Fast visual reflex active…",
        step: applied + 1,
      });
      checkLock();
      const reflexing = call("reflex_native", {
        mode,
        roi,
        count,
        max_ms: maxMs,
        trigger: args.trigger || "green",
        ...(windowLock?.anchor?.pid
          ? { anchor_pid: windowLock.anchor.pid }
          : {}),
      });
      const res = await steering.unless(reflexing, () => reflexing.drop?.());
      check();
      checkLock();
      if (!res) return INTERRUPTED;
      applied += Number(res?.clicks || 0);
      needsFreshFrame = true;
      return JSON.stringify(res);
    }

    // Pure DeepSeek ROI VLM reflex loop (448px cropped JPEG, zero sleeps!)
    const targetDesc = args.target_desc || "the target center to click";
    const latencies = [];
    let clicks = 0;
    let stoppedReason = "count_reached";
    for (let k = 0; k < count; k++) {
      check();
      checkLock();
      if (await interrupted()) {
        stoppedReason = "interrupted";
        break;
      }
      if (Date.now() - tStart > maxMs) {
        stoppedReason = "timeout";
        break;
      }
      const iterStart = Date.now();
      const roiFrame = await look({
        roi,
        max_dim: 448,
        quality: 0.55,
      });
      if (
        typeof roiFrame !== "string" ||
        !roiFrame.startsWith("data:image/jpeg;base64,")
      ) {
        stoppedReason = "capture_failed";
        break;
      }
      const body = {
        model: job.model,
        max_tokens: 32,
        temperature: 0,
        reasoning_effort: "none",
        messages: [
          {
            role: "system",
            content:
              'Return ONLY JSON: {"x":0-1000,"y":0-1000} for the target center inside this cropped image, or {"done":true} if no target remains.',
          },
          {
            role: "user",
            content: [
              { type: "text", text: targetDesc },
              { type: "image_url", image_url: { url: roiFrame } },
            ],
          },
        ],
      };
      const res = await host("inference", { body });
      const raw = res?.json?.choices?.[0]?.message?.content || "";
      let parsed;
      try {
        const m = raw.match(/\{[^}]+\}/);
        parsed = JSON.parse(m ? m[0] : raw);
      } catch {
        stoppedReason = "parse_stop";
        break;
      }
      if (
        parsed.done ||
        typeof parsed.x !== "number" ||
        typeof parsed.y !== "number"
      ) {
        stoppedReason = "done";
        break;
      }
      // Map ROI-local 0..1000 back to global display 0..1000
      const gx = roi.x + (roi.w * Math.max(0, Math.min(1000, parsed.x))) / 1000;
      const gy = roi.y + (roi.h * Math.max(0, Math.min(1000, parsed.y))) / 1000;
      const step = { action: "click", x: gx, y: gy };
      emit("pulse", {
        x: gx,
        y: gy,
        kind: "click",
        label: "Target",
        fast: true,
      });
      const initialClicks = native.driver.clicks();
      const verify = async (st, method) => {
        check();
        if (
          native.driver.clicks() !== initialClicks ||
          native.driver.pressing()
        )
          throw Error("Paused · You took over control.");
        await host("guard", { step: st, method });
      };
      await runner.act([step], { signal, verify, bounds: target.bounds });
      const dt = Date.now() - iterStart;
      latencies.push(dt);
      clicks++;
      applied++;
      emit("progress", {
        text: `Target ${clicks}/${count} · ${dt} ms`,
        step: applied,
      });
      await pause(18, undefined, { signal });
    }
    const avg = latencies.length
      ? Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length)
      : 0;
    needsFreshFrame = true;
    return JSON.stringify({
      mode: "vlm_roi",
      clicks,
      avg_ms: avg,
      min_ms: latencies.length ? Math.min(...latencies) : 0,
      max_ms: latencies.length ? Math.max(...latencies) : 0,
      total_ms: Date.now() - tStart,
      stopped_reason: stoppedReason,
    });
  }

  const tools = agentTools();
  let forceNoThink = false;
  let totalCachedTokens = 0;
  let totalPromptTokens = 0;
  let dualBrainUsed = false;
  let lastVisitedUrl = "";
  let answerSanityChecked = false;
  let endCheckNudged = false;

  // A page only needs a screenshot when its text can't tell the story.
  const needsLook = (page, reading = false) => {
    if (!page || typeof page !== "object") return false;
    const chars = String(page.text || "").length;
    const bare =
      !page.inputs?.length &&
      !page.buttons?.length &&
      !page.links?.length &&
      !reading;
    return (
      page.canvases > 0 ||
      (page.images > 0 && chars < 400) ||
      (certainlyVisual && chars < 200) ||
      (page.text != null && chars < 40 && bare)
    );
  };

  // Helper: execute a single browser action (also used inside action:"batch")
  async function runSingleBrowserAction(act, a) {
    if (a?.browser && typeof chrome.setPreferredBrowser === "function") {
      chrome.setPreferredBrowser(a.browser);
    }
    // The chosen window only: every browser step starts from a lock check. A
    // game must stay in its tab, so switching, opening and closing are refused.
    checkLock();
    if (isGame()) {
      const blocked = {
        switch_tab: "switch tabs",
        open_url: "open another tab",
        search_and_open: "switch tabs",
        close_tab: "close the tab",
        focus: "switch windows",
      }[act];
      if (blocked)
        throw Error(
          `Paused · Zip is playing and locked to the window you chose, so it did not ${blocked}.`,
        );
    }
    if (act === "keys") refuseLock([a], { browser: true });
    if (act === "list_tabs") {
      const tabs = await chrome.listTabs(
        a?.browser ? { browser: a.browser } : {},
      );
      tabsSummary = summarizeTabs(tabs);
      return tabs.slice(0, 40).map((t) => ({
        window: t.window,
        index: t.index,
        active: t.active,
        title: t.title,
        url: t.url,
      }));
    }
    if (act === "switch_tab" || act === "open_url") {
      const open = act === "open_url";
      const res = await (open ? chrome.openUrl : chrome.switchTab)({
        ...a,
        focus: a.focus !== false,
        read: a.skipPreview ? false : a.read !== false,
      });
      applied++;
      if (!isGame() && a.focus !== false) reanchorLock?.();
      if (res?.url) lastVisitedUrl = res.url;
      if (!a.skipPreview && needsLook(res)) needsFreshFrame = true;
      return res;
    }
    if (act === "search_and_open") {
      const q = String(a.query || "").trim();
      if (!q) throw Error("search_and_open requires query.");
      const found = await lookUp(
        { query: q, max_results: 8, fast: true },
        signal,
      );
      const list =
        [found?.web, found?.results, found?.items, found?.wikipedia].find(
          (r) => Array.isArray(r) && r.length,
        ) || [];
      const pick = pickResult(list, {
        query: q,
        domain: a.domain,
        index: a.index,
      });
      const targetUrl = pick
        ? readablePage(pick.url, q)
        : `https://www.google.com/search?q=${encodeURIComponent(q)}`;
      const res = await chrome.openUrl({
        url: targetUrl,
        reuse: Boolean(a.reuse),
        focus: a.focus !== false,
        wait_ms: a.wait_ms ?? 900,
        read: a.skipPreview ? false : a.read !== false,
      });
      applied++;
      if (!isGame() && a.focus !== false) reanchorLock?.();
      if (res?.url) lastVisitedUrl = res.url;
      else lastVisitedUrl = targetUrl;
      if (!a.skipPreview && needsLook(res)) needsFreshFrame = true;
      return {
        searched: q,
        opened_url: targetUrl,
        picked_title: pick?.title || res?.title || "",
        ...(pick ? {} : { note: "No clear result, so this is a search page." }),
        ...(list.length > 1
          ? {
              other_results: list
                .filter((r) => r !== pick)
                .slice(0, 4)
                .map((r) => `${r.title} <${r.shown || r.url}>`),
            }
          : {}),
        ...(res || {}),
      };
    }
    if (act === "scroll") {
      const dy = Number(a.dy) || 0;
      const dx = Number(a.dx) || 0;
      const to = a.to ? String(a.to).toLowerCase() : "";
      const sel = a.selector ? String(a.selector) : "";
      const js = `
        const sel = ${JSON.stringify(sel)};
        const to = ${JSON.stringify(to)};
        const dy = ${JSON.stringify(dy || (to ? 0 : 650))};
        const dx = ${JSON.stringify(dx)};
        let sc = sel ? document.querySelector(sel) : null;
        if (!sc) {
          const best = document.scrollingElement || document.documentElement || document.body;
          if (best && best.scrollHeight > best.clientHeight + 20) sc = best;
          else {
            for (const el of document.querySelectorAll('main,[role="main"],article,.cm-scroller,.kix-appview-editor,div')) {
              const cs = getComputedStyle(el);
              if ((cs.overflowY === 'auto' || cs.overflowY === 'scroll') && el.scrollHeight > el.clientHeight + 60 && el.clientHeight > 200) {
                sc = el;
                break;
              }
            }
          }
        }
        const target = sc || window;
        if (to === 'top') {
          if (target === window) window.scrollTo(0, 0);
          else target.scrollTop = 0;
        } else if (to === 'bottom') {
          const maxH = target === window ? document.documentElement.scrollHeight : target.scrollHeight;
          if (target === window) window.scrollTo(0, maxH);
          else target.scrollTop = maxH;
        } else if (sel && sc && dy === 0 && dx === 0) {
          sc.scrollIntoView({ behavior: 'instant', block: 'center' });
        } else {
          if (target === window) window.scrollBy(dx, dy);
          else { target.scrollLeft += dx; target.scrollTop += dy; }
        }
        const top = target === window ? window.scrollY : target.scrollTop;
        const maxScroll = target === window ? Math.max(0, document.documentElement.scrollHeight - window.innerHeight) : Math.max(0, target.scrollHeight - target.clientHeight);
        ${GEOMETRY_JS}
        const box = sc && sc !== document.scrollingElement && sc.getBoundingClientRect ? sc.getBoundingClientRect() : { left: 0, top: 0, width: window.innerWidth || 0, height: window.innerHeight || 0 };
        const cx = Math.max(0, box.left) + Math.min(box.width, window.innerWidth || 0) / 2, cy = Math.max(0, box.top) + Math.min(box.height, window.innerHeight || 0) / 2;
        return { scrolled: true, dy, dx, to: to || null, scroll_y: Math.round(top), max_scroll: Math.round(maxScroll), _at: { cx, cy, ...geometry } };
      `;
      const { raw, bounds: pageBounds } = chrome.evalJsWithBounds
        ? await chrome.evalJsWithBounds(js, 4000)
        : { raw: await chrome.evalJs(js, 4000), bounds: null };
      applied++;
      try {
        const { _at, ...moved } = JSON.parse(raw);
        const at = computeBrowserScreenPoint(
          _at,
          pageBounds,
          target?.bounds || null,
        );
        if (at) {
          pagePoint = at;
          emit("cursor", {
            ...at,
            kind: "scroll",
            label: to ? `Scroll ${to}` : dy < 0 ? "Scroll up" : "Scroll down",
          });
        }
        return moved;
      } catch {
        return { scrolled: true, raw };
      }
    }
    if (act === "wait_for") {
      const sel = String(a.selector || "").trim();
      const txt = String(a.text || "")
        .toLowerCase()
        .trim();
      const urlPart = String(a.url_contains || "")
        .toLowerCase()
        .trim();
      // `busy` means something is being made (an export, an image), and a still
      // page is normal. Otherwise a finished, still page won't change its mind.
      const timeoutMs = Math.min(
        a.busy === true ? 60000 : 8000,
        Math.max(200, Number(a.timeout_ms || a.wait_ms) || 5000),
      );
      const began = Date.now();
      const deadline = began + timeoutMs;
      let matched = false;
      let info = null;
      let stillSince = began;
      let gaveUp = false;
      while (Date.now() < deadline) {
        check();
        if (steering.pending) break;
        const checkJs = `
          const sel = ${JSON.stringify(sel)};
          const txt = ${JSON.stringify(txt)};
          const urlPart = ${JSON.stringify(urlPart)};
          const href = String(location.href || "");
          const ready = document.readyState || "";
          const hasUrl = !urlPart || href.toLowerCase().includes(urlPart);
          let hasSel = !sel;
          if (sel) {
            try {
              const el = document.querySelector(sel);
              if (el) {
                const r = el.getBoundingClientRect();
                hasSel = r.width >= 2 && r.height >= 2;
              }
            } catch {}
          }
          const bodyTxt = document.body ? String(document.body.innerText || "") : "";
          const hasTxt = !txt || bodyTxt.toLowerCase().includes(txt);
          return { matched: Boolean(hasUrl && hasSel && hasTxt), url: href, ready, text_len: bodyTxt.length, text_head: bodyTxt.slice(0, 400) };
        `;
        try {
          const now = JSON.parse(await chrome.evalJs(checkJs, 3000));
          if (now?.matched) {
            info = now;
            matched = true;
            break;
          }
          if (
            !info ||
            now.ready !== "complete" ||
            now.url !== info.url ||
            now.text_len !== info.text_len ||
            now.text_head !== info.text_head
          )
            stillSince = Date.now();
          info = now;
          if (a.busy !== true && Date.now() - stillSince > 1500) {
            gaveUp = true;
            break;
          }
        } catch {}
        await steering.nap(55, signal);
      }
      if (info?.url) lastVisitedUrl = info.url;
      const { matched: _m, text_len: _n, ...where } = info || {};
      return {
        matched,
        ...where,
        waited_ms: Date.now() - began,
        ...(gaveUp ? { error: "The page finished loading without it." } : {}),
        ...(matched && !a.skipPreview && !a._inBatch
          ? tidyResult(await readPreview())
          : {}),
      };
    }
    if (act === "reload") {
      await chrome.evalJs("location.reload()", 4000).catch(() => {});
      await steering.nap(
        Math.min(4000, Math.max(350, Number(a.wait_ms) || 700)),
        signal,
      );
      const page = await chrome
        .readPage(target?.bounds || null)
        .catch(() => null);
      if (page?.url) lastVisitedUrl = page.url;
      applied++;
      return { reloaded: true, ...(page || {}) };
    }
    if (act === "close_tab") {
      return await chrome.closeTab(a);
    }
    if (act === "focus") {
      needsFreshFrame = true;
      const res = chrome.focusChrome
        ? await chrome.focusChrome(a.window ?? null)
        : { focused: true };
      if (!isGame()) reanchorLock?.();
      return res;
    }
    if (act === "wait") {
      const asked =
        Number(a.wait_ms || a.timeout_ms || a.ms) || Number(a.time_s) * 1000;
      const ms = Math.min(15000, Math.max(100, asked || 1000));
      // Pages are already awaited after opening and clicking, so a plain wait
      // only has to outlast what is still moving.
      if (a.busy === true || typeof chrome.settle !== "function")
        await steering.nap(ms, signal);
      else await chrome.settle("", { maxMs: ms, idleMs: Math.min(ms, 800), quietMs: 250 });
      const page = chrome.readPage
        ? await chrome.readPage().catch(() => null)
        : null;
      return {
        waited_ms: ms,
        ...(page?.url ? { url: page.url, title: page.title } : {}),
        ...(page?.text ? { text: page.text.slice(0, 1400) } : {}),
        ...(page?.canvases ? { canvases: page.canvases } : {}),
        ...(page?.images ? { images: page.images } : {}),
      };
    }
    if (act === "read_page") {
      const page = await chrome.readPage(target?.bounds || null);
      if (page?.url) lastVisitedUrl = page.url;
      if (needsLook(page, true)) needsFreshFrame = true;
      return page;
    }
    const useNativePointer = job.nativePointer === true;
    const isOnScreenPoint = (sx, sy) => {
      if (!Number.isFinite(sx) || !Number.isFinite(sy)) return false;
      if (displays.length > 1)
        return displays.some((d) => onDisplay(sx, sy, d));
      const b = target?.bounds;
      if (!b || !(b.width > 10 && b.height > 10)) return sx >= 0 && sy >= 0;
      return (
        sx >= b.x + 1 &&
        sy >= b.y + 1 &&
        sx < b.x + b.width - 1 &&
        sy < b.y + b.height - 1
      );
    };
    if (act === "click") {
      let emittedClickCursor = false;
      const nClicks = Math.max(1, Number(a.clicks) || 1);
      const isRapidClick =
        (Array.isArray(a.selectors) && a.selectors.length > 0) || nClicks > 3;
      const waitReadyMs = Math.min(15000, Math.max(0, Number(a.wait_ready_ms) || 0));
      let loc = null;
      if (
        job.model !== "fixture" &&
        !isRapidClick &&
        waitReadyMs === 0 &&
        typeof chrome.locateEl === "function"
      ) {
        try {
          loc = await chrome.locateEl(a);
        } catch {}
        if (loc?.screen_x != null && loc?.screen_y != null) {
          pagePoint = { screen_x: loc.screen_x, screen_y: loc.screen_y };
          const lbl = loc.label || a.text || "Click";
          emit("cursor", {
            screen_x: loc.screen_x,
            screen_y: loc.screen_y,
            kind: "move",
            label: lbl,
          });
          await pause(a._inBatch ? 45 : 95, undefined, { signal });
          emit("cursor", {
            screen_x: loc.screen_x,
            screen_y: loc.screen_y,
            kind: "click",
            label: lbl,
          });
          emittedClickCursor = true;
        }
      }
      // A game often starts its sound and clock only after a real click.
      const real = goals.some((g) => GAME_RX.test(g)) && useNativePointer;
      const res =
        real &&
        loc?.found &&
        loc?.in_viewport !== false &&
        isOnScreenPoint(loc?.screen_x, loc?.screen_y)
          ? null
          : await chrome.clickEl({ ...a, signal });
      if (
        !res?.clicked &&
        useNativePointer &&
        loc?.found &&
        loc?.in_viewport !== false &&
        isOnScreenPoint(loc?.screen_x, loc?.screen_y)
      ) {
        const af = windowLock?.locked ? windowLock.anchor?.frame : null;
        if (
          af &&
          (loc.screen_x < af.x - 1 ||
            loc.screen_x > af.x + af.width + 1 ||
            loc.screen_y < af.y - 1 ||
            loc.screen_y > af.y + af.height + 1)
        ) {
          throw Error(
            "Paused · that click lands outside the window, and Zip is locked to the window you chose. Nothing was sent.",
          );
        }
        const lbl = loc.label || a.text || "Click";
        const browserVerifyLabel = String(a.label || a.text || "").trim();
        const acted = await host("pointer", {
          action: "click",
          screen_x: loc.screen_x,
          screen_y: loc.screen_y,
          clicks: nClicks,
          label: lbl,
          ...(browserVerifyLabel ? { verify_label: browserVerifyLabel } : {}),
          app: loc.browser || preferredBrowser || "Google Chrome",
          fast: true,
        });
        if (acted?.label_mismatch === true) {
          needsFreshFrame = true;
          const exp = acted.expected || browserVerifyLabel || lbl;
          const act = acted.actual || "another control";
          const roleStr = acted.actual_role ? ` (${acted.actual_role})` : "";
          const err = Error(
            `Pre-click label mismatch: aborted click because the control at the cursor is "${act}"${roleStr}, not "${exp}". Re-inspect the page before clicking again.`,
          );
          err.labelMismatch = true;
          throw err;
        }
        applied++;
        measured = false;
        let after = null;
        if (!a.skipPreview && typeof chrome.preview === "function") {
          if (typeof chrome.settle === "function") {
            await chrome.settle("", { maxMs: 500, idleMs: 140, quietMs: 140 }).catch(() => {});
          } else {
            await steering.nap(160, signal);
          }
          after = await readPreview().catch(() => null);
        }
        return {
          clicked: true,
          via: "cursor",
          clicks: nClicks,
          text: lbl,
          screen_x: loc.screen_x,
          screen_y: loc.screen_y,
          ...(after?.url ? { url: after.url } : {}),
          ...(after?.modals?.length ? { after_modals: after.modals } : {}),
          ...(after?.text ? { after_text: after.text.slice(0, 1600) } : {}),
          ...(after?.inputs?.length ? { inputs: after.inputs } : {}),
          ...(after?.buttons?.length ? { buttons: after.buttons } : {}),
        };
      }
      if (
        !emittedClickCursor &&
        res?.screen_x != null &&
        res?.screen_y != null
      ) {
        emit("cursor", {
          screen_x: res.screen_x,
          screen_y: res.screen_y,
          kind: "click",
          label:
            res.text ||
            a.text ||
            (Array.isArray(a.selectors)
              ? `Click ×${res.count || a.selectors.length}`
              : "Click"),
        });
      }
      if (res?.url) lastVisitedUrl = res.url;
      if (
        res?.clicked &&
        a.selector &&
        lastVisitedUrl &&
        job.model !== "fixture"
      ) {
        recordSiteHint(lastVisitedUrl, {
          keySel: String(a.selector).slice(0, 80),
        });
      }
      applied++;
      return res;
    }
    if (act === "type") {
      let emittedTypeCursor = false;
      const waitReadyMs = Math.min(15000, Math.max(0, Number(a.wait_ready_ms) || 0));
      let loc = null;
      if (job.model !== "fixture" && waitReadyMs === 0 && typeof chrome.locateEl === "function") {
        try {
          loc = await chrome.locateEl({
            selector: a.selector,
            input: true,
          });
        } catch {}
        if (loc?.screen_x != null && loc?.screen_y != null) {
          emit("cursor", {
            screen_x: loc.screen_x,
            screen_y: loc.screen_y,
            kind: "move",
            label: loc.label || "Focus input",
          });
          await pause(a._inBatch ? 40 : 85, undefined, { signal });
          emit("cursor", {
            screen_x: loc.screen_x,
            screen_y: loc.screen_y,
            kind: "click",
            label: "Typing…",
          });
          emittedTypeCursor = true;
        }
      }
      const res = await chrome.typeEl({ ...a, signal });
      if (res?.needs_native_paste && useNativePointer) {
        const sx = res.screen_x ?? loc?.screen_x;
        const sy = res.screen_y ?? loc?.screen_y;
        const pasteSteps = [];
        if (isOnScreenPoint(sx, sy)) {
          pasteSteps.push({
            action: "click",
            screen_x: sx,
            screen_y: sy,
            label: "Focus document",
          });
          pasteSteps.push({ action: "wait", ms: 45 });
        }
        if (a.replace !== false) {
          pasteSteps.push({
            action: "press",
            text: "cmd+a",
            label: "Select all",
          });
          pasteSteps.push({ action: "wait", ms: 35 });
        }
        pasteSteps.push({
          action: "paste",
          text: String(a.text ?? ""),
          label: "Paste content",
        });
        if (a.submit) {
          pasteSteps.push({ action: "press", text: "Return", label: "Submit" });
        }
        await host("pointer_batch", {
          steps: pasteSteps,
          app: loc?.browser || preferredBrowser || "Google Chrome",
        });
        applied++;
        return {
          typed: true,
          via: "native_paste",
          reason: res.editor || res.reason || "opaque_editor",
          length: String(a.text ?? "").length,
          screen_x: sx ?? null,
          screen_y: sy ?? null,
          note:
            res.editor === "google_docs"
              ? "Pasted atomically into Google Docs (<canvas>). Body text is NOT exposed in DOM innerText — do NOT run eval_js trying to read body text; check title or take 1 screenshot if needed, then finish."
              : res.editor === "codemirror6_native_paste"
                ? "Pasted atomically into CodeMirror 6 via Cmd+A + Cmd+V. Click Recompile (or verify once) — do NOT rewrite via eval_js."
                : "Pasted atomically via clipboard.",
        };
      }
      if (
        !emittedTypeCursor &&
        res?.screen_x != null &&
        res?.screen_y != null
      ) {
        emit("cursor", {
          screen_x: res.screen_x,
          screen_y: res.screen_y,
          kind: "type",
          label: "Typing…",
        });
      }
      if (res?.typed && a.submit && job.model !== "fixture") {
        const u = res.url || lastVisitedUrl;
        const patch = {};
        if (a.selector) patch.searchSel = String(a.selector).slice(0, 80);
        if (res.url && a.text && res.url.includes(encodeURIComponent(a.text))) {
          patch.searchUrl = res.url.replace(encodeURIComponent(a.text), "{q}");
        }
        if (u && Object.keys(patch).length) recordSiteHint(u, patch);
      }
      if (res?.url) lastVisitedUrl = res.url;
      applied++;
      return res;
    }
    if (act === "keys") {
      applied++;
      return await chrome.sendKeys(a);
    }
    if (act === "media") {
      if (typeof chrome.mediaControl !== "function") {
        throw Error("Browser media inspection unavailable.");
      }
      if (a.op && a.op !== "inspect") applied++;
      return await chrome.mediaControl(a, target?.bounds || null);
    }
    if (act === "eval_js") {
      if (goals.some((g) => GAME_RX.test(g)))
        throw Error(
          "Page scripts are off while playing. Go by what is on the screen: browser click, desktop, or live.",
        );
      if (consecutiveEvalJs >= 6)
        throw Error(
          "eval_js is paused because repeated page scripts got nowhere. Take a screenshot and act on what is on the screen: browser click, desktop, or live for anything fast.",
        );
      applied++;
      return await chrome.evalJs(a.code);
    }
    throw Error("Unknown browser action: " + act);
  }

  // Parallel Dual-Brain architecture:
  // - Instant Micro-Actor stays permanently pinned at reasoning_effort:"none" (~450–650ms/turn, ~95% Fireworks KV-cache hit!)
  //   so clicking, scrolling, and chained bursts NEVER stall waiting for slow inline CoT!
  // - Decoupled Background Macro-Reasoner runs asynchronously on Turn 0 (and refreshes asynchronously on errorStreak >= 2)
  //   at reasoning_effort:"medium" to supply plans, LaTeX structure, exact workflows, or recovery insights without blocking actions.
  const thinkingMode = job.thinking || "auto";
  const cleanPrompt = String(job.text || "").replace(/https?:\/\/\S+/g, "");
  const isComplexTask =
    HARD_THINK_RE.test(cleanPrompt) || MEDIUM_THINK_RE.test(cleanPrompt);
  const canDualBrain =
    thinkingMode === "auto" &&
    job.dualBrain !== false &&
    job.model !== "fixture";
  const shouldLaunchInitialMacro =
    canDualBrain && isComplexTask && !GAME_RX.test(cleanPrompt);
  let macroPromise = null;
  let macroInjected = false;
  let macroRecoveryLaunched = false;
  let errorStreak = 0;
  const recentToolSigs = [];
  const loopBreaker = createLoopBreaker({ maxHistory: 16 });
  const NON_POLLING_TOOLS = new Set(["web_search", "shell", "reason"]);

  const LOOKUPS = new Set(["web_search", "reason", "vision", "shell"]);
  const finish = async (text, turn) => {
    if (goals.every(isLookup) && typeof chrome.putBack === "function")
      await chrome.putBack(activeTabObj).catch(() => {});
    emit("caption", { text, final: true });
    return {
      text,
      local: false,
      applied,
      memory,
      metrics: {
        turns: turn + 1,
        ms: Date.now() - tRunStart,
        prompt_tokens: totalPromptTokens,
        cached_tokens: totalCachedTokens,
        dual_brain: dualBrainUsed,
      },
    };
  };

  // Hand over what the person said. What is done stays done.
  const listen = () => {
    for (const text of steering.take()) {
      messages.push({
        role: "user",
        content: `[New instruction while you work] ${text}\nFollow it from here. Keep what is already done unless it says otherwise.`,
      });
      goals.push(text);
      emit("steered", { text });
    }
    // A plan for the old goal would pull the task back to it.
    macroPromise = null;
    macroInjected = false;
    errorStreak = 0;
    hadError = false;
    recentToolSigs.length = 0;
    loopBreaker.reset();
  };

  const recentClickPoints = [];
  let consecutiveEvalJs = 0;
  let lastProgressText = "";
  const emitSmoothProgress = (text, step) => {
    if (text && text !== lastProgressText) {
      lastProgressText = text;
      emit("progress", { text, step });
    }
  };

  for (let turn = 0; turn < maxTurns; turn++) {
    check();
    pruneOldImages(messages, keptImages);

    // Choose thinking effort:
    // - In Dual-Brain auto mode: Instant Micro-Actor stays at reasoning_effort:"none" so every UI burst fires immediately!
    //   Any deep thinking runs asynchronously in Background Macro-Reasoner (or via explicit `reason` tool call).
    let think;
    if (forceNoThink) {
      think = { reasoning_effort: "none", max_tokens: 10240 };
    } else if (canDualBrain) {
      const lastMsgRaw = messages.at(-1)?.content;
      const lastMsgText =
        typeof lastMsgRaw === "string"
          ? lastMsgRaw
          : Array.isArray(lastMsgRaw)
            ? lastMsgRaw.map((p) => p?.text || "").join(" ")
            : "";
      const isTriviaGoal =
        /\b(?:trivia|quiz|riddle|rare|rarest|obscure|niche|word game|wordle|crossword|connections)\b/i.test(
          goals.join(" "),
        ) ||
        /\b(?:name a|name an|name the|rarity|obscurity)\b/i.test(
          lastMsgText.slice(-600),
        );
      const isSimpleAdvance =
        isTriviaGoal &&
        /\b(?:next round|next question|continue|advance|play again|see results|scorecard)\b/i.test(
          lastMsgText.slice(-300),
        ) &&
        !/\b(?:starts in|your answer|type your|enter your|rejected|not accepted|try another)\b/i.test(
          lastMsgText.slice(-300),
        );
      const isReflexGoal =
        /\b(?:piano|tile|donttap|rhythm|flappy|crossy|reaction|aim|osu|clicker|whack)\b/i.test(
          goals.join(" "),
        );
      const isVisualPuzzle =
        !isReflexGoal &&
        /\b(?:maze|labyrinth|waldo|wally|hidden object|spot the|find .* in (?:this|the) (?:image|picture|scene|crowd)|visual puzzle)\b/i.test(
          goals.join(" "),
        );
      const isVisualDeduction =
        !isReflexGoal &&
        (/\b(?:geo|geoguessr|guessr|street view|geography|locate|identify|country|city|minimap|pin|toolbar|icon|ui element)\b/i.test(
          goals.join(" "),
        ) ||
          lastMsgText.includes(ROI_NOTE_PREFIX));
      const needsThinkNow =
        isVisualPuzzle ||
        (isTriviaGoal &&
          !isSimpleAdvance &&
          (/\b(?:round|entry|prompt|name a|category|starts in|clock|answer|clue|rejected|not in|try|word|containing|starting|ending|hiding|between)\b/i.test(
            lastMsgText,
          ) ||
            turn > 0));
      const effNow = needsThinkNow
        ? "medium"
        : isSimpleAdvance
          ? "none"
          : !isReflexGoal && errorStreak >= 2
            ? "medium"
            : (!isReflexGoal && hadError) || isTriviaGoal || isVisualDeduction
              ? "low"
              : "none";
      think = {
        reasoning_effort: effNow,
        max_tokens: effNow === "low" ? 3072 : 10240,
      };
    } else {
      think = pickThinking(thinkingMode, job.text, turn, hadError);
    }
    // Reading movement and writing a rule for it is worth a few seconds.
    if (planRule && !forceNoThink)
      think = { reasoning_effort: "medium", max_tokens: 10240 };
    planRule = false;
    forceNoThink = false;
    const prevHadError = hadError;
    hadError = false;

    // After the first turn the last action stays on screen while the model
    // thinks. Swapping it for "Thinking…" and back made the text flicker.
    if (turn === 0 || think.reasoning_effort === "high")
      emitSmoothProgress(
        think.reasoning_effort === "high" ? "Thinking hard…" : "Thinking…",
        applied,
      );

    const body = {
      model: job.model,
      messages,
      tools,
      max_tokens: think.max_tokens,
      reasoning_effort: think.reasoning_effort,
      stream: false,
    };

    // Launch decoupled Background Macro-Reasoner IN PARALLEL with Micro-Actor (0ms stall on action execution!)
    if (
      (turn === 0 && shouldLaunchInitialMacro && !macroPromise) ||
      (canDualBrain && errorStreak >= 2 && !macroRecoveryLaunched)
    ) {
      const isRecovery = turn > 0;
      if (isRecovery) {
        macroRecoveryLaunched = true;
        macroInjected = false;
      }
      const macroUserParts = [`Goal: ${goals.join("\nThen: ")}`];
      if (activeTabPreview?.text) {
        macroUserParts.push(
          `Active page (${activeTabPreview.url || ""}):\n${String(activeTabPreview.text).slice(0, 900)}`,
        );
      } else if (tabsSummary) {
        macroUserParts.push(`Open tabs:\n${tabsSummary.slice(0, 600)}`);
      }
      if (isRecovery) {
        const recentErrs = messages
          .slice(-6)
          .filter((m) => m.role === "tool")
          .map((m) => String(m.content || "").slice(0, 260))
          .join("\n");
        if (recentErrs) {
          macroUserParts.push(`Recent tool feedback:\n${recentErrs}`);
        }
      }
      const macroBody = {
        model: job.model,
        messages: [
          {
            role: "system",
            content:
              "You are Zip's decoupled background Macro-Reasoner advising an instant computer-use actor that ALREADY controls browser(batch/search_and_open/scroll/wait_for/click/type), desktop(bursts), reflex(color_wait/bullseye_track), shell, vision, and reason tools. Never say you cannot see the browser or ask the user to paste anything. Output a super concise, actionable execution plan (chained batch sequence, exact LaTeX document outline/packages, target URLs, reflex mode, or recovery fix) in <=160 words. No preamble.",
          },
          {
            role: "user",
            content: macroUserParts.join("\n\n"),
          },
        ],
        max_tokens: 1024,
        reasoning_effort: "medium",
        stream: false,
      };
      macroPromise = host("inference", { body: macroBody })
        .then((r) => {
          const txt = r?.json?.choices?.[0]?.message?.content;
          return typeof txt === "string" ? txt.trim().slice(0, 900) : "";
        })
        .catch(() => "");
    }

    if (await interrupted()) {
      listen();
      turn--;
      continue;
    }
    // Streaming incremental step dispatch + early stream abort (ZeroDive-style):
    // execute safe Step 0..k as Fireworks SSE JSON objects complete, and call asked.drop()
    // immediately if a streamed step fails so we don't wait for doomed follow-up tokens.
    const canStreamThisTurn = job.streamSteps !== false && !isGame();
    let streamedDesktopMarked = false;
    let streamedPreDesktopControls = [];
    let asked = null;
    const streamExec = canStreamThisTurn
      ? createStreamingStepExecutor({
          canStream: (toolName, step, idx) => {
            if (signal.aborted || steering.pending || steering.held) return false;
            if (idx >= 12) return false;
            const act = String(step?.action || "").toLowerCase();
            if (!act) return false;
            if (violatesNoCommitGuard(noCommitGoal(), toolName, { steps: [step] })) {
              return false;
            }
            if (toolName === "browser") {
              return STREAM_SAFE_BROWSER_ACTIONS.has(act);
            }
            if (toolName === "desktop") {
              if (!STREAM_SAFE_DESKTOP_ACTIONS.has(act)) return false;
              if (!target && act !== "read_ui" && act !== "wait") return false;
              if (
                lock.review([step], {
                  game: false,
                  browser: true,
                  lock: windowLock,
                  bounds: target?.bounds || null,
                })
              ) {
                return false;
              }
              const app = { id: target?.bundle || "", name: target?.name || "" };
              if (HIGH_RISK_COSTS.has(cost(step, { item: null, app, platform: "darwin" }))) {
                return false;
              }
              if (
                ["click", "double_click", "right_click", "move"].includes(act) &&
                typeof step.text === "string" &&
                step.x == null &&
                step.y == null &&
                RISKY_NAMED_CONTROL_RE.test(step.text)
              ) {
                return false;
              }
              return true;
            }
            return false;
          },
          runStep: async (toolName, step, idx) => {
            check();
            if (await interrupted()) {
              return { stopped: INTERRUPTED };
            }
            if (toolName === "browser") {
              if (
                idx > 0 &&
                streamExec.results[idx - 1]?.action === "type" &&
                step.action === "click"
              ) {
                await pause(65, undefined, { signal });
              }
              emit("progress", {
                text: describeBrowserStep(step),
                step: applied + 1,
              });
              const r = await runSingleBrowserAction(step.action, {
                ...step,
                _inBatch: true,
                skipPreview: true,
              });
              const problem = stepProblem(step.action, r);
              if (problem) return { error: problem, raw: r };
              if (
                ["click", "reload", "open_url", "switch_tab"].includes(step.action)
              ) {
                measured = false;
              }
              return { raw: r };
            }
            if (toolName === "desktop") {
              if (idx === 0) {
                const frontBeforeDesk = native.front?.() || frontApp;
                const inBrowserBefore =
                  !frontBeforeDesk || isBrowserApp(frontBeforeDesk, job.browsers);
                if (!inBrowserBefore && !needsEyes(job.text)) {
                  streamedPreDesktopControls = await readRichControls(72);
                }
                if (job.nativePointer === true) {
                  streamedDesktopMarked =
                    (await host("screen_mark", {}).catch((err) => {
                      if (signal.aborted) throw err;
                      return null;
                    })) === true;
                }
              }
              const out = await executeDesktopSteps([step]);
              if (
                ["click", "double_click", "multi_click", "press", "keys"].includes(
                  String(step.action || "").toLowerCase(),
                )
              ) {
                measured = false;
              }
              return { out };
            }
            return { error: `Unsupported streamed tool: ${toolName}` };
          },
          onAbort: () => {
            asked?.drop?.();
          },
        })
      : null;

    asked = call(
      "inference",
      { body, ...(canStreamThisTurn ? { stream_steps: true } : {}) },
      streamExec ? { onStreamStep: streamExec.onStreamStep } : undefined,
    );
    const raced = streamExec
      ? Promise.race([
          asked.then((r) => ({ kind: "reply", value: r })),
          streamExec.earlyAbortPromise.then((e) => ({
            kind: "stream_abort",
            error: e,
          })),
        ])
      : asked.then((r) => ({ kind: "reply", value: r }));
    const racedOut = await steering.unless(raced, () => {
      streamExec?.stopAccepting();
      asked.drop?.();
    });
    check();
    if (streamExec) {
      streamExec.stopAccepting();
      await streamExec.settled();
    }
    if (!racedOut) {
      // Out of date before it arrived. Ask again with the new instruction.
      listen();
      continue;
    }
    if (racedOut.kind === "stream_abort" && streamExec) {
      // Early SSE stream abort: Step k failed mid-stream, asked.drop() cancelled the rest
      // of generation. Emit a schema-valid synthetic tool_call + error + fresh state so the
      // next turn recovers immediately without waiting for doomed trailing tokens.
      const synthId = `call_stream_${turn}`;
      const synthTool = streamExec.tool || "desktop";
      messages.push({
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: synthId,
            type: "function",
            function: {
              name: synthTool,
              arguments: JSON.stringify({ steps: streamExec.attemptedSteps }),
            },
          },
        ],
      });
      let abortOut = "";
      if (synthTool === "browser") {
        const formatted = streamExec.results.map((r) => {
          if (r.error) return { step: r.index, action: r.action, error: r.error };
          const { text, links: _l, buttons: _b, inputs: _i, preview: _p, ...brief } =
            r.raw && typeof r.raw === "object" ? tidyResult(r.raw) : { result: r.raw };
          return { step: r.index, action: r.action, ...brief };
        });
        const page =
          typeof chrome.readPage === "function"
            ? await chrome
                .readPage(target?.bounds || null)
                .then(briefPage)
                .catch(() => null)
            : null;
        abortOut =
          formatted.length === 1 && formatted[0].error
            ? `ERROR: ${formatted[0].error}`
            : JSON.stringify({ batch: formatted });
        abortOut += `\n[Stream aborted early after step ${streamExec.abortError?.index ?? 0} failed — remaining unstreamed steps were cancelled.]`;
        if (page) abortOut += `\nPage now: ${JSON.stringify(page)}`;
      } else {
        const parts = streamExec.results.map((r) =>
          r.error ? `ERROR: ${r.error}` : r.out || r.action,
        );
        abortOut =
          parts.join("\n") +
          `\n[Stream aborted early after step ${streamExec.abortError?.index ?? 0} failed — remaining unstreamed steps were cancelled.]`;
        needsFreshFrame = true;
      }
      messages.push({
        role: "tool",
        tool_call_id: synthId,
        content: redactSecrets(abortOut),
      });
      hadError = true;
      errorStreak += 1;
      if (needsFreshFrame && target) {
        const fresh = await look({ max_dim: 1280 }).catch((err) => {
          if (signal.aborted) throw err;
          return null;
        });
        if (typeof fresh === "string" && fresh.startsWith(JPEG_URL)) {
          lastImageUrl = fresh;
          messages.push({
            role: "user",
            content: [
              { type: "text", text: lastFrameSpace === "window" ? WINDOW_NOTE : SCREEN_NOTE },
              { type: "image_url", image_url: { url: fresh } },
            ],
          });
        }
      }
      continue;
    }
    const result = racedOut.value;
    // Finished thinking while the person was typing: hear them out first.
    if (await interrupted()) {
      listen();
      continue;
    }
    const usage = result?.json?.usage;
    if (usage) {
      totalPromptTokens += Number(usage.prompt_tokens) || 0;
      totalCachedTokens +=
        Number(usage.prompt_tokens_details?.cached_tokens) || 0;
    }
    const choice = result?.json?.choices?.[0];
    const msg = choice?.message;
    if (!msg) throw Error("No response from Fireworks.");

    // Emit any mid-flight assistant commentary as live on-screen caption!
    if (
      typeof msg.content === "string" &&
      msg.content.trim() &&
      msg.tool_calls?.length
    ) {
      emit("caption", { text: msg.content.trim().slice(0, 260), final: false });
    }

    if (!msg.tool_calls?.length) {
      const content = (msg.content || "").trim();
      if (
        !content &&
        choice?.finish_reason === "length" &&
        turn + 1 < maxTurns
      ) {
        // Reasoning tokens hit max_tokens before emitting a tool call/reply — retry concisely with reasoning_effort:"none"
        forceNoThink = true;
        messages.push({
          role: "user",
          content:
            "Your previous response hit the token limit during thinking before emitting a tool call or reply. Emit the concrete tool call or final answer directly now.",
        });
        continue;
      }
      if (await interrupted()) {
        messages.push(msg);
        listen();
        if (turn + 1 >= maxTurns) turn = maxTurns - 2;
        continue;
      }
      const finalText = content || "Done.";
      if (!answerSanityChecked && turn + 1 < maxTurns) {
        const sanityIssues = checkAnswerSanity(finalText, goals.join("\n"));
        if (sanityIssues.length) {
          answerSanityChecked = true;
          messages.push(msg);
          messages.push({
            role: "user",
            content:
              "[Answer sanity check] Please fix before finalizing:\n- " +
              sanityIssues.join("\n- "),
          });
          continue;
        }
      }
      if (
        !endCheckNudged &&
        applied === 0 &&
        turn === 0 &&
        maxTurns > 1 &&
        target &&
        !/\?$/.test(finalText.trim()) &&
        /^(?:open|click|scroll|search|go to|navigate|type|write|create|make|draw|paste|play|compile|edit)\b/i.test(
          String(job.text || "").trim(),
        )
      ) {
        endCheckNudged = true;
        messages.push(msg);
        messages.push({
          role: "user",
          content:
            "[End-state check] No UI or browser action was executed yet (`applied === 0`). Actually perform the requested action on the live target and verify the result before replying.",
        });
        continue;
      }
      if (await interrupted()) {
        messages.push(msg);
        listen();
        if (turn + 1 >= maxTurns) turn = maxTurns - 2;
        continue;
      }
      return finish(finalText, turn);
    }

    messages.push(msg);
    needsFreshFrame = false;
    let preDesktopControls = [];
    let postDesktopControls = null;
    let lastDesktopVisualOnly = false;
    const capturedInTurn = [];
    const frontTurnStart = native.front?.() || frontApp;
    const focusTurnStart =
      typeof native.focus === "function" ? native.focus() : null;
    const turnPreState = {
      bundle: frontTurnStart?.bundle || "",
      app: frontTurnStart?.name || target?.name || "",
      window: focusTurnStart?.window || "",
      url:
        lastBrowserPreview?.url || lastVisitedUrl || activeTabObj?.url || "",
      textSig: lastBrowserPreview?.text
        ? String(lastBrowserPreview.text).slice(0, 120)
        : "",
      controlsSig: "",
    };

    const executeOneToolCall = async (tc) => {
      check();
      const name = tc.function?.name;
      let args = null;
      try {
        args = JSON.parse(tc.function?.arguments || "{}");
      } catch {}
      let out = "";
      let localCaptured = null;
      let localRoi = null;
      let localOcr = "";
      let localErr = false;
      let localLabelMismatch = false;
      if (!args || typeof args !== "object") {
        return {
          tc,
          out:
            choice.finish_reason === "length"
              ? "ERROR: This call was cut off at the length limit, so nothing ran. Send the text in two or more calls (replace:false for the later ones)."
              : "ERROR: The arguments weren't valid JSON, so nothing ran.",
          captured: null,
          err: true,
        };
      }
      const closing = typeof args.done === "string" ? args.done.trim() : "";
      try {
        const noCommitErr = violatesNoCommitGuard(noCommitGoal(), name, args);
        if (noCommitErr) {
          localErr = true;
          out = noCommitErr;
          return { tc, out, captured: null, err: true };
        }
        if (name === "shell" && goals.some((g) => GAME_RX.test(g)))
          throw Error("The shell is off while playing. Use live.");
        if (name === "desktop") {
          const frontBeforeDesk = native.front?.() || frontApp;
          const inBrowserBefore =
            !frontBeforeDesk || isBrowserApp(frontBeforeDesk, job.browsers);
          const isStreamMatched =
            streamExec &&
            tc === msg.tool_calls[0] &&
            streamExec.tool === "desktop" &&
            streamExec.count > 0 &&
            Array.isArray(args.steps) &&
            streamExec.count <= args.steps.length;
          if (isStreamMatched) {
            preDesktopControls = streamedPreDesktopControls;
          } else if (!inBrowserBefore && (!needsEyes(job.text) || Boolean(closing))) {
            preDesktopControls = await readRichControls(72);
          }
          if (preDesktopControls.length) {
            turnPreState.controlsSig = controlsSignature(preDesktopControls);
          }
          if (
            Array.isArray(args.steps) &&
            args.steps.some((s) =>
              ["draw", "drag", "file_drop", "move_path"].includes(
                String(s?.action || "").toLowerCase(),
              ),
            )
          ) {
            lastDesktopVisualOnly = true;
          }
          // `done` needs proof. Compare the screen before and after.
          const prove = Boolean(closing) && job.nativePointer === true;
          const marked = isStreamMatched
            ? prove && streamedDesktopMarked
            : prove &&
              (await host("screen_mark", {}).catch((err) => {
                if (signal.aborted) throw err;
                return null;
              })) === true;
          if (isStreamMatched) {
            const preOuts = streamExec.results.map((r) =>
              r.error ? `ERROR: ${r.error}` : r.out || r.action,
            );
            if (streamExec.abortedEarly) {
              localErr = true;
              out = preOuts.join("\n");
            } else {
              const remaining = args.steps.slice(streamExec.count);
              const remOut = remaining.length
                ? await executeDesktopSteps(remaining)
                : "";
              out = [...preOuts, ...(remOut ? [remOut] : [])].join("; ");
            }
          } else {
            out = await executeDesktopSteps(args.steps);
          }
          if (
            Array.isArray(args.steps) &&
            args.steps.some((s) =>
              ["click", "double_click", "multi_click", "press", "keys"].includes(
                String(s?.action || "").toLowerCase(),
              ),
            )
          ) {
            measured = false;
          }
          const settled =
            args.no_screenshot === true && !closing
              ? null
              : await screenSettled(marked, Boolean(closing));
          let desktopReceipt = null;
          if (
            !localErr &&
            !inBrowserBefore &&
            (preDesktopControls.length > 0 || Boolean(closing))
          ) {
            postDesktopControls = await readRichControls(72);
            if (preDesktopControls.length > 0 || postDesktopControls.length > 0) {
              desktopReceipt = buildScreenReceipt(
                preDesktopControls,
                postDesktopControls,
              );
              if (desktopReceipt.changed && desktopReceipt.summary) {
                out += `\n[Receipt: ${desktopReceipt.summary}]`;
              }
            }
          }
          if (closing && !localErr) {
            const gate = evaluateFinishGate({
              closing,
              steps: args.steps,
              receipt: desktopReceipt,
              settled,
              frontBefore: frontBeforeDesk,
              frontAfter: native.front?.() || null,
              labelMismatch: localLabelMismatch,
            });
            if (!gate.allow) {
              localErr = true;
              needsFreshFrame = true;
              out += `\n[FinishGate] ${gate.reason} \`done\` was withheld — inspect the screen and verify before finishing.`;
            }
          }
          if (args.no_screenshot === true && !localErr) needsFreshFrame = false;
        } else if (name === "browser") {
          const frontBeforeBrowser = native.front?.() || frontApp;
          const preBrowserPreview = lastBrowserPreview;
          const steps = browserSteps(args).slice(0, 12);
          if (!steps.length) throw Error("browser needs steps[].");
          const isStreamMatched =
            streamExec &&
            tc === msg.tool_calls[0] &&
            streamExec.tool === "browser" &&
            streamExec.count > 0 &&
            streamExec.count <= steps.length;
          const results = [];
          let startSi = 0;
          if (isStreamMatched) {
            startSi = streamExec.count;
            for (let pi = 0; pi < streamExec.results.length; pi++) {
              const pr = streamExec.results[pi];
              const isLastStreamed = pi === steps.length - 1;
              if (pr.error) {
                localErr = true;
                results.push({ step: pi, action: pr.action, error: pr.error });
                startSi = steps.length;
                break;
              }
              if (pr.stopped) {
                results.push({ step: pi, stopped: pr.stopped });
                startSi = steps.length;
                break;
              }
              if (isLastStreamed) {
                const finalRaw =
                  !closing && typeof chrome.preview === "function"
                    ? {
                        ...(pr.raw && typeof pr.raw === "object" ? pr.raw : {}),
                        ...((await readPreview().catch(() => null)) || {}),
                      }
                    : pr.raw;
                results.push({
                  step: pi,
                  action: pr.action,
                  result: tidyResult(finalRaw),
                });
              } else {
                const {
                  text,
                  links: _l,
                  buttons: _b,
                  inputs: _i,
                  preview: _p,
                  ...brief
                } = pr.raw && typeof pr.raw === "object"
                  ? tidyResult(pr.raw)
                  : { result: pr.raw };
                results.push({
                  step: pi,
                  action: pr.action,
                  ...brief,
                  ...(pr.action === "read_page" && typeof text === "string"
                    ? { text: text.slice(0, 1200) }
                    : {}),
                });
              }
            }
          }
          for (let si = startSi; si < steps.length; si++) {
            check();
            if (await interrupted()) {
              results.push({ step: si, stopped: INTERRUPTED });
              break;
            }
            const st = steps[si];
            const isLast = si === steps.length - 1;
            emit("progress", {
              text: describeBrowserStep(st),
              step: applied + 1,
            });
            let r = null;
            let problem = "";
            try {
              r = await runSingleBrowserAction(st.action, {
                ...st,
                ...(args.browser ? { browser: args.browser } : {}),
                ...(steps.length > 1 ? { _inBatch: true } : {}),
                ...(!isLast || closing ? { skipPreview: true } : {}),
              });
              problem = stepProblem(st.action, r);
            } catch (stepErr) {
              if (signal.aborted || stepErr?.message === "Cancelled")
                throw Error("Cancelled");
              if (stepErr?.lockLost) throw stepErr;
              if (stepErr?.labelMismatch) localLabelMismatch = true;
              problem = stepErr?.message || String(stepErr);
            }
            if (problem) {
              localErr = true;
              results.push({ step: si, action: st.action, error: problem });
              break;
            }
            if (st.action === "click" || st.action === "reload" || st.action === "open_url" || st.action === "switch_tab") {
              measured = false;
            }
            if (isLast) {
              results.push({
                step: si,
                action: st.action,
                result: tidyResult(r),
              });
              break;
            }
            // Web forms often enable their button one tick after typing.
            if (st.action === "type" && steps[si + 1]?.action === "click")
              await pause(65, undefined, { signal });
            const {
              text,
              links: _l,
              buttons: _b,
              inputs: _i,
              preview: _p,
              ...brief
            } = r && typeof r === "object" ? tidyResult(r) : { result: r };
            results.push({
              step: si,
              action: st.action,
              ...brief,
              ...(st.action === "read_page" && typeof text === "string"
                ? { text: text.slice(0, 1200) }
                : {}),
            });
          }
          // A failed step comes back with the page as it is now, so the next
          // turn can correct it without asking to read it first.
          const failed = results.at(-1)?.error;
          const page =
            failed && typeof chrome.readPage === "function"
              ? await chrome
                  .readPage(target?.bounds || null)
                  .then(briefPage)
                  .catch(() => null)
              : null;
          out =
            steps.length === 1
              ? failed
                ? `ERROR: ${failed}`
                : results[0].stopped || typeof results[0].result === "string"
                  ? results[0].stopped || results[0].result
                  : JSON.stringify(results[0].result)
              : JSON.stringify({ batch: results });
          if (page) out += `\nPage now: ${JSON.stringify(page)}`;
          if (!localErr) {
            const lastResObj = results.at(-1)?.result;
            let postBrowserPreview =
              lastResObj && typeof lastResObj === "object"
                ? lastResObj.preview && typeof lastResObj.preview === "object"
                  ? lastResObj.preview
                  : lastResObj.modals ||
                      lastResObj.buttons ||
                      lastResObj.inputs ||
                      (lastResObj.url && lastResObj.text != null)
                    ? lastResObj
                    : null
                : null;
            if (!postBrowserPreview && closing) {
              postBrowserPreview =
                typeof chrome.preview === "function"
                  ? await chrome.preview().catch(() => null)
                  : canPrefetchActive
                    ? await readPreview().catch(() => null)
                    : null;
            }
            let browserReceipt = null;
            if (postBrowserPreview && typeof postBrowserPreview === "object") {
              browserReceipt = buildScreenReceipt(
                preBrowserPreview || {},
                postBrowserPreview,
              );
              lastBrowserPreview = postBrowserPreview;
              if (
                browserReceipt.changed &&
                browserReceipt.summary &&
                (preBrowserPreview || browserReceipt.modalOpened)
              ) {
                out += `\n[Receipt: ${browserReceipt.summary}]`;
              }
            }
            if (closing) {
              const gate = evaluateFinishGate({
                closing,
                steps,
                receipt: browserReceipt,
                settled: null,
                frontBefore: frontBeforeBrowser,
                frontAfter: native.front?.() || null,
                labelMismatch: localLabelMismatch,
              });
              if (!gate.allow) {
                localErr = true;
                out += `\n[FinishGate] ${gate.reason} \`done\` was withheld — inspect the page/dialog before finishing.`;
              }
            }
          }
        } else if (name === "shell") {
          const cmd = String(args.command || "").trim();
          if (!cmd) throw Error("Empty shell command.");
          if (DESTRUCTIVE_SHELL.test(cmd)) {
            const ok = await host("review", {
              title: "Run destructive shell command?",
              details: cmd,
              step: { action: "shell", text: cmd },
            });
            if (ok !== true) throw Error("Cancelled");
          }
          emit("progress", { text: "Running command…", step: applied + 1 });
          const res = await runShell(cmd, args.timeout_ms, signal);
          applied++;
          if (res?.timedOut || (closing && res?.exitCode !== 0))
            localErr = true;
          out = JSON.stringify(res);
          if (res?.timedOut) {
            out +=
              "\n[Timeout guard] This command timed out and its process group was terminated. Optimize/vectorize, reduce iterations, or switch to an analytic approach instead of re-running the same slow script.";
          } else if (
            job.nativePointer === true &&
            /osascript|System Events|cliclick/i.test(cmd) &&
            /not allowed assistive|error|syntax|can't get|unable/i.test(out)
          ) {
            out +=
              "\n[Cursor guidance] Do not use osascript/System Events/cliclick to click, drag, or reorder UI. Use vision(capture) + desktop(click/drag/move/scroll) or browser(click/type) to drive the real OS cursor directly.";
          }
        } else if (name === "reason") {
          const q = String(args.question || "").trim();
          if (!q) throw Error("reason requires a non-empty question.");
          const effort = args.effort === "medium" ? "medium" : "high";
          emit("progress", {
            text: effort === "high" ? "Deep reasoning…" : "Reasoning…",
            step: applied,
          });
          let imgForReason = null;
          if (args.attach_screenshot === true) {
            imgForReason = lastImageUrl;
            if (!imgForReason && target) {
              const snap = await look({ max_dim: 1152 }).catch(() => null);
              if (
                typeof snap === "string" &&
                snap.startsWith("data:image/jpeg;base64,")
              ) {
                imgForReason = snap;
                lastImageUrl = snap;
              }
            }
          }
          const userContent = imgForReason
            ? [
                { type: "text", text: q.slice(0, 6000) },
                { type: "image_url", image_url: { url: imgForReason } },
              ]
            : q.slice(0, 6000);
          const reasonBody = {
            model: job.model,
            messages: [
              {
                role: "system",
                content:
                  "You are Zip's Deep Reasoner. Solve the problem rigorously, analytically, and completely. Keep internal reasoning focused (under ~2500 thinking tokens before giving the final answer). Double-check domain constraints, signs, edge cases, exact simplifications, and requested output format. Keep your final reply clear and concise: state the key insight in 2–5 lines, then the exact final answer (both plain text and LaTeX when mathematical), plus a brief sanity check.",
              },
              { role: "user", content: userContent },
            ],
            max_tokens: effort === "high" ? 12288 : 4096,
            reasoning_effort: effort,
            stream: false,
          };
          const thinking = call("inference", { body: reasonBody });
          const r = await steering.unless(thinking, () => thinking.drop?.());
          check();
          if (!r) return { tc, out: INTERRUPTED, captured: null, err: false };
          dualBrainUsed = true;
          const rChoice = r?.json?.choices?.[0];
          const rMsg = rChoice?.message;
          const rContent =
            typeof rMsg?.content === "string" ? rMsg.content.trim() : "";
          const rThought =
            typeof rMsg?.reasoning_content === "string"
              ? rMsg.reasoning_content.trim()
              : "";
          out = (
            rContent ||
            (rThought
              ? `[Reasoning truncated near limit]\n${rThought.slice(-2000)}`
              : "No reasoning output returned.")
          ).slice(0, 3500);
        } else if (name === "vision") {
          if (args.action === "watch") {
            const dur = Math.min(
              18,
              Math.max(1.2, Number(args.duration_s) || 5),
            );
            const frames = Math.min(
              9,
              Math.max(2, Math.round(Number(args.frames) || 6)),
            );
            const listen = args.listen !== false;
            const roi =
              args.w > 1 && args.h > 1
                ? { x: args.x || 0, y: args.y || 0, w: args.w, h: args.h }
                : null;
            emit("progress", {
              text: listen
                ? `Watching & listening (${Math.round(dur)}s)…`
                : `Watching screen (${Math.round(dur)}s)…`,
              step: applied,
            });
            let watched = null;
            let watchInterrupted = false;
            try {
              const watching = call("watch", {
                duration_s: dur,
                frames,
                listen,
                ...(roi ? { roi } : {}),
                max_dim: args.max_dim || 1440,
              });
              watched = await steering.unless(watching, () =>
                watching.drop?.(),
              );
              check();
              if (watched === null && (steering.pending || steering.held)) {
                watchInterrupted = true;
              }
            } catch (wErr) {
              if (signal.aborted || wErr?.message === "Cancelled") {
                throw Error("Cancelled");
              }
              watched = null;
            }
            if (watchInterrupted || watched?.interrupted === true) {
              out = INTERRUPTED;
            } else if (
              watched &&
              typeof watched === "object" &&
              typeof watched.image === "string" &&
              watched.image.startsWith("data:image/jpeg;base64,")
            ) {
              localCaptured = watched.image;
              lastImageUrl = watched.image;
              const { image: _img, ...summary } = watched;
              out = JSON.stringify({ watched: true, ...summary });
            } else {
              // Fallback for headless harnesses without native ScreenCaptureKit MediaWatcher
              const sampleCount = Math.min(3, frames);
              const stepMs = Math.round(
                (Math.min(dur, 3.6) * 1000) / Math.max(1, sampleCount - 1),
              );
              let lastSnap = null;
              for (let fi = 0; fi < sampleCount; fi++) {
                check();
                if (steering.pending) break;
                if (fi > 0) await steering.nap(stepMs, signal);
                const payload = roi
                  ? { roi, max_dim: args.max_dim || 960 }
                  : { max_dim: args.max_dim || 1152 };
                const snap = await look(payload).catch(() => null);
                if (
                  typeof snap === "string" &&
                  snap.startsWith("data:image/jpeg;base64,")
                ) {
                  lastSnap = snap;
                }
              }
              if (lastSnap) {
                localCaptured = lastSnap;
                lastImageUrl = lastSnap;
                out = JSON.stringify({
                  watched: true,
                  fallback: "frame_sampling",
                  frames_captured: sampleCount,
                  audio_status: "host_watch_unavailable",
                });
              } else {
                out =
                  "Live screen watch unavailable (no display target or screen locked). Use browser(action:'media', op:'inspect') to read HTML5 video state & timed transcript.";
              }
            }
          } else {
            emit("progress", { text: "Looking at screen…", step: applied });
            const isRoi = args.action === "roi" && args.w > 0 && args.h > 0;
            const roiObj = isRoi
              ? {
                  x: Math.max(0, Math.min(998, Number(args.x) || 0)),
                  y: Math.max(0, Math.min(998, Number(args.y) || 0)),
                  w: Math.max(2, Math.min(1000, Number(args.w))),
                  h: Math.max(2, Math.min(1000, Number(args.h))),
                }
              : null;
            if (roiObj) {
              roiObj.w = Math.min(1000 - roiObj.x, roiObj.w);
              roiObj.h = Math.min(1000 - roiObj.y, roiObj.h);
            }
            const payload = roiObj
              ? { roi: roiObj, max_dim: args.max_dim || 1152 }
              : { max_dim: args.max_dim || 1440 };
            const img = await look(payload);
            if (
              typeof img === "string" &&
              img.startsWith("data:image/jpeg;base64,")
            ) {
              localCaptured = img;
              lastImageUrl = img;
              if (roiObj) {
                localRoi = roiObj;
                // Skip redundant OCR when batching 3+ parallel visual-search ROI tiles (e.g. crowd/maze scans)
                const roiBatchCount = (msg.tool_calls || []).filter((c) => {
                  try {
                    return c.function?.name === "vision" && JSON.parse(c.function?.arguments || "{}").action === "roi";
                  } catch { return false; }
                }).length;
                const roiLabels =
                  job.model !== "fixture" && roiBatchCount <= 2
                    ? await host("ocr", { roi: roiObj, fast: false }).catch(
                        () => null,
                      )
                    : null;
                const ranked = rankOcrLabels(roiLabels, goals.join(" "), 45);
                if (target?.bounds) {
                  givenPoints.record(
                    ranked.length ? ranked : roiObj,
                    target.bounds,
                  );
                }
                if (ranked.length) {
                  localOcr = `ROI text (exact GLOBAL 0..1000 coordinates — click these directly): ${redactSecrets(JSON.stringify(ranked))}\n`;
                }
                out = `Captured zoomed ROI covering GLOBAL desktop x=${Math.round(roiObj.x)}..${Math.round(roiObj.x + roiObj.w)}, y=${Math.round(roiObj.y)}..${Math.round(roiObj.y + roiObj.h)}. Pass GLOBAL coordinates (from the yellow grid ticks or ROI text) to desktop(click), NEVER crop-local 0..1000.${ranked.length ? ` Found ${ranked.length} text labels.` : ""}`;
              } else {
                out = "Captured fresh screenshot.";
              }
            } else {
              out =
                "Screen capture unavailable (no display target or screen locked). Use browser(read_page/eval_js/click/type) for Chrome or shell for local tasks — do NOT press screenshot hotkeys.";
            }
          }
        } else if (name === "memory") {
          if (args.action === "set" && args.key) {
            memory[String(args.key).slice(0, 64)] = String(
              args.value ?? "",
            ).slice(0, 1000);
            emit("memory", { memory });
            out = "Saved to memory.";
          } else if (args.action === "delete" && args.key) {
            delete memory[String(args.key)];
            emit("memory", { memory });
            out = "Deleted from memory.";
          } else {
            out = JSON.stringify(memory);
          }
        } else if (name === "live") {
          checkLock();
          let actsIn = Array.isArray(args.act) ? args.act : null;
          const instantAct =
            !watched &&
            actsIn &&
            actsIn.length > 0 &&
            actsIn.every((a) =>
              ["color", "appears", "converges", "navigate", "changes"].includes(a?.when),
            );
          const translateDisplayAreas =
            lastFrameSpace === "display" &&
            actsIn &&
            actsIn.length > 0 &&
            (instantAct || actsIn.every((a) => a?.when === "converges" || a?.when === "navigate"));
          if (
            translateDisplayAreas &&
            windowLock?.anchor?.frame?.width > 0 &&
            windowLock?.anchor?.frame?.height > 0 &&
            target?.bounds?.width > 0 &&
            target?.bounds?.height > 0
          ) {
            const af = windowLock.anchor.frame;
            const tb = target.bounds;
            const toWinX = (v) =>
              Math.max(
                0,
                Math.min(
                  1000,
                  Math.round(
                    ((tb.x + (Number(v) / 1000) * tb.width - af.x) / af.width) *
                      1000,
                  ),
                ),
              );
            const toWinY = (v) =>
              Math.max(
                0,
                Math.min(
                  1000,
                  Math.round(
                    ((tb.y + (Number(v) / 1000) * tb.height - af.y) /
                      af.height) *
                      1000,
                  ),
                ),
              );
            actsIn = actsIn.map((a) => {
              const b = a?.area;
              if (!b || !Number.isFinite(Number(b.x))) return a;
              const x1 = toWinX(b.x);
              const y1 = toWinY(b.y);
              const x2 = toWinX(Number(b.x) + Number(b.w));
              const y2 = toWinY(Number(b.y) + Number(b.h));
              return {
                ...a,
                area: {
                  x: x1,
                  y: y1,
                  w: Math.max(10, x2 - x1),
                  h: Math.max(10, y2 - y1),
                },
              };
            });
          }
          let made = "";
          if (actsIn && actsIn.length) {
            made = liveRule(actsIn);
          } else if (typeof args.rule === "string" && args.rule.trim()) {
            made = args.rule
              .trim()
              .replace(/(^|[;\n}])\s*tick\s*\(/g, "$1function tick(");
            try {
              new Function(made);
            } catch (synErr) {
              throw Error(
                `Invalid JS in live rule (${synErr.message}). Prefer act instead, or write valid 'function tick(t) { ... }'.`,
              );
            }
          }
          if (measured && !made)
            throw Error(
              "Not run: this only watches, and the movement is already measured in moving_objects. Send act (or rule) now, using those numbers.",
            );
          const runNow = Boolean(made && (watched || instantAct));
          args.rule = made;
          emit("progress", { text: "Playing live…", step: applied + 1 });
          const playing = call("live", {
            rule: runNow ? String(args.rule || "") : "",
            seconds: runNow
              ? Number(args.seconds) || 30
              : watched
                ? Math.max(1.5, Math.min(4.5, Number(args.seconds) || 2))
                : Math.max(1.5, Math.min(4.5, Number(args.seconds) || 4.5)),
            ...(pagePoint || {}),
            ...(windowLock?.anchor?.pid
              ? { anchor_pid: windowLock.anchor.pid }
              : {}),
            ...(windowLock?.anchor?.frame
              ? { anchor_frame: windowLock.anchor.frame }
              : {}),
          });
          const r = await steering.unless(playing, () => playing.drop?.());
          check();
          checkLock();
          applied += Number(r?.clicks || 0) + Number(r?.keys || 0);
          const { pictures = [], ...told } = r || {};
          if (!runNow && args.rule)
            told.warning =
              "That was not run yet. Live uses the yellow-grid WINDOW coordinates shown in these pictures (and regions/moving_objects below), not full-display coordinates. Re-send act using these window coordinates directly.";
          if (pictures.length) watched = planRule = true;
          if (told.moving_objects?.length) measured = true;
          else if (!args.rule) measured = false;
          if (pictures.length) {
            localCaptured = pictures;
            lastFrameSpace = "window";
            lastLiveFrame = windowLock?.anchor?.frame
              ? { ...windowLock.anchor.frame }
              : null;
          } else {
            needsFreshFrame = true;
          }
          const rate = (told.keys + told.clicks) / Math.max(1, told.ms / 1000);
          const isColorBoard = actsIn?.some((a) => a?.when === "color" && ((a?.area?.w || 0) > 150 || (a?.area?.h || 0) > 150));
          if (rate > 9 && !isColorBoard)
            told.warning = `${Math.round(rate)} presses a second is mashing. Act once per object.`;
          out = r ? JSON.stringify(told) : INTERRUPTED;
        } else if (name === "reflex") {
          out = await executeReflex(args);
        } else if (name === "web_search") {
          const isWeather =
            args.type === "weather" ||
            /\b(?:weather|forecast|temperature)\b/i.test(
              String(args.query || ""),
            );
          emit("progress", {
            text:
              Array.isArray(args.urls) && args.urls.length
                ? `Reading ${args.urls.length} sources…`
                : args.url
                  ? "Reading webpage…"
                  : isWeather
                    ? "Checking live weather…"
                    : args.type === "youtube"
                      ? "Searching YouTube…"
                      : "Searching the web…",
            step: applied + 1,
          });
          const res = await lookUp(args, signal);
          out = JSON.stringify(res);
        } else if (name === "paste_diagram") {
          emit("progress", {
            text: "Generating & pasting diagram…",
            step: applied + 1,
          });
          let activeUrl = lastVisitedUrl || "";
          if (!activeUrl) {
            try {
              const tabs = await chrome.listTabs();
              const cur = Array.isArray(tabs)
                ? tabs.find((t) => t.active)
                : null;
              if (cur?.url) activeUrl = String(cur.url);
            } catch {}
          }
          const reqFmt = String(args.format || "auto").toLowerCase();
          const urlLow = activeUrl.toLowerCase();
          const isExcalidraw =
            reqFmt === "excalidraw" ||
            (reqFmt === "auto" && urlLow.includes("excalidraw"));
          const isDrawio =
            reqFmt === "drawio" ||
            (reqFmt === "auto" &&
              (urlLow.includes("diagrams.net") || urlLow.includes("draw.io")));
          const hasChart = args.chart && typeof args.chart === "object";
          if (!hasChart && isExcalidraw) {
            const lay = layoutDiagram(args);
            const payload = diagramToExcalidraw(lay);
            await host("paste", { text: payload });
            applied++;
            needsFreshFrame = false;
            let verifiedCount = null;
            if (job.model !== "fixture") {
              for (let vi = 0; vi < 5; vi++) {
                await pause(110, undefined, { signal }).catch(() => {});
                try {
                  const raw = await chrome.evalJs(
                    `const s = localStorage.getItem('excalidraw'); return s ? JSON.parse(s).filter(e => !e.isDeleted).length : 0;`,
                    1500,
                  );
                  const n = Number(raw);
                  if (Number.isFinite(n) && n > 0) {
                    verifiedCount = n;
                    break;
                  }
                } catch {}
              }
            }
            out = JSON.stringify({
              ok: true,
              format: "excalidraw",
              nodes: lay.nodes.length,
              edges: lay.edges.length,
              ...(verifiedCount != null
                ? { verified_elements: verifiedCount }
                : {}),
              note:
                verifiedCount != null
                  ? `Verified ${verifiedCount} editable elements live on the Excalidraw canvas — do NOT probe DOM with eval_js; finish and report your result.`
                  : "Pasted editable Excalidraw JSON via Cmd+V — do NOT loop eval_js on the canvas; take 1 screenshot if needed or finish.",
            });
          } else if (!hasChart && isDrawio) {
            const lay = layoutDiagram(args);
            const xml = diagramToDrawio(lay);
            await host("paste", { text: xml });
            applied++;
            needsFreshFrame = true;
            out = JSON.stringify({
              ok: true,
              format: "drawio",
              nodes: lay.nodes.length,
              edges: lay.edges.length,
            });
          } else {
            const { svg, width, height } = hasChart
              ? chartToSvg(args.chart, args.title || "")
              : diagramToSvg(layoutDiagram(args));
            const pngBase64 = await renderSvgToPngBase64(svg, signal);
            await host("paste_image", { png_base64: pngBase64 });
            applied++;
            needsFreshFrame = true;
            out = JSON.stringify({
              ok: true,
              format: "png",
              width,
              height,
              kind: hasChart ? `chart:${args.chart.type || "bar"}` : "diagram",
            });
          }
        } else if (name === "caption") {
          const t = String(args.text || "")
            .trim()
            .slice(0, 260);
          if (t) emit("caption", { text: t, final: false });
          out = "Caption shown.";
        } else {
          throw Error("Unknown tool: " + name);
        }
        lockRefusals = 0;
      } catch (err) {
        if (signal.aborted || err?.message === "Cancelled")
          throw Error("Cancelled");
        // The chosen window is gone: stop the run instead of telling the
        // model and letting it try again elsewhere.
        if (err?.lockLost) throw err;
        if (err?.labelMismatch) localLabelMismatch = true;
        localErr = true;
        out = "ERROR: " + (err?.message || String(err));
      }
      return {
        tc,
        out: out || "OK",
        captured: localCaptured,
        roi: localRoi,
        ocr: localOcr,
        err: localErr,
        done: localErr ? "" : closing,
      };
    };

    const isParallelSafeCall = (tc) => {
      const n = tc.function?.name;
      if (
        n === "reason" ||
        n === "shell" ||
        n === "memory" ||
        n === "caption" ||
        n === "vision" ||
        n === "web_search"
      ) {
        return true;
      }
      if (n === "browser") {
        try {
          const steps = browserSteps(
            JSON.parse(tc.function?.arguments || "{}"),
          );
          return (
            steps.length > 0 &&
            steps.every(
              (st) =>
                READ_ONLY_STEPS.has(st.action) ||
                (st.action === "media" && (!st.op || st.op === "inspect")),
            )
          );
        } catch {
          return false;
        }
      }
      return false;
    };

    const toolOutcomes = [];
    if (msg.tool_calls.length === 1) {
      toolOutcomes.push(await executeOneToolCall(msg.tool_calls[0]));
    } else {
      let wave = [];
      const flushWave = async () => {
        if (!wave.length) return;
        const res =
          wave.length === 1
            ? [await executeOneToolCall(wave[0])]
            : await Promise.all(wave.map((tc) => executeOneToolCall(tc)));
        toolOutcomes.push(...res);
        wave = [];
      };
      let halted = false;
      for (const tc of msg.tool_calls) {
        if (halted) {
          toolOutcomes.push({
            tc,
            out: INTERRUPTED,
            captured: null,
            err: false,
            done: "",
          });
          continue;
        }
        if (isParallelSafeCall(tc)) {
          wave.push(tc);
        } else {
          await flushWave();
          if (await interrupted()) {
            halted = true;
            toolOutcomes.push({
              tc,
              out: INTERRUPTED,
              captured: null,
              err: false,
              done: "",
            });
            continue;
          }
          toolOutcomes.push(await executeOneToolCall(tc));
        }
      }
      await flushWave();
    }

    // The model can close the task together with its last action. That saves a
    // whole turn, and only counts when every step in this turn worked and
    // nothing in it still has to be read.
    const closingCall = toolOutcomes.at(-1);
    if (
      closingCall?.done &&
      toolOutcomes.every(
        (r) =>
          !r.err &&
          (r === closingCall || !LOOKUPS.has(r.tc.function?.name) || r.done),
      ) &&
      !isMacSystemPopup(native.front?.()) &&
      !(await interrupted())
    ) {
      return finish(closingCall.done, turn);
    }

    if (toolOutcomes.length) lastProgressText = "";
    for (const r of toolOutcomes) {
      let toolContent = r.out;
      const toolName = r.tc.function?.name;
      if (NON_POLLING_TOOLS.has(toolName)) {
        const sig = `${toolName}:${String(r.tc.function?.arguments || "").trim()}`;
        if (recentToolSigs.includes(sig)) {
          toolContent +=
            "\n[Loop guard] You already ran this exact tool call recently. Switch strategy (e.g. open a URL in Chrome, simplify/fix the algorithm, or synthesize your verified answer) instead of repeating it.";
          hadError = true;
        }
        recentToolSigs.push(sig);
        if (recentToolSigs.length > 10) recentToolSigs.shift();
      } else if (toolName === "desktop" || toolName === "browser") {
        try {
          const rawArgs = JSON.parse(r.tc.function?.arguments || "{}");
          const only =
            toolName === "browser" ? browserSteps(rawArgs) : [rawArgs];
          const parsedArgs = only.length === 1 ? only[0] : rawArgs;
          if (toolName === "desktop") {
            const stepsList = Array.isArray(parsedArgs.steps)
              ? parsedArgs.steps
              : parsedArgs.action
                ? [parsedArgs]
                : [];
            const clickStep = stepsList.find(
              (st) =>
                (st.action === "click" || st.action === "double_click") &&
                Number.isFinite(Number(st.x)) &&
                Number.isFinite(Number(st.y)),
            );
            if (clickStep) {
              const pt = { x: Number(clickStep.x), y: Number(clickStep.y) };
              const nearHits = recentClickPoints.filter(
                (p) => Math.hypot(p.x - pt.x, p.y - pt.y) <= 26,
              ).length;
              if (nearHits >= 1) {
                const rx = Math.max(0, Math.min(560, Math.round(pt.x - 220)));
                const ry = Math.max(0, Math.min(560, Math.round(pt.y - 220)));
                const rawLabels =
                  job.model !== "fixture"
                    ? await host("ocr", {
                        fast: false,
                        roi: { x: rx, y: ry, w: 440, h: 440 },
                      })
                        .then((r) =>
                          Array.isArray(r) && r.length ? r : host("ocr", {}),
                        )
                        .catch(() => null)
                    : null;
                const labels = Array.isArray(rawLabels)
                  ? [...rawLabels].sort(
                      (a, b) =>
                        Math.hypot((a.x ?? 0) - pt.x, (a.y ?? 0) - pt.y) -
                        Math.hypot((b.x ?? 0) - pt.x, (b.y ?? 0) - pt.y),
                    )
                  : null;
                const ocrHint =
                  Array.isArray(labels) && labels.length
                    ? `\nNearby on-screen text (0..1000 desktop coords, closest first): ${JSON.stringify(labels.slice(0, 30))}`
                    : "";
                if (nearHits >= 2) {
                  toolContent +=
                    "\n[Loop guard] You already clicked near this same spot multiple times without effect. Your previous coordinates missed the real button! Use the exact nearby OCR coordinates below, call vision(roi) zoomed on this area to read the yellow grid, or use browser(action:'click', text:...) / keyboard Return instead." +
                    ocrHint;
                  hadError = true;
                } else if (ocrHint) {
                  toolContent += ocrHint;
                }
              }
              recentClickPoints.push(pt);
              if (recentClickPoints.length > 6) recentClickPoints.shift();
            }
          } else if (toolName === "browser" && parsedArgs.action === "click") {
            consecutiveEvalJs = 0;
            const bSig = `browser_click:${JSON.stringify([parsedArgs.selector || "", parsedArgs.text || ""])}`;
            const repeatCount = recentToolSigs.filter((s) => s === bSig).length;
            if (repeatCount >= 2) {
              toolContent +=
                "\n[Loop guard] You already ran this exact browser click multiple times. Call browser(action:'read_page') to inspect the exact link/URL or try a different selector/action instead of repeating it.";
              hadError = true;
            }
            recentToolSigs.push(bSig);
            if (recentToolSigs.length > 10) recentToolSigs.shift();
          } else if (
            toolName === "browser" &&
            parsedArgs.action === "eval_js"
          ) {
            consecutiveEvalJs++;
            if (consecutiveEvalJs >= 4) {
              toolContent +=
                "\n[Loop guard] You ran 4+ consecutive eval_js probes without taking a visible action. Canvas apps (Google Docs, Excalidraw, Figma, Overleaf PDF) do NOT expose body text or shapes in DOM innerText. Stop calling eval_js — either act directly, take one screenshot, or conclude now.";
              hadError = true;
            }
          } else {
            consecutiveEvalJs = 0;
          }
        } catch {}
      } else {
        consecutiveEvalJs = 0;
      }
      if (r.err) hadError = true;
      if (toolName && toolName !== "memory" && toolName !== "caption") {
        let parsedForLoop = null;
        try {
          parsedForLoop = JSON.parse(r.tc.function?.arguments || "{}");
        } catch {}
        const lb = loopBreaker.record({
          state: turnPreState,
          tool: toolName,
          args: parsedForLoop,
          steps:
            toolName === "browser" && parsedForLoop
              ? browserSteps(parsedForLoop)
              : Array.isArray(parsedForLoop?.steps)
                ? parsedForLoop.steps
                : undefined,
          failed: Boolean(r.err),
        });
        if (lb.cycleLen > 0 && lb.warning) {
          toolContent += "\n" + lb.warning;
          if (lb.escalate) hadError = true;
        }
      }
      if (r.captured) {
        const imgs = [r.captured].flat();
        for (const url of imgs) {
          capturedInTurn.push({ url, roi: r.roi || null, ocr: r.ocr || "" });
        }
      }
      messages.push({
        role: "tool",
        tool_call_id: r.tc.id,
        content: redactSecrets(toolContent),
      });
    }

    // Inject completed Background Macro-Reasoner plan into tool output (0ms stall if already done, <=25ms grace)
    if (macroPromise && !macroInjected) {
      let plan = "";
      try {
        plan = await Promise.race([
          macroPromise,
          pause(25, "", { signal }).catch(() => ""),
        ]);
      } catch {
        plan = "";
      }
      if (plan) {
        macroInjected = true;
        dualBrainUsed = true;
        const last = messages[messages.length - 1];
        if (last?.role === "tool" && typeof last.content === "string") {
          last.content += `\n\n[Background macro strategy]\n${plan}`;
        }
      }
    }

    if (maxTurns >= 4 && turn === maxTurns - 2) {
      const last = messages[messages.length - 1];
      if (last?.role === "tool" && typeof last.content === "string") {
        last.content +=
          "\n\n[Turn budget] You have 1 turn remaining before the step limit. On your next turn, output your clearest complete verified answer (or concise progress summary) without calling more tools.";
      }
    }

    errorStreak = hadError ? errorStreak + 1 : 0;

    // Detect if a macOS system popup / permission dialog just appeared on top of the screen!
    let systemPopupNote = "";
    const frontAfter = native.front?.();
    if (isMacSystemPopup(frontAfter)) {
      let popControls = [];
      try {
        const snap = native.controls?.();
        if (Array.isArray(snap)) popControls = snap.slice(0, 20);
      } catch {}
      systemPopupNote = redactSecrets(
        `[macOS system popup/dialog detected on screen: ${frontAfter.name || frontAfter.bundle}]` +
          (popControls.length
            ? ` Controls: ${JSON.stringify(popControls)}.`
            : "") +
          " Inspect the screenshot & controls; handle benign app dialogs directly, or pause and ask the user to approve if this is a macOS security/TCC/Keychain/permission prompt.\n",
      );
      if (!capturedInTurn.length) needsFreshFrame = true;
    }

    const show = (images, note = "") => {
      const entries = images.map((item) =>
        typeof item === "string" ? { url: item, roi: null, ocr: "" } : item,
      );
      lastImageUrl = entries.at(-1)?.url || lastImageUrl;
      const content = [];
      if (note) content.push({ type: "text", text: note });
      const defaultLabel =
        lastFrameSpace === "window" ? WINDOW_NOTE : SCREEN_NOTE;
      // Group consecutive plain images under one label, while every ROI image gets its own exact bounds label
      let plainGroup = [];
      const flushPlain = () => {
        if (!plainGroup.length) return;
        content.push({ type: "text", text: defaultLabel });
        for (const u of plainGroup)
          content.push({ type: "image_url", image_url: { url: u } });
        plainGroup = [];
      };
      for (const e of entries) {
        if (e.roi) {
          flushPlain();
          content.push({
            type: "text",
            text: (e.ocr || "") + formatRoiNote(e.roi),
          });
          content.push({ type: "image_url", image_url: { url: e.url } });
        } else {
          if (e.ocr) {
            flushPlain();
            content.push({ type: "text", text: e.ocr + defaultLabel });
            content.push({ type: "image_url", image_url: { url: e.url } });
          } else {
            plainGroup.push(e.url);
          }
        }
      }
      flushPlain();
      messages.push({ role: "user", content });
    };
    if (capturedInTurn.length) {
      show(capturedInTurn, systemPopupNote);
    } else if (needsFreshFrame && target) {
      // ZeroDive-inspired Post-Action AX-Diff Verification: when operating a native Mac app
      // with rich Accessibility controls (and no visual/error/popup trigger), verify the state
      // transition via AX diff (~25ms, 0 vision tokens!) and skip the post-action screenshot.
      const frontNowPost = native.front?.() || frontApp;
      const inBrowserNow =
        !frontNowPost || isBrowserApp(frontNowPost, job.browsers);
      let handledByAx = false;
      if (
        !inBrowserNow &&
        !needsEyes(job.text) &&
        !hadError &&
        !systemPopupNote &&
        !lastDesktopVisualOnly &&
        preDesktopControls.length >= 4
      ) {
        const postControls = Array.isArray(postDesktopControls)
          ? postDesktopControls
          : await readRichControls(72);
        if (target?.bounds && postControls.length) {
          givenPoints.record(postControls, target.bounds);
        }
        const postActionable = postControls.filter(
          (c) => String(c?.role || "").toLowerCase() !== "text",
        ).length;
        if (
          postActionable >= 4 &&
          controlsSignature(postControls) !== controlsSignature(preDesktopControls)
        ) {
          const delta = diffControls(preDesktopControls, postControls);
          messages.push({
            role: "user",
            content: redactSecrets(
              `[AX verified change: ${delta}]\nControls in ${frontNowPost?.name || activeAppName} (screenshot skipped — click directly by name via desktop(click, text:"...") or 0..1000 coords; call vision(capture) if you need pixels):\n${JSON.stringify(postControls.slice(0, 60))}`,
            ),
          });
          handledByAx = true;
        }
      }
      if (!handledByAx) {
        const fresh = await look({
          max_dim: systemPopupNote ? 1440 : 1280,
        }).catch((err) => {
          if (signal.aborted) throw err;
          return null;
        });
        if (typeof fresh === "string" && fresh.startsWith(JPEG_URL)) {
          let ocrPrefix = "";
          if (
            job.model !== "fixture" &&
            (!pageReadable || pageIsPicture || pageScriptsOff || !inBrowser)
          ) {
            const labels = await host("ocr", { fast: isReflexPrompt }).catch(
              () => null,
            );
            const ranked = rankOcrLabels(labels, goals.join(" "), 50);
            if (target?.bounds && ranked.length) {
              givenPoints.record(ranked, target.bounds);
            }
            if (ranked.length) {
              ocrPrefix = `Visible on-screen text (exact GLOBAL 0..1000 coordinates — trust these over eyeballing): ${redactSecrets(JSON.stringify(ranked))}\n`;
            }
          }
          show([fresh], systemPopupNote + ocrPrefix);
        } else if (systemPopupNote)
          messages.push({ role: "user", content: systemPopupNote.trim() });
      }
    } else if (systemPopupNote) {
      messages.push({ role: "user", content: systemPopupNote.trim() });
    }
  }
  let doneMsg = `Paused after ${maxTurns} autonomous steps. Ask me to continue if needed.`;
  if (!signal?.aborted) {
    try {
      emit("progress", { text: "Summarizing progress…", step: applied });
      const synth = await host("inference", {
        body: {
          model: job.model,
          messages: [
            ...messages,
            {
              role: "user",
              content:
                "You reached the autonomous step limit. Without calling any more tools, provide a concise, honest summary of everything you completed and verified (with exact values and file paths), plus any step still remaining so the user can ask you to continue.",
            },
          ],
          max_tokens: 1536,
          reasoning_effort: "none",
          stream: false,
        },
      });
      const synthText = synth?.json?.choices?.[0]?.message?.content;
      if (typeof synthText === "string" && synthText.trim()) {
        doneMsg = synthText.trim();
      }
    } catch {}
  }
  emit("caption", { text: doneMsg, final: true });
  return {
    text: doneMsg,
    local: false,
    paused: true,
    applied,
    memory,
    metrics: {
      turns: maxTurns,
      ms: Date.now() - tRunStart,
      prompt_tokens: totalPromptTokens,
      cached_tokens: totalCachedTokens,
      dual_brain: dualBrainUsed,
    },
  };
}

module.exports = {
  runAutonomous,
  liveRule,
  createSteering,
  pickThinking,
  buildSystemPrompt,
  needsInitialScreen,
  makeChromeBridge,
  computeBrowserScreenPoint,
  makeShellBridge,
  agentTools,
  PREVIEW_JS,
  wrapJs,
  DESTRUCTIVE_SHELL,
  normalizeBrowserName,
  inferBrowserFromPrompt,
  resolveFileDropPaths,
  sensitivityReasonForPath,
  resolveMacAppName,
  isMacSystemPopup,
  parseCaptionPayload,
  formatTranscriptCues,
  formatTimecode,
  runWebSearch,
  parseDdgLiteHtml,
  readLocalPdf,
  loadAppNotes,
  checkAnswerSanity,
  isNoCommitGoal,
  violatesNoCommitGuard,
  normalizeControlText,
  matchControlByName,
  controlsSignature,
  diffControls,
  findControlLive,
  createStreamingStepExecutor,
};
