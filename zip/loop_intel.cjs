// Pure, 100%-general local intelligence modules for Zip's autonomous agent loop:
// - buildScreenReceipt: compact structured AX / DOM pre-vs-post diff
// - evaluateFinishGate: local false-victory guard (modals, label mismatch, zero-diff mutations)
// - createLoopBreaker: 1..4-step (state, semanticAction) cycle detector immune to jitter & AX ID renumbering
// - createGivenPointsTracker: stale coordinate rescaler when display/window bounds shift
// - shouldSkipTurn0NativeScreenshot: content-heavy native Mac app screenshot policy
// - redactSecrets: fast ASCII-prefiltered secret & Luhn payment card redactor
"use strict";

// ---------------------------------------------------------------------------
// 1. Privacy Shield (JS defense-in-depth mirror of PrivacyShield.swift)
// ---------------------------------------------------------------------------

const FUSED_SECRET_RE = new RegExp(
  [
    // Full PEM private key blocks (multi-line or truncated to EOF)
    "-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\\s\\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)",
    // Credentialed URLs (postgres://user:pass@, https://user:pass@)
    "(?:postgres|postgresql|mysql|mongodb(?:\\+srv)?|redis|amqp|https?):\\/\\/[^:\\s/@]+:[^@\\s/]+@",
    // Fireworks API keys
    "(?<![A-Za-z0-9_])fw_[A-Za-z0-9_\\-]{16,}",
    // OpenAI / Anthropic / OpenRouter / Stripe sk- keys (avoid word-suffix like "task-management-overview")
    "sk-(?:ant-|proj-|live-|test-|or-v1-)[A-Za-z0-9_\\-]{16,}",
    "(?<![A-Za-z0-9_])sk-[A-Za-z0-9_\\-]{16,}",
    // Stripe live/test & webhook secrets
    "(?<![A-Za-z0-9_])(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}",
    "(?<![A-Za-z0-9_])whsec_[A-Za-z0-9]{16,}",
    // GitHub classic & fine-grained tokens
    "(?<![A-Za-z0-9_])gh[pousr]_[A-Za-z0-9]{20,}",
    "(?<![A-Za-z0-9_])github_pat_[A-Za-z0-9_]{22,}",
    // GitLab / HuggingFace / npm / PyPI / Vercel / Groq / xAI
    "(?<![A-Za-z0-9_])glpat-[A-Za-z0-9_\\-]{20,}",
    "(?<![A-Za-z0-9_])hf_[A-Za-z0-9]{20,}",
    "(?<![A-Za-z0-9_])npm_[A-Za-z0-9]{20,}",
    "(?<![A-Za-z0-9_])pypi-[A-Za-z0-9_\\-]{20,}",
    "(?<![A-Za-z0-9_])vck_[A-Za-z0-9_\\-]{20,}",
    "(?<![A-Za-z0-9_])gsk_[A-Za-z0-9]{20,}",
    "(?<![A-Za-z0-9_])xai-[A-Za-z0-9]{20,}",
    // Google / Gemini API keys
    "(?<![A-Za-z0-9_])AIza[0-9A-Za-z\\-_]{25,}",
    "(?<![A-Za-z0-9_])AQ\\.[A-Za-z0-9_\\-]{20,}",
    // AWS keys
    "AWS_SECRET_ACCESS_KEY\\s*[:=]\\s*['\"]?[A-Za-z0-9/+=]{32,}['\"]?",
    "(?<![A-Za-z0-9_])(?:AKIA|ASIA)[0-9A-Z]{16}(?![A-Za-z0-9_])",
    // Slack tokens
    "(?<![A-Za-z0-9_])xox[baprs]-[0-9A-Za-z\\-]{12,}",
    // Bearer / Basic auth headers
    "\\b(?:Bearer|Basic)\\s+[A-Za-z0-9\\-_\\.\\+/=]{16,}",
    // JWTs (header.payload.signature)
    "(?<![A-Za-z0-9_\\-])eyJ[A-Za-z0-9_\\-]{10,}\\.[A-Za-z0-9_\\-]{10,}\\.[A-Za-z0-9_\\-]{10,}",
    // US SSNs
    "(?<![\\d-])\\d{3}-\\d{2}-\\d{4}(?![\\d-])",
  ].join("|"),
  "g",
);

const DATA_IMAGE_URL_RE =
  /data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=\r\n]+/gi;

function isAsciiDigit(code) {
  return code >= 48 && code <= 57;
}

function isAsciiWs(code) {
  return (
    code === 32 ||
    code === 9 ||
    code === 10 ||
    code === 13 ||
    code === 11 ||
    code === 12
  );
}

function isWordBoundaryChar(text, idx) {
  if (idx < 0 || idx >= text.length) return false;
  const c = text.charCodeAt(idx);
  return (
    c === 95 || // '_'
    (c >= 65 && c <= 90) || // A-Z
    (c >= 97 && c <= 122) || // a-z
    (c >= 128 && /\p{L}/u.test(text[idx]))
  );
}

function matchesAt(text, idx, lit) {
  const n = lit.length;
  if (idx + n > text.length) return false;
  for (let j = 0; j < n; j++) {
    if (text.charCodeAt(idx + j) !== lit.charCodeAt(j)) return false;
  }
  return true;
}

/**
 * O(n) exact ASCII byte-signature prefilter (zero false negatives).
 * Skips ~99% of benign UI/DOM text without touching regex or Luhn.
 */
