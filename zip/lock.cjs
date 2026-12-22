// One window, and nothing else.
//
// Zip can reach the whole desktop, but a run is only allowed to touch one
// window: the chosen window, or, for a whole-display target, the one window
// that is focused when the run starts. Two questions are asked, in this order:
//
//   1. Is this still that window, in front, where it was? (`same` / `adopt`)
//   2. Does a step press a chord that switches apps, Spaces or tabs, closes a
//      window, or quits? (`review`)
//
// The answers come from the target and the focused window only. Nothing here
// reads the screen or sends input, so it is the same code in the app and in
// the tests.
//
// The job target carries the app's pid and the window's bounds, not a window
// id. So the lock remembers the focused-window token `native.focus()` returns
// when the run starts (`adopt`), and every later check must see that same
// token on a window still sitting at the same frame.

const { normalizeShortcut } = require("../app/commands");

// The window the person picked, in the shape the engine already uses.
// `display: true` means they picked a whole screen on purpose; the run then
// locks to whichever window of that screen is focused when it starts.
function createLock(target) {
  const display = target?.display === true;
  const wanted = {
    pid: Number(target?.pid) || 0,
    name: String(target?.name || ""),
    bundle: String(target?.bundle || ""),
    bounds: target?.bounds || null,
  };
  return {
    target: wanted,
    display,
    locked: Boolean(target) && (display || wanted.pid > 0),
    // Set by adopt() from the first focused-window look: { window, frame, pid }.
    anchor: null,
  };
}

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);
const near = (a, b) => Math.abs(num(a) - num(b)) <= 1;

// Is this frame the window the person chose? Chrome in full screen can report
// its window frame taller than the area they picked; `focus()` in engine.cjs
// accepts that, and so does the lock.
function sameFrame(a, b) {
  if (!a || !b) return false;
  if (["x", "y", "width", "height"].every((k) => near(a[k], b[k])))
    return true;
  return (
    near(a.x, b.x) &&
    near(a.width, b.width) &&
    near(a.y + a.height, b.y + b.height) &&
    a.y >= b.y &&
    a.y - b.y <= 180
  );
}

// Same-app modal sheet, JS alert/confirm/prompt, or browser bubble strictly
// contained inside the locked window frame (smaller than 65% of parent area so
// another full browser window is still refused).
function isChildDialogFrame(parent, child) {
  if (!parent || !child) return false;
  const px = num(parent.x), py = num(parent.y), pw = num(parent.width), ph = num(parent.height);
  const cx = num(child.x), cy = num(child.y), cw = num(child.width), ch = num(child.height);
  if ([px, py, pw, ph, cx, cy, cw, ch].some((v) => v == null) || pw <= 0 || ph <= 0 || cw <= 0 || ch <= 0)
    return false;
  if (cw >= pw - 10 || ch >= ph - 10) return false;
  if (cw * ch >= pw * ph * 0.65) return false;
  return cx >= px - 4 && cy >= py - 4 && cx + cw <= px + pw + 4 && cy + ch <= py + ph + 4;
}

// Is this still the window the run is locked to?
// `now` is what `native.focus()` returns: { window, frame, field } or null.
// `pid` is the frontmost application's pid, when known.
function same(lock, now, pid) {
  if (!lock?.locked) return true;
  if (!lock.anchor) return false;
  const pidOk =
    lock.anchor.pid == null ||
    pid == null ||
    Number(pid) === Number(lock.anchor.pid);
  // A whole-display run with no focused window to anchor to can only be held
  // to the application that was in front when it started.
  if (lock.anchor.window == null) return pidOk;
  if (!now || typeof now !== "object" || now.window == null) return false;
  if (String(now.window) !== String(lock.anchor.window)) {
    if (pidOk && pid != null && lock.anchor.pid != null && isChildDialogFrame(lock.anchor.frame, now.frame)) {
      return true;
    }
    return false;
  }
  if (!sameFrame(lock.anchor.frame, now.frame)) return false;
  return pidOk;
}

