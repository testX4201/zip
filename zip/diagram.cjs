"use strict";

// Layered diagram & chart layout engine inspired by Nyx's diagram_paste.
// Outputs editable Excalidraw clipboard JSON, editable draw.io mxGraphModel XML,
// or crisp standalone SVG (rasterizable to Retina PNG for Google Docs/Slides/Keynote).

const FONT = 20;
const CHAR_W = 0.62 * FONT;
const EDGE_FONT = 16;
const LINE_H = 1.25 * FONT;

const PALETTE = [
  ["#1971c2", "#a5d8ff"],
  ["#2f9e44", "#b2f2bb"],
  ["#6741d9", "#d0bfff"],
  ["#e8590c", "#ffd8a8"],
  ["#0c8599", "#99e9f2"],
  ["#c2255c", "#fcc2d7"],
  ["#f08c00", "#ffec99"],
];

function wrapLabel(label, width = 18) {
  const words = String(label || "")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (!words.length) return [""];
  const lines = [];
  let cur = "";
  for (const w of words) {
    if (!cur) {
      cur = w;
    } else if (cur.length + 1 + w.length <= width) {
      cur += " " + w;
    } else {
      lines.push(cur);
      cur = w;
    }
  }
  if (cur) lines.push(cur);
  return lines;
}