function scanSecretHint(text) {
  const len = text.length;
  if (len < 11) return { mayHavePattern: false, mayHaveCard: false };

  let cardRunDigits = 0;
  let maxCardRunDigits = 0;
  let ssnRunDigits = 0;
  let ssnRunHasDash = false;
  let mayHaveSsn = false;
  let hasScheme = false;
  let hasAt = false;
  let mayHavePattern = false;

  for (let i = 0; i < len; i++) {
    const c = text.charCodeAt(i);
    if (c >= 48 && c <= 57) {
      cardRunDigits++;
      if (cardRunDigits > maxCardRunDigits) maxCardRunDigits = cardRunDigits;
      ssnRunDigits++;
      if (ssnRunHasDash && ssnRunDigits >= 9) mayHaveSsn = true;
    } else if (c === 45) {
      // '-'
      if (ssnRunDigits > 0) ssnRunHasDash = true;
      if (!mayHavePattern && matchesAt(text, i, "-----BEGIN ")) {
        mayHavePattern = true;
      }
    } else if (c === 0x20 || c === 0xa0 || c === 0x202f) {
      // Card group separator (space / NBSP) preserves card run, ends SSN run
      ssnRunDigits = 0;
      ssnRunHasDash = false;
    } else {
      cardRunDigits = 0;
      ssnRunDigits = 0;
      ssnRunHasDash = false;
      if (c === 64) {
        // '@'
        hasAt = true;
      } else if (c === 58) {
        // ':'
        if (!hasScheme && matchesAt(text, i, "://")) hasScheme = true;
      } else if (!mayHavePattern) {
        switch (c) {
          case 0x66: // 'f' -> fw_
            if (matchesAt(text, i, "fw_")) mayHavePattern = true;
            break;
          case 0x73: // 's' -> sk-, sk_live_, sk_test_
            if (
              matchesAt(text, i, "sk-") ||
              matchesAt(text, i, "sk_live_") ||
              matchesAt(text, i, "sk_test_")
            ) {
              mayHavePattern = true;
            }
            break;
          case 0x72: // 'r' -> rk_live_, rk_test_
            if (
              matchesAt(text, i, "rk_live_") ||
              matchesAt(text, i, "rk_test_")
            ) {
              mayHavePattern = true;
            }
            break;
          case 0x77: // 'w' -> whsec_
            if (matchesAt(text, i, "whsec_")) mayHavePattern = true;
            break;
          case 0x67: // 'g' -> gh[pousr]_, github_pat_, glpat-, gsk_
            if (
              i + 3 < len &&
              text.charCodeAt(i + 1) === 0x68 &&
              text.charCodeAt(i + 3) === 0x5f
            ) {
              const c2 = text.charCodeAt(i + 2);
              if (
                c2 === 0x70 ||
                c2 === 0x6f ||
                c2 === 0x75 ||
                c2 === 0x73 ||
                c2 === 0x72
              ) {
                mayHavePattern = true;
              }
            } else if (
              matchesAt(text, i, "github_pat_") ||
              matchesAt(text, i, "glpat-") ||
              matchesAt(text, i, "gsk_")
            ) {
              mayHavePattern = true;
            }
            break;
          case 0x68: // 'h' -> hf_
            if (matchesAt(text, i, "hf_")) mayHavePattern = true;
            break;
          case 0x6e: // 'n' -> npm_
            if (matchesAt(text, i, "npm_")) mayHavePattern = true;
            break;
          case 0x70: // 'p' -> pypi-
            if (matchesAt(text, i, "pypi-")) mayHavePattern = true;
            break;
          case 0x76: // 'v' -> vck_
            if (matchesAt(text, i, "vck_")) mayHavePattern = true;
            break;
          case 0x41: // 'A' -> AIza, AKIA, ASIA, AQ., AWS_SECRET_ACCESS_KEY
            if (
              matchesAt(text, i, "AIza") ||
              matchesAt(text, i, "AKIA") ||
              matchesAt(text, i, "ASIA") ||
              matchesAt(text, i, "AQ.") ||
              matchesAt(text, i, "AWS_SECRET_ACCESS_KEY")
            ) {
              mayHavePattern = true;
            }
            break;
          case 0x78: // 'x' -> xox[baprs]-, xai-
            if (matchesAt(text, i, "xai-")) {
              mayHavePattern = true;
            } else if (
              i + 4 < len &&
              text.charCodeAt(i + 1) === 0x6f &&
              text.charCodeAt(i + 2) === 0x78 &&
              text.charCodeAt(i + 4) === 0x2d
            ) {
              const c3 = text.charCodeAt(i + 3);
              if (
                c3 === 0x62 ||
                c3 === 0x61 ||
                c3 === 0x70 ||
                c3 === 0x72 ||
                c3 === 0x73
              ) {
                mayHavePattern = true;
              }
            }
            break;
          case 0x42: // 'B' -> Bearer\s, Basic\s
            if (
              (matchesAt(text, i, "Bearer") &&
                i + 6 < len &&
                isAsciiWs(text.charCodeAt(i + 6))) ||
              (matchesAt(text, i, "Basic") &&
                i + 5 < len &&
                isAsciiWs(text.charCodeAt(i + 5)))
            ) {
              mayHavePattern = true;
            }
            break;
          case 0x65: // 'e' -> eyJ
            if (matchesAt(text, i, "eyJ")) mayHavePattern = true;
            break;
        }
      }
    }
    if (mayHavePattern && maxCardRunDigits >= 13) {
      return { mayHavePattern: true, mayHaveCard: true };
    }
  }

  if ((hasScheme && hasAt) || mayHaveSsn) {
    mayHavePattern = true;
  }
  return { mayHavePattern, mayHaveCard: maxCardRunDigits >= 13 };
}

function mightContainSecret(text) {
  if (typeof text !== "string" || text.length < 11) return false;
  if (text.startsWith("data:image/")) return false;
  const h = scanSecretHint(text);
  return h.mayHavePattern || h.mayHaveCard;
}

function passesLuhn(str) {
  let sum = 0;
  let alt = false;
  let count = 0;
  let firstDigit = -1;
  let allSame = true;
  for (let i = str.length - 1; i >= 0; i--) {
    const c = str.charCodeAt(i);
    if (c < 48 || c > 57) continue;
    let d = c - 48;
    if (firstDigit === -1) firstDigit = d;
    else if (d !== firstDigit) allSame = false;
    if (alt) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    alt = !alt;
    count++;
  }
  return count >= 13 && count <= 19 && !allSame && sum % 10 === 0;
}

function findCardRanges(text) {
  const len = text.length;
  const found = [];
  let i = 0;
  while (i < len) {
    if (!isAsciiDigit(text.charCodeAt(i))) {
      i++;
      continue;
    }
    const first = i;
    const groups = [];
    while (true) {
      const start = i;
      while (i < len && isAsciiDigit(text.charCodeAt(i))) i++;
      groups.push([start, i]);
      if (i + 1 < len) {
        const sep = text.charCodeAt(i);
        if (
          (sep === 0x20 || sep === 0x2d || sep === 0xa0 || sep === 0x202f) &&
          isAsciiDigit(text.charCodeAt(i + 1))
        ) {
          i++;
          continue;
        }
      }
      break;
    }
    if (i - first < 13) continue;
    for (let a = 0; a < groups.length; a++) {
      const last = lastCardGroup(text, groups, a);
      if (last !== -1) {
        found.push([groups[a][0], groups[last][1]]);
        a = last;
      }
    }
  }
  return found;
}

function lastCardGroup(text, groups, a) {
  const start = groups[a][0];
  if (isWordBoundaryChar(text, start - 1)) return -1;
  const d0 = text.charCodeAt(start) - 48;
  // Payment cards never start with 0, 1, or year prefixes 20/21.
  if (d0 === 0 || d0 === 1) return -1;
  if (d0 === 2 && start + 1 < text.length) {
    const d1 = text.charCodeAt(start + 1) - 48;
    if (d1 === 0 || d1 === 1) return -1;
  }
  // Never match digits immediately following a decimal point (e.g. 3.141592653589793).
  const isDecimal =
    start >= 2 &&
    text.charCodeAt(start - 1) === 46 &&
    isAsciiDigit(text.charCodeAt(start - 2));
  const firstLen = groups[a][1] - groups[a][0];
  // Real cards start with a 4+ digit group (4-4-4-4, 4-6-5, 4-6-4, 4-4-4-4-3, or unspaced 13-19 digits);
  // rejects calendar week rows ("23 24 25 26 27 28 29") and 2-digit tables ("41 11 11 11 11 11 11 11").
  if (firstLen < 4) return -1;
  let digits = 0;
  let isEven = true;
  let isLong = true;
  let end = -1;
  for (let b = a; b < groups.length && b - a < 5; b++) {
    const gLen = groups[b][1] - groups[b][0];
    if (digits + gLen > 19) break;
    digits += gLen;
    isEven = isEven && gLen === firstLen;
    isLong = isLong && (b === a || groups[b - 1][1] - groups[b - 1][0] >= 3);
    const upper = groups[b][1];
    if (
      digits >= 13 &&
      (isEven || isLong) &&
      !(isDecimal && b === a) &&
      !isWordBoundaryChar(text, upper) &&
      passesLuhn(text.slice(start, upper))
    ) {
      end = b;
    }
  }
  return end;
}

