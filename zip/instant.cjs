// Zip Everyday Instant (Tier A: zero-LLM, ~5-40ms) & Hybrid Fast-Fill (Tier B:
// deterministic automation + 1 fast text-only LLM call, reasoning_effort:"none",
// zero screenshots, zero tool schemas, ~350-550ms).
//
// Security & safety invariants:
// - NEVER evaluates code via eval()/new Function(); arithmetic uses a strict
//   recursive-descent parser with bounded depth and finite checks.
// - NEVER uses shell string interpolation; external commands use argv arrays.
// - Destructive verbs (close, quit, exit, delete, remove, trash, send, submit,
//   post, publish, pay, buy, purchase, clear, erase, format, kill, shutdown,
//   restart, reboot, lock screen) NEVER auto-fire in Tier A.
// - Hybrid email/reply drafts NEVER auto-send (only pre-fill compose/paste).
// - File/folder creation strictly prevents path traversal and stays single-level
//   inside allowed user directories (Desktop, Downloads, Documents).
// - Multi-clause complex workflows ("... and then ...") stay on the autonomous agent.
// - Never reads or leaks API keys.

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { setTimeout: pause } = require("node:timers/promises");
const { resolveMacAppName } = require("./agent.cjs");

const defaultExecFileAsync = promisify(execFile);

const commandText = (text) =>
  String(text || "")
    .trimStart()
    .replace(/^(?:hey[, ]+)?zip[, ]+/i, "");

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

const FORBIDDEN_OPEN_APPS = new Set([
  "zip",
  "keychain access",
  "1password",
  "bitwarden",
  "passwords",
]);

const INSTANT_REPEAT_WINDOW_MS = 15000;

const INSTANT_NUM = {
  a: 1,
  an: 1,
  one: 1,
  1: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  fifteen: 15,
  twenty: 20,
  thirty: 30,
  "forty five": 45,
  "forty-five": 45,
  sixty: 60,
};

const TAB_ORDINALS = {
  first: 1,
  "1st": 1,
  second: 2,
  "2nd": 2,
  third: 3,
  "3rd": 3,
  fourth: 4,
  "4th": 4,
  fifth: 5,
  "5th": 5,
  sixth: 6,
  "6th": 6,
  seventh: 7,
  "7th": 7,
  eighth: 8,
  "8th": 8,
  ninth: 9,
  "9th": 9,
  last: 9,
};

// Destructive or high-risk verbs MUST NEVER trigger Tier A instant commands.
const INSTANT_FORBIDDEN =
  /\b(?:close|quit|exit|delete|remove|trash|send|submit|post|publish|pay|buy|purchase|clear|erase|format|kill|shutdown|shut\s+down|restart|reboot|lock(?:\s+(?:the|my))?\s+screen)\b/i;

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

// 50+ everyday site shorthands for instant zero-LLM navigation.
const INSTANT_SITE_SHORTHANDS = Object.freeze({
  gmail: "https://mail.google.com",
  "google mail": "https://mail.google.com",
  calendar: "https://calendar.google.com",
  "google calendar": "https://calendar.google.com",
  gcal: "https://calendar.google.com",
  drive: "https://drive.google.com",
  "google drive": "https://drive.google.com",
  docs: "https://docs.google.com",
  "google docs": "https://docs.google.com",
  "new doc": "https://docs.new",
  "new google doc": "https://docs.new",
  sheets: "https://sheets.google.com",
  "google sheets": "https://sheets.google.com",
  "new sheet": "https://sheets.new",
  slides: "https://slides.google.com",
  "google slides": "https://slides.google.com",
  "new slide": "https://slides.new",
  meet: "https://meet.google.com",
  "google meet": "https://meet.google.com",
  youtube: "https://www.youtube.com",
  yt: "https://www.youtube.com",
  github: "https://github.com",
  gitlab: "https://gitlab.com",
  notion: "https://www.notion.so",
  linear: "https://linear.app",
  figma: "https://www.figma.com",
  slack: "https://app.slack.com",
  discord: "https://discord.com/app",
  spotify: "https://open.spotify.com",
  netflix: "https://www.netflix.com",
  reddit: "https://www.reddit.com",
  wikipedia: "https://www.wikipedia.org",
  wiki: "https://www.wikipedia.org",
  maps: "https://maps.google.com",
  "google maps": "https://maps.google.com",
  translate: "https://translate.google.com",
  "google translate": "https://translate.google.com",
  linkedin: "https://www.linkedin.com",
  chatgpt: "https://chatgpt.com",
  claude: "https://claude.ai",
  gemini: "https://gemini.google.com",
  perplexity: "https://www.perplexity.ai",
  twitter: "https://x.com",
  x: "https://x.com",
  "hacker news": "https://news.ycombinator.com",
  hn: "https://news.ycombinator.com",
  amazon: "https://www.amazon.com",
  google: "https://www.google.com",
  stackoverflow: "https://stackoverflow.com",
  "stack overflow": "https://stackoverflow.com",
  vercel: "https://vercel.com",
  stripe: "https://dashboard.stripe.com",
  dropbox: "https://www.dropbox.com",
  airtable: "https://airtable.com",
  trello: "https://trello.com",
  jira: "https://www.atlassian.com/software/jira",
  canva: "https://www.canva.com",
  twitch: "https://www.twitch.tv",
  nytimes: "https://www.nytimes.com",
  "new york times": "https://www.nytimes.com",
  espn: "https://www.espn.com",
  ebay: "https://www.ebay.com",
  excalidraw: "https://excalidraw.com",
  desmos: "https://www.desmos.com/calculator",
  wolfram: "https://www.wolframalpha.com",
  "wolfram alpha": "https://www.wolframalpha.com",
  overleaf: "https://www.overleaf.com",
  arxiv: "https://arxiv.org",
});

const TRANSLATE_LANG_CODES = Object.freeze({
  english: "en",
  spanish: "es",
  french: "fr",
  german: "de",
  italian: "it",
  portuguese: "pt",
  japanese: "ja",
  chinese: "zh-CN",
  mandarin: "zh-CN",
  korean: "ko",
  russian: "ru",
  arabic: "ar",
  hindi: "hi",
  dutch: "nl",
  swedish: "sv",
  polish: "pl",
  turkish: "tr",
  vietnamese: "vi",
  thai: "th",
  greek: "el",
  hebrew: "he",
  ukrainian: "uk",
  indonesian: "id",
});

const ALLOWED_USER_DIRS = Object.freeze({
  desktop: "Desktop",
  downloads: "Downloads",
  documents: "Documents",
});

const SAFE_TEXT_EXTENSIONS = new Set([
  ".md",
  ".txt",
  ".json",
  ".csv",
  ".html",
  ".xml",
  ".yaml",
  ".yml",
  ".tsv",
  ".log",
]);