function escapeXml(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function parseGraph(args = {}) {
  const nodes = [];
  const seen = new Map();
  const rawNodes = Array.isArray(args.nodes) ? args.nodes : [];
  for (let i = 0; i < rawNodes.length; i++) {
    let n = rawNodes[i];
    if (typeof n === "string") n = { id: n, label: n };
    if (!n || typeof n !== "object") continue;
    const label = String(n.label || n.id || "").trim();
    const id = String(n.id || label || `n${i}`).trim();
    if (!label || seen.has(id)) continue;
    const rawShape = String(n.shape || "box").toLowerCase();
    const shape =
      rawShape.includes("diamond") || rawShape.includes("decision")
        ? "diamond"
        : ["round", "ellipse", "circle", "oval", "start", "end"].includes(
              rawShape,
            )
          ? "ellipse"
          : "rect";
    const node = {
      id,
      label,
      shape,
      group: String(n.group || "").trim(),
    };
    nodes.push(node);
    seen.set(id, node);
    if (!seen.has(label.toLowerCase())) seen.set(label.toLowerCase(), node);
  }
  const edges = [];
  const rawEdges = Array.isArray(args.edges) ? args.edges : [];
  for (const e of rawEdges) {
    if (!e || typeof e !== "object") continue;
    const fromKey = String(e.from || "");
    const toKey = String(e.to || "");
    const a = seen.get(fromKey) || seen.get(fromKey.toLowerCase());
    const b = seen.get(toKey) || seen.get(toKey.toLowerCase());
    if (a && b && a !== b) {
      edges.push({
        from: a.id,
        to: b.id,
        label: String(e.label || "").trim(),
      });
    }
  }
  if (!edges.length && !rawEdges.length && nodes.length > 1) {
    for (let i = 0; i + 1 < nodes.length; i++) {
      edges.push({ from: nodes[i].id, to: nodes[i + 1].id, label: "" });
    }
  }
  return { nodes, edges };
}

function borderPoint(n, toward) {
  const cx = n.x + n.w / 2;
  const cy = n.y + n.h / 2;
  const dx = toward[0] - cx;
  const dy = toward[1] - cy;
  if (dx === 0 && dy === 0) return [cx, cy];
  const hw = n.w / 2;
  const hh = n.h / 2;
  let t;
  if (n.shape === "diamond") {
    t = 1 / (Math.abs(dx) / hw + Math.abs(dy) / hh);
  } else if (n.shape === "ellipse") {
    t = 1 / Math.hypot(dx / hw, dy / hh);
  } else {
    t = Math.min(dx ? hw / Math.abs(dx) : 1e9, dy ? hh / Math.abs(dy) : 1e9);
  }
  return [cx + dx * t, cy + dy * t];
}

function edgeEndpoints(a, b) {
  const ca = [a.x + a.w / 2, a.y + a.h / 2];
  const cb = [b.x + b.w / 2, b.y + b.h / 2];
  const p = borderPoint(a, cb);
  const q = borderPoint(b, ca);
  const dx = q[0] - p[0];
  const dy = q[1] - p[1];
  const d = Math.max(1, Math.hypot(dx, dy));
  const g = 6;
  return [
    [p[0] + (dx / d) * g, p[1] + (dy / d) * g],
    [q[0] - (dx / d) * g, q[1] - (dy / d) * g],
  ];
}

function layoutDiagram(args = {}) {
  const { nodes, edges } = parseGraph(args);
  if (!nodes.length) throw Error("paste_diagram requires nodes[] or chart.");

  const order = new Map(nodes.map((n, i) => [n.id, i]));
  const parents = new Map(nodes.map((n) => [n.id, []]));
  for (const e of edges) {
    if (order.get(e.from) < order.get(e.to)) {
      parents.get(e.to).push(e.from);
    }
  }
  const layer = new Map();
  let maxLayer = 0;
  for (const n of nodes) {
    const ps = parents.get(n.id);
    let lv = 0;
    for (const p of ps) {
      if (layer.has(p)) lv = Math.max(lv, layer.get(p) + 1);
    }
    layer.set(n.id, lv);
    maxLayer = Math.max(maxLayer, lv);
  }
  const nLayers = maxLayer + 1;

  let direction = String(args.direction || "auto").toLowerCase();
  if (direction !== "right" && direction !== "down") {
    let widest = 0;
    for (let k = 0; k < nLayers; k++) {
      const cnt = nodes.filter((n) => layer.get(n.id) === k).length;
      widest = Math.max(widest, cnt);
    }
    direction = widest <= 3 ? "right" : "down";
  }

  for (const n of nodes) {
    n.lines = wrapLabel(n.label, 18);
    const tw = Math.max(...n.lines.map((l) => l.length)) * CHAR_W;
    const th = n.lines.length * LINE_H;
    const padX = n.shape === "diamond" ? 80 : 56;
    const padY = n.shape === "diamond" ? 50 : 32;
    n.w = Math.max(170, tw + padX * (n.shape === "diamond" ? 1.6 : 1));
    n.h = Math.max(80, th + padY * (n.shape === "diamond" ? 1.8 : 1));
    if (n.shape === "diamond") {
      n.w *= 1.15;
      n.h *= 1.25;
    }
  }
  const rects = nodes.filter((n) => n.shape === "rect");
  if (rects.length) {
    const W = Math.max(...rects.map((n) => n.w));
    const H = Math.max(...rects.map((n) => n.h));
    for (const n of rects) {
      n.w = W;
      n.h = H;
    }
  }

  const layers = Array.from({ length: nLayers }, () => []);
  for (const n of nodes) layers[layer.get(n.id)].push(n);

  const slot = new Map();
  for (const L of layers) {
    L.sort((a, b) => {
      const pa = parents.get(a.id);
      const pb = parents.get(b.id);
      const sa = pa.length
        ? pa.reduce((s, p) => s + (slot.get(p) || 0), 0) / pa.length
        : order.get(a.id);
      const sb = pb.length
        ? pb.reduce((s, p) => s + (slot.get(p) || 0), 0) / pb.length
        : order.get(b.id);
      return sa !== sb ? sa - sb : order.get(a.id) - order.get(b.id);
    });
    L.forEach((n, k) => slot.set(n.id, k));
  }

  const GAP_MAIN = 110;
  const GAP_CROSS = 50;
  const GAP_LINE = 120;
  const labW = (e) => e.label.length * 0.62 * EDGE_FONT + 70;
  const labH = 1.25 * EDGE_FONT + 90;

  const gaps = Array(Math.max(0, nLayers - 1)).fill(GAP_MAIN);
  for (const e of edges) {
    const la = layer.get(e.from);
    const lb = layer.get(e.to);
    if (e.label && lb === la + 1) {
      gaps[la] = Math.max(gaps[la], direction === "right" ? labW(e) : labH);
    }
  }

  const mainSize = layers.map((L) =>
    Math.max(...L.map((n) => (direction === "right" ? n.w : n.h))),
  );
  const crossTotal = layers.map(
    (L) =>
      L.reduce((s, n) => s + (direction === "right" ? n.h : n.w), 0) +
      GAP_CROSS * Math.max(0, L.length - 1),
  );

  const cap = direction === "right" ? 4 : 5;
  const nLines = Math.ceil(nLayers / cap);
  const per = Math.ceil(nLayers / nLines);
  const where = [];
  for (let i = 0; i < nLayers; i++) {
    const ln = Math.floor(i / per);
    const k = i % per;
    where.push([ln, ln % 2 === 0 ? k : per - 1 - k]);
  }
  const slotSize = Array(per).fill(0);
  where.forEach(([_, j], i) => {
    slotSize[j] = Math.max(slotSize[j], mainSize[i]);
  });
  const slotGap = Array(Math.max(0, per - 1)).fill(GAP_MAIN);
  for (let i = 0; i + 1 < nLayers; i++) {
    const [l1, j1] = where[i];
    const [l2, j2] = where[i + 1];
    if (l1 === l2) {
      const idx = Math.min(j1, j2);
      slotGap[idx] = Math.max(slotGap[idx], gaps[i]);
    }
  }
  const lineSize = Array(nLines).fill(0);
  where.forEach(([ln], i) => {
    lineSize[ln] = Math.max(lineSize[ln], crossTotal[i]);
  });
  let lineGap = GAP_LINE;
  for (const e of edges) {
    if (e.label && where[layer.get(e.from)][0] !== where[layer.get(e.to)][0]) {
      lineGap = Math.max(lineGap, direction === "right" ? labH : labW(e));
    }
  }

  const title = String(args.title || "").trim();
  const top = title ? 80 : 0;
  const slotStart = [];
  let acc = 0;
  for (let j = 0; j < per; j++) {
    slotStart.push(acc);
    acc += slotSize[j] + (j + 1 < per ? slotGap[j] : 0);
  }
  const lineStart = [];
  acc = 0;
  for (let ln = 0; ln < nLines; ln++) {
    lineStart.push(acc);
    acc += lineSize[ln] + lineGap;
  }

  layers.forEach((L, i) => {
    const [ln, j] = where[i];
    const m0 = slotStart[j];
    const sz = slotSize[j];
    let c = lineStart[ln] + (lineSize[ln] - crossTotal[i]) / 2;
    for (const n of L) {
      if (direction === "right") {
        n.x = m0 + (sz - n.w) / 2;
        n.y = top + c;
        c += n.h + GAP_CROSS;
      } else {
        n.x = c;
        n.y = top + m0 + (sz - n.h) / 2;
        c += n.w + GAP_CROSS;
      }
    }
  });

  const groups = new Map();
  for (const n of nodes) {
    const g = n.group.toLowerCase();
    if (g) {
      if (!groups.has(g)) groups.set(g, groups.size);
      n.color = PALETTE[groups.get(g) % PALETTE.length];
    } else if (n.shape === "diamond") {
      n.color = ["#f08c00", "#ffec99"];
    } else if (n.shape === "ellipse") {
      n.color = ["#2f9e44", "#b2f2bb"];
    } else {
      n.color = PALETTE[0];
    }
  }

  const byId = new Map(nodes.map((n) => [n.id, n]));
  for (const e of edges) {
    const [p, q] = edgeEndpoints(byId.get(e.from), byId.get(e.to));
    e.p = p;
    e.q = q;
  }

  return {
    nodes,
    edges,
    title,
    direction,
    width: Math.max(...nodes.map((n) => n.x + n.w)),
    height: Math.max(...nodes.map((n) => n.y + n.h)),
  };
}

function randId() {
  const chars =
    "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_";
  let out = "";
  for (let i = 0; i < 20; i++) {
    out += chars[Math.floor(Math.random() * chars.length)];
  }
  return out;
}

function exBase(type, x, y, w, h, extra = {}) {
  return {
    id: randId(),
    type,
    x: Math.round(x * 100) / 100,
    y: Math.round(y * 100) / 100,
    width: Math.round(w * 100) / 100,
    height: Math.round(h * 100) / 100,
    angle: 0,
    strokeColor: "#1e1e1e",
    backgroundColor: "transparent",
    fillStyle: "solid",
    strokeWidth: 2,
    strokeStyle: "solid",
    roughness: 1,
    opacity: 100,
    groupIds: [],
    frameId: null,
    roundness: null,
    seed: Math.floor(Math.random() * 2147483646) + 1,
    version: 1,
    versionNonce: Math.floor(Math.random() * 2147483646) + 1,
    isDeleted: false,
    boundElements: [],
    updated: Date.now(),
    link: null,
    locked: false,
    ...extra,
  };
}

function exText(text, cx, cy, size = FONT, containerId = null) {
  const lines = String(text).split("\n");
  const w = Math.max(...lines.map((l) => l.length)) * 0.62 * size;
  const h = lines.length * 1.25 * size;
  return exBase("text", cx - w / 2, cy - h / 2, w, h, {
    text,
    originalText: text,
    fontSize: size,
    fontFamily: 5,
    textAlign: "center",
    verticalAlign: "middle",
    containerId,
    lineHeight: 1.25,
    autoResize: true,
    baseline: Math.round(h * 0.8),
  });
}

function diagramToExcalidraw(lay) {
  const elements = [];
  const boxMap = new Map();
  if (lay.title) {
    elements.push(exText(lay.title, lay.width / 2, 24, 32, null));
  }
  const kindMap = { rect: "rectangle", ellipse: "ellipse", diamond: "diamond" };
  for (const n of lay.nodes) {
    const kind = kindMap[n.shape] || "rectangle";
    const box = exBase(kind, n.x, n.y, n.w, n.h, {
      roundness: kind === "rectangle" ? { type: 3 } : { type: 2 },
      strokeColor: n.color[0],
      backgroundColor: n.color[1],
      fillStyle: "solid",
    });
    const txt = exText(
      n.lines.join("\n"),
      n.x + n.w / 2,
      n.y + n.h / 2,
      FONT,
      box.id,
    );
    box.boundElements.push({ type: "text", id: txt.id });
    boxMap.set(n.id, box);
    elements.push(box, txt);
  }
  for (const e of lay.edges) {
    const [px, py] = e.p;
    const [qx, qy] = e.q;
    const a = boxMap.get(e.from);
    const b = boxMap.get(e.to);
    const arrow = exBase(
      "arrow",
      px,
      py,
      Math.abs(qx - px),
      Math.abs(qy - py),
      {
        roundness: { type: 2 },
        points: [
          [0, 0],
          [
            Math.round((qx - px) * 100) / 100,
            Math.round((qy - py) * 100) / 100,
          ],
        ],
        lastCommittedPoint: null,
        startBinding: { elementId: a.id, focus: 0, gap: 6 },
        endBinding: { elementId: b.id, focus: 0, gap: 6 },
        startArrowhead: null,
        endArrowhead: "arrow",
        elbowed: false,
        strokeColor: "#495057",
      },
    );
    a.boundElements.push({ type: "arrow", id: arrow.id });
    b.boundElements.push({ type: "arrow", id: arrow.id });
    elements.push(arrow);
    if (e.label) {
      const lt = exText(
        e.label,
        (px + qx) / 2,
        (py + qy) / 2,
        EDGE_FONT,
        arrow.id,
      );
      arrow.boundElements.push({ type: "text", id: lt.id });
      elements.push(lt);
    }
  }
  return JSON.stringify({
    type: "excalidraw/clipboard",
    elements,
    files: {},
  });
}

function diagramToDrawio(lay) {
  const cells = ['<mxCell id="0"/>', '<mxCell id="1" parent="0"/>'];
  const styleMap = {
    rect: "rounded=1;whiteSpace=wrap;html=1;",
    ellipse: "ellipse;whiteSpace=wrap;html=1;",
    diamond: "rhombus;whiteSpace=wrap;html=1;",
  };
  if (lay.title) {
    cells.push(
      `<mxCell id="title" value="${escapeXml(lay.title)}" style="text;html=1;align=center;fontSize=22;fontStyle=1;" vertex="1" parent="1"><mxGeometry x="0" y="0" width="${Math.round(lay.width)}" height="40" as="geometry"/></mxCell>`,
    );
  }
  const idMap = new Map();
  lay.nodes.forEach((n, k) => {
    const did = `n${k}`;
    idMap.set(n.id, did);
    cells.push(
      `<mxCell id="${did}" value="${escapeXml(n.label)}" style="${styleMap[n.shape] || styleMap.rect}fillColor=${n.color[1]};strokeColor=${n.color[0]};fontSize=16;" vertex="1" parent="1"><mxGeometry x="${Math.round(n.x)}" y="${Math.round(n.y)}" width="${Math.round(n.w)}" height="${Math.round(n.h)}" as="geometry"/></mxCell>`,
    );
  });
  lay.edges.forEach((e, k) => {
    cells.push(
      `<mxCell id="e${k}" value="${escapeXml(e.label)}" style="endArrow=classic;html=1;rounded=1;strokeWidth=2;" edge="1" parent="1" source="${idMap.get(e.from)}" target="${idMap.get(e.to)}"><mxGeometry relative="1" as="geometry"/></mxCell>`,
    );
  });
  return `<mxGraphModel><root>${cells.join("")}</root></mxGraphModel>`;
}

function diagramToSvg(lay) {
  const pad = 40;
  const W = Math.round(lay.width + pad * 2);
  const H = Math.round(lay.height + pad * 2);
  const parts = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">`,
    `<defs><marker id="arr" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M 0 0 L 10 5 L 0 10 z" fill="#495057"/></marker></defs>`,
    `<rect width="${W}" height="${H}" fill="#ffffff"/>`,
    `<g transform="translate(${pad},${pad})" font-family="-apple-system,BlinkMacSystemFont,Helvetica Neue,sans-serif">`,
  ];
  if (lay.title) {
    parts.push(
      `<text x="${lay.width / 2}" y="30" text-anchor="middle" font-size="28" font-weight="700" fill="#1e1e1e">${escapeXml(lay.title)}</text>`,
    );
  }
  for (const e of lay.edges) {
    const [px, py] = e.p;
    const [qx, qy] = e.q;
    parts.push(
      `<line x1="${px.toFixed(1)}" y1="${py.toFixed(1)}" x2="${qx.toFixed(1)}" y2="${qy.toFixed(1)}" stroke="#495057" stroke-width="2.2" marker-end="url(#arr)"/>`,
    );
    if (e.label) {
      parts.push(
        `<text x="${((px + qx) / 2).toFixed(1)}" y="${((py + qy) / 2 - 8).toFixed(1)}" text-anchor="middle" font-size="${EDGE_FONT}" fill="#343a40">${escapeXml(e.label)}</text>`,
      );
    }
  }
  for (const n of lay.nodes) {
    const [stroke, fill] = n.color;
    const cx = n.x + n.w / 2;
    const cy = n.y + n.h / 2;
    if (n.shape === "ellipse") {
      parts.push(
        `<ellipse cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" rx="${(n.w / 2).toFixed(1)}" ry="${(n.h / 2).toFixed(1)}" fill="${fill}" stroke="${stroke}" stroke-width="2.2"/>`,
      );
    } else if (n.shape === "diamond") {
      const pts = `${cx},${n.y} ${n.x + n.w},${cy} ${cx},${n.y + n.h} ${n.x},${cy}`;
      parts.push(
        `<polygon points="${pts}" fill="${fill}" stroke="${stroke}" stroke-width="2.2"/>`,
      );
    } else {
      parts.push(
        `<rect x="${n.x.toFixed(1)}" y="${n.y.toFixed(1)}" width="${n.w.toFixed(1)}" height="${n.h.toFixed(1)}" rx="12" fill="${fill}" stroke="${stroke}" stroke-width="2.2"/>`,
      );
    }
    const startY = cy - ((n.lines.length - 1) * LINE_H) / 2 + 6;
    n.lines.forEach((ln, idx) => {
      parts.push(
        `<text x="${cx.toFixed(1)}" y="${(startY + idx * LINE_H).toFixed(1)}" text-anchor="middle" font-size="${FONT}" font-weight="500" fill="#1e1e1e">${escapeXml(ln)}</text>`,
      );
    });
  }
  parts.push("</g></svg>");
  return { svg: parts.join(""), width: W, height: H };
}