function redactPlainText(text) {
  const hint = scanSecretHint(text);
  if (!hint.mayHavePattern && !hint.mayHaveCard) return text;
  let out = text;
  if (hint.mayHavePattern) {
    FUSED_SECRET_RE.lastIndex = 0;
    out = out.replace(FUSED_SECRET_RE, "[REDACTED]");
  }
  if (hint.mayHaveCard) {
    const ranges = findCardRanges(out);
    if (ranges.length) {
      let built = "";
      let cursor = 0;
      for (const [s, e] of ranges) {
        built += out.slice(cursor, s) + "[REDACTED]";
        cursor = e;
      }
      out = built + out.slice(cursor);
    }
  }
  return out;
}

/**
 * Redacts API keys, JWTs, PEM keys, credentialed URLs, SSNs, and Luhn-valid payment cards.
 * Fast-returns unmodified text via ASCII prefilter and never alters base64 image data URLs.
 */
function redactSecrets(text) {
  if (typeof text !== "string" || text.length < 11) return text;
  if (text.startsWith("data:image/")) return text;
  if (text.includes("data:image/")) {
    DATA_IMAGE_URL_RE.lastIndex = 0;
    let out = "";
    let lastIdx = 0;
    let m;
    while ((m = DATA_IMAGE_URL_RE.exec(text)) !== null) {
      if (m.index > lastIdx) {
        out += redactPlainText(text.slice(lastIdx, m.index));
      }
      out += m[0];
      lastIdx = m.index + m[0].length;
    }
    if (lastIdx < text.length) {
      out += redactPlainText(text.slice(lastIdx));
    }
    return out;
  }
  return redactPlainText(text);
}

// ---------------------------------------------------------------------------
// 2. Screen Receipt (compact structured AX / DOM diff)
// ---------------------------------------------------------------------------

const MODAL_ROLES = new Set([
  "dialog",
  "sheet",
  "modal",
  "alert",
  "alertdialog",
  "confirmation",
]);

const MODAL_TEXT_RE =
  /\b(?:save as|save changes|do you want to|unsaved changes|are you sure|confirm (?:delete|deletion|overwrite|replace|removal|action)|cannot be undone|permanently delete|overwrite|replace existing|authentication required|permission required|wants to access|enter (?:your )?password|something went wrong|an error occurred|failed to)\b/i;

const MODAL_ACTION_BTN_RE =
  /^(?:save|don['’]?t save|cancel|ok|confirm|delete|replace|overwrite|allow|deny|continue|discard|retry|close)$/i;

function compactText(raw, limit = 48) {
  const clean = String(raw || "")
    .replace(/\s+/g, " ")
    .trim();
  if (clean.length <= limit) return clean;
  return clean.slice(0, Math.max(1, limit - 1)).trimEnd() + "…";
}

function normKey(raw) {
  return String(raw || "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function shortUrlLabel(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  try {
    const u = new URL(s);
    const p = u.pathname === "/" ? "" : u.pathname;
    return compactText(`${u.host}${p}`, 64);
  } catch {
    return compactText(s, 64);
  }
}

function isModalRole(role) {
  const r = normKey(role);
  if (MODAL_ROLES.has(r)) return true;
  return (
    r.includes("dialog") ||
    r.includes("sheet") ||
    r.includes("modal") ||
    r.includes("alert")
  );
}

function normalizeControlEntry(c) {
  if (!c || typeof c !== "object") return null;
  const role = normKey(c.role || "control") || "control";
  const rawName = c.name ?? c.title ?? c.label ?? c.value ?? "";
  const name = compactText(rawName, 64);
  if (!name && !isModalRole(role)) return null;
  const state = c.state != null ? String(c.state).trim() : "";
  return {
    role,
    name: name || role,
    nameKey: normKey(name || role),
    state,
    key: `${role}|${normKey(name || role)}|${normKey(state)}`,
    baseKey: `${role}|${normKey(name || role)}`,
    modal: isModalRole(role),
  };
}

function formatSummary(parts, maxLen = 240) {
  const filtered = parts.filter(Boolean);
  if (!filtered.length) return "";
  const out = [];
  let len = 0;
  for (const part of filtered) {
    const sep = out.length ? 2 : 0;
    if (len + sep + part.length <= maxLen) {
      out.push(part);
      len += sep + part.length;
    } else if (!out.length) {
      out.push(part.slice(0, Math.max(1, maxLen - 1)).trimEnd() + "…");
      break;
    } else {
      break;
    }
  }
  return redactSecrets(out.join(", "));
}

function extractModalLabel(m) {
  if (typeof m === "string") return compactText(m, 80);
  if (!m || typeof m !== "object") return "";
  const raw = m.title || m.heading || m.text || m.name || "";
  const firstLine =
    String(raw)
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find(Boolean) || String(raw);
  return compactText(firstLine, 80);
}

function normalizeBrowserButtons(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    const label =
      typeof item === "string"
        ? compactText(item, 44)
        : compactText(item?.label ?? item?.text ?? item?.name ?? "", 44);
    if (!label) continue;
    const disabled = Boolean(item && typeof item === "object" && item.disabled);
    const k = normKey(label);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push({ label, key: k, disabled });
  }
  return out;
}

function normalizeBrowserInputs(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    const label =
      typeof item === "string"
        ? compactText(item, 44)
        : compactText(
            item?.label ?? item?.placeholder ?? item?.name ?? item?.sel ?? "",
            44,
          );
    if (!label) continue;
    const k = normKey(label);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push({ label, key: k });
  }
  return out;
}

function extractAddedTextSnippet(beforeText, afterText) {
  const bLines = new Set(
    String(beforeText || "")
      .split(/[\r\n]+|(?<=[.!?])\s+/)
      .map((l) => normKey(l))
      .filter((l) => l.length >= 2),
  );
  const aLines = String(afterText || "")
    .split(/[\r\n]+|(?<=[.!?])\s+/)
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter((l) => l.length >= 2);
  for (const line of aLines) {
    if (!bLines.has(normKey(line))) {
      return compactText(line, 56);
    }
  }
  return "";
}

/**
 * Produces a compact structured diff between pre-action and post-action
 * AX control lists or browser preview snapshots.
 */