// Remember which window the run is locked to. Returns true only when the
// focused window really is the chosen one (same pid and frame), so a run that
// starts with the wrong window focused stops instead of adopting it.
function adopt(lock, now, pid) {
  if (!lock?.locked) return true;
  if (lock.anchor) return same(lock, now, pid);
  const seen = Boolean(now && typeof now === "object" && now.window != null);
  if (lock.display) {
    if (!seen) {
      lock.anchor = {
        window: null,
        frame: null,
        pid: pid == null ? null : Number(pid),
      };
      return true;
    }
    lock.anchor = {
      window: now.window,
      frame: now.frame ? { ...now.frame } : null,
      pid: pid == null ? null : Number(pid),
    };
    return true;
  }
  if (!seen) return false;
  if (lock.target.pid && Number(pid) !== lock.target.pid) return false;
  if (!sameFrame(lock.target.bounds, now.frame)) return false;
  lock.anchor = {
    window: now.window,
    frame: { ...now.frame },
    pid: lock.target.pid || (pid == null ? null : Number(pid)),
  };
  return true;
}

// "cmd+q" -> { mods: {meta}, key: "q" }. Anything else is not a chord.
// The drivers' own alias table is used, so "primary+q", "cmd+q", "esc",
// "arrowleft", "ctl+right" all mean the same thing here as on the host.
const MOD_NAMES = {
  primary: "meta",
  meta: "meta",
  ctrl: "ctrl",
  alt: "alt",
  shift: "shift",
};
const KEY_ACTIONS = new Set([
  "press",
  "keys",
  "key",
  "key_hold",
  "key_repeat",
]);

function modsOf(value) {
  const mods = { meta: false, ctrl: false, alt: false, shift: false };
  const list = Array.isArray(value) ? value : value == null ? [] : [value];
  for (const raw of list) {
    for (const part of String(raw || "").split("+")) {
      const t = normalizeShortcut(part.trim());
      if (MOD_NAMES[t]) mods[MOD_NAMES[t]] = true;
    }
  }
  return mods;
}

function mergeMods(entry, mods) {
  return {
    mods: {
      meta: entry.mods.meta || mods.meta,
      ctrl: entry.mods.ctrl || mods.ctrl,
      alt: entry.mods.alt || mods.alt,
      shift: entry.mods.shift || mods.shift,
    },
    key: entry.key,
  };
}

function chord(text) {
  const raw = normalizeShortcut(String(text ?? "").trim());
  if (!raw || !raw.includes("+")) return null;
  const parts = raw.split("+").map((p) => p.trim()).filter(Boolean);
  if (parts.length < 2) return null;
  const mods = { meta: false, ctrl: false, alt: false, shift: false };
  const rest = [];
  for (const p of parts) {
    if (MOD_NAMES[p]) mods[MOD_NAMES[p]] = true;
    else rest.push(p);
  }
  if (rest.length !== 1) return null;
  if (!(mods.meta || mods.ctrl || mods.alt || mods.shift)) return null;
  return { mods, key: rest[0] };
}

// Every key press in a step list that could be a chord. `text` and a `keys`
// list are both read (a non-empty keys list wins for key_hold/key_repeat, as
// the host reads it), and the `modifiers` field is folded in — a press of "q"
// with modifiers ["cmd"] is cmd+q. A bare "q" alone is not a chord: it belongs
// to whatever is in front, which is the point. Typing and pasting text are not
// key presses.
function chordsIn(steps) {
  const out = [];
  const push = (c) => out.push(c);
  for (const s of Array.isArray(steps) ? steps : []) {
    if (!s || typeof s !== "object") continue;
    const a = String(s.action || "").toLowerCase();
    if (!KEY_ACTIONS.has(a)) continue;
    const extra = modsOf(s.modifiers);
    const values = [];
    if (a === "key_hold" || a === "key_repeat") {
      const list = Array.isArray(s.keys) ? s.keys.filter(Boolean) : [];
      if (list.length) values.push(...list);
      else if (typeof s.text === "string" && s.text.trim()) values.push(s.text);
    } else {
      if (typeof s.text === "string" && s.text.trim()) values.push(s.text);
      if (Array.isArray(s.keys)) values.push(...s.keys.filter(Boolean));
      if (typeof s.key === "string" && s.key.trim()) values.push(s.key);
    }
    const tokens = [];
    for (const raw of values) {
      const v = normalizeShortcut(String(raw));
      if (v.includes("+")) {
        const c = chord(v);
        if (c) push(mergeMods(c, extra));
        else
          tokens.push(
            ...v
              .split("+")
              .map((x) => x.trim())
              .filter(Boolean),
          );
      } else if (v) tokens.push(v);
    }
    const mods = { ...extra };
    const plain = [];
    for (const t of tokens) {
      if (MOD_NAMES[t]) mods[MOD_NAMES[t]] = true;
      else plain.push(t);
    }
    for (const key of plain) push({ mods: { ...mods }, key });
  }
  return out;
}