function chartToSvg(chart = {}, title = "") {
  const type = String(chart.type || "bar").toLowerCase();
  const labels = Array.isArray(chart.labels) ? chart.labels.map(String) : [];
  const series = Array.isArray(chart.series) ? chart.series : [];
  const W = 820;
  const H = 480;
  const padL = 78;
  const padR = 36;
  const padT = title ? 72 : 38;
  const padB = 76;
  const pw = W - padL - padR;
  const ph = H - padT - padB;
  const allVals = series.flatMap((s) =>
    Array.isArray(s.values) ? s.values.map(Number).filter(Number.isFinite) : [],
  );
  const maxVal = Math.max(1, ...allVals);
  const parts = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">`,
    `<rect width="${W}" height="${H}" fill="#ffffff"/>`,
    `<g font-family="-apple-system,BlinkMacSystemFont,Helvetica Neue,sans-serif">`,
  ];
  if (title) {
    parts.push(
      `<text x="${W / 2}" y="38" text-anchor="middle" font-size="24" font-weight="700" fill="#1e1e1e">${escapeXml(title)}</text>`,
    );
  }
  if (type === "pie" && series[0]?.values?.length) {
    const vals = series[0].values.map((v) => Math.max(0, Number(v) || 0));
    const sum = vals.reduce((a, b) => a + b, 0) || 1;
    const cx = W * 0.42;
    const cy = H * 0.54;
    const r = Math.min(pw, ph) * 0.44;
    let ang = -Math.PI / 2;
    vals.forEach((v, i) => {
      const slice = (v / sum) * Math.PI * 2;
      const x1 = cx + r * Math.cos(ang);
      const y1 = cy + r * Math.sin(ang);
      const x2 = cx + r * Math.cos(ang + slice);
      const y2 = cy + r * Math.sin(ang + slice);
      const large = slice > Math.PI ? 1 : 0;
      const col = PALETTE[i % PALETTE.length][0];
      parts.push(
        `<path d="M ${cx} ${cy} L ${x1.toFixed(1)} ${y1.toFixed(1)} A ${r} ${r} 0 ${large} 1 ${x2.toFixed(1)} ${y2.toFixed(1)} Z" fill="${col}" stroke="#fff" stroke-width="2"/>`,
      );
      const ly = padT + 30 + i * 28;
      parts.push(
        `<rect x="${W * 0.72}" y="${ly - 13}" width="16" height="16" rx="3" fill="${col}"/>`,
        `<text x="${W * 0.72 + 24}" y="${ly}" font-size="15" fill="#1e1e1e">${escapeXml(labels[i] || `#${i + 1}`)} (${Math.round((v / sum) * 100)}%)</text>`,
      );
      ang += slice;
    });
  } else {
    // Grid lines + Y axis
    for (let t = 0; t <= 4; t++) {
      const y = padT + ph - (ph * t) / 4;
      const val = Math.round((maxVal * t) / 4);
      parts.push(
        `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${padL + pw}" y2="${y.toFixed(1)}" stroke="#e9ecef" stroke-width="1.2"/>`,
        `<text x="${padL - 10}" y="${(y + 5).toFixed(1)}" text-anchor="end" font-size="13" fill="#495057">${val}</text>`,
      );
    }
    const nCat = Math.max(1, labels.length, series[0]?.values?.length || 1);
    const step = pw / nCat;
    if (type === "line") {
      series.forEach((s, si) => {
        const col = PALETTE[si % PALETTE.length][0];
        const pts = (s.values || []).map((v, i) => {
          const x = padL + step * (i + 0.5);
          const y = padT + ph - (Math.max(0, Number(v) || 0) / maxVal) * ph;
          return [x, y];
        });
        if (pts.length > 1) {
          parts.push(
            `<polyline fill="none" stroke="${col}" stroke-width="3" points="${pts.map((p) => `${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(" ")}"/>`,
          );
        }
        pts.forEach(([x, y]) =>
          parts.push(
            `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="4.5" fill="${col}"/>`,
          ),
        );
      });
    } else {
      const nSer = Math.max(1, series.length);
      const groupW = step * 0.72;
      const barW = groupW / nSer;
      series.forEach((s, si) => {
        const col = PALETTE[si % PALETTE.length][0];
        (s.values || []).forEach((v, i) => {
          const h = (Math.max(0, Number(v) || 0) / maxVal) * ph;
          const x = padL + i * step + (step - groupW) / 2 + si * barW;
          const y = padT + ph - h;
          parts.push(
            `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${Math.max(6, barW - 4).toFixed(1)}" height="${h.toFixed(1)}" rx="4" fill="${col}"/>`,
          );
        });
      });
    }
    labels.forEach((lbl, i) => {
      const x = padL + step * (i + 0.5);
      parts.push(
        `<text x="${x.toFixed(1)}" y="${padT + ph + 26}" text-anchor="middle" font-size="14" fill="#343a40">${escapeXml(lbl.slice(0, 18))}</text>`,
      );
    });
  }
  parts.push("</g></svg>");
  return { svg: parts.join(""), width: W, height: H };
}

module.exports = {
  layoutDiagram,
  diagramToExcalidraw,
  diagramToDrawio,
  diagramToSvg,
  chartToSvg,
};