function buildScreenReceipt(before, after, opts = {}) {
  const maxLen = Math.max(40, Number(opts?.maxLen) || 240);
  if (!before && !after) {
    return {
      changed: false,
      appeared: [],
      gone: [],
      modalOpened: null,
      urlChanged: false,
      summary: "",
    };
  }

  // Case A: AX control lists
  if (Array.isArray(before) || Array.isArray(after)) {
    const bList = (Array.isArray(before) ? before : [])
      .map(normalizeControlEntry)
      .filter(Boolean);
    const aList = (Array.isArray(after) ? after : [])
      .map(normalizeControlEntry)
      .filter(Boolean);

    const bExact = new Set(bList.map((c) => c.key));
    const aExact = new Set(aList.map((c) => c.key));
    const bByBase = new Map();
    for (const c of bList) bByBase.set(c.baseKey, c);
    const aByBase = new Map();
    for (const c of aList) aByBase.set(c.baseKey, c);

    const appeared = [];
    const gone = [];
    const stateChanges = [];
    const seenApp = new Set();
    const seenGone = new Set();
    let modalOpened = null;

    const newControls = [];
    for (const c of aList) {
      if (bExact.has(c.key)) continue;
      const prev = bByBase.get(c.baseKey);
      if (prev && prev.state !== c.state) {
        const tag = `${c.role} "${compactText(c.name, 36)}" (${c.state || "updated"})`;
        if (!seenApp.has("~" + tag)) {
          seenApp.add("~" + tag);
          stateChanges.push(tag);
        }
        continue;
      }
      newControls.push(c);
    }

    // Detect newly opened modal/dialog/sheet (prioritize explicit modal roles, then confirmation prompts)
    for (const c of newControls) {
      if (c.modal && !modalOpened) {
        modalOpened = redactSecrets(c.name);
      }
    }
    if (!modalOpened && bList.length > 0 && newControls.length > 0) {
      const hasNewDialogBtn = newControls.some(
        (c) =>
          (c.role === "button" || c.role === "menuitem") &&
          MODAL_ACTION_BTN_RE.test(c.name),
      );
      for (const c of newControls) {
        if (MODAL_TEXT_RE.test(c.name)) {
          if (hasNewDialogBtn || /^save as$/i.test(c.name) || /\?$/.test(c.name)) {
            modalOpened = redactSecrets(c.name);
            break;
          }
        }
      }
    }

    // Build appeared list (modals first)
    const modalKey = modalOpened ? normKey(modalOpened) : "";
    if (modalOpened) {
      const mItem = `modal "${compactText(modalOpened, 44)}"`;
      appeared.push(mItem);
      seenApp.add(mItem);
    }
    for (const c of newControls) {
      if (modalOpened && (c.modal || c.nameKey === modalKey)) continue;
      const roleTag = c.modal ? "modal" : c.role;
      const item = `${roleTag} "${compactText(c.name, 36)}"`;
      if (!seenApp.has(item)) {
        seenApp.add(item);
        appeared.push(redactSecrets(item));
      }
    }

    for (const c of bList) {
      if (aExact.has(c.key) || aByBase.has(c.baseKey)) continue;
      const roleTag = c.modal ? "modal" : c.role;
      const item = `${roleTag} "${compactText(c.name, 36)}"`;
      if (!seenGone.has(item)) {
        seenGone.add(item);
        gone.push(redactSecrets(item));
      }
    }

    const parts = [];
    for (const item of appeared.slice(0, 6)) parts.push(`+${item}`);
    for (const item of gone.slice(0, 4)) parts.push(`-${item}`);
    for (const item of stateChanges.slice(0, 3)) parts.push(`~${item}`);

    const changed = Boolean(
      appeared.length || gone.length || stateChanges.length || modalOpened,
    );
    return {
      changed,
      appeared: appeared.slice(0, 12),
      gone: gone.slice(0, 12),
      modalOpened,
      urlChanged: false,
      summary: formatSummary(parts, maxLen),
    };
  }

  // Case B: Browser preview snapshots ({ url, title, modals, buttons, inputs, text })
  const b = before && typeof before === "object" ? before : {};
  const a = after && typeof after === "object" ? after : {};

  const bUrl = String(b.url || "").trim();
  const aUrl = String(a.url || "").trim();
  const urlChanged = Boolean(aUrl && bUrl && bUrl !== aUrl);

  const bTitle = compactText(b.title || "", 60);
  const aTitle = compactText(a.title || "", 60);
  const titleChanged = Boolean(aTitle && bTitle && bTitle !== aTitle);

  const bModalSet = new Set(
    (Array.isArray(b.modals) ? b.modals : [])
      .map((m) => normKey(extractModalLabel(m)))
      .filter(Boolean),
  );
  const aModals = (Array.isArray(a.modals) ? a.modals : [])
    .map(extractModalLabel)
    .filter(Boolean);

  let modalOpened = null;
  const appeared = [];
  const gone = [];
  const stateChanges = [];

  for (const ml of aModals) {
    if (!bModalSet.has(normKey(ml))) {
      const cleanModal = redactSecrets(ml);
      if (!modalOpened) modalOpened = cleanModal;
      appeared.push(`modal "${compactText(cleanModal, 44)}"`);
    }
  }

  const bBtns = normalizeBrowserButtons(b.buttons);
  const aBtns = normalizeBrowserButtons(a.buttons);
  const bBtnMap = new Map(bBtns.map((x) => [x.key, x]));
  const aBtnMap = new Map(aBtns.map((x) => [x.key, x]));

  for (const btn of aBtns) {
    const prev = bBtnMap.get(btn.key);
    if (!prev) {
      appeared.push(redactSecrets(`button "${btn.label}"`));
    } else if (prev.disabled !== btn.disabled) {
      stateChanges.push(
        redactSecrets(
          `button "${btn.label}" (${btn.disabled ? "disabled" : "enabled"})`,
        ),
      );
    }
  }
  for (const btn of bBtns) {
    if (!aBtnMap.has(btn.key)) {
      gone.push(redactSecrets(`button "${btn.label}"`));
    }
  }

  const bInputs = normalizeBrowserInputs(b.inputs);
  const aInputs = normalizeBrowserInputs(a.inputs);
  const bInMap = new Map(bInputs.map((x) => [x.key, x]));
  const aInMap = new Map(aInputs.map((x) => [x.key, x]));

  for (const inp of aInputs) {
    if (!bInMap.has(inp.key)) {
      appeared.push(redactSecrets(`input "${inp.label}"`));
    }
  }
  for (const inp of bInputs) {
    if (!aInMap.has(inp.key)) {
      gone.push(redactSecrets(`input "${inp.label}"`));
    }
  }

  const bText = String(b.text || "")
    .replace(/\s+/g, " ")
    .trim();
  const aText = String(a.text || "")
    .replace(/\s+/g, " ")
    .trim();
  const textChanged = bText !== aText;

  const parts = [];
  if (modalOpened) {
    parts.push(`+modal "${compactText(modalOpened, 44)}"`);
  }
  if (urlChanged) {
    parts.push(`url -> ${shortUrlLabel(aUrl)}`);
  }
  if (titleChanged && !urlChanged) {
    parts.push(`title "${compactText(aTitle, 40)}"`);
  }
  for (const item of appeared) {
    if (item.startsWith('modal "') && modalOpened) continue;
    if (parts.length < 8) parts.push(`+${item}`);
  }
  for (const item of gone.slice(0, 4)) {
    parts.push(`-${item}`);
  }
  for (const item of stateChanges.slice(0, 3)) {
    parts.push(`~${item}`);
  }
  if (!parts.length && textChanged) {
    const snippet = extractAddedTextSnippet(b.text, a.text);
    parts.push(
      snippet
        ? `+text "${redactSecrets(snippet)}"`
        : "page text updated",
    );
  }

  const changed = Boolean(
    urlChanged ||
      titleChanged ||
      appeared.length ||
      gone.length ||
      stateChanges.length ||
      textChanged,
  );

  return {
    changed,
    appeared: appeared.slice(0, 12),
    gone: gone.slice(0, 12),
    modalOpened,
    urlChanged,
    summary: formatSummary(parts, maxLen),
  };
}

