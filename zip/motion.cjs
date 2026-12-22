// Continuous pointer motion, smooth curve/SVG drawing, mouse holds, and key holds for Zip.
// Designed for 60-120 Hz Quartz CGEvent (and CDP) execution with instant user takeover
// detection and guaranteed button/key release on cancellation or error.
const { setTimeout: defaultSleep } = require("node:timers/promises");
const { normalizeShortcut } = require("../app/commands");

const CONTINUOUS_ACTIONS = new Set([
  "move_path",
  "drag",
  "draw",
  "mouse_hold",
  "mouse_down",
  "mouse_up",
  "key_hold",
  "key_repeat",
  "multi_click",
  "smooth_scroll",
]);

const MODIFIER_NAMES = new Set(["primary", "meta", "shift", "ctrl", "alt"]);
const MODIFIER_FLAGS = {
  primary: 1 << 20,
  meta: 1 << 20,
  shift: 1 << 17,
  ctrl: 1 << 18,
  alt: 1 << 19,
};

const SPEED_PX_PER_SEC = {
  fast: 1650,
  normal: 850,
  slow: 360,
  precise: 320,
};

const MAX_STROKE_POINTS = 420;
const MAX_DRAW_POINTS = 3200;

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

function normalizePoint(raw) {
  if (Array.isArray(raw) && raw.length >= 2) {
    const x = Number(raw[0]);
    const y = Number(raw[1]);
    if (Number.isFinite(x) && Number.isFinite(y)) return { x, y };
    return null;
  }
  if (raw && typeof raw === "object") {
    const x = Number(raw.x);
    const y = Number(raw.y);
    if (Number.isFinite(x) && Number.isFinite(y)) return { x, y };
  }
  return null;
}

function resolveDrawBounds(displayBounds, roi) {
  if (!roi || typeof roi !== "object") return displayBounds;
  const rx = Number(roi.x);
  const ry = Number(roi.y);
  const rw = Number(roi.w);
  const rh = Number(roi.h);
  if (
    !Number.isFinite(rx) ||
    !Number.isFinite(ry) ||
    !Number.isFinite(rw) ||
    !Number.isFinite(rh) ||
    rw <= 0 ||
    rh <= 0
  ) {
    return displayBounds;
  }
  return {
    x: displayBounds.x + (displayBounds.width * clamp(rx, 0, 1000)) / 1000,
    y: displayBounds.y + (displayBounds.height * clamp(ry, 0, 1000)) / 1000,
    width: Math.max(1, (displayBounds.width * clamp(rw, 1, 1000)) / 1000),
    height: Math.max(1, (displayBounds.height * clamp(rh, 1, 1000)) / 1000),
  };
}

function toScreenPoint(bounds, norm, clampBounds = bounds) {
  const x = bounds.x + (clamp(norm.x, 0, 1000) * bounds.width) / 1000;
  const y = bounds.y + (clamp(norm.y, 0, 1000) * bounds.height) / 1000;
  return {
    x: clamp(
      x,
      clampBounds.x,
      clampBounds.x + Math.max(0, clampBounds.width - 1),
    ),
    y: clamp(
      y,
      clampBounds.y,
      clampBounds.y + Math.max(0, clampBounds.height - 1),
    ),
  };
}

function toNormalizedPoint(bounds, pt) {
  return {
    x: clamp(((pt.x - bounds.x) * 1000) / Math.max(1, bounds.width), 0, 1000),
    y: clamp(((pt.y - bounds.y) * 1000) / Math.max(1, bounds.height), 0, 1000),
  };
}

function sampleLine(p0, p1, stepPx = 4) {
  const d = dist(p0, p1);
  const n = Math.max(1, Math.ceil(d / Math.max(1, stepPx)));
  const out = [];
  for (let i = 0; i <= n; i++) {
    const t = i / n;
    out.push({ x: p0.x + (p1.x - p0.x) * t, y: p0.y + (p1.y - p0.y) * t });
  }
  return out;
}

function sampleQuadraticBezier(p0, c, p1, stepPx = 4) {
  const approx = dist(p0, c) + dist(c, p1);
  const n = Math.max(6, Math.ceil(approx / Math.max(1, stepPx)));
  const out = [];
  for (let i = 0; i <= n; i++) {
    const t = i / n;
    const u = 1 - t;
    out.push({
      x: u * u * p0.x + 2 * u * t * c.x + t * t * p1.x,
      y: u * u * p0.y + 2 * u * t * c.y + t * t * p1.y,
    });
  }
  return out;
}

function sampleCubicBezier(p0, c1, c2, p1, stepPx = 4) {
  const approx = dist(p0, c1) + dist(c1, c2) + dist(c2, p1);
  const n = Math.max(8, Math.ceil(approx / Math.max(1, stepPx)));
  const out = [];
  for (let i = 0; i <= n; i++) {
    const t = i / n;
    const u = 1 - t;
    const u2 = u * u;
    const t2 = t * t;
    out.push({
      x: u2 * u * p0.x + 3 * u2 * t * c1.x + 3 * u * t2 * c2.x + t2 * t * p1.x,
      y: u2 * u * p0.y + 3 * u2 * t * c1.y + 3 * u * t2 * c2.y + t2 * t * p1.y,
    });
  }
  return out;
}

// Centripetal Catmull-Rom (alpha = 0.5): smooth C1 interpolation without cusps or overshoot.
function sampleCatmullRom(pts, { closed = false, stepPx = 4 } = {}) {
  if (pts.length < 2) return pts.slice();
  if (pts.length === 2) return sampleLine(pts[0], pts[1], stepPx);

  const clean = [pts[0]];
  for (let i = 1; i < pts.length; i++) {
    if (dist(pts[i], clean[clean.length - 1]) >= 0.5) clean.push(pts[i]);
  }
  if (
    closed &&
    clean.length > 2 &&
    dist(clean[0], clean[clean.length - 1]) < 0.5
  ) {
    clean.pop();
  }
  if (clean.length < 2) return clean;
  if (clean.length === 2) {
    const seg = sampleLine(clean[0], clean[1], stepPx);
    return closed
      ? seg.concat(sampleLine(clean[1], clean[0], stepPx).slice(1))
      : seg;
  }

  let ext;
  const n = clean.length;
  if (closed) {
    ext = [clean[n - 1], ...clean, clean[0], clean[1]];
  } else {
    const first = {
      x: 2 * clean[0].x - clean[1].x,
      y: 2 * clean[0].y - clean[1].y,
    };
    const last = {
      x: 2 * clean[n - 1].x - clean[n - 2].x,
      y: 2 * clean[n - 1].y - clean[n - 2].y,
    };
    ext = [first, ...clean, last];
  }

  const out = [];
  const segCount = closed ? n : n - 1;
  const lerp = (a, b, f) => ({
    x: a.x + (b.x - a.x) * f,
    y: a.y + (b.y - a.y) * f,
  });

  for (let i = 0; i < segCount; i++) {
    const p0 = ext[i];
    const p1 = ext[i + 1];
    const p2 = ext[i + 2];
    const p3 = ext[i + 3];
    const t0 = 0;
    const t1 = t0 + Math.pow(Math.max(1e-3, dist(p0, p1)), 0.5);
    const t2 = t1 + Math.pow(Math.max(1e-3, dist(p1, p2)), 0.5);
    const t3 = t2 + Math.pow(Math.max(1e-3, dist(p2, p3)), 0.5);
    const segLen = dist(p1, p2);
    const steps = Math.max(4, Math.ceil(segLen / Math.max(1, stepPx)));

    for (let s = 0; s <= steps; s++) {
      if (i > 0 && s === 0) continue;
      const t = t1 + ((t2 - t1) * s) / steps;
      const a1 = lerp(p0, p1, (t - t0) / (t1 - t0));
      const a2 = lerp(p1, p2, (t - t1) / (t2 - t1));
      const a3 = lerp(p2, p3, (t - t2) / (t3 - t2));
      const b1 = lerp(a1, a2, (t - t0) / (t2 - t0));
      const b2 = lerp(a2, a3, (t - t1) / (t3 - t1));
      out.push(lerp(b1, b2, (t - t1) / (t2 - t1)));
    }
  }
  return out;
}