// Chords that move the browser itself instead of the page.
const BROWSER_CHORDS = [
  { mod: "meta", keys: new Set(["l", "r", "left", "right", "up", "down"]) },
  { mod: "ctrl", keys: new Set(["l", "r", "left", "right", "up", "down"]) },
];

// A chord that leaves the window, or ends the run, is always refused. Tab-level
// changes are only refused while playing: a game should stay on its one tab.
function kindOf(entry, inBrowser, game) {
  const { mods, key } = entry;
  if (!key) return "";
  const meta = mods.meta;
  const ctrl = mods.ctrl;
  const alt = mods.alt;
  const shift = mods.shift;
  // cmd+shift+q, ctrl+cmd+q and cmd+option+escape end the session.
  if (key === "q" && meta && (shift || ctrl || alt)) return "ends the session";
  if (key === "escape" && meta && alt) return "force quits";
  if (meta && key === "tab") return "switches apps";
  if (meta && (key === "`" || key === "~")) return "switches windows";
  if (ctrl && ["left", "right", "up", "down"].includes(key))
    return "switches Spaces";
  if (meta && key === "space") return "opens Spotlight";
  if (meta && key === "q") return "quits the app";
  if (meta && key === "w") return "closes the window or tab";
  if (meta && key === "n") return "opens another window";
  if (meta && shift && key === "escape") return "ends the session";
  if (meta && shift && ["3", "4", "5"].includes(key))
    return "takes a screenshot";
  if (meta && ctrl && key === "f") return "toggles full screen";
  if (meta && alt && key === "space") return "opens Finder search";
  if (meta && (key === "h" || key === "m"))
    return "hides or minimises the window";
  if (game) {
    if (meta && shift && (key === "[" || key === "]")) return "switches tabs";
    if (meta && (key === "[" || key === "]")) return "moves the browser";
    if (meta && shift && key === "a") return "searches tabs";
    if (inBrowser) {
      if (meta && key === "t") return "opens another tab";
      if (ctrl && key === "tab") return "switches tabs";
      if ((meta || ctrl) && /^[1-9]$/.test(key)) return "switches tabs";
      for (const rule of BROWSER_CHORDS) {
        if (mods[rule.mod] && rule.keys.has(key)) return "moves the browser";
      }
    }
  }
  return "";
}

function chordText(entry) {
  const names = [];
  if (entry.mods.ctrl) names.push("ctrl");
  if (entry.mods.alt) names.push("option");
  if (entry.mods.shift) names.push("shift");
  if (entry.mods.meta) names.push("cmd");
  return names.join("+") + "+" + entry.key;
}

const POINTER_ACTIONS = new Set([
  "click",
  "double_click",
  "right_click",
  "multi_click",
  "scroll",
  "smooth_scroll",
  "drag",
  "draw",
  "file_drop",
  "move",
  "move_path",
  "mouse_hold",
  "mouse_down",
  "mouse_up",
]);

function inAnchorFrame(frame, bounds, nx, ny) {
  if (!Number.isFinite(nx) || !Number.isFinite(ny)) return true;
  const sx = bounds.x + (bounds.width * nx) / 1000;
  const sy = bounds.y + (bounds.height * ny) / 1000;
  return (
    sx >= frame.x - 1 &&
    sx <= frame.x + frame.width + 1 &&
    sy >= frame.y - 1 &&
    sy <= frame.y + frame.height + 1
  );
}