// ---------------------------------------------------------------------------
// 3. FinishGate (local false-victory blocker)
// ---------------------------------------------------------------------------

const MUTATING_ACTIONS = new Set([
  "click",
  "double_click",
  "right_click",
  "multi_click",
  "type",
  "press",
  "paste",
  "drag",
  "draw",
  "file_drop",
  "mouse_hold",
  "key_hold",
  "key_repeat",
  "keys",
]);

const MAC_POPUP_APPS = new Set([
  "CoreServicesUIAgent",
  "UserNotificationCenter",
  "SecurityAgent",
  "UniversalAccessAuthWarn",
  "SystemUIServer",
  "NotificationCenter",
  "AuthDialog",
  "LocalAuthenticationUIAgent",
]);

const MAC_POPUP_BUNDLES = new Set([
  "com.apple.coreservices.uiagent",
  "com.apple.UserNotificationCenter",
  "com.apple.SecurityAgent",
  "com.apple.universalaccessAuthWarn",
  "com.apple.notificationcenterui",
  "com.apple.LocalAuthentication.UIAgent",
]);

function isSystemPopupFront(front) {
  if (!front || typeof front !== "object") return false;
  const name = String(front.name || "").trim();
  const bundle = String(front.bundle || "").trim();
  return MAC_POPUP_APPS.has(name) || MAC_POPUP_BUNDLES.has(bundle);
}

/**
 * Evaluates whether a model-supplied `done` message can finalize immediately.
 * Never blocks read-only or genuinely changed actions.
 */
function evaluateFinishGate({
  closing,
  steps,
  receipt,
  settled,
  frontBefore,
  frontAfter,
  labelMismatch,
} = {}) {
  if (!closing || !String(closing).trim()) {
    return { allow: true };
  }

  // (a) Pre-click label mismatch aborted the action.
  if (labelMismatch) {
    return {
      allow: false,
      reason:
        "Pre-click label mismatch aborted the final action — re-aim on the fresh screen before finishing.",
    };
  }

  // (b) Unexpected modal/dialog or macOS system popup appeared.
  if (receipt && receipt.modalOpened) {
    return {
      allow: false,
      reason: `A new dialog/modal opened ("${compactText(receipt.modalOpened, 72)}") after the action — handle or dismiss it (or ask the user) before finishing.`,
    };
  }
  if (isSystemPopupFront(frontAfter) && !isSystemPopupFront(frontBefore)) {
    const popupName = frontAfter.name || frontAfter.bundle || "system dialog";
    return {
      allow: false,
      reason: `A macOS system dialog ("${popupName}") appeared after the action — inspect it or ask the user before finishing.`,
    };
  }
  if (isSystemPopupFront(frontAfter) && !frontBefore) {
    const popupName = frontAfter.name || frontAfter.bundle || "system dialog";
    return {
      allow: false,
      reason: `A macOS system dialog ("${popupName}") is open on screen — inspect it or ask the user before finishing.`,
    };
  }

  // (c) Mutating step ran with zero pixel change AND zero receipt change.
  const stepList = Array.isArray(steps) ? steps : [];
  const hasMutatingStep = stepList.some((s) =>
    MUTATING_ACTIONS.has(String(s?.action || "").toLowerCase()),
  );
  if (hasMutatingStep) {
    const pixelUnchanged = settled?.changed_since_mark === false;
    const receiptUnchanged = !receipt || receipt.changed === false;
    if (pixelUnchanged && receiptUnchanged) {
      return {
        allow: false,
        reason:
          "Nothing on screen changed after the final mutating action — inspect the new screenshot and verify the step landed.",
      };
    }
  }

  return { allow: true };
}

// ---------------------------------------------------------------------------
// 4. LoopBreaker (1..4-step state-action cycle detector)
// ---------------------------------------------------------------------------

function normalizeKeyChord(raw) {
  return String(raw || "")
    .toLowerCase()
    .replace(/\bcommand\b/g, "cmd")
    .replace(/\bprimary\b/g, "cmd")
    .replace(/\bcontrol\b/g, "ctrl")
    .replace(/\boption\b/g, "alt")
    .replace(/\breturn\b/g, "enter")
    .replace(/\bescape\b/g, "esc")
    .replace(/\s+/g, "");
}

function normalizeStateKey(state) {
  if (!state) return "";
  if (typeof state === "string") return normKey(state).slice(0, 240);
  if (typeof state !== "object") return normKey(String(state)).slice(0, 240);
  const parts = [
    normKey(state.bundle || state.app || ""),
    normKey(state.window || state.title || "").slice(0, 64),
    normKey(state.url || "")
      .replace(/\/+$/, "")
      .slice(0, 96),
    normKey(state.controlsSig || state.controls || "").slice(0, 120),
    normKey(state.textSig || state.hash || "").slice(0, 64),
  ];
  return parts.join("|");
}

function quantizeCoord(v, bucket = 24) {
  return Math.round(Number(v) / bucket);
}