function sampleEllipseArc(
  cx,
  cy,
  rx,
  ry,
  startDeg = 0,
  endDeg = 360,
  rotationDeg = 0,
  stepPx = 4,
) {
  const startRad = (startDeg * Math.PI) / 180;
  const endRad = (endDeg * Math.PI) / 180;
  const rotRad = (rotationDeg * Math.PI) / 180;
  const cosR = Math.cos(rotRad);
  const sinR = Math.sin(rotRad);
  const sweep = endRad - startRad;
  // Ramanujan approximation for ellipse perimeter scaled by arc fraction
  const h = Math.pow(rx - ry, 2) / Math.max(1e-6, Math.pow(rx + ry, 2));
  const perim =
    Math.PI *
    (rx + ry) *
    (1 + (3 * h) / (10 + Math.sqrt(Math.max(0, 4 - 3 * h))));
  const arcLen = Math.abs(sweep / (2 * Math.PI)) * perim;
  const steps = Math.max(12, Math.ceil(arcLen / Math.max(1, stepPx)));
  const out = [];
  for (let i = 0; i <= steps; i++) {
    const a = startRad + (sweep * i) / steps;
    const lx = rx * Math.cos(a);
    const ly = ry * Math.sin(a);
    out.push({
      x: cx + lx * cosR - ly * sinR,
      y: cy + lx * sinR + ly * cosR,
    });
  }
  return out;
}

function sampleRect(x, y, w, h, radiusPx = 0, stepPx = 4) {
  const r = clamp(radiusPx, 0, Math.min(w, h) / 2);
  if (r < 1) {
    return [
      ...sampleLine({ x, y }, { x: x + w, y }, stepPx),
      ...sampleLine({ x: x + w, y }, { x: x + w, y: y + h }, stepPx).slice(1),
      ...sampleLine({ x: x + w, y: y + h }, { x, y: y + h }, stepPx).slice(1),
      ...sampleLine({ x, y: y + h }, { x, y }, stepPx).slice(1),
    ];
  }
  const out = [];
  const append = (pts) => {
    for (let i = out.length ? 1 : 0; i < pts.length; i++) out.push(pts[i]);
  };
  append(sampleLine({ x: x + r, y }, { x: x + w - r, y }, stepPx));
  append(sampleEllipseArc(x + w - r, y + r, r, r, 270, 360, 0, stepPx));
  append(
    sampleLine({ x: x + w, y: y + r }, { x: x + w, y: y + h - r }, stepPx),
  );
  append(sampleEllipseArc(x + w - r, y + h - r, r, r, 0, 90, 0, stepPx));
  append(
    sampleLine({ x: x + w - r, y: y + h }, { x: x + r, y: y + h }, stepPx),
  );
  append(sampleEllipseArc(x + r, y + h - r, r, r, 90, 180, 0, stepPx));
  append(sampleLine({ x, y: y + h - r }, { x, y: y + r }, stepPx));
  append(sampleEllipseArc(x + r, y + r, r, r, 180, 270, 0, stepPx));
  return out;
}

function samplePolygon(
  cx,
  cy,
  outerRPx,
  sides = 5,
  rotationDeg = -90,
  innerRPx = null,
  stepPx = 4,
) {
  const n = clamp(Math.round(sides), 3, 32);
  const vertices = [];
  const totalVerts = innerRPx != null ? n * 2 : n;
  const startRad = (rotationDeg * Math.PI) / 180;
  for (let i = 0; i < totalVerts; i++) {
    const a = startRad + (2 * Math.PI * i) / totalVerts;
    const rad = innerRPx != null && i % 2 === 1 ? innerRPx : outerRPx;
    vertices.push({ x: cx + rad * Math.cos(a), y: cy + rad * Math.sin(a) });
  }
  const out = [];
  for (let i = 0; i < vertices.length; i++) {
    const seg = sampleLine(
      vertices[i],
      vertices[(i + 1) % vertices.length],
      stepPx,
    );
    for (let j = out.length ? 1 : 0; j < seg.length; j++) out.push(seg[j]);
  }
  return out;
}

// W3C SVG 1.1 F.6.5 endpoint-to-center elliptical arc conversion (screen coords).
function sampleSvgArc(
  p1,
  rxIn,
  ryIn,
  xAxisRotDeg,
  largeArcFlag,
  sweepFlag,
  p2,
  stepPx = 4,
) {
  if (dist(p1, p2) < 0.25) return [p1];
  let rx = Math.abs(rxIn);
  let ry = Math.abs(ryIn);
  if (rx < 1e-4 || ry < 1e-4) return sampleLine(p1, p2, stepPx);

  const phi = (xAxisRotDeg * Math.PI) / 180;
  const cosP = Math.cos(phi);
  const sinP = Math.sin(phi);
  const dx2 = (p1.x - p2.x) / 2;
  const dy2 = (p1.y - p2.y) / 2;
  const x1p = cosP * dx2 + sinP * dy2;
  const y1p = -sinP * dx2 + cosP * dy2;

  const lam = (x1p * x1p) / (rx * rx) + (y1p * y1p) / (ry * ry);
  if (lam > 1) {
    const s = Math.sqrt(lam);
    rx *= s;
    ry *= s;
  }

  const rx2 = rx * rx;
  const ry2 = ry * ry;
  const x1p2 = x1p * x1p;
  const y1p2 = y1p * y1p;
  const num = Math.max(0, rx2 * ry2 - rx2 * y1p2 - ry2 * x1p2);
  const den = Math.max(1e-9, rx2 * y1p2 + ry2 * x1p2);
  const coef = (largeArcFlag === sweepFlag ? -1 : 1) * Math.sqrt(num / den);
  const cxp = (coef * rx * y1p) / ry;
  const cyp = (-coef * ry * x1p) / rx;

  const cx = cosP * cxp - sinP * cyp + (p1.x + p2.x) / 2;
  const cy = sinP * cxp + cosP * cyp + (p1.y + p2.y) / 2;

  const vecAngle = (ux, uy, vx, vy) => {
    const dot = ux * vx + uy * vy;
    const len = Math.max(1e-9, Math.hypot(ux, uy) * Math.hypot(vx, vy));
    const sign = ux * vy - uy * vx < 0 ? -1 : 1;
    return sign * Math.acos(clamp(dot / len, -1, 1));
  };

  const theta1 = vecAngle(1, 0, (x1p - cxp) / rx, (y1p - cyp) / ry);
  let dTheta = vecAngle(
    (x1p - cxp) / rx,
    (y1p - cyp) / ry,
    (-x1p - cxp) / rx,
    (-y1p - cyp) / ry,
  );
  if (!sweepFlag && dTheta > 0) dTheta -= 2 * Math.PI;
  else if (sweepFlag && dTheta < 0) dTheta += 2 * Math.PI;

  const startDeg = (theta1 * 180) / Math.PI;
  const endDeg = ((theta1 + dTheta) * 180) / Math.PI;
  return sampleEllipseArc(
    cx,
    cy,
    rx,
    ry,
    startDeg,
    endDeg,
    xAxisRotDeg,
    stepPx,
  );
}