// On a whole-display target, pointer coordinates run 0..1000 across the whole
// screen. Keep every click, drag and move inside the window Zip is locked to.
function contains(lock, steps, bounds) {
  if (!lock?.locked || !lock.anchor?.frame) return "";
  if (!bounds || !(bounds.width > 0) || !(bounds.height > 0)) return "";
  const frame = lock.anchor.frame;
  for (const s of Array.isArray(steps) ? steps : []) {
    if (!s || typeof s !== "object") continue;
    const a = String(s.action || "").toLowerCase();
    if (!POINTER_ACTIONS.has(a)) continue;
    const pts = [];
    if (s.x != null && s.y != null) pts.push([Number(s.x), Number(s.y)]);
    if (s.x2 != null && s.y2 != null) pts.push([Number(s.x2), Number(s.y2)]);
    if (Array.isArray(s.points)) {
      for (const p of s.points) {
        if (Array.isArray(p) && p.length >= 2)
          pts.push([Number(p[0]), Number(p[1])]);
        else if (p && typeof p === "object" && p.x != null && p.y != null)
          pts.push([Number(p.x), Number(p.y)]);
      }
    }
    if (a === "draw") {
      const r = s.canvas_roi && typeof s.canvas_roi === "object" ? s.canvas_roi : null;
      const hasRoi =
        r &&
        [r.x, r.y, r.w, r.h].every((v) => Number.isFinite(Number(v))) &&
        Number(r.w) > 0 &&
        Number(r.h) > 0;
      const rx = hasRoi ? Number(r.x) : 0;
      const ry = hasRoi ? Number(r.y) : 0;
      const rw = hasRoi ? Number(r.w) : 1000;
      const rh = hasRoi ? Number(r.h) : 1000;
      const mapPt = (px, py) => [rx + (Number(px) / 1000) * rw, ry + (Number(py) / 1000) * rh];
      let checkedStrokePts = 0;
      if (Array.isArray(s.strokes) && s.strokes.length) {
        for (const st of s.strokes) {
          if (!st || typeof st !== "object") continue;
          if (Array.isArray(st.points)) {
            for (const p of st.points) {
              if (Array.isArray(p) && p.length >= 2) {
                pts.push(mapPt(p[0], p[1]));
                checkedStrokePts++;
              } else if (p && typeof p === "object" && p.x != null && p.y != null) {
                pts.push(mapPt(p.x, p.y));
                checkedStrokePts++;
              }
            }
          }
          if (st.cx != null && st.cy != null) {
            const cx = Number(st.cx), cy = Number(st.cy);
            const rdx = Number(st.rx ?? st.r ?? 0);
            const rdy = Number(st.ry ?? st.r ?? 0);
            if ([cx, cy, rdx, rdy].every(Number.isFinite)) {
              pts.push(mapPt(cx - rdx, cy), mapPt(cx + rdx, cy), mapPt(cx, cy - rdy), mapPt(cx, cy + rdy));
              checkedStrokePts++;
            }
          }
          if (st.x != null && st.y != null && st.w != null && st.h != null) {
            const sx = Number(st.x), sy = Number(st.y), sw = Number(st.w), sh = Number(st.h);
            if ([sx, sy, sw, sh].every(Number.isFinite)) {
              pts.push(mapPt(sx, sy), mapPt(sx + sw, sy + sh));
              checkedStrokePts++;
            }
          }
          if (st.x1 != null && st.y1 != null && st.x2 != null && st.y2 != null) {
            pts.push(mapPt(st.x1, st.y1), mapPt(st.x2, st.y2));
            checkedStrokePts++;
          }
        }
      }
      if (!checkedStrokePts && hasRoi) {
        pts.push([rx, ry], [rx + rw, ry + rh]);
      }
    }
    for (const [nx, ny] of pts) {
      if (!inAnchorFrame(frame, bounds, nx, ny)) {
        return "Paused · that pointer action lands outside the window, and Zip is locked to the window you chose. Nothing was sent.";
      }
    }
  }
  return "";
}

// Would this batch send Zip somewhere else, or close something? Returns a
// sentence, or "" when the batch is fine.
//   browser: the step's keys go to a browser page (so tab chords apply)
//   game:    the run is playing; tab switching and opening are refused too
//   lock, bounds: when provided, desktop pointer steps must stay inside the
//                 anchored window frame.
function review(
  steps,
  { browser = false, game = false, lock = null, bounds = null } = {},
) {
  if (game) {
    for (const s of Array.isArray(steps) ? steps : []) {
      const a = String(s?.action || "").toLowerCase();
      if (a === "open")
        return "Paused · Zip is playing and locked to the window you chose, so it did not open another app.";
      if (a === "focus_window" || a === "move_window" || a === "switch_space")
        return "Paused · Zip is playing and locked to the window you chose, so it did not switch windows or Spaces.";
      if (!KEY_ACTIONS.has(a)) {
        const m = modsOf(s?.modifiers);
        if (m.meta || m.ctrl)
          return "Paused · a modified click would open or switch something, and Zip is locked to the window you chose while playing. Nothing was sent.";
      }
    }
  }
  for (const entry of chordsIn(steps)) {
    const kind = kindOf(entry, browser === true, game === true);
    if (!kind) continue;
    return `Paused · ${chordText(entry)} would ${kind}, and Zip is locked to the window you chose. Nothing was sent.`;
  }
  const outside = contains(lock, steps, bounds);
  if (outside) return outside;
  return "";
}

module.exports = {
  createLock,
  same,
  adopt,
  sameFrame,
  chord,
  chordsIn,
  contains,
  review,
};