function normalizeStepForLoop(toolName, step) {
  if (!step || typeof step !== "object") {
    return { sig: normKey(String(step || "")), baseSig: normKey(String(step || "")), coords: [] };
  }
  const act = normKey(step.action || step.op || toolName || "act");
  const coords = [];

  const hasXY =
    step.x != null &&
    step.y != null &&
    Number.isFinite(Number(step.x)) &&
    Number.isFinite(Number(step.y));

  // Target identity immune to AX numeric element ID renumbering
  const targetLabel = normKey(
    step.label ||
      step.verify_label ||
      step.selector ||
      step.target ||
      (act !== "type" && act !== "paste" && act !== "press" && act !== "keys"
        ? step.text
        : "") ||
      "",
  ).slice(0, 64);

  if (
    act === "click" ||
    act === "double_click" ||
    act === "right_click" ||
    act === "hover" ||
    act === "move"
  ) {
    if (targetLabel) {
      const near = normKey(step.near || "").slice(0, 32);
      const s = `${act}:${targetLabel}${near ? `@${near}` : ""}`;
      return { sig: s, baseSig: s, coords };
    }
    if (hasXY) {
      const x = Number(step.x);
      const y = Number(step.y);
      coords.push([x, y]);
      return {
        sig: `${act}:${quantizeCoord(x)},${quantizeCoord(y)}`,
        baseSig: `${act}:@pt`,
        coords,
      };
    }
    return { sig: act, baseSig: act, coords };
  }

  if (act === "drag") {
    if (
      hasXY &&
      Number.isFinite(Number(step.x2)) &&
      Number.isFinite(Number(step.y2))
    ) {
      const x1 = Number(step.x);
      const y1 = Number(step.y);
      const x2 = Number(step.x2);
      const y2 = Number(step.y2);
      coords.push([x1, y1], [x2, y2]);
      return {
        sig: `drag:${quantizeCoord(x1)},${quantizeCoord(y1)}->${quantizeCoord(x2)},${quantizeCoord(y2)}`,
        baseSig: "drag:@pt->@pt",
        coords,
      };
    }
  }

  if (act === "type" || act === "paste") {
    const field = normKey(step.selector || step.label || step.near || "").slice(0, 36);
    const val = normKey(step.text || "").slice(0, 48);
    const s = `${act}:${field}:${val}`;
    return { sig: s, baseSig: s, coords };
  }

  if (act === "press" || act === "keys" || act === "key_hold" || act === "key_repeat") {
    const raw =
      step.text ||
      step.key ||
      (Array.isArray(step.keys) ? step.keys.join("+") : "");
    const s = `${act}:${normalizeKeyChord(raw)}`;
    return { sig: s, baseSig: s, coords };
  }

  if (act === "scroll" || act === "smooth_scroll") {
    const dy = Number(step.dy) || 0;
    const dx = Number(step.dx) || 0;
    const to = normKey(step.to || "");
    const dir = to || `${dy < 0 ? "u" : dy > 0 ? "d" : "0"},${dx < 0 ? "l" : dx > 0 ? "r" : "0"}`;
    const s = `scroll:${dir}:${normKey(step.selector || "").slice(0, 32)}`;
    return { sig: s, baseSig: s, coords };
  }

  if (act === "open_url" || act === "switch_tab" || act === "open") {
    const dest = normKey(step.url || step.text || step.app || step.title || step.index || "")
      .replace(/\/+$/, "")
      .slice(0, 80);
    const s = `${act}:${dest}`;
    return { sig: s, baseSig: s, coords };
  }

  if (act === "eval_js") {
    const s = `eval_js:${normKey(step.code || "").slice(0, 80)}`;
    return { sig: s, baseSig: s, coords };
  }

  const fallbackDetail = normKey(
    step.text ||
      step.query ||
      step.command ||
      step.url ||
      step.selector ||
      step.app ||
      step.question ||
      "",
  ).slice(0, 64);
  const s = fallbackDetail ? `${act}:${fallbackDetail}` : act;
  return { sig: s, baseSig: s, coords };
}

function buildSemanticAction(tool, args, stepsOverride) {
  if (typeof args === "string" && !tool) {
    const s = normKey(args).slice(0, 120);
    return { sig: s, baseSig: s, coords: [] };
  }
  const t = normKey(tool || "");
  if (Array.isArray(stepsOverride) && stepsOverride.length) {
    const mapped = stepsOverride.map((st) => normalizeStepForLoop(t, st));
    return {
      sig: `${t ? t + ":" : ""}${mapped.map((m) => m.sig).join("|")}`,
      baseSig: `${t ? t + ":" : ""}${mapped.map((m) => m.baseSig).join("|")}`,
      coords: mapped.flatMap((m) => m.coords),
    };
  }
  if (args && typeof args === "object") {
    if (Array.isArray(args.steps) && args.steps.length) {
      const mapped = args.steps.map((st) => normalizeStepForLoop(t, st));
      return {
        sig: `${t ? t + ":" : ""}${mapped.map((m) => m.sig).join("|")}`,
        baseSig: `${t ? t + ":" : ""}${mapped.map((m) => m.baseSig).join("|")}`,
        coords: mapped.flatMap((m) => m.coords),
      };
    }
    const one = normalizeStepForLoop(t, args);
    return {
      sig: `${t ? t + ":" : ""}${one.sig}`,
      baseSig: `${t ? t + ":" : ""}${one.baseSig}`,
      coords: one.coords,
    };
  }
  const s = t || normKey(String(args || ""));
  return { sig: s, baseSig: s, coords: [] };
}

function entriesMatch(a, b) {
  if (a.stateKey !== b.stateKey) return false;
  if (a.sig === b.sig) return true;
  if (a.baseSig !== b.baseSig) return false;
  if (a.coords.length !== b.coords.length) return false;
  // Tolerate ±12px jitter even across 24-unit quantization bucket boundaries!
  for (let i = 0; i < a.coords.length; i++) {
    const [ax, ay] = a.coords[i];
    const [bx, by] = b.coords[i];
    const sameBucket =
      quantizeCoord(ax, 24) === quantizeCoord(bx, 24) &&
      quantizeCoord(ay, 24) === quantizeCoord(by, 24);
    const withinJitter = Math.abs(ax - bx) <= 14 && Math.abs(ay - by) <= 14;
    if (!sameBucket && !withinJitter) return false;
  }
  return true;
}

/**
 * Tracks `(stateFingerprint, semanticActionSig)` per turn and detects
 * 1-step, 2-step, 3-step, and 4-step cycles (immune to AX ID renumbering & ±12px jitter).
 */
function createLoopBreaker({ maxHistory = 16 } = {}) {
  const cap = Math.max(8, Number(maxHistory) || 16);
  const hist = [];

  function detectCycle() {
    const n = hist.length;
    // Period 1: A -> A -> A, or exact failed repeat A -> A
    if (n >= 3) {
      if (
        entriesMatch(hist[n - 3], hist[n - 2]) &&
        entriesMatch(hist[n - 2], hist[n - 1])
      ) {
        return 1;
      }
    }
    if (n >= 2) {
      if (
        entriesMatch(hist[n - 2], hist[n - 1]) &&
        (hist[n - 2].failed || hist[n - 1].failed)
      ) {
        return 1;
      }
    }
    // Periods 2, 3, 4: two consecutive matching cycles
    for (let p = 2; p <= 4; p++) {
      if (n < 2 * p) continue;
      let matched = true;
      for (let off = 0; off < p; off++) {
        if (!entriesMatch(hist[n - 2 * p + off], hist[n - p + off])) {
          matched = false;
          break;
        }
      }
      if (matched) return p;
    }
    return 0;
  }

  function record(entry = {}) {
    const stateKey = normalizeStateKey(entry.state ?? entry.stateFingerprint ?? "");
    const action =
      typeof entry.actionSig === "string" && entry.actionSig.trim()
        ? {
            sig: normKey(entry.actionSig).slice(0, 160),
            baseSig: normKey(entry.actionSig).slice(0, 160),
            coords: [],
          }
        : buildSemanticAction(entry.tool, entry.args, entry.steps);

    if (!action.sig) {
      return { cycleLen: 0, warning: null, escalate: false };
    }

    hist.push({
      stateKey,
      sig: action.sig,
      baseSig: action.baseSig,
      coords: action.coords,
      failed: Boolean(entry.failed),
    });
    if (hist.length > cap) {
      hist.splice(0, hist.length - cap);
    }

    const cycleLen = detectCycle();
    if (!cycleLen) {
      return { cycleLen: 0, warning: null, escalate: false };
    }

    const warning =
      cycleLen === 1
        ? `[LoopBreaker] Repeated the same action (${action.sig.slice(0, 80)}) on the same screen state without progress. Switch strategy (keyboard shortcut, direct URL, Accessibility click by name, vision(roi), or ask the user) instead of repeating it.`
        : `[LoopBreaker] Detected a ${cycleLen}-step repeating cycle on the same UI states without net progress. Break out of this loop by trying a different control, shortcut, URL, or asking the user.`;

    return { cycleLen, warning, escalate: true };
  }

  return {
    record,
    reset() {
      hist.length = 0;
    },
    history() {
      return hist.slice();
    },
  };
}