// Parse standard SVG path `d` string in 0..1000 coordinates into an array of screen-space strokes.
function sampleSvgPath(d, drawBounds, clampBounds = drawBounds, stepPx = 4) {
  const src = String(d || "");
  const cmdRe = /([MmLlHhVvQqTtCcSsAaZz])/g;
  const parts = [];
  let match;
  let lastCmd = null;
  let lastIdx = 0;
  while ((match = cmdRe.exec(src)) !== null) {
    if (lastCmd !== null) {
      parts.push({ cmd: lastCmd, raw: src.slice(lastIdx, match.index) });
    }
    lastCmd = match[1];
    lastIdx = match.index + 1;
  }
  if (lastCmd !== null) {
    parts.push({ cmd: lastCmd, raw: src.slice(lastIdx) });
  }

  const readNums = (raw) => {
    const out = [];
    const re = /-?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/gi;
    let m;
    while ((m = re.exec(raw)) !== null) out.push(Number(m[0]));
    return out;
  };

  // Arc commands allow compact flags like "01" without whitespace!
  const readArcArgs = (raw) => {
    const out = [];
    let i = 0;
    const skip = () => {
      while (i < raw.length && /[\s,]/.test(raw[i])) i++;
    };
    const nextNum = () => {
      skip();
      const m = /^-?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/i.exec(raw.slice(i));
      if (!m) return null;
      i += m[0].length;
      return Number(m[0]);
    };
    const nextFlag = () => {
      skip();
      if (i < raw.length && (raw[i] === "0" || raw[i] === "1")) {
        return Number(raw[i++]);
      }
      return null;
    };
    while (i < raw.length) {
      const rx = nextNum();
      if (rx === null) break;
      const ry = nextNum();
      const rot = nextNum();
      const la = nextFlag();
      const sw = nextFlag();
      const x = nextNum();
      const y = nextNum();
      if ([ry, rot, la, sw, x, y].some((v) => v === null)) break;
      out.push(rx, ry, rot, la, sw, x, y);
    }
    return out;
  };

  const toPt = (nx, ny) =>
    toScreenPoint(drawBounds, { x: nx, y: ny }, clampBounds);
  const strokes = [];
  let current = null;
  let cx = 0;
  let cy = 0;
  let sx = 0;
  let sy = 0;
  let lcx = null;
  let lcy = null;
  let lqx = null;
  let lqy = null;

  const pushPts = (pts) => {
    if (!current) current = [];
    for (let i = current.length ? 1 : 0; i < pts.length; i++)
      current.push(pts[i]);
  };
  const flush = () => {
    if (current && current.length >= 2) strokes.push(current);
    current = null;
  };

  for (const { cmd, raw } of parts) {
    const upper = cmd.toUpperCase();
    const rel = cmd !== upper;
    if (upper === "Z") {
      if (current && current.length) {
        pushPts(sampleLine(toPt(cx, cy), toPt(sx, sy), stepPx));
        cx = sx;
        cy = sy;
      }
      lcx = lcy = lqx = lqy = null;
      continue;
    }
    const nums = upper === "A" ? readArcArgs(raw) : readNums(raw);
    let idx = 0;
    if (upper === "M") {
      while (idx + 1 < nums.length) {
        const nx = rel ? cx + nums[idx] : nums[idx];
        const ny = rel ? cy + nums[idx + 1] : nums[idx + 1];
        if (idx === 0) {
          flush();
          sx = cx = nx;
          sy = cy = ny;
          current = [toPt(cx, cy)];
        } else {
          pushPts(sampleLine(toPt(cx, cy), toPt(nx, ny), stepPx));
          cx = nx;
          cy = ny;
        }
        idx += 2;
      }
      lcx = lcy = lqx = lqy = null;
    } else if (upper === "L") {
      while (idx + 1 < nums.length) {
        const nx = rel ? cx + nums[idx] : nums[idx];
        const ny = rel ? cy + nums[idx + 1] : nums[idx + 1];
        pushPts(sampleLine(toPt(cx, cy), toPt(nx, ny), stepPx));
        cx = nx;
        cy = ny;
        idx += 2;
      }
      lcx = lcy = lqx = lqy = null;
    } else if (upper === "H") {
      while (idx < nums.length) {
        const nx = rel ? cx + nums[idx] : nums[idx];
        pushPts(sampleLine(toPt(cx, cy), toPt(nx, cy), stepPx));
        cx = nx;
        idx += 1;
      }
      lcx = lcy = lqx = lqy = null;
    } else if (upper === "V") {
      while (idx < nums.length) {
        const ny = rel ? cy + nums[idx] : nums[idx];
        pushPts(sampleLine(toPt(cx, cy), toPt(cx, ny), stepPx));
        cy = ny;
        idx += 1;
      }
      lcx = lcy = lqx = lqy = null;
    } else if (upper === "Q") {
      while (idx + 3 < nums.length) {
        const qx = rel ? cx + nums[idx] : nums[idx];
        const qy = rel ? cy + nums[idx + 1] : nums[idx + 1];
        const nx = rel ? cx + nums[idx + 2] : nums[idx + 2];
        const ny = rel ? cy + nums[idx + 3] : nums[idx + 3];
        pushPts(
          sampleQuadraticBezier(
            toPt(cx, cy),
            toPt(qx, qy),
            toPt(nx, ny),
            stepPx,
          ),
        );
        lqx = qx;
        lqy = qy;
        lcx = lcy = null;
        cx = nx;
        cy = ny;
        idx += 4;
      }
    } else if (upper === "T") {
      while (idx + 1 < nums.length) {
        const qx = lqx != null ? 2 * cx - lqx : cx;
        const qy = lqy != null ? 2 * cy - lqy : cy;
        const nx = rel ? cx + nums[idx] : nums[idx];
        const ny = rel ? cy + nums[idx + 1] : nums[idx + 1];
        pushPts(
          sampleQuadraticBezier(
            toPt(cx, cy),
            toPt(qx, qy),
            toPt(nx, ny),
            stepPx,
          ),
        );
        lqx = qx;
        lqy = qy;
        lcx = lcy = null;
        cx = nx;
        cy = ny;
        idx += 2;
      }
    } else if (upper === "C") {
      while (idx + 5 < nums.length) {
        const c1x = rel ? cx + nums[idx] : nums[idx];
        const c1y = rel ? cy + nums[idx + 1] : nums[idx + 1];
        const c2x = rel ? cx + nums[idx + 2] : nums[idx + 2];
        const c2y = rel ? cy + nums[idx + 3] : nums[idx + 3];
        const nx = rel ? cx + nums[idx + 4] : nums[idx + 4];
        const ny = rel ? cy + nums[idx + 5] : nums[idx + 5];
        pushPts(
          sampleCubicBezier(
            toPt(cx, cy),
            toPt(c1x, c1y),
            toPt(c2x, c2y),
            toPt(nx, ny),
            stepPx,
          ),
        );
        lcx = c2x;
        lcy = c2y;
        lqx = lqy = null;
        cx = nx;
        cy = ny;
        idx += 6;
      }
    } else if (upper === "S") {
      while (idx + 3 < nums.length) {
        const c1x = lcx != null ? 2 * cx - lcx : cx;
        const c1y = lcy != null ? 2 * cy - lcy : cy;
        const c2x = rel ? cx + nums[idx] : nums[idx];
        const c2y = rel ? cy + nums[idx + 1] : nums[idx + 1];
        const nx = rel ? cx + nums[idx + 2] : nums[idx + 2];
        const ny = rel ? cy + nums[idx + 3] : nums[idx + 3];
        pushPts(
          sampleCubicBezier(
            toPt(cx, cy),
            toPt(c1x, c1y),
            toPt(c2x, c2y),
            toPt(nx, ny),
            stepPx,
          ),
        );
        lcx = c2x;
        lcy = c2y;
        lqx = lqy = null;
        cx = nx;
        cy = ny;
        idx += 4;
      }
    } else if (upper === "A") {
      while (idx + 6 < nums.length) {
        const rxPx = (Math.abs(nums[idx]) * drawBounds.width) / 1000;
        const ryPx = (Math.abs(nums[idx + 1]) * drawBounds.height) / 1000;
        const rot = nums[idx + 2];
        const la = nums[idx + 3] ? 1 : 0;
        const sw = nums[idx + 4] ? 1 : 0;
        const nx = rel ? cx + nums[idx + 5] : nums[idx + 5];
        const ny = rel ? cy + nums[idx + 6] : nums[idx + 6];
        pushPts(
          sampleSvgArc(
            toPt(cx, cy),
            rxPx,
            ryPx,
            rot,
            la,
            sw,
            toPt(nx, ny),
            stepPx,
          ),
        );
        cx = nx;
        cy = ny;
        lcx = lcy = lqx = lqy = null;
        idx += 7;
      }
    }
  }
  flush();
  return strokes;
}

// Resample a pixel-space polyline to uniform spacing while preserving sharp corners (>55 deg).
function resampleStroke(rawPts, spacingPx = 5, maxPoints = MAX_STROKE_POINTS) {
  if (!Array.isArray(rawPts) || rawPts.length === 0) return [];
  const clean = [rawPts[0]];
  for (let i = 1; i < rawPts.length; i++) {
    if (dist(rawPts[i], clean[clean.length - 1]) >= 0.35) clean.push(rawPts[i]);
  }
  if (clean.length === 1)
    return [{ x: clean[0].x, y: clean[0].y, corner: false }];

  let totalLen = 0;
  for (let i = 1; i < clean.length; i++)
    totalLen += dist(clean[i - 1], clean[i]);
  const effectiveSpacing = Math.max(
    spacingPx,
    totalLen / Math.max(4, maxPoints - 2),
  );

  // Split at sharp corners so corners remain exact vertices with optional dwell.
  const runs = [];
  let run = [clean[0]];
  for (let i = 1; i < clean.length - 1; i++) {
    const prev = clean[i - 1];
    const curr = clean[i];
    const next = clean[i + 1];
    const v1x = curr.x - prev.x;
    const v1y = curr.y - prev.y;
    const v2x = next.x - curr.x;
    const v2y = next.y - curr.y;
    const l1 = Math.hypot(v1x, v1y);
    const l2 = Math.hypot(v2x, v2y);
    let sharp = false;
    if (l1 > 0.5 && l2 > 0.5) {
      const cosA = clamp((v1x * v2x + v1y * v2y) / (l1 * l2), -1, 1);
      if (cosA < 0.57) sharp = true; // > ~55 degrees turn
    }
    run.push(curr);
    if (sharp) {
      runs.push(run);
      run = [curr];
    }
  }
  run.push(clean[clean.length - 1]);
  runs.push(run);

  const out = [];
  for (let rIdx = 0; rIdx < runs.length; rIdx++) {
    const seg = runs[rIdx];
    const cum = [0];
    for (let i = 1; i < seg.length; i++) {
      cum.push(cum[i - 1] + dist(seg[i - 1], seg[i]));
    }
    const len = cum[cum.length - 1];
    const count = Math.max(1, Math.round(len / Math.max(1, effectiveSpacing)));
    let cursor = 0;
    for (let k = 0; k <= count; k++) {
      if (rIdx > 0 && k === 0) continue;
      const targetD = (len * k) / count;
      while (cursor + 1 < cum.length - 1 && cum[cursor + 1] < targetD) cursor++;
      const segD = Math.max(1e-6, cum[cursor + 1] - cum[cursor]);
      const f = clamp((targetD - cum[cursor]) / segD, 0, 1);
      const p = {
        x: seg[cursor].x + (seg[cursor + 1].x - seg[cursor].x) * f,
        y: seg[cursor].y + (seg[cursor + 1].y - seg[cursor].y) * f,
        corner: k === count && rIdx < runs.length - 1,
      };
      out.push(p);
    }
  }
  return out;
}