// Defense-in-depth API key / secret detector (never send secrets to inference).
const SECRET_PATTERN =
  /\b(?:fw_[A-Za-z0-9_-]{16,}|AIza[0-9A-Za-z_-]{30,}|sk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{20,}|ghp_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|xox[baprs]-[A-Za-z0-9-]{16,})\b|-----BEGIN (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----/;

function containsApiKeyOrSecret(text) {
  return typeof text === "string" && SECRET_PATTERN.test(text);
}

// Cached installed macOS .app lookup (ZeroDive-style zero-LLM app launch without touching disk every keystroke)
let _installedAppCache = null;
function findInstalledMacApp(rawName) {
  const clean = String(rawName || "")
    .trim()
    .replace(/\.app$/i, "");
  if (!clean || clean.length > 64 || /[/\\:\0]/.test(clean)) return null;
  if (FORBIDDEN_OPEN_APPS.has(clean.toLowerCase())) return null;
  const resolved = resolveMacAppName(clean);
  if (!resolved) return null;
  if (FORBIDDEN_OPEN_APPS.has(resolved.toLowerCase())) return null;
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
        if (FORBIDDEN_OPEN_APPS.has(base.toLowerCase())) continue;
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

function resolveAppTarget(rawTarget, opts) {
  const clean = String(rawTarget || "").trim();
  if (!clean || INSTANT_VAGUE_TARGETS.has(clean.toLowerCase())) return null;
  if (FORBIDDEN_OPEN_APPS.has(clean.toLowerCase())) return null;
  const found =
    typeof opts?.resolveApp === "function"
      ? opts.resolveApp(clean)
      : findInstalledMacApp(clean);
  if (!found || typeof found !== "string") return null;
  if (FORBIDDEN_OPEN_APPS.has(found.toLowerCase())) return null;
  return found;
}

function parseInstantUrl(raw) {
  const s = String(raw || "").trim();
  if (!s || /\s/.test(s) || s.length > 2048) return null;
  if (/^https?:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)+\.[a-z]{2,}(?::\d{2,5})?(?:\/[^\s]*)?$/i.test(s) ||
      /^https?:\/\/[a-z0-9-]+\.[a-z]{2,}(?::\d{2,5})?(?:\/[^\s]*)?$/i.test(s)) {
    if (s.includes("..")) return null;
    return s;
  }
  if (
    /^(?:www\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|org|net|io|ai|dev|edu|gov|co|app|gg|tv|me|xyz|au|uk|ca|de|jp|so|sh|fm|news|tech|cloud|design|page|to|fr|nl|se|ch|in|br|kr|sg|nz|ie|es|it|pl|us|eu)(?:\/[^\s]*)?$/i.test(
      s,
    )
  ) {
    if (s.includes("..")) return null;
    return "https://" + s;
  }
  return null;
}

function resolveSafeUserPath(rawName, rawDir, homeDir = os.homedir()) {
  const dirKey = String(rawDir || "").trim().toLowerCase();
  const dirLabel = ALLOWED_USER_DIRS[dirKey];
  if (!dirLabel) return null;
  const name = String(rawName || "")
    .trim()
    .replace(/^["'`]+|["'`]+$/g, "")
    .trim();
  if (
    !name ||
    name.length > 80 ||
    name === "." ||
    name === ".." ||
    name.startsWith(".") ||
    name.includes("..") ||
    /[/\\:\0\x00-\x1f\x7f]/.test(name)
  ) {
    return null;
  }
  const baseDir = path.resolve(homeDir, dirLabel);
  const fullPath = path.resolve(baseDir, name);
  if (path.dirname(fullPath) !== baseDir) return null;
  if (!fullPath.startsWith(baseDir + path.sep)) return null;
  return { baseDir, fullPath, name, dirLabel };
}

function resolveFolderTarget(rawName, homeDir = os.homedir()) {
  const key = String(rawName || "")
    .trim()
    .toLowerCase();
  const map = {
    downloads: ["Downloads", path.join(homeDir, "Downloads")],
    desktop: ["Desktop", path.join(homeDir, "Desktop")],
    documents: ["Documents", path.join(homeDir, "Documents")],
    applications: ["Applications", "/Applications"],
    home: ["Home", homeDir],
    pictures: ["Pictures", path.join(homeDir, "Pictures")],
    movies: ["Movies", path.join(homeDir, "Movies")],
    videos: ["Movies", path.join(homeDir, "Movies")],
    music: ["Music", path.join(homeDir, "Music")],
  };
  return Object.hasOwn(map, key) ? map[key] : null;
}

// ============================================================================
// Strict Recursive-Descent Arithmetic & Percentage Parser (ZERO eval/Function!)
// ============================================================================
function normalizeMathInput(raw) {
  let s = String(raw || "").trim();
  if (!s || s.length > 200) return null;
  // Strip commas inside digit groups (e.g. 1,234,567 -> 1234567)
  while (/(?<=\d),(?=\d{3}(?:\b|\D))/.test(s)) {
    s = s.replace(/(?<=\d),(?=\d{3}(?:\b|\D))/g, "");
  }
  // Strip currency sign directly before digits (e.g. $245 -> 245)
  s = s.replace(/\$(?=\d|\.\d)/g, "");
  // Normalize unicode operators
  s = s
    .replace(/[×✕]/g, "*")
    .replace(/[÷]/g, "/")
    .replace(/[−–—]/g, "-")
    .replace(/\*\*/g, "^");
  // Spoken operators (word-bounded)
  s = s
    .replace(/\bpercent\b|\bpct\b/gi, "%")
    .replace(/\bmultiplied\s+by\b/gi, "*")
    .replace(/\bdivided\s+by\b/gi, "/")
    .replace(/\bto\s+the\s+power\s+of\b|\braised\s+to(?:\s+the)?\b/gi, "^")
    .replace(/\bplus\b/gi, "+")
    .replace(/\bminus\b/gi, "-")
    .replace(/\btimes\b/gi, "*")
    .replace(/\bover\b/gi, "/")
    .replace(/\bmodulo\b/gi, "mod")
    .replace(/\bsquared\b/gi, "^ 2")
    .replace(/\bcubed\b/gi, "^ 3");
  // 'x' between numbers/parens acts as multiplication (e.g. "12 x 8", "(2+3) x 4")
  s = s.replace(/(?<=[\d)%])\s*x\s*(?=[\d(+-])/gi, " * ");
  return s.trim();
}

const SAFE_MATH_FUNCS = Object.freeze({
  sqrt: (x) => (x < 0 ? NaN : Math.sqrt(x)),
  abs: (x) => Math.abs(x),
  round: (x) => Math.round(x),
  floor: (x) => Math.floor(x),
  ceil: (x) => Math.ceil(x),
});

function tokenizeMath(src) {
  const tokens = [];
  let i = 0;
  const n = src.length;
  while (i < n) {
    const ch = src[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (/[0-9.]/.test(ch)) {
      const rest = src.slice(i);
      const m = rest.match(/^(?:\d+(?:\.\d+)?|\.\d+)/);
      if (!m) return null;
      const val = Number(m[0]);
      if (!Number.isFinite(val)) return null;
      tokens.push({ type: "num", value: val });
      i += m[0].length;
      continue;
    }
    if ("+-*/^%()".includes(ch)) {
      tokens.push({ type: ch, value: ch });
      i++;
      continue;
    }
    if (/[a-zA-Z]/.test(ch)) {
      const rest = src.slice(i);
      const m = rest.match(/^[a-zA-Z]+/);
      if (!m) return null;
      const word = m[0].toLowerCase();
      if (
        word === "of" ||
        word === "off" ||
        word === "mod" ||
        word === "pi" ||
        Object.hasOwn(SAFE_MATH_FUNCS, word)
      ) {
        tokens.push({ type: "word", value: word });
        i += m[0].length;
        continue;
      }
      return null;
    }
    return null;
  }
  return tokens;
}

function safeCalculate(rawExpr) {
  if (typeof rawExpr !== "string") return null;
  const normalized = normalizeMathInput(rawExpr);
  if (!normalized) return null;
  const tokens = tokenizeMath(normalized);
  if (!tokens || tokens.length === 0 || tokens.length > 128) return null;

  let pos = 0;
  let depth = 0;
  const MAX_DEPTH = 32;

  const peek = (offset = 0) => tokens[pos + offset] || null;
  const consume = () => tokens[pos++];

  function canStartUnary(tok) {
    if (!tok) return false;
    return (
      tok.type === "num" ||
      tok.type === "(" ||
      tok.type === "+" ||
      tok.type === "-" ||
      (tok.type === "word" &&
        (tok.value === "pi" || Object.hasOwn(SAFE_MATH_FUNCS, tok.value)))
    );
  }

  function parseExpr() {
    if (++depth > MAX_DEPTH) return null;
    const val = parseAddSub();
    depth--;
    return val;
  }

  function parseAddSub() {
    let left = parseMulDiv();
    if (left === null) return null;
    while (true) {
      const t = peek();
      if (!t || (t.type !== "+" && t.type !== "-")) break;
      consume();
      const right = parseMulDiv();
      if (right === null) return null;
      left = t.type === "+" ? left + right : left - right;
      if (!Number.isFinite(left)) return null;
    }
    return left;
  }

  function parseMulDiv() {
    let left = parseUnary();
    if (left === null) return null;
    while (true) {
      const t = peek();
      if (!t) break;
      if (t.type === "*") {
        consume();
        const right = parseUnary();
        if (right === null) return null;
        left = left * right;
      } else if (t.type === "/") {
        consume();
        const right = parseUnary();
        if (right === null || right === 0) return null;
        left = left / right;
      } else if (t.type === "word" && t.value === "mod") {
        consume();
        const right = parseUnary();
        if (right === null || right === 0) return null;
        left = left % right;
      } else if (t.type === "%") {
        const next = peek(1);
        if (next && next.type === "word" && next.value === "of") {
          consume();
          consume();
          const right = parseUnary();
          if (right === null) return null;
          left = (left / 100) * right;
        } else if (next && next.type === "word" && next.value === "off") {
          consume();
          consume();
          const right = parseUnary();
          if (right === null) return null;
          left = right * (1 - left / 100);
        } else if (canStartUnary(next)) {
          consume();
          const right = parseUnary();
          if (right === null || right === 0) return null;
          left = left % right;
        } else {
          consume();
          left = left / 100;
        }
      } else {
        break;
      }
      if (!Number.isFinite(left)) return null;
    }
    return left;
  }

  function parseUnary() {
    if (++depth > MAX_DEPTH) return null;
    const t = peek();
    if (!t) {
      depth--;
      return null;
    }
    let val;
    if (t.type === "+") {
      consume();
      val = parseUnary();
    } else if (t.type === "-") {
      consume();
      const inner = parseUnary();
      val = inner === null ? null : -inner;
    } else {
      val = parsePower();
    }
    depth--;
    return val;
  }

  function parsePower() {
    let base = parsePrimary();
    if (base === null) return null;
    const t = peek();
    if (t && t.type === "^") {
      consume();
      const exp = parseUnary();
      if (exp === null || Math.abs(exp) > 1000) return null;
      const res = Math.pow(base, exp);
      if (!Number.isFinite(res)) return null;
      return res;
    }
    return base;
  }

  function parsePrimary() {
    const t = peek();
    if (!t) return null;
    if (t.type === "num") {
      consume();
      return t.value;
    }
    if (t.type === "word" && t.value === "pi") {
      consume();
      return Math.PI;
    }
    if (t.type === "word" && Object.hasOwn(SAFE_MATH_FUNCS, t.value)) {
      consume();
      const fn = SAFE_MATH_FUNCS[t.value];
      let arg;
      if (peek()?.type === "(") {
        consume();
        arg = parseExpr();
        if (arg === null || peek()?.type !== ")") return null;
        consume();
      } else {
        arg = parseUnary();
        if (arg === null) return null;
      }
      const res = fn(arg);
      return Number.isFinite(res) ? res : null;
    }
    if (t.type === "(") {
      consume();
      const inner = parseExpr();
      if (inner === null || peek()?.type !== ")") return null;
      consume();
      return inner;
    }
    return null;
  }

  const out = parseExpr();
  if (out === null || pos !== tokens.length || !Number.isFinite(out)) {
    return null;
  }
  const cleaned = Math.abs(out) === 0 ? 0 : Number(out.toPrecision(12));
  return Number.isFinite(cleaned) ? cleaned : null;
}

function formatCalcAnswer(val) {
  if (!Number.isFinite(val)) return "";
  if (Object.is(val, -0)) return "0";
  return String(val);
}

function hasMathOperator(expr) {
  return /[+\-*/^%×÷]|\b(?:percent\s+of|percent\s+off|plus|minus|times|multiplied\s+by|divided\s+by|mod|modulo|squared|cubed|sqrt|abs|round|floor|ceil|pi)\b/i.test(
    String(expr || ""),
  );
}

function parseTimerDurationSeconds(text) {
  const low = String(text || "")
    .trim()
    .toLowerCase();
  if (!low) return null;
  if (/^half\s+an?\s+hour$/.test(low)) return 1800;
  if (/^half\s+a\s+minute$/.test(low)) return 30;
  if (/^(?:a|an|one)\s+quarter\s+hour$|^quarter\s+(?:of\s+an?\s+)?hour$/.test(low)) {
    return 900;
  }
  const partRe =
    /(?:^|\s+)(a|an|one|two|three|four|five|six|seven|eight|nine|ten|fifteen|twenty|thirty|forty[- ]five|sixty|\d+(?:\.\d+)?)\s*(hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?=\s|$)/gi;
  let total = 0;
  let matched = 0;
  let consumed = low;
  let m;
  while ((m = partRe.exec(low)) !== null) {
    const rawNum = m[1].toLowerCase().replace(/\s+/g, " ");
    const n = Object.hasOwn(INSTANT_NUM, rawNum) ? INSTANT_NUM[rawNum] : Number(rawNum);
    if (!Number.isFinite(n) || n <= 0) return null;
    const unit = m[2].toLowerCase();
    const mult = unit.startsWith("h") ? 3600 : unit.startsWith("m") ? 60 : 1;
    total += n * mult;
    matched++;
    consumed = consumed.replace(m[0], " ");
  }
  if (!matched) return null;
  // Remaining text may only be whitespace or "and"
  if (!/^[\s]*(?:and[\s]*)?$/.test(consumed)) return null;
  const sec = Math.round(total);
  if (sec < 1 || sec > 86400) return null;
  return sec;
}

function formatTimerLabel(seconds) {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  const parts = [];
  if (h) parts.push(`${h}h`);
  if (m) parts.push(`${m}m`);
  if (s || !parts.length) parts.push(`${s}s`);
  return parts.join(" ");
}

function normalizeSnapPlace(raw) {
  const clean = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[-_]+/g, " ")
    .replace(/\s+/g, " ");
  const map = {
    left: "left",
    right: "right",
    center: "center",
    centre: "center",
    top: "top",
    bottom: "bottom",
    "top left": "top_left",
    "upper left": "top_left",
    "top right": "top_right",
    "upper right": "top_right",
    "bottom left": "bottom_left",
    "lower left": "bottom_left",
    "bottom right": "bottom_right",
    "lower right": "bottom_right",
  };
  return Object.hasOwn(map, clean) ? map[clean] : null;
}

// ============================================================================
// Tier A: Zero-LLM Deterministic Instant Command Parser (~5-40ms, 0 tokens)
// ============================================================================
function parseInstantCommand(rawText, opts = {}) {
  if (typeof rawText !== "string") return null;
  let s = commandText(rawText)
    .trim()
    .replace(
      /^(?:(?:uh+|um+|okay|ok|please|can you|could you|would you|just)\s+)+/i,
      "",
    )
    .replace(/\s+(?:please|for me|now|right now)[.!]*$/i, "")
    .replace(/[.!]+$/, "")
    .trim();
  if (!s || INSTANT_FORBIDDEN.test(s)) return null;
  if (s.includes(";")) return null;

  const hasQuestion = s.includes("?");
  if (hasQuestion && !/^[^?]+\?+$/.test(s)) return null;
  const qText = hasQuestion ? s.replace(/\?+$/, "").trim() : s;
  const qLow = qText.toLowerCase();
  const nowMs = typeof opts.now === "number" ? opts.now : Date.now();
  const homeDir = opts.homeDir || os.homedir();

  // -------------------------------------------------------------------------
  // 1. Read-only Instant Queries (allowed with or without trailing "?")
  // -------------------------------------------------------------------------
  if (qText.length <= 200) {
    const dt = new Date(nowMs);
    const tzOpts = opts.timeZone ? { timeZone: opts.timeZone } : {};

    // Current date & time together
    if (
      /^(?:(?:what(?:'s| is)\s+(?:the\s+)?(?:current\s+)?)?(?:date\s+and\s+time|time\s+and\s+date))$/.test(
        qLow,
      )
    ) {
      const dateStr = dt.toLocaleDateString("en-US", {
        weekday: "long",
        month: "long",
        day: "numeric",
        year: "numeric",
        ...tzOpts,
      });
      const timeStr = dt.toLocaleTimeString("en-US", {
        hour: "numeric",
        minute: "2-digit",
        ...tzOpts,
      });
      return {
        description: "Current date and time",
        localAnswer: `It's ${timeStr} on ${dateStr}.`,
        steps: [],
      };
    }

    // Current time
    if (
      /^(?:what(?:'s| is)\s+(?:the\s+)?(?:current\s+)?time(?:\s+(?:is\s+it|right\s+now))?|what\s+time\s+is\s+it|current\s+time|time\s+now|the\s+time)$/.test(
        qLow,
      )
    ) {
      const timeStr = dt.toLocaleTimeString("en-US", {
        hour: "numeric",
        minute: "2-digit",
        ...tzOpts,
      });
      return {
        description: "Current time",
        localAnswer: `It's ${timeStr}.`,
        steps: [],
      };
    }

    // Current date
    if (
      /^(?:what(?:'s| is)\s+(?:today'?s\s+|the\s+(?:current\s+)?)?date|today'?s\s+date|current\s+date|what\s+date\s+is\s+(?:it|today))$/.test(
        qLow,
      )
    ) {
      const dateStr = dt.toLocaleDateString("en-US", {
        weekday: "long",
        month: "long",
        day: "numeric",
        year: "numeric",
        ...tzOpts,
      });
      return {
        description: "Current date",
        localAnswer: `Today is ${dateStr}.`,
        steps: [],
      };
    }

    // Day of week
    if (
      /^(?:what\s+day(?:\s+of\s+(?:the\s+)?week)?\s+is\s+(?:it|today)|what(?:'s| is)\s+(?:the\s+)?day(?:\s+of\s+(?:the\s+)?week)?(?:\s+today)?|day\s+of\s+(?:the\s+)?week)$/.test(
        qLow,
      )
    ) {
      const weekday = dt.toLocaleDateString("en-US", {
        weekday: "long",
        ...tzOpts,
      });
      const dateStr = dt.toLocaleDateString("en-US", {
        month: "long",
        day: "numeric",
        year: "numeric",
        ...tzOpts,
      });
      return {
        description: "Day of week",
        localAnswer: `Today is ${weekday}, ${dateStr}.`,
        steps: [],
      };
    }

    // Battery level
    if (
      /^(?:(?:what(?:'s| is)\s+(?:my\s+|the\s+)?)?battery(?:\s+(?:level|percentage|percent|status|charge))?|check\s+(?:my\s+)?battery(?:\s+(?:level|status))?|how\s+much\s+battery(?:\s+(?:do\s+i\s+have|is\s+left))?)$/.test(
        qLow,
      )
    ) {
      return {
        description: "Check battery level",
        systemOp: { do: "battery" },
        steps: [],
      };
    }

    // Local IP / Network
    if (
      /^(?:(?:what(?:'s| is)\s+)?(?:my\s+)?(?:local\s+)?ip(?:\s+address)?|check\s+(?:my\s+)?(?:local\s+)?ip(?:\s+address)?|show\s+(?:my\s+)?(?:local\s+)?ip(?:\s+address)?)$/.test(
        qLow,
      )
    ) {
      return {
        description: "Check local IP address",
        systemOp: { do: "network" },
        steps: [],
      };
    }

    // Current volume query
    if (
      /^(?:what(?:'s| is)\s+(?:my\s+|the\s+)?(?:current\s+)?volume(?:\s+level)?|current\s+volume|volume\s+level|check\s+(?:the\s+)?volume)$/.test(
        qLow,
      )
    ) {
      return {
        description: "Check volume level",
        systemOp: { do: "volume", action: "get" },
        steps: [],
      };
    }

    // Safe arithmetic & percentage calculator
    const calcExplicit = qText.match(
      /^(?:calculate|calc|compute|evaluate|math|solve)\s+(.+)$/i,
    );
    if (calcExplicit) {
      const expr = calcExplicit[1].trim();
      const val = safeCalculate(expr);
      if (val !== null) {
        return {
          description: `Calculate ${expr}`,
          localAnswer: formatCalcAnswer(val),
          steps: [],
        };
      }
    }
    const calcWhatIs = qText.match(/^(?:what(?:'s| is)|how\s+much\s+is)\s+(.+)$/i);
    if (calcWhatIs) {
      const expr = calcWhatIs[1].trim();
      if (hasMathOperator(expr)) {
        const val = safeCalculate(expr);
        if (val !== null) {
          return {
            description: `Calculate ${expr}`,
            localAnswer: formatCalcAnswer(val),
            steps: [],
          };
        }
      }
    } else if (!calcExplicit && hasMathOperator(qText)) {
      const val = safeCalculate(qText);
      if (val !== null) {
        return {
          description: `Calculate ${qText}`,
          localAnswer: formatCalcAnswer(val),
          steps: [],
        };
      }
    }
  }

  // Imperative commands MUST NEVER fire on a question mark (e.g. "open example.com?")
  if (hasQuestion) return null;

  // Reject multi-step chaining unconditionally across all imperative commands
  if (/\band\s+then\b|\bthen\b/i.test(s)) return null;

  // -------------------------------------------------------------------------
  // 2. Literal Quick Capture (Notes & Reminders — up to 400 chars)
  // -------------------------------------------------------------------------
  if (s.length <= 400) {
    // "new note: <literal>" / "jot down: <literal>" / "new note <title>: <body>"
    const noteTitled = s.match(
      /^(?:new\s+note|quick\s+note)\s+([^:]{1,60}):\s*([\s\S]+)$/i,
    );
    if (noteTitled) {
      const title = noteTitled[1].trim();
      const body = noteTitled[2].trim();
      if (title && body) {
        return {
          description: `Create note "${title}"`,
          systemOp: { do: "create_note", title, body },
          steps: [],
        };
      }
    }
    const noteLiteral = s.match(
      /^(?:new\s+note|quick\s+note|jot\s+down|note\s+down)\s*:\s*([\s\S]+)$/i,
    );
    if (noteLiteral) {
      const body = noteLiteral[1].trim();
      if (body) {
        return {
          description: "Create quick note",
          systemOp: { do: "create_note", body },
          steps: [],
        };
      }
    }

    // "add reminder <literal>" / "remind me to <literal>"
    const remM = s.match(
      /^(?:add\s+(?:a\s+)?reminder(?:\s*:\s*|\s+to\s+|\s+for\s+|\s+)|remind\s+me\s+to\s+)(.+)$/i,
    );
    if (remM) {
      const title = remM[1].trim();
      if (title && title.length <= 500 && !/\band\s+(?:open|click|go|switch|check)\b/i.test(title)) {
        return {
          description: `Add reminder: ${title}`,
          systemOp: { do: "create_reminder", title },
          steps: [],
        };
      }
    }
  }

  // -------------------------------------------------------------------------
  // 3. Timer (allows "1 minute and 30 seconds" inside duration, up to 120 chars)
  // -------------------------------------------------------------------------
  if (s.length <= 120) {
    const timerM =
      s.match(
        /^(?:set|start|create)\s+(?:a\s+)?timer\s+(?:for\s+)?(.+?)(?:\s+(?:for|called|named|labeled)\s+(.+))?$/i,
      ) ||
      s.match(
        /^timer\s+(?:for\s+)?(.+?)(?:\s+(?:for|called|named|labeled)\s+(.+))?$/i,
      ) ||
      s.match(
        /^(?:(?:set|start|create)\s+)?(?:a\s+)?(.+?)\s+timer(?:\s+(?:for|called|named|labeled)\s+(.+))?$/i,
      );
    if (timerM) {
      const seconds = parseTimerDurationSeconds(timerM[1]);
      if (seconds != null) {
        const label = (timerM[2] || "").trim().slice(0, 120);
        if (!label || !/\band\b/i.test(label)) {
          const systemOp = label
            ? { do: "timer", seconds, label }
            : { do: "timer", seconds };
          return {
            description: label
              ? `Set ${formatTimerLabel(seconds)} timer for ${label}`
              : `Set timer for ${formatTimerLabel(seconds)}`,
            systemOp,
            steps: [],
          };
        }
      }
    }
  }

  // -------------------------------------------------------------------------
  // 4. Fast Web Search Shortcuts (up to 160 chars; rejects multi-clause chains)
  // -------------------------------------------------------------------------
  if (
    s.length <= 160 &&
    !/\band\s+(?:open|click|go\s+to|navigate|switch|scroll|press|type|copy|paste|save|message|call|check|play|watch|read|summari[sz]e|draft|write|create)\b/i.test(
      s,
    )
  ) {
    const searchRules = [
      [
        /^(?:google|search\s+google(?:\s+for)?|google\s+search(?:\s+for)?|search\s+the\s+web(?:\s+for)?|web\s+search(?:\s+for)?)\s+(.+)$/i,
        (q) => ({
          description: `Search Google for "${q}"`,
          url: `https://www.google.com/search?q=${encodeURIComponent(q)}`,
          steps: [],
        }),
      ],
      [
        /^(?:search\s+youtube(?:\s+for)?|youtube(?:\s+search(?:\s+for)?)?)\s+(.+)$/i,
        (q) => ({
          description: `Search YouTube for "${q}"`,
          url: `https://www.youtube.com/results?search_query=${encodeURIComponent(q)}`,
          steps: [],
        }),
      ],
      [
        /^(?:search\s+github(?:\s+for)?|github\s+search(?:\s+for)?)\s+(.+)$/i,
        (q) => ({
          description: `Search GitHub for "${q}"`,
          url: `https://github.com/search?q=${encodeURIComponent(q)}`,
          steps: [],
        }),
      ],
      [
        /^(?:search\s+)?(?:wikipedia|wiki)(?:\s+for)?\s+(.+)$/i,
        (q) => ({
          description: `Search Wikipedia for "${q}"`,
          url: `https://en.wikipedia.org/w/index.php?search=${encodeURIComponent(q)}`,
          steps: [],
        }),
      ],
      [
        /^(?:directions\s+to|get\s+directions\s+to)\s+(.+)$/i,
        (q) => ({
          description: `Directions to ${q}`,
          url: `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(q)}`,
          steps: [],
        }),
      ],
      [
        /^(?:(?:google\s+)?maps|search\s+(?:google\s+)?maps(?:\s+for)?)\s+(.+)$/i,
        (q) => ({
          description: `Search Maps for "${q}"`,
          url: `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(q)}`,
          steps: [],
        }),
      ],
      [
        /^(?:search\s+)?amazon(?:\s+for)?\s+(.+)$/i,
        (q) => ({
          description: `Search Amazon for "${q}"`,
          url: `https://www.amazon.com/s?k=${encodeURIComponent(q)}`,
          steps: [],
        }),
      ],
      [
        /^(?:search\s+)?reddit(?:\s+for)?\s+(.+)$/i,
        (q) => ({
          description: `Search Reddit for "${q}"`,
          url: `https://www.reddit.com/search/?q=${encodeURIComponent(q)}`,
          steps: [],
        }),
      ],
    ];
    for (const [rx, build] of searchRules) {
      const m = s.match(rx);
      if (m) {
        const q = m[1].trim().replace(/^["']|["']$/g, "").trim();
        if (q) return build(q);
      }
    }

    // Translate literal text -> Google Translate URL (NEVER steal Tier B selection/clipboard translate!)
    const trM = s.match(/^(?:google\s+)?translate\s+(.+)$/i);
    if (trM) {
      const rest = trM[1].trim();
      const isDeictic =
        /^(?:to\s+[a-z]+|(?:this|that|it|selection|the\s+selection|selected\s+text|my\s+clipboard|the\s+clipboard|clipboard|this\s+(?:text|paragraph|sentence|message|email))(?:\s+(?:to|into)\s+[a-z]+)?)$/i.test(
          rest,
        );
      if (!isDeictic) {
        let textToTranslate = rest;
        let tl = "en";
        const toLangM = rest.match(/^(.+?)\s+(?:to|into)\s+([a-zA-Z]+)$/i);
        if (toLangM) {
          const candidateLang = toLangM[2].toLowerCase();
          if (Object.hasOwn(TRANSLATE_LANG_CODES, candidateLang)) {
            textToTranslate = toLangM[1].trim();
            tl = TRANSLATE_LANG_CODES[candidateLang];
          }
        }
        textToTranslate = textToTranslate.replace(/^["']|["']$/g, "").trim();
        if (
          textToTranslate &&
          !/^(?:this|that|it|selection|the\s+selection|selected\s+text|my\s+clipboard|the\s+clipboard|clipboard)$/i.test(
            textToTranslate,
          )
        ) {
          return {
            description: `Translate "${textToTranslate}"`,
            url: `https://translate.google.com/?sl=auto&tl=${encodeURIComponent(tl)}&text=${encodeURIComponent(textToTranslate)}&op=translate`,
            steps: [],
          };
        }
      }
    }
  }

  // Strict length & single-clause guard for all remaining Tier A commands
  if (s.length > 96 || /\b(?:and|then)\b/.test(s)) return null;

  const low = s.toLowerCase();
  const winH = Math.max(400, Number(opts.windowHeight) || 900);
  const frontApp = opts.frontApp || "";
  const inBrowser = !frontApp || isKnownBrowserApp(frontApp);

  // -------------------------------------------------------------------------
  // 5. Repeat scroll & Page-sized scrolling (Freefall instant.py)
  // -------------------------------------------------------------------------
  const last = opts.lastScroll;
  if (last && nowMs - last.at <= INSTANT_REPEAT_WINDOW_MS) {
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
      last && nowMs - last.at <= INSTANT_REPEAT_WINDOW_MS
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

  // -------------------------------------------------------------------------
  // 6. Browser & Editing Shortcuts
  // -------------------------------------------------------------------------
  // Switch to tab 1..9
  const tabNumM = low.match(
    /^(?:(?:go|switch)\s+to\s+)?(?:the\s+)?tab\s+([1-9])$/,
  );
  const tabOrdM = low.match(
    /^(?:(?:go|switch)\s+to\s+)?(?:the\s+)?(first|1st|second|2nd|third|3rd|fourth|4th|fifth|5th|sixth|6th|seventh|7th|eighth|8th|ninth|9th|last)\s+tab$/,
  );
  if (tabNumM || tabOrdM) {
    if (!inBrowser) return null;
    const n = tabNumM ? Number(tabNumM[1]) : TAB_ORDINALS[tabOrdM[1]];
    return {
      description: tabOrdM?.[1] === "last" ? "Switch to last tab" : `Switch to tab ${n}`,
      steps: [{ action: "press", text: `cmd+${n}` }],
    };
  }

  // Duplicate tab (browser-scoped)
  if (/^duplicate\s+(?:this\s+|the\s+|current\s+)?tab$/.test(low)) {
    if (!inBrowser) return null;
    return {
      description: "Duplicate tab",
      steps: [
        { action: "press", text: "cmd+l" },
        { action: "press", text: "alt+return" },
      ],
    };
  }

  // Reader mode (browser-scoped)
  if (
    /^(?:toggle\s+|open\s+|enable\s+|enter\s+|show\s+)?reader\s+(?:mode|view)$/.test(
      low,
    )
  ) {
    if (!inBrowser) return null;
    const chord = /firefox/i.test(frontApp) ? "cmd+alt+r" : "cmd+shift+r";
    return {
      description: "Toggle reader mode",
      steps: [{ action: "press", text: chord }],
    };
  }

  const shortcuts = [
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
    [
      /^(?:bookmark(?:\s+(?:this|the)\s+page)?|add\s+(?:a\s+)?bookmark|save\s+bookmark)$/,
      "cmd+d",
      "Bookmark page",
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
    [/^cut(?:\s+(?:that|this|selection))?$/, "cmd+x", "Cut", false],
    [/^paste(?:\s+(?:that|it|here))?$/, "cmd+v", "Paste", false],
    [
      /^save(?:\s+(?:this|the))?(?:\s+(?:file|document|page))?$/,
      "cmd+s",
      "Save",
      false,
    ],
    [
      /^print(?:\s+(?:this|the))?(?:\s+(?:page|document|file))?$/,
      "cmd+p",
      "Print",
      false,
    ],
    [/^(?:(?:make|toggle)\s+)?bold$/, "cmd+b", "Toggle bold", false],
    [
      /^(?:(?:make|toggle)\s+)?italics?$|^italicize$/,
      "cmd+i",
      "Toggle italic",
      false,
    ],
    [
      /^(?:(?:make|toggle)\s+)?underline$/,
      "cmd+u",
      "Toggle underline",
      false,
    ],
    [
      /^(?:open\s+)?(?:a\s+)?new\s+window$/,
      "cmd+n",
      "Open new window",
      false,
    ],
  ];
  for (const [rx, chord, description, browserOnly] of shortcuts) {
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

  // -------------------------------------------------------------------------
  // 7. Instant Cursor Placement (must precede window snap/move!)
  // -------------------------------------------------------------------------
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

  // -------------------------------------------------------------------------
  // 8. macOS System & Media Controls (systemOp)
  // -------------------------------------------------------------------------
  // Volume
  const volSetM = low.match(
    /^(?:(?:set|turn|change)\s+(?:the\s+)?(?:volume|sound|audio)\s+(?:to\s+)?|(?:volume|sound)\s+(?:to\s+)?)(\d{1,3})\s*(?:%|percent)?$/,
  );
  if (volSetM) {
    const level = Math.max(0, Math.min(100, Number(volSetM[1])));
    return {
      description: `Set volume to ${level}%`,
      systemOp: { do: "volume", action: "set", level },
      steps: [],
    };
  }
  if (
    /^(?:volume\s+up|turn\s+up\s+(?:the\s+)?(?:volume|sound)|turn\s+(?:the\s+)?(?:volume|sound)\s+up|(?:increase|raise)\s+(?:the\s+)?(?:volume|sound)|sound\s+up|louder)$/.test(
      low,
    )
  ) {
    return {
      description: "Volume up",
      systemOp: { do: "volume", action: "up" },
      steps: [],
    };
  }
  if (
    /^(?:volume\s+down|turn\s+down\s+(?:the\s+)?(?:volume|sound)|turn\s+(?:the\s+)?(?:volume|sound)\s+down|(?:decrease|lower)\s+(?:the\s+)?(?:volume|sound)|sound\s+down|quieter|softer)$/.test(
      low,
    )
  ) {
    return {
      description: "Volume down",
      systemOp: { do: "volume", action: "down" },
      steps: [],
    };
  }
  if (/^mute(?:\s+(?:the\s+)?(?:volume|sound|audio))?$/.test(low)) {
    return {
      description: "Mute volume",
      systemOp: { do: "volume", action: "mute" },
      steps: [],
    };
  }
  if (/^unmute(?:\s+(?:the\s+)?(?:volume|sound|audio))?$/.test(low)) {
    return {
      description: "Unmute volume",
      systemOp: { do: "volume", action: "unmute" },
      steps: [],
    };
  }

  // Brightness
  if (
    /^(?:brightness\s+up|turn\s+up\s+(?:the\s+)?brightness|turn\s+(?:the\s+)?brightness\s+up|(?:increase|raise)\s+(?:the\s+)?brightness|brighten(?:\s+(?:the\s+)?screen)?|(?:make\s+(?:the\s+)?)?screen\s+brighter)$/.test(
      low,
    )
  ) {
    return {
      description: "Brightness up",
      systemOp: { do: "brightness", action: "up" },
      steps: [],
    };
  }
  if (
    /^(?:brightness\s+down|turn\s+down\s+(?:the\s+)?brightness|turn\s+(?:the\s+)?brightness\s+down|(?:decrease|lower)\s+(?:the\s+)?brightness|dim(?:\s+(?:the\s+)?screen)?|(?:make\s+(?:the\s+)?)?screen\s+dimmer)$/.test(
      low,
    )
  ) {
    return {
      description: "Brightness down",
      systemOp: { do: "brightness", action: "down" },
      steps: [],
    };
  }

  // Media playback
  if (
    /^(?:play[\s/]+pause|(?:play|pause|resume)(?:\s+(?:the\s+)?(?:music|audio|media|playback|song|track))?|toggle\s+(?:music|media|playback)|media\s+play[\s/]*pause)$/.test(
      low,
    )
  ) {
    return {
      description: "Play / pause media",
      systemOp: { do: "media", action: "play_pause" },
      steps: [],
    };
  }
  if (
    /^(?:next\s+(?:track|song|media)|skip\s+(?:this\s+|the\s+)?(?:song|track)|media\s+next)$/.test(
      low,
    )
  ) {
    return {
      description: "Next track",
      systemOp: { do: "media", action: "next" },
      steps: [],
    };
  }
  if (
    /^(?:(?:previous|prev|last)\s+(?:track|song|media)|go\s+back\s+a\s+(?:song|track)|media\s+(?:previous|prev))$/.test(
      low,
    )
  ) {
    return {
      description: "Previous track",
      systemOp: { do: "media", action: "previous" },
      steps: [],
    };
  }

  // Dark Mode / Light Mode
  if (
    /^(?:toggle\s+dark\s+mode|dark\s+mode\s+toggle|switch\s+theme)$/.test(low)
  ) {
    return {
      description: "Toggle dark mode",
      systemOp: { do: "dark_mode", action: "toggle" },
      steps: [],
    };
  }
  if (
    /^(?:dark\s+mode(?:\s+on)?|(?:turn\s+on|enable|switch\s+to)\s+dark\s+mode|turn\s+dark\s+mode\s+on)$/.test(
      low,
    )
  ) {
    return {
      description: "Turn on dark mode",
      systemOp: { do: "dark_mode", action: "on" },
      steps: [],
    };
  }
  if (
    /^(?:dark\s+mode\s+off|(?:turn\s+off|disable)\s+dark\s+mode|turn\s+dark\s+mode\s+off|light\s+mode(?:\s+on)?|(?:turn\s+on|enable|switch\s+to)\s+light\s+mode)$/.test(
      low,
    )
  ) {
    return {
      description: "Turn on light mode",
      systemOp: { do: "dark_mode", action: "off" },
      steps: [],
    };
  }

  // Show Desktop (must precede focus/show <app>)
  if (/^(?:show|reveal|view)\s+(?:the\s+|my\s+)?desktop$/.test(low)) {
    return {
      description: "Show desktop",
      systemOp: { do: "show_desktop" },
      steps: [],
    };
  }

  // Hide app / current window
  const hideM = s.match(
    /^hide(?:\s+(?:the\s+|this\s+|current\s+)?(?:window|app))?(?:\s+(.+?))?$/i,
  );
  if (hideM) {
    const rawTarget = (hideM[1] || "")
      .replace(/^(?:the|my|this|current)\s+/i, "")
      .replace(/\s+(?:app|application|window)$/i, "")
      .trim();
    if (!rawTarget || /^(?:this|current|window|app|it)$/i.test(rawTarget)) {
      return {
        description: "Hide window",
        systemOp: { do: "hide_app" },
        steps: [],
      };
    }
    const appName = resolveAppTarget(rawTarget, opts);
    if (appName) {
      return {
        description: `Hide ${appName}`,
        systemOp: { do: "hide_app", app: appName },
        steps: [],
      };
    }
  }

  // Screenshot
  if (
    /^(?:(?:take\s+(?:a\s+)?)?screenshot\s+(?:to\s+)?(?:the\s+)?clipboard|copy\s+(?:a\s+)?screenshot|capture\s+(?:the\s+)?screen\s+to\s+clipboard)$/.test(
      low,
    )
  ) {
    return {
      description: "Screenshot to clipboard",
      systemOp: { do: "screenshot", target: "clipboard" },
      steps: [],
    };
  }
  if (
    /^(?:(?:take\s+(?:a\s+)?)?screenshot(?:\s+(?:to\s+)?(?:the\s+)?desktop)?|save\s+(?:a\s+)?screenshot(?:\s+to\s+(?:the\s+)?desktop)?|capture\s+(?:the\s+)?screen)$/.test(
      low,
    )
  ) {
    return {
      description: "Take screenshot to Desktop",
      systemOp: { do: "screenshot", target: "desktop" },
      steps: [],
    };
  }

  // -------------------------------------------------------------------------
  // 9. Safe Single-Level Folder Creation (mkdirPath)
  // -------------------------------------------------------------------------
  const mkdirM1 = s.match(
    /^(?:create|make)\s+(?:a\s+)?(?:new\s+)?(?:folder|directory)\s+(?:called\s+|named\s+)?["']?([^"']+?)["']?\s+(?:on|in)\s+(?:my\s+|the\s+)?(desktop|downloads|documents)(?:\s+folder)?$/i,
  );
  const mkdirM2 = !mkdirM1
    ? s.match(
        /^(?:create|make)\s+(?:a\s+)?(?:new\s+)?(?:folder|directory)\s+(?:on|in)\s+(?:my\s+|the\s+)?(desktop|downloads|documents)(?:\s+folder)?\s+(?:called|named)\s+["']?([^"']+?)["']?$/i,
      )
    : null;
  if (mkdirM1 || mkdirM2) {
    const rawName = mkdirM1 ? mkdirM1[1] : mkdirM2[2];
    const rawDir = mkdirM1 ? mkdirM1[2] : mkdirM2[1];
    const safe = resolveSafeUserPath(rawName, rawDir, homeDir);
    if (safe) {
      return {
        description: `Create folder "${safe.name}" in ${safe.dirLabel}`,
        mkdirPath: safe.fullPath,
        steps: [],
      };
    }
    // Unsafe traversal/invalid name MUST return null cleanly
    return null;
  }

  // -------------------------------------------------------------------------
  // 10. Window & Space Management (windowOp)
  // -------------------------------------------------------------------------
  // Switch Space / Desktop left or right
  if (
    /^(?:(?:switch|go|move)\s+(?:to\s+)?(?:the\s+)?)?(?:space\s+left|left\s+space|desktop\s+left|left\s+desktop|(?:previous|prev)\s+(?:space|desktop)|left\s+a\s+space)$/.test(
      low,
    )
  ) {
    return {
      description: "Switch space left",
      windowOp: { do: "space", direction: "left" },
      steps: [],
    };
  }
  if (
    /^(?:(?:switch|go|move)\s+(?:to\s+)?(?:the\s+)?)?(?:space\s+right|right\s+space|desktop\s+right|right\s+desktop|next\s+(?:space|desktop)|right\s+a\s+space)$/.test(
      low,
    )
  ) {
    return {
      description: "Switch space right",
      windowOp: { do: "space", direction: "right" },
      steps: [],
    };
  }

  // Minimize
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
    const appName = resolveAppTarget(rawTarget, opts);
    if (appName) {
      return {
        description: `Minimize ${appName}`,
        windowOp: { do: "minimize", app: appName },
        steps: [],
      };
    }
  }

  // Maximize / Fullscreen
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
    const appName = resolveAppTarget(rawTarget, opts);
    if (appName) {
      return {
        description: `Maximize ${appName}`,
        windowOp: { do: "move", app: appName, place: "full" },
        steps: [],
      };
    }
  }

  // Move window to display (next/other/main/primary/second/display 1..4)
  const dispM = s.match(
    /^(?:move|put|shift)\s+(?:(?:this|the|current)\s+window\s+|window\s+|(.+?)\s+(?:window\s+)?)?(?:to\s+(?:the\s+)?)(?:(next|other|main|primary|second)\s+(?:display|monitor|screen)|(?:display|monitor|screen)\s+([1-4]))$/i,
  );
  if (dispM) {
    const rawTarget = (dispM[1] || "")
      .replace(/^(?:the|my|this|current)\s+/i, "")
      .replace(/\s+(?:app|application|window)$/i, "")
      .trim();
    const display = dispM[3] ? Number(dispM[3]) : dispM[2].toLowerCase();
    const dispLabel =
      typeof display === "number" ? `display ${display}` : `${display} display`;
    if (!rawTarget || /^(?:this|current|window|it)$/i.test(rawTarget)) {
      return {
        description: `Move window to ${dispLabel}`,
        windowOp: { do: "move", display },
        steps: [],
      };
    }
    const appName = resolveAppTarget(rawTarget, opts);
    if (appName) {
      return {
        description: `Move ${appName} to ${dispLabel}`,
        windowOp: { do: "move", app: appName, display },
        steps: [],
      };
    }
  }

  // Center window shorthand ("center window", "center this window", "center Slack")
  const centerM = s.match(
    /^cent(?:er|re)(?:\s+(?:the\s+|this\s+|current\s+)?(?:window|app))?(?:\s+(.+?))?$/i,
  );
  if (centerM) {
    const rawTarget = (centerM[1] || "")
      .replace(/^(?:the|my|this|current)\s+/i, "")
      .replace(/\s+(?:app|application|window)$/i, "")
      .trim();
    if (!rawTarget || /^(?:this|current|window|it)$/i.test(rawTarget)) {
      return {
        description: "Snap window center",
        windowOp: { do: "move", place: "center" },
        steps: [],
      };
    }
    const appName = resolveAppTarget(rawTarget, opts);
    if (appName) {
      return {
        description: `Snap ${appName} center`,
        windowOp: { do: "move", app: appName, place: "center" },
        steps: [],
      };
    }
  }

  // Snap / Tile (halves, center, and 4 quadrants!)
  // Match direct current-window snap first so "tile top left" isn't split as app="top" + place="left".
  const snapDirect = s.match(
    /^(?:snap|tile|move)\s+(?:(?:this|the|current)\s+window\s+|window\s+)?(?:to\s+(?:the\s+)?)?(top[\s-]+left|upper[\s-]+left|top[\s-]+right|upper[\s-]+right|bottom[\s-]+left|lower[\s-]+left|bottom[\s-]+right|lower[\s-]+right|left|right|center|centre|top|bottom)(?:\s+(?:half|side|corner|quadrant))?$/i,
  );
  if (snapDirect) {
    const place = normalizeSnapPlace(snapDirect[1]);
    if (place) {
      return {
        description: `Snap window ${place}`,
        windowOp: { do: "move", place },
        steps: [],
      };
    }
  }
  const snapApp = s.match(
    /^(?:snap|tile|move)\s+(.+?)\s+(?:to\s+(?:the\s+)?)?(top[\s-]+left|upper[\s-]+left|top[\s-]+right|upper[\s-]+right|bottom[\s-]+left|lower[\s-]+left|bottom[\s-]+right|lower[\s-]+right|left|right|center|centre|top|bottom)(?:\s+(?:half|side|corner|quadrant))?$/i,
  );
  if (snapApp) {
    const rawTarget = (snapApp[1] || "")
      .replace(/^(?:the|my|this|current)\s+/i, "")
      .replace(/\s+(?:app|application|window)$/i, "")
      .trim();
    const place = normalizeSnapPlace(snapApp[2]);
    if (place) {
      if (!rawTarget || /^(?:this|current|window|it)$/i.test(rawTarget)) {
        return {
          description: `Snap window ${place}`,
          windowOp: { do: "move", place },
          steps: [],
        };
      }
      const appName = resolveAppTarget(rawTarget, opts);
      if (appName) {
        return {
          description: `Snap ${appName} ${place}`,
          windowOp: { do: "move", app: appName, place },
          steps: [],
        };
      }
    }
  }

  // Focus / Switch to <app> (and "show <folder>" for local folders)
  const focusM = s.match(
    /^(?:focus|switch\s+to|bring\s+up|show)\s+(?:the\s+|my\s+)?(.+?)(?:\s+(app|application|window|folder|directory))?$/i,
  );
  if (focusM) {
    const rawTarget = focusM[1].trim();
    const suffix = (focusM[2] || "").toLowerCase();
    if (suffix === "folder" || suffix === "directory") {
      const folder = resolveFolderTarget(rawTarget, homeDir);
      if (folder) {
        return {
          description: `Open ${folder[0]}`,
          folderPath: folder[1],
          steps: [],
        };
      }
    }
    const appName = resolveAppTarget(rawTarget, opts);
    if (appName) {
      return {
        description: `Switch to ${appName}`,
        windowOp: { do: "focus", app: appName },
        steps: [],
      };
    }
    if (/^show\b/i.test(s)) {
      const folder = resolveFolderTarget(rawTarget, homeDir);
      if (folder) {
        return {
          description: `Open ${folder[0]}`,
          folderPath: folder[1],
          steps: [],
        };
      }
    }
  }

  // -------------------------------------------------------------------------
  // 11. App, URL, Site Shorthand & Local Folder Launching
  // -------------------------------------------------------------------------
  const openM = s.match(
    /^(open|launch|start|go\s+to|visit|navigate\s+to|browse\s+to)\s+(?:up\s+)?(?:the\s+|my\s+)?(.+?)(?:\s+(app|application|folder|directory|website|site|in\s+browser))?$/i,
  );
  if (openM) {
    const verb = openM[1].toLowerCase();
    const rawTarget = openM[2].trim();
    const suffix = (openM[3] || "").toLowerCase();
    const targetLow = rawTarget.toLowerCase();
    const isWebVerb =
      verb === "go to" ||
      verb === "visit" ||
      verb === "navigate to" ||
      verb === "browse to" ||
      suffix === "website" ||
      suffix === "site" ||
      suffix === "in browser";

    // Explicit URL always wins
    const url = parseInstantUrl(rawTarget);
    if (url) {
      return {
        description: `Open ${url}`,
        url,
        steps: [],
      };
    }

    // Explicit folder suffix or well-known folder (keep "open music" app-first unless "folder" specified)
    const folder = resolveFolderTarget(rawTarget, homeDir);
    if (
      folder &&
      suffix !== "app" &&
      suffix !== "application" &&
      !isWebVerb &&
      (targetLow !== "music" || suffix === "folder" || suffix === "directory")
    ) {
      return {
        description: `Open ${folder[0]}`,
        folderPath: folder[1],
        steps: [],
      };
    }

    // Web verbs prefer site shorthands first
    if (isWebVerb && Object.hasOwn(INSTANT_SITE_SHORTHANDS, targetLow)) {
      const siteUrl = INSTANT_SITE_SHORTHANDS[targetLow];
      return {
        description: `Open ${rawTarget}`,
        url: siteUrl,
        steps: [],
      };
    }

    // Installed macOS app (takes precedence over site shorthands for "open Slack"/"open Spotify"!)
    if (suffix !== "folder" && suffix !== "directory") {
      const appName = resolveAppTarget(rawTarget, opts);
      if (appName) {
        return {
          description: `Open ${appName}`,
          macApp: appName,
          steps: [{ action: "open", text: appName }],
        };
      }
    }

    // Fallback to everyday site shorthands (gmail, github, youtube, docs, hacker news, etc.)
    if (
      suffix !== "app" &&
      suffix !== "application" &&
      suffix !== "folder" &&
      suffix !== "directory" &&
      Object.hasOwn(INSTANT_SITE_SHORTHANDS, targetLow)
    ) {
      const siteUrl = INSTANT_SITE_SHORTHANDS[targetLow];
      return {
        description: `Open ${rawTarget}`,
        url: siteUrl,
        steps: [],
      };
    }

    // Fallback for "open music" when Music app isn't resolved
    if (folder && suffix !== "app" && suffix !== "application") {
      return {
        description: `Open ${folder[0]}`,
        folderPath: folder[1],
        steps: [],
      };
    }
  }

  return null;
}

// ============================================================================
// Tier B: Hybrid Fast-Fill (Deterministic Automation + 1 Text-Only LLM Call)
// ============================================================================
const HYBRID_BLOCKED_LEADING =
  /^(?:send|submit|post|publish|tweet|email|mail|message|dm|text|delete|remove|trash|close|quit|exit|pay|buy|purchase|clear|erase|format|kill|shutdown|shut\s+down|restart|reboot|lock(?:\s+(?:the|my))?\s+screen)\b/i;

const HYBRID_MULTI_CLAUSE =
  /\band\s+then\b|\bthen\s+(?:open|click|press|scroll|switch|go\s+to|navigate|close|quit|delete|send|submit|post|publish|upload|attach|save|search|run|execute)\b|;\s*(?:open|click|press|scroll|switch|go|navigate|close|quit|delete|send|submit|post|publish|then|run)\b|\band\s+(?:send|submit|post|publish|click\s+send|hit\s+send|press\s+send|email\s+it|mail\s+it|delete|remove|close|quit|open\s+[A-Z]|run\s+it|execute\s+it)\b/i;

// Complex desktop, coding, visual, or web tasks stay routed to the full autonomous agent.
const HYBRID_AGENT_CUES =
  /\b(?:python\s+script|bash\s+script|shell\s+script|js\s+script|javascript\s+script|swift\s+script|node\s+script|script\s+to|program\s+to|program\s+that|run\s+it|execute|compile|recompile|build\s+the|unit\s+test|refactor|pull\s+request|git\s+commit|terminal|command\s+line|overleaf|latex|spreadsheet|slide\s+deck|powerpoint|keynote|diagram|flowchart|excalidraw|figma|whiteboard|canvas|click\s+|scroll\s+|drag\s+|navigate\s+to|open\s+(?:chrome|safari|slack|notes|finder|terminal)|search\s+(?:the\s+web|online|google|arxiv)|latest\s+news|current\s+price|weather\b|forecast\b|on\s+(?:my|the)\s+screen|what(?:'s| is)\s+on\s+(?:my|the)\s+screen|menu\s+bar)\b/i;

const PROSE_NOTE_KINDS =
  /\b(?:thank[- ]you|welcome|apology|farewell|birthday|congratulations?|love|cover|release|handoff|meeting|follow[- ]up|sick|out[- ]of[- ]office|sympathy|get[- ]well)\s+notes?\b/i;

function isHybridBlocked(s) {
  if (!s || s.length < 3 || s.length > 600) return true;
  if (HYBRID_BLOCKED_LEADING.test(s)) return true;
  if (HYBRID_MULTI_CLAUSE.test(s)) return true;
  return false;
}

function parseHybridCommand(rawText, opts = {}) {
  if (typeof rawText !== "string") return null;
  const s = commandText(rawText)
    .trim()
    .replace(
      /^(?:(?:uh+|um+|okay|ok|please|can you|could you|would you|just)\s+)+/i,
      "",
    )
    .replace(/\s+(?:please|for me|right now)[.!]*$/i, "")
    .replace(/[.!]+$/, "")
    .trim();

  if (isHybridBlocked(s)) return null;
  // Never hijack anything Tier A already handles deterministically
  if (parseInstantCommand(rawText, opts) !== null) return null;

  const homeDir = opts.homeDir || os.homedir();
  const frontApp = String(opts.frontApp || "");
  const frontUrl = String(opts.frontUrl || opts.url || "");
  const frontTitle = String(opts.frontTitle || "");

  // -------------------------------------------------------------------------
  // Mode 1: email_draft (NEVER auto-sends!)
  // -------------------------------------------------------------------------
  const emailM = s.match(
    /^(?:draft|write|compose)\s+(?:a\s+|an\s+)?(?:(short|brief|quick|polite|formal|casual|friendly|professional)\s+)?e?-?mail\s+(?:in\s+gmail\s+|on\s+gmail\s+|via\s+gmail\s+)?to\s+(.+?)(?:\s+(?:about|regarding|concerning|saying|with\s+subject|for)\s+(.+))?$/i,
  );
  if (emailM) {
    const tone = (emailM[1] || "").toLowerCase();
    let recipient = emailM[2].trim();
    let topic = (emailM[3] || "").trim();
    let preferGmail = /\b(?:in|on|via)\s+gmail\b/i.test(s);
    recipient = recipient.replace(/\s+(?:in|on|via)\s+gmail$/i, "").trim();
    topic = topic.replace(/\s+(?:in|on|via)\s+gmail$/i, "").trim();
    if (
      !preferGmail &&
      (isKnownBrowserApp(frontApp) &&
        (/mail\.google\.com|\bgmail\b/i.test(frontUrl) ||
          /\bgmail\b/i.test(frontTitle)))
    ) {
      preferGmail = true;
    }
    if (recipient && recipient.length <= 120) {
      return {
        mode: "email_draft",
        description: `Draft email to ${recipient}`,
        recipient,
        topic,
        tone,
        preferGmail,
        raw: s,
      };
    }
  }

  // -------------------------------------------------------------------------
  // Mode 2: reply_draft (NEVER auto-sends!)
  // -------------------------------------------------------------------------
  const replyM = s.match(
    /^(?:draft|write|compose)\s+(?:a\s+|an\s+)?(?:(short|brief|quick|polite|formal|casual|friendly|professional)\s+)?(?:reply|response)(?:\s+(?:to\s+(?:this|my\s+clipboard|the\s+clipboard|clipboard|selection)))?(?:\s+(?:saying|to\s+say|about|that|with|explaining)\s+(.+))?$/i,
  );
  if (replyM) {
    const tone = (replyM[1] || "").toLowerCase();
    const intent = (replyM[2] || "").trim();
    const source = /\bclipboard\b/i.test(s) ? "clipboard" : "selection";
    return {
      mode: "reply_draft",
      description: intent ? `Draft reply (${intent.slice(0, 40)})` : "Draft reply",
      tone,
      intent,
      source,
      raw: s,
    };
  }

  // -------------------------------------------------------------------------
  // Mode 3: create_file (strictly sanitized single-level text file in allowed dir)
  // -------------------------------------------------------------------------
  const fileM1 = s.match(
    /^(?:create|write|generate|make)\s+(?:a\s+)?(?:new\s+)?(markdown|md|text|txt|json|csv|html)\s+file\s+(?:(?:called|named)\s+)?["']?([^\s"']+?)["']?(?:\s+(?:on|in)\s+(?:my\s+|the\s+)?(desktop|downloads|documents)(?:\s+folder)?)?\s+(?:about|with|for|containing|on|summarizing)\s+(.+)$/i,
  );
  const fileM2 = !fileM1
    ? s.match(
        /^(?:create|write|generate|make)\s+(?:a\s+)?(?:new\s+)?file\s+(?:(?:called|named)\s+)?["']?([^\s"']+\.[a-z0-9]{1,5})["']?(?:\s+(?:on|in)\s+(?:my\s+|the\s+)?(desktop|downloads|documents)(?:\s+folder)?)?\s+(?:about|with|for|containing|on|summarizing)\s+(.+)$/i,
      )
    : null;
  const fileM3 = !fileM1 && !fileM2
    ? s.match(
        /^(?:create|write|generate|make)\s+(?:a\s+)?(?:new\s+)?(markdown|md|text|txt|json|csv|html)\s+file\s+(?:on|in)\s+(?:my\s+|the\s+)?(desktop|downloads|documents)(?:\s+folder)?\s+(?:called|named)\s+["']?([^\s"']+?)["']?\s+(?:about|with|for|containing|on|summarizing)\s+(.+)$/i,
      )
    : null;

  if (fileM1 || fileM2 || fileM3) {
    let rawName, rawDir, topic, kind;
    if (fileM1) {
      kind = fileM1[1].toLowerCase();
      rawName = fileM1[2];
      rawDir = fileM1[3] || "desktop";
      topic = fileM1[4].trim();
    } else if (fileM2) {
      kind = "";
      rawName = fileM2[1];
      rawDir = fileM2[2] || "desktop";
      topic = fileM2[3].trim();
    } else {
      kind = fileM3[1].toLowerCase();
      rawDir = fileM3[2];
      rawName = fileM3[3];
      topic = fileM3[4].trim();
    }
    const defaultExt =
      kind === "markdown" || kind === "md"
        ? ".md"
        : kind === "json"
          ? ".json"
          : kind === "csv"
            ? ".csv"
            : kind === "html"
              ? ".html"
              : ".txt";
    let fileName = rawName.trim();
    if (!path.extname(fileName)) fileName += defaultExt;
    const ext = path.extname(fileName).toLowerCase();
    if (!SAFE_TEXT_EXTENSIONS.has(ext)) return null;
    const safe = resolveSafeUserPath(fileName, rawDir, homeDir);
    if (!safe || !topic) return null;
    return {
      mode: "create_file",
      description: `Create ${safe.name} in ${safe.dirLabel}`,
      fileName: safe.name,
      filePath: safe.fullPath,
      baseDir: safe.baseDir,
      dirLabel: safe.dirLabel,
      ext,
      topic,
      raw: s,
    };
  }

  // -------------------------------------------------------------------------
  // Mode 4: create_note (requires topic; never steals "thank you note here" or "create a new note in Notes")
  // -------------------------------------------------------------------------
  const pasteHereCue =
    /\s+(?:(?:right\s+)?here|in\s+here|at\s+(?:the\s+|my\s+)?(?:cursor|caret)|(?:in|into)\s+(?:this|the)\s+(?:text\s*)?(?:box|field|input|editor|textarea|document|doc|message|chat|composer|reply\s+box|window)|and\s+paste(?:\s+(?:it|here))?)$/i;
  const endsHere = pasteHereCue.test(s);
  if (!endsHere && !PROSE_NOTE_KINDS.test(s)) {
    const noteM = s.match(
      /^(?:create|make|write|draft|generate)\s+(?:a\s+)?(?:new\s+|quick\s+)?note\s+(?:about|on|for|with|of|titled|called|summarizing)\s+(.+)$/i,
    );
    if (noteM) {
      const topic = noteM[1].trim();
      if (topic && !HYBRID_AGENT_CUES.test(topic)) {
        return {
          mode: "create_note",
          description: `Create note about ${topic.slice(0, 50)}`,
          topic,
          raw: s,
        };
      }
    }
  }

  // -------------------------------------------------------------------------
  // Mode 5: summarize_clipboard (read clipboard or selection -> answer directly)
  // -------------------------------------------------------------------------
  const sumM = s.match(
    /^(?:summari[sz]e|explain|tl;?dr|give\s+me\s+(?:a\s+)?(?:brief\s+|quick\s+|short\s+)?summary\s+of|(?:list\s+)?(?:the\s+)?key\s+(?:points|takeaways)\s+(?:of|from))\s+(?:(my\s+clipboard|the\s+clipboard|clipboard)|(this|that|selection|the\s+selection|selected\s+text|this\s+(?:text|paragraph|passage|article|section|email|message)))(?:\s+(.+))?$/i,
  );
  const sumBare = !sumM && /^(?:summari[sz]e|tl;?dr)$/i.test(s);
  if (sumM || sumBare) {
    const isClip = Boolean(sumM && sumM[1]);
    const extra = (sumM?.[3] || "").trim();
    if (!HYBRID_AGENT_CUES.test(extra)) {
      return {
        mode: "summarize_clipboard",
        source: isClip ? "clipboard" : "selection",
        description: isClip ? "Summarize clipboard" : "Summarize selection",
        instruction: s,
        raw: s,
      };
    }
  }

  // -------------------------------------------------------------------------
  // Mode 6: transform_selection / transform_clipboard (read -> 1 LLM -> paste)
  // -------------------------------------------------------------------------
  const hasCodeFileMention =
    /\.(?:js|cjs|mjs|ts|tsx|jsx|py|swift|rs|go|java|cpp|c|h|rb|php|sh|zsh|bash|sql|css|scss|vue|svelte)\b|\b(?:src|repo|codebase|function|class|component|bug|unit\s+test)\b/i.test(
      s,
    );
  if (!hasCodeFileMention && !HYBRID_AGENT_CUES.test(s)) {
    const isTransform =
      /^(?:rewrite|rephrase|reword|polish|proofread|shorten|condense|simplify|bulletize)\b/i.test(
        s,
      ) ||
      /^(?:fix|correct)\s+(?:the\s+)?(?:grammar|spelling|typos|punctuation)(?:\s+(?:of|in|for|on)\s+(?:this|my\s+clipboard|the\s+clipboard|clipboard|selection|the\s+selection|selected\s+text|this\s+\w+))?$/i.test(
        s,
      ) ||
      /^(?:make)\s+(?:(?:this|my\s+clipboard|the\s+clipboard|clipboard|selection|the\s+selection|selected\s+text)\s+)?(?:more\s+)?(?:formal|casual|concise|shorter|longer|professional|friendly|friendlier|polite|clear|clearer|simpler|punchier)\b/i.test(
        s,
      ) ||
      /^(?:turn|convert)\s+(?:(?:this|my\s+clipboard|the\s+clipboard|clipboard|selection|the\s+selection|selected\s+text)\s+)?into\s+(?:bullet\s+points?|a\s+(?:bulleted\s+|numbered\s+)?list|a\s+table|a\s+paragraph|plain\s+text|markdown)\b/i.test(
        s,
      ) ||
      /^(?:expand|elaborate\s+on)\s+(?:this|my\s+clipboard|the\s+clipboard|clipboard|selection|the\s+selection|selected\s+text|this\s+(?:text|paragraph|sentence|point|draft))\b/i.test(
        s,
      ) ||
      /^translate\s+(?:(?:this|that|it|selection|the\s+selection|selected\s+text|my\s+clipboard|the\s+clipboard|clipboard|this\s+(?:text|paragraph|sentence|message|email))\s+)?(?:to|into)\s+[a-zA-Z]+$/i.test(
        s,
      );

    if (isTransform) {
      const isClip = /\bclipboard\b/i.test(s);
      return {
        mode: isClip ? "transform_clipboard" : "transform_selection",
        source: isClip ? "clipboard" : "selection",
        description: isClip ? `Transform clipboard` : `Transform selection`,
        instruction: s,
        raw: s,
      };
    }
  }

  // -------------------------------------------------------------------------
  // Mode 7: paste_here ("write / draft / compose / generate <description> <in-place/paste cue>")
  // Requires an explicit in-place or paste cue so ordinary panel Q&A / live-typing
  // prompts like "write a sentence" stay `{ kind: "answer" }` and never paste unexpectedly.
  // -------------------------------------------------------------------------
  const pasteM = s.match(
    /^(?:write|draft|compose|generate)\s+(.+)$/i,
  );
  if (pasteM && endsHere) {
    const rawDesc = pasteM[1].trim();
    const cleanedDesc = rawDesc.replace(pasteHereCue, "").trim();
    // Do NOT hijack app-targeted commands ("write a reminder in Notes"),
    // file/code-agent prompts ("write a python script..."), or empty descriptions.
    const blockedTarget =
      HYBRID_AGENT_CUES.test(s) ||
      /^(?:in|into|on|to)\s+/i.test(cleanedDesc) ||
      /\.\.[/\\]|^(?:a\s+)?(?:new\s+)?(?:[a-z]+\s+)?file\b/i.test(cleanedDesc) ||
      /\b(?:a\s+)?(?:python|bash|shell|swift|javascript|typescript|rust|go|c\+\+|java|sql|regex)\s+(?:script|program|code|snippet|function|query)\b/i.test(
        cleanedDesc,
      ) ||
      /\b(?:reminder|calendar\s+event)\b/i.test(cleanedDesc);

    if (cleanedDesc.length >= 3 && !blockedTarget) {
      return {
        mode: "paste_here",
        description: `Draft and paste: ${cleanedDesc.slice(0, 50)}`,
        prompt: cleanedDesc,
        raw: s,
      };
    }
  }

  return null;
}

// ============================================================================
// Tier B Executor: 1 Fast Text-Only LLM Call + Deterministic Host Execution
// ============================================================================
function stripCodeFences(text) {
  const s = String(text || "").trim();
  const m = s.match(/^```[a-zA-Z0-9_-]*\r?\n([\s\S]*?)\r?\n?```$/);
  return m ? m[1].trim() : s;
}

function parseJsonObject(raw) {
  const cleaned = stripCodeFences(raw);
  try {
    const parsed = JSON.parse(cleaned);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed;
    }
  } catch {}
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start >= 0 && end > start) {
    try {
      const parsed = JSON.parse(cleaned.slice(start, end + 1));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed;
      }
    } catch {}
  }
  return null;
}

function checkAborted(signal) {
  if (signal?.aborted) {
    throw signal.reason instanceof Error ? signal.reason : Error("Cancelled");
  }
}

async function callFastTextLLM(ctx, systemPrompt, userPrompt, maxTokens = 900) {
  checkAborted(ctx.signal);
  if (typeof ctx.host !== "function") {
    throw Error("Host inference channel is unavailable.");
  }
  const res = await ctx.host("inference", {
    body: {
      model: ctx.model,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userPrompt },
      ],
      max_tokens: maxTokens,
      reasoning_effort: "none",
      stream: false,
    },
  });
  checkAborted(ctx.signal);
  const content =
    res?.json?.choices?.[0]?.message?.content ??
    res?.choices?.[0]?.message?.content ??
    (typeof res?.text === "string" ? res.text : "");
  if (typeof content !== "string" || !content.trim()) {
    throw Error("No answer received. Try a shorter request.");
  }
  return content.trim();
}

async function readClipboardSafe(ctx) {
  checkAborted(ctx.signal);
  const res = await ctx.host("clipboard", { do: "read" });
  checkAborted(ctx.signal);
  if (res && typeof res === "object") {
    if (res.ok === false) {
      return {
        ok: false,
        blocked: /api\s*key|secret|refused/i.test(String(res.error || "")),
        error: res.error || "Could not read clipboard.",
        text: "",
      };
    }
    const text =
      typeof res.text === "string"
        ? res.text
        : typeof res.content === "string"
          ? res.content
          : "";
    if (containsApiKeyOrSecret(text)) {
      return {
        ok: false,
        blocked: true,
        error: "Clipboard contains an API key, so Zip refused to read it.",
        text: "",
      };
    }
    return { ok: true, blocked: false, text: text.slice(0, 24000) };
  }
  if (typeof res === "string") {
    if (containsApiKeyOrSecret(res)) {
      return {
        ok: false,
        blocked: true,
        error: "Clipboard contains an API key, so Zip refused to read it.",
        text: "",
      };
    }
    return { ok: true, blocked: false, text: res.slice(0, 24000) };
  }
  return { ok: true, blocked: false, text: "" };
}

async function readSelectionOrClipboard(source, ctx) {
  checkAborted(ctx.signal);
  if (source === "selection") {
    if (typeof ctx.readSelection === "function") {
      const txt = String((await ctx.readSelection()) || "");
      if (containsApiKeyOrSecret(txt)) {
        return {
          ok: false,
          blocked: true,
          error: "Selection contains an API key, so Zip refused to read it.",
          text: "",
        };
      }
      return { ok: true, blocked: false, text: txt.slice(0, 24000) };
    }
    if (
      typeof ctx.native?.driver?.press === "function" &&
      ctx.native?.permitted?.() !== false
    ) {
      try {
        await ctx.native.driver.press("primary+c", ctx.signal);
        const waitMs =
          typeof ctx.copyDelayMs === "number" ? ctx.copyDelayMs : 55;
        if (waitMs > 0) {
          await pause(waitMs, undefined, { signal: ctx.signal });
        }
      } catch (err) {
        if (ctx.signal?.aborted) throw err;
      }
    }
  }
  return readClipboardSafe(ctx);
}

function buildEmailDraftUrl({ recipient, subject, body, preferGmail }) {
  const cleanRecipient = String(recipient || "")
    .replace(/[\r\n]/g, "")
    .trim();
  const cleanSubject = String(subject || "")
    .replace(/[\r\n]+/g, " ")
    .trim();
  const cleanBody = String(body || "").trim();

  if (preferGmail) {
    return (
      "https://mail.google.com/mail/?view=cm&fs=1" +
      `&to=${encodeURIComponent(cleanRecipient)}` +
      `&su=${encodeURIComponent(cleanSubject)}` +
      `&body=${encodeURIComponent(cleanBody)}`
    );
  }
  const safeTo = /^[^\s@?#&/\\]+@[^\s@?#&/\\]+\.[^\s@?#&/\\]+$/.test(
    cleanRecipient,
  )
    ? cleanRecipient
    : encodeURIComponent(cleanRecipient);
  return `mailto:${safeTo}?subject=${encodeURIComponent(cleanSubject)}&body=${encodeURIComponent(cleanBody)}`;
}

async function openUrlViaCtx(url, ctx) {
  checkAborted(ctx.signal);
  if (typeof ctx.openUrl === "function") {
    await ctx.openUrl(url);
    return;
  }
  if (typeof ctx.native?.openUrl === "function") {
    await ctx.native.openUrl(url);
    return;
  }
  if (process.platform === "darwin") {
    const execAsync = ctx.execFileAsync || defaultExecFileAsync;
    await execAsync("/usr/bin/open", [url], {
      timeout: 8000,
      signal: ctx.signal,
    });
    return;
  }
  throw Error("Could not open URL.");
}

function writeUniqueSafeFile(plan, content) {
  const homeDir = path.dirname(plan.baseDir);
  const verified = resolveSafeUserPath(plan.fileName, plan.dirLabel, homeDir);
  if (!verified || verified.fullPath !== plan.filePath) {
    throw Error("Refused to write outside allowed user directories.");
  }
  const ext = path.extname(verified.name).toLowerCase();
  if (!SAFE_TEXT_EXTENSIONS.has(ext)) {
    throw Error("Unsupported file type.");
  }
  fs.mkdirSync(verified.baseDir, { recursive: true });
  const stem = verified.name.slice(0, verified.name.length - ext.length);
  for (let i = 1; i <= 99; i++) {
    const candidateName = i === 1 ? verified.name : `${stem}-${i}${ext}`;
    const candidatePath = path.resolve(verified.baseDir, candidateName);
    if (path.dirname(candidatePath) !== verified.baseDir) {
      throw Error("Refused unsafe path.");
    }
    try {
      fs.writeFileSync(candidatePath, content, { encoding: "utf8", flag: "wx" });
      return candidatePath;
    } catch (err) {
      if (err && err.code === "EEXIST") continue;
      throw err;
    }
  }
  throw Error(`File "${verified.name}" already exists.`);
}

async function executeHybridCommand(plan, ctx = {}) {
  if (!plan || typeof plan !== "object" || !plan.mode) {
    return { fallbackToAgent: true, reason: "invalid_plan" };
  }
  const emit = typeof ctx.emit === "function" ? ctx.emit : () => {};
  const reanchorLock =
    typeof ctx.reanchorLock === "function" ? ctx.reanchorLock : () => {};
  checkAborted(ctx.signal);

  switch (plan.mode) {
    case "paste_here": {
      emit("progress", { text: "Drafting text…", step: 1 });
      const raw = await callFastTextLLM(
        ctx,
        "You are Zip, a fast writing assistant. Output ONLY the exact requested text ready to paste directly into the user's cursor. No preamble, no explanations, no surrounding quotes, and no markdown code fences.",
        plan.prompt || plan.raw,
      );
      const output = stripCodeFences(raw);
      if (!output) {
        return { fallbackToAgent: true, reason: "empty_generation" };
      }
      emit("progress", { text: "Pasting draft…", step: 2 });
      await ctx.host("paste", { text: output });
      return {
        text: "Pasted draft.",
        local: false,
        hybrid: true,
        applied: 1,
        output,
      };
    }

    case "transform_selection":
    case "transform_clipboard": {
      emit("progress", {
        text:
          plan.source === "clipboard"
            ? "Reading clipboard…"
            : "Reading selection…",
        step: 1,
      });
      const src = await readSelectionOrClipboard(plan.source, ctx);
      if (src.blocked) {
        return {
          text: src.error,
          local: false,
          hybrid: true,
          applied: 0,
          blocked: true,
        };
      }
      if (!src.ok || !src.text.trim()) {
        return { fallbackToAgent: true, reason: "empty_source" };
      }
      emit("progress", { text: "Rewriting text…", step: 2 });
      const raw = await callFastTextLLM(
        ctx,
        "You are Zip, a fast text editor. Apply the user's requested transformation to the provided text. Output ONLY the final transformed text ready to paste. No preamble, no explanations, no surrounding quotes, and no markdown code fences.",
        `Instruction: ${plan.instruction}\n\nText:\n${src.text}`,
      );
      const output = stripCodeFences(raw);
      if (!output) {
        return { fallbackToAgent: true, reason: "empty_generation" };
      }
      emit("progress", { text: "Pasting updated text…", step: 3 });
      await ctx.host("paste", { text: output });
      return {
        text: `${plan.description}.`,
        local: false,
        hybrid: true,
        applied: 1,
        output,
      };
    }

    case "summarize_clipboard": {
      emit("progress", {
        text:
          plan.source === "clipboard"
            ? "Reading clipboard…"
            : "Reading selection…",
        step: 1,
      });
      const src = await readSelectionOrClipboard(plan.source, ctx);
      if (src.blocked) {
        return {
          text: src.error,
          local: false,
          hybrid: true,
          applied: 0,
          blocked: true,
        };
      }
      if (!src.ok || !src.text.trim()) {
        return { fallbackToAgent: true, reason: "empty_source" };
      }
      emit("progress", { text: "Summarizing…", step: 2 });
      const raw = await callFastTextLLM(
        ctx,
        "You are Zip. Provide a concise, clear, accurate answer or summary based strictly on the provided text. Keep it brief and directly useful.",
        `Request: ${plan.instruction}\n\nText:\n${src.text}`,
      );
      return {
        text: stripCodeFences(raw),
        local: false,
        hybrid: true,
        applied: 0,
      };
    }

    case "email_draft": {
      emit("progress", { text: `Drafting email to ${plan.recipient}…`, step: 1 });
      const toneHint = plan.tone ? `Tone: ${plan.tone}. ` : "";
      const topicHint = plan.topic
        ? `Topic: ${plan.topic}`
        : "Topic: brief friendly check-in";
      const raw = await callFastTextLLM(
        ctx,
        'You are Zip. Draft an email and reply with ONLY valid JSON: {"subject":"...","body":"..."}. No markdown fences, no commentary. Keep the email concise, clear, and ready for the user to review before sending.',
        `Recipient: ${plan.recipient}\n${toneHint}${topicHint}`,
      );
      const parsed = parseJsonObject(raw);
      let subject = "";
      let body = "";
      if (parsed && typeof parsed.body === "string") {
        subject = String(parsed.subject || plan.topic || "Hello").trim();
        body = parsed.body.trim();
      } else {
        const cleaned = stripCodeFences(raw);
        const subjLine = cleaned.match(/^subject:\s*(.+)$/im);
        if (subjLine) {
          subject = subjLine[1].trim();
          body = cleaned.replace(/^subject:\s*.+\r?\n*/im, "").trim();
        } else {
          subject = plan.topic || "Hello";
          body = cleaned;
        }
      }
      if (!body) {
        return { fallbackToAgent: true, reason: "empty_generation" };
      }
      const url = buildEmailDraftUrl({
        recipient: plan.recipient,
        subject,
        body,
        preferGmail: Boolean(plan.preferGmail),
      });
      emit("progress", { text: "Opening email draft…", step: 2 });
      await openUrlViaCtx(url, ctx);
      reanchorLock();
      return {
        text: `Opened email draft to ${plan.recipient} (not sent). Subject: "${subject}"`,
        local: false,
        hybrid: true,
        applied: 1,
        url,
        subject,
        body,
      };
    }

    case "create_note": {
      emit("progress", { text: "Drafting note…", step: 1 });
      const raw = await callFastTextLLM(
        ctx,
        'You are Zip. Write a clean, well-structured Apple Note and reply with ONLY valid JSON: {"title":"...","body":"..."}. No markdown code fences, no extra text.',
        `Create a note about: ${plan.topic}`,
      );
      const parsed = parseJsonObject(raw);
      let title = "";
      let body = "";
      if (parsed && typeof parsed.body === "string") {
        title = String(parsed.title || plan.topic).trim().slice(0, 120);
        body = parsed.body.trim();
      } else {
        const cleaned = stripCodeFences(raw);
        const lines = cleaned.split(/\r?\n/);
        title = (lines[0] || plan.topic).replace(/^#+\s*/, "").trim().slice(0, 120);
        body = lines.slice(1).join("\n").trim() || cleaned;
      }
      if (!body) {
        return { fallbackToAgent: true, reason: "empty_generation" };
      }
      emit("progress", { text: `Saving note "${title}"…`, step: 2 });
      const res = await ctx.host("system", {
        do: "create_note",
        title,
        body,
      });
      if (res?.ok === false) {
        throw Error(res.error || "Could not create note.");
      }
      return {
        text: res?.summary || `Created note "${title}".`,
        local: false,
        hybrid: true,
        applied: 1,
        title,
        body,
      };
    }

    case "create_file": {
      emit("progress", { text: `Generating ${plan.fileName}…`, step: 1 });
      const raw = await callFastTextLLM(
        ctx,
        `You are Zip. Generate clean, complete content for a ${plan.ext} file. Output ONLY the file contents — no preamble, no explanation, and no surrounding triple-backtick code fences.`,
        `File name: ${plan.fileName}\nTopic: ${plan.topic}`,
      );
      const content = stripCodeFences(raw);
      if (!content) {
        return { fallbackToAgent: true, reason: "empty_generation" };
      }
      emit("progress", { text: `Saving ${plan.fileName}…`, step: 2 });
      const finalPath = writeUniqueSafeFile(plan, content);
      try {
        if (typeof ctx.revealFile === "function") {
          await ctx.revealFile(finalPath);
        } else if (process.platform === "darwin") {
          const execAsync = ctx.execFileAsync || defaultExecFileAsync;
          await execAsync("/usr/bin/open", ["-R", finalPath], {
            timeout: 5000,
            signal: ctx.signal,
          });
        }
      } catch {}
      reanchorLock();
      return {
        text: `Created ${path.basename(finalPath)} in ${plan.dirLabel}.`,
        local: false,
        hybrid: true,
        applied: 1,
        filePath: finalPath,
      };
    }

    case "reply_draft": {
      emit("progress", { text: "Reading message context…", step: 1 });
      const src = await readSelectionOrClipboard(plan.source, ctx);
      if (src.blocked) {
        return {
          text: src.error,
          local: false,
          hybrid: true,
          applied: 0,
          blocked: true,
        };
      }
      const contextText = src.ok ? src.text.trim() : "";
      if (!contextText && !plan.intent) {
        return { fallbackToAgent: true, reason: "missing_context" };
      }
      emit("progress", { text: "Drafting reply…", step: 2 });
      const toneHint = plan.tone ? `Tone: ${plan.tone}.\n` : "";
      const intentHint = plan.intent
        ? `User's reply intent: ${plan.intent}\n`
        : "Write a concise, natural reply.\n";
      const contextBlock = contextText
        ? `\nIncoming message to reply to:\n${contextText}`
        : "";
      const raw = await callFastTextLLM(
        ctx,
        "You are Zip. Draft a concise, natural reply ready to paste into a message or email box. Output ONLY the reply text — no subject line, no preamble, no quotes, and no markdown fences.",
        `${toneHint}${intentHint}${contextBlock}`,
      );
      const output = stripCodeFences(raw);
      if (!output) {
        return { fallbackToAgent: true, reason: "empty_generation" };
      }
      emit("progress", { text: "Pasting reply draft…", step: 3 });
      await ctx.host("paste", { text: output });
      return {
        text: "Pasted reply draft (not sent).",
        local: false,
        hybrid: true,
        applied: 1,
        output,
      };
    }

    default:
      return { fallbackToAgent: true, reason: "unknown_mode" };
  }
}

module.exports = {
  parseInstantCommand,
  parseHybridCommand,
  executeHybridCommand,
  findInstalledMacApp,
  isKnownBrowserApp,
  parseInstantUrl,
  safeCalculate,
  INSTANT_SITE_SHORTHANDS,
  // Auxiliary exports for testing & integration
  commandText,
  stripCodeFences,
  resolveSafeUserPath,
  containsApiKeyOrSecret,
  INSTANT_FORBIDDEN,
};