// ---------------------------------------------------------------------------
// 5. GivenPointsTracker (stale coordinate rescaler on bounds shift)
// ---------------------------------------------------------------------------

function normalizeBounds(b) {
  if (!b || typeof b !== "object") return null;
  const x = Number(b.x ?? 0);
  const y = Number(b.y ?? 0);
  const width = Number(b.width ?? b.w);
  const height = Number(b.height ?? b.h);
  if (
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0
  ) {
    return null;
  }
  return { x, y, width, height };
}

function boundsMatch(a, b) {
  return (
    Math.abs(a.x - b.x) <= 1 &&
    Math.abs(a.y - b.y) <= 1 &&
    Math.abs(a.width - b.width) <= 1 &&
    Math.abs(a.height - b.height) <= 1
  );
}

/**
 * Records coordinates shown to the model (from OCR labels, AX controls, or ROI frames)
 * along with active bounds & frame generation, and rescales stale copied coordinates
 * accurately if window/display bounds shifted since that turn.
 */
function createGivenPointsTracker() {
  const MAX_RECORDS = 400;
  const TOLERANCE = 3;
  const records = [];
  let generation = 0;

  function addPoint(x, y, normBounds, gen) {
    const nx = Number(x);
    const ny = Number(y);
    if (!Number.isFinite(nx) || !Number.isFinite(ny)) return;
    // Deduplicate identical point in same bounds & generation
    for (let i = records.length - 1; i >= 0 && i >= records.length - 40; i--) {
      const r = records[i];
      if (
        r.gen === gen &&
        Math.abs(r.x - nx) <= 0.5 &&
        Math.abs(r.y - ny) <= 0.5 &&
        boundsMatch(r.bounds, normBounds)
      ) {
        return;
      }
    }
    records.push({ x: nx, y: ny, bounds: normBounds, gen });
    if (records.length > MAX_RECORDS) {
      records.splice(0, records.length - MAX_RECORDS);
    }
  }

  function record(points, bounds, opts = {}) {
    const nb = normalizeBounds(bounds);
    if (!nb) return generation;
    if (opts?.generation != null && Number.isFinite(Number(opts.generation))) {
      generation = Math.max(generation, Number(opts.generation));
    } else if (opts?.sameGeneration !== true) {
      generation += 1;
    }
    const gen = generation;

    if (Array.isArray(points)) {
      for (const p of points) {
        if (Array.isArray(p) && p.length >= 2) {
          addPoint(p[0], p[1], nb, gen);
        } else if (p && typeof p === "object") {
          if (p.x != null && p.y != null) {
            addPoint(p.x, p.y, nb, gen);
          }
        }
      }
    } else if (points && typeof points === "object") {
      if (points.w != null && points.h != null && points.x != null && points.y != null) {
        // ROI box: record center & corners
        const rx = Number(points.x);
        const ry = Number(points.y);
        const rw = Number(points.w);
        const rh = Number(points.h);
        if ([rx, ry, rw, rh].every(Number.isFinite)) {
          addPoint(rx + rw / 2, ry + rh / 2, nb, gen);
          addPoint(rx, ry, nb, gen);
          addPoint(rx + rw, ry + rh, nb, gen);
        }
      } else if (points.x != null && points.y != null) {
        addPoint(points.x, points.y, nb, gen);
      }
    }
    return gen;
  }

  function mapPointIfStale(px, py, curBounds) {
    const nx = Number(px);
    const ny = Number(py);
    if (!Number.isFinite(nx) || !Number.isFinite(ny)) return null;

    let latestOlder = null;
    for (let i = 0; i < records.length; i++) {
      const r = records[i];
      if (Math.abs(r.x - nx) <= TOLERANCE && Math.abs(r.y - ny) <= TOLERANCE) {
        if (boundsMatch(r.bounds, curBounds)) {
          // Point matches a coordinate already known under currentBounds -> not stale!
          return null;
        }
        latestOlder = r;
      }
    }
    if (!latestOlder) return null;

    // Convert 0..1000 coordinate from older bounds -> global screen coords -> currentBounds 0..1000
    const oldB = latestOlder.bounds;
    const gx = oldB.x + (nx / 1000) * oldB.width;
    const gy = oldB.y + (ny / 1000) * oldB.height;
    const mappedX = ((gx - curBounds.x) / curBounds.width) * 1000;
    const mappedY = ((gy - curBounds.y) / curBounds.height) * 1000;

    // Only apply remap when physical location still falls within currentBounds (avoid clamping off-monitor points to 0)
    if (mappedX < -5 || mappedX > 1005 || mappedY < -5 || mappedY > 1005) {
      return null;
    }
    const rx = Math.max(0, Math.min(1000, Math.round(mappedX)));
    const ry = Math.max(0, Math.min(1000, Math.round(mappedY)));
    if (rx === Math.round(nx) && ry === Math.round(ny)) return null;
    return [rx, ry];
  }

  function rescaleIfStale(step, currentBounds) {
    if (!step || typeof step !== "object" || !records.length) return step;
    const curB = normalizeBounds(currentBounds);
    if (!curB) return step;

    let next = null;
    if (step.x != null && step.y != null) {
      const mapped = mapPointIfStale(step.x, step.y, curB);
      if (mapped) {
        next = { ...step, x: mapped[0], y: mapped[1] };
      }
    }
    if (step.x2 != null && step.y2 != null) {
      const mapped2 = mapPointIfStale(step.x2, step.y2, curB);
      if (mapped2) {
        next = { ...(next || step), x2: mapped2[0], y2: mapped2[1] };
      }
    }
    if (Array.isArray(step.points) && step.points.length) {
      let ptsChanged = false;
      const newPts = step.points.map((pt) => {
        if (Array.isArray(pt) && pt.length >= 2) {
          const m = mapPointIfStale(pt[0], pt[1], curB);
          if (m) {
            ptsChanged = true;
            return m;
          }
        }
        return pt;
      });
      if (ptsChanged) {
        next = { ...(next || step), points: newPts };
      }
    }
    return next || step;
  }

  return {
    record,
    rescaleIfStale,
    nextGeneration() {
      generation += 1;
      return generation;
    },
    clear() {
      records.length = 0;
      generation = 0;
    },
    size() {
      return records.length;
    },
  };
}