function pathLength(pts) {
  let len = 0;
  for (let i = 1; i < pts.length; i++) len += dist(pts[i - 1], pts[i]);
  return len;
}

function easeProgress(u, mode = "human") {
  const t = clamp(u, 0, 1);
  if (mode === "linear") return t;
  if (mode === "ease_in_out") return 0.5 - 0.5 * Math.cos(Math.PI * t);
  // Minimum-jerk trajectory (zero velocity & acceleration at start and finish)
  const t3 = t * t * t;
  return t3 * (10 + t * (-15 + 6 * t));
}

function spacingForSpeed(speed) {
  if (speed === "fast") return 7.5;
  if (speed === "slow" || speed === "precise") return 3.5;
  return 5.0;
}

// Compile any structured stroke descriptor into one or more pixel-space point arrays.
function compileStroke(stroke, drawBounds, clampBounds = drawBounds) {
  if (!stroke || typeof stroke !== "object") {
    throw Error("Invalid stroke specification.");
  }
  const type = String(
    stroke.type || (stroke.d ? "svg" : stroke.points ? "polyline" : "line"),
  ).toLowerCase();
  const stepPx = spacingForSpeed(stroke.speed);
  const toPt = (x, y) => toScreenPoint(drawBounds, { x, y }, clampBounds);
  const minSide = Math.min(drawBounds.width, drawBounds.height);
  const clampPt = (p) => ({
    x: clamp(
      p.x,
      clampBounds.x,
      clampBounds.x + Math.max(0, clampBounds.width - 1),
    ),
    y: clamp(
      p.y,
      clampBounds.y,
      clampBounds.y + Math.max(0, clampBounds.height - 1),
    ),
  });

  let rawStrokes = [];
  if (type === "dot" || type === "point") {
    const x = Number(stroke.x ?? stroke.cx);
    const y = Number(stroke.y ?? stroke.cy);
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      throw Error("Dot stroke requires numeric x, y.");
    }
    const p = toPt(x, y);
    rawStrokes = [[p, clampPt({ x: p.x + 1.5, y: p.y })]];
  } else if (type === "svg" || type === "svg_path") {
    if (typeof stroke.d !== "string" || !stroke.d.trim()) {
      throw Error("SVG stroke requires a non-empty `d` path string.");
    }
    rawStrokes = sampleSvgPath(stroke.d, drawBounds, clampBounds, stepPx);
  } else if (type === "line") {
    if (
      ![stroke.x, stroke.y, stroke.x2, stroke.y2].every((n) =>
        Number.isFinite(Number(n)),
      )
    ) {
      throw Error("Line stroke requires numeric x, y, x2, y2.");
    }
    rawStrokes = [
      sampleLine(
        toPt(Number(stroke.x), Number(stroke.y)),
        toPt(Number(stroke.x2), Number(stroke.y2)),
        stepPx,
      ),
    ];
  } else if (type === "polyline" || type === "path" || type === "freehand") {
    const pts = (Array.isArray(stroke.points) ? stroke.points : [])
      .map(normalizePoint)
      .filter(Boolean)
      .map((p) => toPt(p.x, p.y));
    if (pts.length === 1) {
      rawStrokes = [[pts[0], clampPt({ x: pts[0].x + 1.5, y: pts[0].y })]];
    } else if (pts.length < 2) {
      throw Error("Polyline stroke requires at least 1 point.");
    } else if (stroke.smooth && pts.length >= 3) {
      rawStrokes = [
        sampleCatmullRom(pts, { closed: Boolean(stroke.closed), stepPx }),
      ];
    } else {
      const merged = [];
      const count = stroke.closed ? pts.length : pts.length - 1;
      for (let i = 0; i < count; i++) {
        const seg = sampleLine(pts[i], pts[(i + 1) % pts.length], stepPx);
        for (let j = merged.length ? 1 : 0; j < seg.length; j++) {
          merged.push(seg[j]);
        }
      }
      rawStrokes = [merged];
    }
  } else if (type === "bezier" || type === "cubic" || type === "quadratic") {
    const pts = (Array.isArray(stroke.points) ? stroke.points : [])
      .map(normalizePoint)
      .filter(Boolean)
      .map((p) => toPt(p.x, p.y));
    if (pts.length === 3) {
      rawStrokes = [sampleQuadraticBezier(pts[0], pts[1], pts[2], stepPx)];
    } else if (pts.length >= 4) {
      const out = [];
      for (let i = 0; i + 3 < pts.length; i += 3) {
        const seg = sampleCubicBezier(
          pts[i],
          pts[i + 1],
          pts[i + 2],
          pts[i + 3],
          stepPx,
        );
        for (let j = out.length ? 1 : 0; j < seg.length; j++) out.push(seg[j]);
      }
      rawStrokes = [out];
    } else {
      throw Error("Bezier stroke requires 3 (quadratic) or 4+ (cubic) points.");
    }
  } else if (type === "circle" || type === "arc") {
    const cx = Number(stroke.cx ?? stroke.x);
    const cy = Number(stroke.cy ?? stroke.y);
    const r = Number(stroke.r ?? stroke.radius);
    if (
      !Number.isFinite(cx) ||
      !Number.isFinite(cy) ||
      !Number.isFinite(r) ||
      r <= 0
    ) {
      throw Error("Circle/arc stroke requires numeric cx, cy, and r > 0.");
    }
    const center = toPt(cx, cy);
    const rPx = (r / 1000) * minSide;
    rawStrokes = [
      sampleEllipseArc(
        center.x,
        center.y,
        rPx,
        rPx,
        Number(stroke.start_deg ?? 0),
        Number(stroke.end_deg ?? 360),
        Number(stroke.rotation_deg ?? 0),
        stepPx,
      ).map(clampPt),
    ];
  } else if (type === "ellipse" || type === "oval") {
    const cx = Number(stroke.cx ?? stroke.x);
    const cy = Number(stroke.cy ?? stroke.y);
    const rx = Number(stroke.rx ?? stroke.r);
    const ry = Number(stroke.ry ?? stroke.r);
    if (
      !Number.isFinite(cx) ||
      !Number.isFinite(cy) ||
      !Number.isFinite(rx) ||
      !Number.isFinite(ry) ||
      rx <= 0 ||
      ry <= 0
    ) {
      throw Error("Ellipse stroke requires numeric cx, cy, rx > 0, ry > 0.");
    }
    const center = toPt(cx, cy);
    const rxPx = stroke.aspect_lock
      ? (rx / 1000) * minSide
      : (rx / 1000) * drawBounds.width;
    const ryPx = stroke.aspect_lock
      ? (ry / 1000) * minSide
      : (ry / 1000) * drawBounds.height;
    rawStrokes = [
      sampleEllipseArc(
        center.x,
        center.y,
        rxPx,
        ryPx,
        Number(stroke.start_deg ?? 0),
        Number(stroke.end_deg ?? 360),
        Number(stroke.rotation_deg ?? 0),
        stepPx,
      ).map(clampPt),
    ];
  } else if (type === "rect" || type === "rectangle") {
    const x = Number(stroke.x);
    const y = Number(stroke.y);
    const w = Number(stroke.w);
    const h = Number(stroke.h);
    if (![x, y, w, h].every(Number.isFinite) || w <= 0 || h <= 0) {
      throw Error("Rect stroke requires numeric x, y, w > 0, h > 0.");
    }
    const p0 = toPt(x, y);
    const p1 = toPt(x + w, y + h);
    const radiusPx = ((Number(stroke.radius) || 0) / 1000) * minSide;
    rawStrokes = [
      sampleRect(p0.x, p0.y, p1.x - p0.x, p1.y - p0.y, radiusPx, stepPx).map(
        clampPt,
      ),
    ];
  } else if (type === "polygon" || type === "star") {
    const cx = Number(stroke.cx ?? stroke.x);
    const cy = Number(stroke.cy ?? stroke.y);
    const r = Number(stroke.r ?? stroke.radius);
    if (
      !Number.isFinite(cx) ||
      !Number.isFinite(cy) ||
      !Number.isFinite(r) ||
      r <= 0
    ) {
      throw Error("Polygon/star stroke requires numeric cx, cy, and r > 0.");
    }
    const sides = Number(
      stroke.sides ?? stroke.points ?? (type === "star" ? 5 : 6),
    );
    const rPx = (r / 1000) * minSide;
    const innerR =
      type === "star"
        ? Number.isFinite(Number(stroke.inner_r))
          ? (Number(stroke.inner_r) / 1000) * minSide
          : rPx * 0.42
        : null;
    const center = toPt(cx, cy);
    rawStrokes = [
      samplePolygon(
        center.x,
        center.y,
        rPx,
        sides,
        Number(stroke.rotation_deg ?? -90),
        innerR,
        stepPx,
      ).map(clampPt),
    ];
  } else {
    throw Error("Unsupported stroke type: " + type);
  }

  return rawStrokes
    .map((pts) => resampleStroke(pts, stepPx, MAX_STROKE_POINTS))
    .filter((pts) => pts.length >= 2);
}