// ---------------------------------------------------------------------------
// 6. Content-Heavy Native Mac App Turn-0 Screenshot Policy
// ---------------------------------------------------------------------------

const CONTENT_HEAVY_NATIVE_APPS = new Set([
  "textedit",
  "notes",
  "mail",
  "finder",
  "preview",
  "pages",
  "keynote",
  "numbers",
  "photos",
  "freeform",
  "xcode",
]);

const CONTENT_HEAVY_BUNDLES = new Set([
  "com.apple.textedit",
  "com.apple.notes",
  "com.apple.mail",
  "com.apple.finder",
  "com.apple.preview",
  "com.apple.iwork.pages",
  "com.apple.iwork.keynote",
  "com.apple.iwork.numbers",
  "com.apple.photos",
  "com.apple.freeform",
  "com.apple.dt.xcode",
]);

const VISUAL_PIXEL_PROMPT_RE =
  /\b(?:colou?r|screenshot|look(?:s)? (?:at|like)|what(?:'s| is) on|what am i looking at|icon|logo|image|photo|picture|chart|graph|diagram|map|canvas|drawing|layout|design|highlight|circle|annotate|thumbnail)\b/i;

const CONTENT_OR_SPATIAL_PROMPT_RE =
  /\b(?:summari[sz]e|summary|tl;?dr|read\b|what(?:'s| is| does| did| do)\b|proofread|translate|review|explain|find\b|search for|look for|locate|rename|second|third|fourth|first|last|top|bottom|left|right|middle|next to|below|above|paragraph|sentence|line \d|page \d|invoice|attachment|email from|message from|slide|cell|table|code|error|bug|compile|diff|text in|contents? of|who sent|who wrote|how much|this|that|these|those|here|selected|highlighted)\b/i;

const MULTI_STEP_PROMPT_RE =
  /\b(?:and then|then\b|after that|followed by|and\b|with text|saying|titled|writing|write|type|paste|edit|replace|fill)\b/i;

const STOP_WORDS = new Set([
  "a",
  "an",
  "the",
  "in",
  "on",
  "at",
  "to",
  "of",
  "for",
  "by",
  "my",
  "me",
  "app",
  "please",
  "can",
  "could",
  "would",
  "you",
]);

function contentTokens(str) {
  return String(str || "")
    .toLowerCase()
    .replace(/[’']/g, "'")
    .split(/[^a-z0-9']+/)
    .filter((w) => w.length >= 2 && !STOP_WORDS.has(w));
}

function isContentHeavyApp(frontApp) {
  if (!frontApp) return false;
  if (typeof frontApp === "string") {
    return CONTENT_HEAVY_NATIVE_APPS.has(frontApp.trim().toLowerCase());
  }
  const name = String(frontApp.name || "").trim().toLowerCase();
  const bundle = String(frontApp.bundle || "").trim().toLowerCase();
  return (
    CONTENT_HEAVY_NATIVE_APPS.has(name) || CONTENT_HEAVY_BUNDLES.has(bundle)
  );
}

/**
 * Decides whether Turn-0 screenshot capture can be skipped on a native Mac app.
 * - Requires >= 4 actionable AX controls (role !== "text") and non-visual prompt.
 * - On content-heavy Mac apps (TextEdit, Notes, Mail, Finder, Preview, Pages,
 *   Keynote, Numbers, Photos, Freeform, Xcode), ONLY skips when the prompt
 *   clearly asks for a single toolbar/control action whose target matches an
 *   exposed actionable AX control name.
 * - On all other native Mac apps (Settings, Calculator, Slack, Spotify, etc.),
 *   preserves the >= 4 actionable AX controls fast path.
 */
function shouldSkipTurn0NativeScreenshot({ frontApp, prompt, controls } = {}) {
  if (!Array.isArray(controls) || controls.length < 4) return false;
  const actionable = controls.filter(
    (c) => c && typeof c === "object" && normKey(c.role) !== "text",
  );
  if (actionable.length < 4) return false;

  const p = String(prompt || "").trim();
  if (!p) return false;
  if (VISUAL_PIXEL_PROMPT_RE.test(p)) return false;

  if (!isContentHeavyApp(frontApp)) {
    return true;
  }

  // Content-heavy native Mac app: capture pixels for reading, searching, spatial, or multi-step prompts.
  if (CONTENT_OR_SPATIAL_PROMPT_RE.test(p)) return false;
  if (MULTI_STEP_PROMPT_RE.test(p)) return false;

  const appName = (
    typeof frontApp === "string" ? frontApp : String(frontApp?.name || "")
  )
    .trim()
    .toLowerCase();

  // Strip polite prefixes and trailing "in <AppName>" to measure command simplicity
  let core = p
    .toLowerCase()
    .replace(/^(?:please|can you|could you|would you|hey zip)\s+/i, "")
    .replace(/[.!?]+$/, "")
    .trim();
  if (appName) {
    const escapedApp = appName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    core = core
      .replace(new RegExp(`\\s+(?:in|on|inside)\\s+${escapedApp}\\s*$`, "i"), "")
      .trim();
  }
  const coreWords = core.split(/\s+/).filter(Boolean);
  if (coreWords.length === 0 || coreWords.length > 8) return false;

  const promptWordSet = new Set(contentTokens(core));
  if (!promptWordSet.size) return false;

  // Match against exposed actionable AX controls
  for (const ctrl of actionable) {
    const ctrlName = String(ctrl.name || ctrl.title || "").trim();
    if (!ctrlName || ctrlName.length < 2) continue;
    const cTokens = contentTokens(ctrlName);
    if (!cTokens.length) continue;

    if (cTokens.length >= 2) {
      // Multi-word control name (e.g. "New Note", "New Folder", "New Message"):
      // every meaningful word in the control name appears in the prompt.
      if (cTokens.every((t) => promptWordSet.has(t))) {
        return true;
      }
    } else {
      // Single-word actionable control (e.g. "Share", "Compose", "Export", "Print"):
      // must be >= 4 chars, not the app's own name, and match a prompt word directly.
      const tok = cTokens[0];
      if (tok.length >= 4 && tok !== appName && promptWordSet.has(tok)) {
        return true;
      }
    }
  }

  return false;
}

module.exports = {
  buildScreenReceipt,
  evaluateFinishGate,
  createLoopBreaker,
  createGivenPointsTracker,
  shouldSkipTurn0NativeScreenshot,
  redactSecrets,
  // Useful helpers for testing & diagnostics
  mightContainSecret,
  passesLuhn,
  CONTENT_HEAVY_NATIVE_APPS,
};