function parseHoldKeys(raw) {
  const list = Array.isArray(raw)
    ? raw.flatMap((v) => String(v || "").split("+"))
    : String(raw || "").split("+");
  const normalized = [];
  const seen = new Set();
  for (const part of list) {
    const k = normalizeShortcut(part);
    if (!k || seen.has(k)) continue;
    seen.add(k);
    normalized.push(k);
  }
  if (!normalized.length || normalized.length > 5) {
    throw Error("Expected 1 to 5 valid keys for key_hold/key_repeat.");
  }
  // Put modifiers first so their bitmask applies to subsequent non-modifier keys.
  const mods = normalized.filter((k) => MODIFIER_NAMES.has(k));
  const regular = normalized.filter((k) => !MODIFIER_NAMES.has(k));
  return [...mods, ...regular];
}

function normalizeButton(raw) {
  const b = String(raw || "left").toLowerCase();
  if (b === "right" || b === "middle" || b === "left") return b;
  throw Error("Unsupported mouse button: " + raw);
}

function createMotionSession({
  driver,
  cursor,
  front,
  bounds,
  hostPid,
  signal,
  guard = async () => {},
  onCursor = () => {},
  delay = defaultSleep,
  now = () => performance.now(),
  pointerTolerance = 16,
  verifyLock = null,
}) {
  const heldButtons = new Set();
  const heldKeys = [];
  let lastSent = null;
  let lastCursorEmit = -Infinity;
  let expectedClicks =
    typeof driver.clicks === "function" ? driver.clicks() : 0;
  let expectedStrokes =
    typeof driver.strokes === "function" ? driver.strokes() : 0;
  let initialCursor = null;

  const cancelled = () => {
    if (signal?.aborted) throw Error("Cancelled");
  };

  const currentModMask = () => {
    let mask = 0;
    for (const k of heldKeys) {
      if (Object.hasOwn(MODIFIER_FLAGS, k)) mask |= MODIFIER_FLAGS[k];
    }
    return mask;
  };

  const emitOverlay = (pt, kind, label, penDown, force = false) => {
    const t = now();
    if (!force && t - lastCursorEmit < 28) return;
    lastCursorEmit = t;
    const norm = toNormalizedPoint(bounds, pt);
    onCursor({
      x: norm.x,
      y: norm.y,
      kind,
      label,
      fast: true,
      continuous: true,
      pen_down: Boolean(penDown),
    });
  };

  const syncHardwareCounters = () => {
    if (typeof driver.clicks === "function") expectedClicks = driver.clicks();
    if (typeof driver.strokes === "function")
      expectedStrokes = driver.strokes();
  };

  const checkTakeover = async () => {
    cancelled();
    if (typeof verifyLock === "function") verifyLock();
    if (typeof front === "function" && hostPid != null) {
      const f = front();
      if (f?.pid === hostPid) throw Error("Paused · Zip was frontmost.");
    }
    if (
      typeof driver.clicks === "function" &&
      driver.clicks() > expectedClicks
    ) {
      throw Error("Paused · You took over control.");
    }
    if (
      typeof driver.strokes === "function" &&
      driver.strokes() > expectedStrokes
    ) {
      throw Error("Paused · You took over control.");
    }
    if (
      heldButtons.size === 0 &&
      typeof driver.pressing === "function" &&
      driver.pressing()
    ) {
      throw Error("Paused · You took over control.");
    }
    if (
      heldKeys.length === 0 &&
      typeof driver.typing === "function" &&
      driver.typing()
    ) {
      throw Error("Paused · You took over control.");
    }
    if (typeof cursor === "function") {
      const observed = await cursor();
      cancelled();
      if (
        observed &&
        Number.isFinite(observed.x) &&
        Number.isFinite(observed.y)
      ) {
        if (lastSent) {
          if (dist(observed, lastSent) > pointerTolerance) {
            throw Error("Paused · You took over control.");
          }
        } else if (
          initialCursor &&
          dist(observed, initialCursor) > pointerTolerance
        ) {
          throw Error("Paused · You took over control.");
        }
      }
    }
  };

  const readStartCursor = async () => {
    if (lastSent) return lastSent;
    if (typeof cursor === "function") {
      const c = await cursor();
      cancelled();
      if (c && Number.isFinite(c.x) && Number.isFinite(c.y)) {
        initialCursor = c;
        return c;
      }
    }
    return toScreenPoint(bounds, { x: 500, y: 500 });
  };

  const postKeyDown = (keyName, autorepeat = false) => {
    const mask = currentModMask() | (MODIFIER_FLAGS[keyName] || 0);
    if (typeof driver.keyState === "function") {
      driver.keyState(keyName, true, mask, autorepeat);
    } else if (typeof driver.keyDown === "function") {
      driver.keyDown(keyName, mask, autorepeat);
    } else {
      throw Error("Native driver does not support continuous key holds.");
    }
    if (!autorepeat && !heldKeys.includes(keyName)) heldKeys.push(keyName);
    syncHardwareCounters();
  };

  const postKeyUp = (keyName) => {
    const idx = heldKeys.lastIndexOf(keyName);
    if (idx >= 0) heldKeys.splice(idx, 1);
    const mask = currentModMask();
    if (typeof driver.keyState === "function") {
      driver.keyState(keyName, false, mask, false);
    } else if (typeof driver.keyUp === "function") {
      driver.keyUp(keyName, mask);
    }
    syncHardwareCounters();
  };

  const postMouseMove = (pt) => {
    const delta = lastSent
      ? { x: pt.x - lastSent.x, y: pt.y - lastSent.y }
      : null;
    const activeBtn = heldButtons.values().next().value || null;
    const mask = currentModMask();
    if (activeBtn) {
      if (typeof driver.mouseDrag === "function") {
        driver.mouseDrag(pt, activeBtn, mask, delta);
      } else {
        driver.move(pt, mask, delta);
      }
    } else {
      driver.move(pt, mask, delta);
    }
    lastSent = pt;
  };

  const postMouseDown = (pt, button = "left") => {
    const mask = currentModMask();
    if (typeof driver.mouseDown !== "function") {
      throw Error("Native driver does not support mouseDown/drag.");
    }
    driver.mouseDown(pt, button, mask);
    heldButtons.add(button);
    lastSent = pt;
    syncHardwareCounters();
  };

  const postMouseUp = (pt, button = "left") => {
    const mask = currentModMask();
    if (typeof driver.mouseUp === "function") {
      driver.mouseUp(pt, button, mask);
    }
    heldButtons.delete(button);
    lastSent = pt;
    syncHardwareCounters();
  };

  const holdModifiers = (mods = [], extraKeys = []) => {
    const toPress = [];
    for (const raw of [...mods, ...extraKeys]) {
      const k = normalizeShortcut(String(raw || ""));
      if (!k || heldKeys.includes(k)) continue;
      toPress.push(k);
    }
    const ordered = [
      ...toPress.filter((k) => MODIFIER_NAMES.has(k)),
      ...toPress.filter((k) => !MODIFIER_NAMES.has(k)),
    ];
    for (const k of ordered) postKeyDown(k, false);
    return ordered;
  };

  const releaseKeysList = (list) => {
    for (let i = list.length - 1; i >= 0; i--) {
      try {
        postKeyUp(list[i]);
      } catch {}
    }
  };

  async function sleepInterruptible(ms) {
    const total = Math.max(0, Number(ms) || 0);
    if (total === 0) return;
    const end = now() + total;
    while (true) {
      await checkTakeover();
      const rem = end - now();
      if (rem <= 0) break;
      await delay(Math.min(20, rem), undefined, { signal });
    }
  }

  async function runPacedPoints(
    points,
    {
      durationMs,
      speed = "normal",
      ease = "linear",
      kind = "move",
      label = "Moving…",
      penDown = false,
      cornerDwellMs = 0,
    } = {},
  ) {
    if (!points.length) return;
    const len = pathLength(points);
    const rate = SPEED_PX_PER_SEC[speed] || SPEED_PX_PER_SEC.normal;
    const totalMs = Number.isFinite(Number(durationMs))
      ? clamp(Number(durationMs), 20, 12000)
      : clamp(Math.round((len / rate) * 1000), 45, 2200);

    // Precompute cumulative arc fractions so easing maps uniformly onto spatial distance.
    const cum = [0];
    for (let i = 1; i < points.length; i++) {
      cum.push(cum[i - 1] + dist(points[i - 1], points[i]));
    }
    const totalDist = Math.max(1e-6, cum[cum.length - 1]);
    const n = points.length;
    const t0 = now();
    let extraDwell = 0;

    for (let i = 0; i < n; i++) {
      await checkTakeover();
      const pt = points[i];
      if (i > 0) {
        // Compute target timestamp along eased or linear arc-length schedule.
        const frac = cum[i] / totalDist;
        // Invert ease approximately via direct monotone mapping on index fraction:
        const targetOffset =
          ease === "linear"
            ? frac * totalMs
            : (i / Math.max(1, n - 1)) * totalMs;
        const waitMs = t0 + extraDwell + targetOffset - now();
        if (waitMs >= 2) {
          await delay(Math.min(40, waitMs), undefined, { signal });
          await checkTakeover();
        }
      }
      postMouseMove(pt);
      emitOverlay(pt, kind, label, penDown, i === 0 || i === n - 1);
      if (cornerDwellMs > 0 && pt.corner && i < n - 1) {
        await delay(cornerDwellMs, undefined, { signal });
        extraDwell += cornerDwellMs;
      }
    }
  }

  // Smoothly sample points along an eased time schedule for glide/drag paths.
  function resampleWithEase(pts, durationMs, speed, ease) {
    const len = pathLength(pts);
    const rate = SPEED_PX_PER_SEC[speed] || SPEED_PX_PER_SEC.normal;
    const totalMs = Number.isFinite(Number(durationMs))
      ? clamp(Number(durationMs), 25, 12000)
      : clamp(Math.round((len / rate) * 1000), 65, 1800);
    // ~90 Hz frame budget (every ~11 ms), clamped cleanly
    const frameCount = clamp(Math.round(totalMs / 11), 6, MAX_STROKE_POINTS);
    const cum = [0];
    for (let i = 1; i < pts.length; i++) {
      cum.push(cum[i - 1] + dist(pts[i - 1], pts[i]));
    }
    const totalDist = cum[cum.length - 1];
    if (totalDist < 0.5) return { points: [pts[pts.length - 1]], totalMs: 20 };

    const out = [];
    let cursor = 0;
    for (let f = 0; f <= frameCount; f++) {
      const u = f / frameCount;
      const targetD = easeProgress(u, ease) * totalDist;
      while (cursor + 1 < cum.length - 1 && cum[cursor + 1] < targetD) cursor++;
      const segD = Math.max(1e-6, cum[cursor + 1] - cum[cursor]);
      const alpha = clamp((targetD - cum[cursor]) / segD, 0, 1);
      out.push({
        x: pts[cursor].x + (pts[cursor + 1].x - pts[cursor].x) * alpha,
        y: pts[cursor].y + (pts[cursor + 1].y - pts[cursor].y) * alpha,
      });
    }
    return { points: out, totalMs };
  }

  async function execute(step) {
    await checkTakeover();
    const a = step.action;

    if (a === "move_path" || a === "move") {
      const rawPts = Array.isArray(step.points)
        ? step.points.map(normalizePoint).filter(Boolean)
        : [];
      if (
        !rawPts.length &&
        Number.isFinite(Number(step.x)) &&
        Number.isFinite(Number(step.y))
      ) {
        rawPts.push({ x: Number(step.x), y: Number(step.y) });
      }
      if (!rawPts.length) throw Error("move_path requires points[] or x,y.");
      const screenPts = rawPts.map((p) => toScreenPoint(bounds, p));
      let fullPts;
      if (screenPts.length === 1) {
        const startPt = await readStartCursor();
        fullPts =
          dist(startPt, screenPts[0]) >= 1
            ? [startPt, screenPts[0]]
            : screenPts;
      } else {
        fullPts = screenPts;
      }
      const dense =
        step.smooth && fullPts.length >= 3
          ? sampleCatmullRom(fullPts, {
              closed: Boolean(step.closed),
              stepPx: 4,
            })
          : fullPts;
      await guard({ action: "move", ...rawPts[0] }, "move");
      const ease = step.ease || "human";
      const { points, totalMs } = resampleWithEase(
        dense,
        step.duration_ms ?? step.ms,
        step.speed || "normal",
        ease,
      );
      const tempKeys = holdModifiers(
        step.modifiers || [],
        step.hold_keys || [],
      );
      try {
        await runPacedPoints(points, {
          durationMs: totalMs,
          ease,
          kind: heldButtons.size ? "drag" : "move",
          label: heldButtons.size ? "Dragging…" : "Gliding…",
          penDown: heldButtons.size > 0,
        });
      } finally {
        releaseKeysList(tempKeys);
      }
      return `move_path(${points.length} pts)`;
    }

    if (a === "drag") {
      const button = normalizeButton(step.button);
      let normPts = Array.isArray(step.points)
        ? step.points.map(normalizePoint).filter(Boolean)
        : [];
      if (!normPts.length) {
        const x1 = Number(step.x);
        const y1 = Number(step.y);
        const x2 = Number(step.x2);
        const y2 = Number(step.y2);
        if (![x1, y1, x2, y2].every(Number.isFinite)) {
          throw Error("drag requires x, y, x2, y2 or points[].");
        }
        normPts = [
          { x: x1, y: y1 },
          { x: x2, y: y2 },
        ];
      }
      if (normPts.length < 2) throw Error("drag requires at least 2 points.");
      const screenPts = normPts.map((p) => toScreenPoint(bounds, p));
      const dense =
        step.smooth && screenPts.length >= 3
          ? sampleCatmullRom(screenPts, {
              closed: Boolean(step.closed),
              stepPx: 4,
            })
          : screenPts;
      await guard({ action: "drag", x: normPts[0].x, y: normPts[0].y }, "drag");

      const isDnd =
        Boolean(step.dnd) || String(step.mode || "").toLowerCase() === "dnd";
      const ease = step.ease || "human";
      const { points, totalMs } = resampleWithEase(
        dense,
        step.duration_ms ?? step.ms,
        step.speed || "normal",
        ease,
      );
      const holdBefore = clamp(
        Number(step.hold_before_ms ?? (isDnd ? 110 : 25)),
        0,
        2000,
      );
      const holdAfter = clamp(
        Number(step.hold_after_ms ?? (isDnd ? 240 : 20)),
        0,
        2000,
      );

      // Glide smoothly to drag origin first so hover handlers register cleanly
      const startCursor = await readStartCursor();
      if (dist(startCursor, points[0]) > 4) {
        const approach = resampleWithEase(
          [startCursor, points[0]],
          clamp(Math.round(dist(startCursor, points[0]) * 0.25), 35, 160),
          "fast",
          "human",
        );
        await runPacedPoints(approach.points, {
          durationMs: approach.totalMs,
          ease: "human",
          kind: "move",
          label: "Aiming…",
          penDown: false,
        });
      } else {
        postMouseMove(points[0]);
      }
      if (isDnd) await sleepInterruptible(60);

      const tempKeys = holdModifiers(
        step.modifiers || [],
        step.hold_keys || [],
      );
      try {
        postMouseDown(points[0], button);
        emitOverlay(
          points[0],
          "drag",
          isDnd ? "Picking up…" : "Dragging…",
          true,
          true,
        );
        if (holdBefore > 0) await sleepInterruptible(holdBefore);

        if (isDnd && points.length >= 2) {
          // Cloudglide-style phased HTML5 / macOS drag-and-drop:
          // 1. Lift past drag threshold with small moves + 140ms pickup pause so OS/browser starts drag session.
          const origin = points[0];
          const target = points[points.length - 1];
          const totalD = dist(origin, target);
          const ux = totalD >= 1 ? (target.x - origin.x) / totalD : 1;
          const uy = totalD >= 1 ? (target.y - origin.y) / totalD : 0;
          const liftLimit = totalD * 0.4;
          const liftOffsets = [2, 4, 7, 11].map((d) => Math.min(d, liftLimit));
          for (let li = 0; li < liftOffsets.length; li++) {
            await checkTakeover();
            const lp = {
              x: clamp(
                origin.x + ux * liftOffsets[li],
                bounds.x,
                bounds.x + Math.max(0, bounds.width - 1),
              ),
              y: clamp(
                origin.y + uy * liftOffsets[li],
                bounds.y,
                bounds.y + Math.max(0, bounds.height - 1),
              ),
            };
            postMouseMove(lp);
            await sleepInterruptible(li === liftOffsets.length - 1 ? 140 : 16);
          }
        }

        await runPacedPoints(points, {
          durationMs: totalMs,
          ease,
          kind: "drag",
          label: "Dragging…",
          penDown: true,
        });

        if (isDnd) {
          // 2. Small hover moves over drop zone so HTML5 dragenter/dragover handlers arm before drop.
          const target = points[points.length - 1];
          const hoverOffsets = [
            [3, 0],
            [0, 3],
            [-3, 0],
            [0, -3],
            [2, 2],
            [-2, -2],
            [0, 0],
          ];
          for (const [ox, oy] of hoverOffsets) {
            await checkTakeover();
            const hp = {
              x: clamp(
                target.x + ox,
                bounds.x,
                bounds.x + Math.max(0, bounds.width - 1),
              ),
              y: clamp(
                target.y + oy,
                bounds.y,
                bounds.y + Math.max(0, bounds.height - 1),
              ),
            };
            postMouseMove(hp);
            await sleepInterruptible(45);
          }
        }

        if (holdAfter > 0) await sleepInterruptible(holdAfter);
      } finally {
        if (heldButtons.has(button)) {
          postMouseUp(lastSent || points[points.length - 1], button);
          emitOverlay(
            lastSent || points[points.length - 1],
            "move",
            "Dropped",
            false,
            true,
          );
        }
        releaseKeysList(tempKeys);
      }
      return isDnd
        ? `drag[dnd](${points.length} pts)`
        : `drag(${points.length} pts)`;
    }

    if (a === "draw") {
      const strokeSpecs = Array.isArray(step.strokes) ? step.strokes : [];
      if (!strokeSpecs.length || strokeSpecs.length > 32) {
        throw Error("draw requires 1 to 32 strokes[].");
      }
      const drawBounds = resolveDrawBounds(bounds, step.canvas_roi);
      const compiled = [];
      let totalPts = 0;
      for (const spec of strokeSpecs) {
        const subPaths = compileStroke(spec, drawBounds, bounds);
        for (const pts of subPaths) {
          compiled.push({ spec, pts });
          totalPts += pts.length;
        }
      }
      if (!compiled.length) throw Error("No drawable strokes compiled.");
      // If total points exceed budget, resample proportionally instead of truncating shapes!
      if (totalPts > MAX_DRAW_POINTS) {
        const scale = totalPts / MAX_DRAW_POINTS;
        for (const item of compiled) {
          const base = spacingForSpeed(item.spec.speed || step.speed);
          item.pts = resampleStroke(
            item.pts,
            base * scale,
            Math.max(8, Math.floor(item.pts.length / scale)),
          );
        }
      }

      const defaultButton = normalizeButton(step.button);
      const defaultSpeed = step.speed || "normal";
      const penUpMs = clamp(Number(step.pen_up_ms ?? 30), 10, 500);
      let drawnPts = 0;

      for (let si = 0; si < compiled.length; si++) {
        await checkTakeover();
        const { spec, pts } = compiled[si];
        const btn = spec.button ? normalizeButton(spec.button) : defaultButton;
        const speed = spec.speed || defaultSpeed;
        const p0Norm = toNormalizedPoint(bounds, pts[0]);
        await guard({ action: "draw", x: p0Norm.x, y: p0Norm.y }, "draw");

        // Move pen cleanly to stroke start while pen is up
        postMouseMove(pts[0]);
        emitOverlay(
          pts[0],
          "move",
          `Stroke ${si + 1}/${compiled.length}`,
          false,
          true,
        );
        await sleepInterruptible(12);

        const tempKeys = holdModifiers(
          spec.modifiers || step.modifiers || [],
          spec.hold_keys || step.hold_keys || [],
        );
        try {
          postMouseDown(pts[0], btn);
          emitOverlay(
            pts[0],
            "draw",
            `Drawing ${si + 1}/${compiled.length}`,
            true,
            true,
          );
          await sleepInterruptible(
            clamp(Number(spec.hold_before_ms ?? 14), 0, 500),
          );
          await runPacedPoints(pts, {
            durationMs: spec.duration_ms ?? spec.ms,
            speed,
            ease: spec.ease || "linear",
            kind: "draw",
            label: `Drawing ${si + 1}/${compiled.length}`,
            penDown: true,
            cornerDwellMs: 12,
          });
          await sleepInterruptible(
            clamp(Number(spec.hold_after_ms ?? 14), 0, 500),
          );
          drawnPts += pts.length;
        } finally {
          if (heldButtons.has(btn)) {
            postMouseUp(lastSent || pts[pts.length - 1], btn);
            emitOverlay(
              lastSent || pts[pts.length - 1],
              "move",
              `Stroke ${si + 1}/${compiled.length}`,
              false,
              true,
            );
          }
          releaseKeysList(tempKeys);
        }
        if (si + 1 < compiled.length) await sleepInterruptible(penUpMs);
      }
      return `draw(${compiled.length} strokes, ${drawnPts} pts)`;
    }

    if (a === "mouse_hold") {
      const button = normalizeButton(step.button);
      const durationMs = clamp(
        Number(step.duration_ms ?? step.ms ?? 500),
        20,
        15000,
      );
      const pt =
        Number.isFinite(Number(step.x)) && Number.isFinite(Number(step.y))
          ? toScreenPoint(bounds, { x: Number(step.x), y: Number(step.y) })
          : await readStartCursor();
      const norm = toNormalizedPoint(bounds, pt);
      await guard({ action: "mouse_hold", x: norm.x, y: norm.y }, "mouse_hold");
      postMouseMove(pt);
      const tempKeys = holdModifiers(
        step.modifiers || [],
        step.hold_keys || [],
      );
      try {
        postMouseDown(pt, button);
        emitOverlay(
          pt,
          "hold",
          `Holding ${button} (${durationMs}ms)`,
          true,
          true,
        );
        await sleepInterruptible(durationMs);
      } finally {
        if (heldButtons.has(button)) {
          postMouseUp(lastSent || pt, button);
          emitOverlay(lastSent || pt, "move", "Released", false, true);
        }
        releaseKeysList(tempKeys);
      }
      return `mouse_hold(${button}, ${durationMs}ms)`;
    }

    if (a === "mouse_down") {
      const button = normalizeButton(step.button);
      const pt =
        Number.isFinite(Number(step.x)) && Number.isFinite(Number(step.y))
          ? toScreenPoint(bounds, { x: Number(step.x), y: Number(step.y) })
          : await readStartCursor();
      const norm = toNormalizedPoint(bounds, pt);
      await guard({ action: "mouse_down", x: norm.x, y: norm.y }, "mouse_down");
      postMouseMove(pt);
      postMouseDown(pt, button);
      emitOverlay(pt, "hold", `Mouse down (${button})`, true, true);
      return `mouse_down(${button})`;
    }

    if (a === "mouse_up") {
      const button = normalizeButton(step.button);
      const pt =
        Number.isFinite(Number(step.x)) && Number.isFinite(Number(step.y))
          ? toScreenPoint(bounds, { x: Number(step.x), y: Number(step.y) })
          : await readStartCursor();
      postMouseMove(pt);
      postMouseUp(pt, button);
      emitOverlay(pt, "move", `Mouse up (${button})`, false, true);
      return `mouse_up(${button})`;
    }

    if (a === "key_hold") {
      const keysToHold = parseHoldKeys(step.text || step.keys);
      const durationMs = clamp(
        Number(step.duration_ms ?? step.ms ?? 450),
        20,
        15000,
      );
      const autorepeat = step.autorepeat !== false;
      const repeatDelay = clamp(Number(step.repeat_delay_ms ?? 180), 40, 1000);
      const repeatInterval = clamp(Number(step.interval_ms ?? 45), 16, 400);
      await guard(
        { action: "key_hold", text: keysToHold.join("+") },
        "key_hold",
      );

      const regularKeys = keysToHold.filter((k) => !MODIFIER_NAMES.has(k));
      const pressedNow = [];
      try {
        for (const k of keysToHold) {
          postKeyDown(k, false);
          pressedNow.push(k);
        }
        const tStart = now();
        const tEnd = tStart + durationMs;
        let nextRepeat = tStart + repeatDelay;
        while (true) {
          await checkTakeover();
          const cur = now();
          if (cur >= tEnd) break;
          if (autorepeat && regularKeys.length && cur >= nextRepeat) {
            for (const k of regularKeys) postKeyDown(k, true);
            nextRepeat = cur + repeatInterval;
          }
          const nextWake = Math.min(
            tEnd,
            autorepeat && regularKeys.length ? nextRepeat : tEnd,
          );
          const slice = Math.min(20, Math.max(1, nextWake - now()));
          await delay(slice, undefined, { signal });
        }
      } finally {
        releaseKeysList(pressedNow);
      }
      return `key_hold(${keysToHold.join("+")}, ${durationMs}ms)`;
    }

    if (a === "key_repeat") {
      const keysToTap = parseHoldKeys(step.text || step.keys);
      const count = clamp(Math.round(Number(step.count ?? 5)), 1, 60);
      const holdMs = clamp(Number(step.hold_ms ?? 22), 8, 300);
      const intervalMs = clamp(Number(step.interval_ms ?? 55), 12, 1000);
      await guard(
        { action: "key_repeat", text: keysToTap.join("+") },
        "key_repeat",
      );

      for (let i = 0; i < count; i++) {
        await checkTakeover();
        const pressedNow = [];
        try {
          for (const k of keysToTap) {
            postKeyDown(k, false);
            pressedNow.push(k);
          }
          await sleepInterruptible(holdMs);
        } finally {
          releaseKeysList(pressedNow);
        }
        if (i + 1 < count) await sleepInterruptible(intervalMs);
      }
      return `key_repeat(${keysToTap.join("+")} x${count})`;
    }

    if (a === "multi_click") {
      const button = normalizeButton(step.button);
      const rawPts = Array.isArray(step.points)
        ? step.points.map(normalizePoint).filter(Boolean)
        : [];
      const hasSingle =
        Number.isFinite(Number(step.x)) && Number.isFinite(Number(step.y));
      const targets = [];
      if (rawPts.length) {
        const repeat = clamp(Math.round(Number(step.repeat ?? 1)), 1, 20);
        for (let r = 0; r < repeat && targets.length < 120; r++) {
          for (const p of rawPts) {
            if (targets.length >= 120) break;
            targets.push(toScreenPoint(bounds, p));
          }
        }
      } else {
        const count = clamp(Math.round(Number(step.count ?? 10)), 1, 120);
        const pt = hasSingle
          ? toScreenPoint(bounds, { x: Number(step.x), y: Number(step.y) })
          : await readStartCursor();
        for (let i = 0; i < count; i++) targets.push(pt);
      }
      if (!targets.length) throw Error("multi_click requires x,y or points[].");
      const intervalMs = clamp(Number(step.interval_ms ?? 25), 10, 1000);
      const firstNorm = toNormalizedPoint(bounds, targets[0]);
      await guard(
        { action: "multi_click", x: firstNorm.x, y: firstNorm.y },
        "multi_click",
      );
      const tempKeys = holdModifiers(
        step.modifiers || [],
        step.hold_keys || [],
      );
      try {
        for (let i = 0; i < targets.length; i++) {
          await checkTakeover();
          const pt = targets[i];
          postMouseMove(pt);
          postMouseDown(pt, button);
          await sleepInterruptible(Math.min(12, Math.max(4, intervalMs / 3)));
          postMouseUp(pt, button);
          emitOverlay(
            pt,
            "click",
            `Click ${i + 1}/${targets.length}`,
            false,
            i === 0 || i === targets.length - 1,
          );
          if (i + 1 < targets.length) {
            await sleepInterruptible(Math.max(6, intervalMs - 8));
          }
        }
      } finally {
        if (heldButtons.has(button)) {
          postMouseUp(lastSent || targets[targets.length - 1], button);
        }
        releaseKeysList(tempKeys);
      }
      return `multi_click(${button} x${targets.length})`;
    }

    if (a === "smooth_scroll") {
      const totalDy = clamp(Math.round(Number(step.dy ?? 0)), -4000, 4000);
      const totalDx = clamp(Math.round(Number(step.dx ?? 0)), -4000, 4000);
      if (totalDy === 0 && totalDx === 0) {
        throw Error("smooth_scroll requires non-zero dy or dx.");
      }
      const mods = Array.isArray(step.modifiers) ? step.modifiers : [];
      const flagsMask =
        typeof driver.modifierMask === "function"
          ? driver.modifierMask(mods)
          : mods.reduce((m, name) => {
              const k = String(name || "").toLowerCase();
              const norm =
                k === "cmd" || k === "command" || k === "meta"
                  ? "primary"
                  : k === "control"
                    ? "ctrl"
                    : k === "option"
                      ? "alt"
                      : k;
              return m | (MODIFIER_FLAGS[norm] || 0);
            }, 0);
      const defaultSteps =
        flagsMask !== 0
          ? clamp(
              Math.round(Math.max(Math.abs(totalDy), Math.abs(totalDx)) / 20),
              6,
              14,
            )
          : clamp(
              Math.round(Math.max(Math.abs(totalDy), Math.abs(totalDx)) / 60),
              1,
              10,
            );
      const steps = clamp(
        Math.round(Number(step.steps ?? defaultSteps)),
        1,
        24,
      );
      const intervalMs = clamp(Number(step.interval_ms ?? 16), 8, 120);
      if (Number.isFinite(Number(step.x)) && Number.isFinite(Number(step.y))) {
        const pt = toScreenPoint(bounds, {
          x: Number(step.x),
          y: Number(step.y),
        });
        await guard(
          { action: "scroll", x: Number(step.x), y: Number(step.y) },
          "scroll",
        );
        postMouseMove(pt);
        emitOverlay(
          pt,
          "move",
          flagsMask ? "Zooming…" : "Scrolling…",
          false,
          true,
        );
      } else {
        await guard({ action: "scroll" }, "scroll");
      }
      const baseDy = Math.trunc(totalDy / steps);
      const baseDx = Math.trunc(totalDx / steps);
      for (let i = 0; i < steps; i++) {
        await checkTakeover();
        const dy = i === steps - 1 ? totalDy - baseDy * (steps - 1) : baseDy;
        const dx = i === steps - 1 ? totalDx - baseDx * (steps - 1) : baseDx;
        if (typeof driver.scroll === "function") {
          driver.scroll(dy, dx, flagsMask);
        }
        if (i + 1 < steps) await sleepInterruptible(intervalMs);
      }
      return `smooth_scroll(dx=${totalDx}, dy=${totalDy}, steps=${steps}${mods.length ? ", " + mods.join("+") : ""})`;
    }

    throw Error("Unsupported continuous action: " + a);
  }

  async function releaseAll() {
    const pt = lastSent || toScreenPoint(bounds, { x: 500, y: 500 });
    for (const btn of [...heldButtons]) {
      try {
        postMouseUp(pt, btn);
      } catch {}
    }
    heldButtons.clear();
    const remaining = [...heldKeys];
    releaseKeysList(remaining);
    heldKeys.length = 0;
  }

  return {
    execute,
    releaseAll,
    hasHeldInput: () => heldButtons.size > 0 || heldKeys.length > 0,
  };
}

module.exports = {
  CONTINUOUS_ACTIONS,
  MODIFIER_FLAGS,
  normalizePoint,
  resolveDrawBounds,
  toScreenPoint,
  toNormalizedPoint,
  sampleLine,
  sampleQuadraticBezier,
  sampleCubicBezier,
  sampleCatmullRom,
  sampleEllipseArc,
  sampleRect,
  samplePolygon,
  sampleSvgPath,
  resampleStroke,
  compileStroke,
  parseHoldKeys,
  easeProgress,
  createMotionSession,
};
