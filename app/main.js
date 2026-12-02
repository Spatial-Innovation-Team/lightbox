// Multi-section QC viewer without Vitessce: one WebGL2 canvas for all sections, charts from the stored counts, and
// thresholds that only touch the cells in the crossed buckets. Data layout: DATA_SPECS.md; goals: SPECS.md.
// Every layer of a section (DAPI, threshold colours, SpoQC maps and masks) is ONE 128x128 grid over the same square
// extent, so the layers always line up. Zoom works like a photos app: + / − change the tiles per row and the same
// 128² pixels are drawn bigger or smaller (nearest neighbour); the grid only scrolls vertically.
// Several segmentations of one object (sections.json entries with a table and a segmentation): every (object,
// segmentation) is one tile with its own table, all in one grid; the same thresholds apply live to all of them. Tiles
// are sorted by score() (all panels look the same; no highlight), and "best only" shows only the best tile of each object.
const N_BUCKETS = 1000, MISSING = 65535, TILE = 128;
const DEFAULT_METRIC = 'spoqc_mean_hqcr_hqtr_hqpr';
const HIST_COLORS = ['#E69F00', '#56B4E9', '#009E73', '#F0E442', '#0072B2', '#D55E00', '#CC79A7'];
const $ = id => document.getElementById(id);

// ---- measurements (window.qcPerf.report() in the console; used by the perf script) ----------------------------
const perf = {
  startupMs: null, firstTilesMs: null, visibleTilesMs: null, metric: [], threshold: [],
  report() {
    const q = (xs, p) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))] : null; };
    const upd = this.threshold.map(t => t.update), frame = this.threshold.map(t => t.frame).filter(x => x != null);
    return {
      sections: S.sections.length, cells: S.sections.reduce((a, s) => a + (s.n || 0), 0),
      startupMs: this.startupMs, firstTilesMs: this.firstTilesMs, visibleTilesMs: this.visibleTilesMs, metric: this.metric,
      threshold: { n: upd.length, updateMedianMs: q(upd, 0.5), updateP95Ms: q(upd, 0.95), frameMedianMs: q(frame, 0.5), frameP95Ms: q(frame, 0.95),
                   cellsTouchedMedian: q(this.threshold.map(t => t.cells), 0.5) },
      memory: memory(),
    };
  },
};
window.qcPerf = perf;
// For tests: where each tile is drawn on screen (CSS px) and the layer switches.
window.qcView = {
  tiles: () => S.sections.filter(s => s.visible).map(s => ({ id: s.id, x: s.wx - cam.x, y: s.wy - cam.y, size: s.wsize })),
  show: (dapi, cells) => { S.show.dapi = dapi; S.show.cells = cells; $('showDapi').checked = dapi; $('showCells').checked = cells; schedule(); },
  cols: n => setCols(n),
};

// ---- worker pool -------------------------------------------------------------------------------------------------
const POOL = Math.max(2, Math.min(4, navigator.hardwareConcurrency || 4));
const workers = Array.from({ length: POOL }, () => new Worker(new URL('worker.js', import.meta.url), { type: 'module' }));
const pending = new Map();
let callId = 0, rr = 0;
workers.forEach(w => { w.onmessage = ({ data }) => { const p = pending.get(data.id); pending.delete(data.id); if (data.ok) p.resolve(data.result); else p.reject(new Error(data.error)); }; });
const call = (type, args) => new Promise((resolve, reject) => {
  const id = callId++; pending.set(id, { resolve, reject }); workers[rr++ % POOL].postMessage({ id, type, ...args });
});
function limiter(n) {
  let active = 0; const queue = [];
  const next = () => { if (active >= n || !queue.length) return; active++; const { fn, res, rej } = queue.shift(); fn().then(res, rej).finally(() => { active--; next(); }); };
  return fn => new Promise((res, rej) => { queue.push({ fn, res, rej }); next(); });
}
const limit = limiter(12);

// ---- state -------------------------------------------------------------------------------------------------------
const S = {
  sections: [], metricNames: [], edges: new Map(), scales: new Map(),
  hists: [], sort: { key: 'name', dir: 'asc' }, cols: 6, selected: null, hover: null,
  show: { dapi: true, cells: true }, layer: null, dataset: { samplesheet: null, columns: [] },
  segMode: false, bestOnly: false, best: new Set(), score: { by: 'pct_kept', metric: null },
};
let nextHistId = 0;

// Morton index -> row-major index for 128² tiles; and for any level.
const compact = v => { v &= 0x55555555; v = (v | (v >>> 1)) & 0x33333333; v = (v | (v >>> 2)) & 0x0f0f0f0f; v = (v | (v >>> 4)) & 0x00ff00ff; return (v | (v >>> 8)) & 0x0000ffff; };
const LUT128 = new Uint16Array(TILE * TILE);
for (let m = 0; m < TILE * TILE; m++) LUT128[m] = compact(m >>> 1) * TILE + compact(m);

// ---- thresholds --------------------------------------------------------------------------------------------------
// A histogram is a rule {metric, lo, hi, sections: 'all'}: a cell fails it if its bucket is < lo or >= hi (missing
// values never fail). fail[i] counts the rules a cell fails; a cell is excluded while fail[i] > 0.
function markDirty(s, idx) { if (!s.dirtyFlag[idx]) { s.dirtyFlag[idx] = 1; s.dirty.push(idx); } }
function exclude(s, i, d) {
  s.nExclTotal += d;
  const k = s.key[i], idx = LUT128[k >>> 6];
  s.nExcl[idx] += d; markDirty(s, idx);
  for (const md of s.keptList) { const b = md.bucket[i]; if (b !== MISSING) md.kept[b] -= d; }
}
// Buckets [b0, b1) of a metric: every cell in them fails (d = +1) or stops failing (d = -1) this rule.
function flip(s, md, b0, b1, d) {
  const { starts, order } = md, fail = s.fail;
  const j1 = starts[b1];
  for (let j = starts[b0]; j < j1; j++) {
    const i = order[j], f = fail[i];
    if (d > 0) { fail[i] = f + 1; if (f === 0) exclude(s, i, 1); } else { fail[i] = f - 1; if (f === 1) exclude(s, i, -1); }
  }
  return j1 - starts[b0];
}
function moveRange(s, md, lo, hi, nlo, nhi) {
  let n = 0;
  if (nlo > lo) n += flip(s, md, lo, nlo, 1); else if (nlo < lo) n += flip(s, md, nlo, lo, -1);
  if (nhi < hi) n += flip(s, md, nhi, hi, 1); else if (nhi > hi) n += flip(s, md, hi, nhi, -1);
  return n;
}
const inRule = (h, s) => h.sections === 'all' || h.sections.includes(s.id);
function setRule(h, lo, hi) {
  lo = Math.max(0, Math.min(lo, N_BUCKETS)); hi = Math.max(lo, Math.min(hi, N_BUCKETS));
  if (lo === h.lo && hi === h.hi) return;
  const t0 = performance.now();
  let cells = 0;
  for (const s of S.sections) {
    const md = s.metrics.get(h.metric);
    if (md && inRule(h, s)) cells += moveRange(s, md, h.lo, h.hi, lo, hi);
  }
  h.lo = lo; h.hi = hi;
  const update = performance.now() - t0;
  const rec = { update, cells, frame: null };
  perf.threshold.push(rec);
  schedule(() => { rec.frame = performance.now() - t0; });
  settleSort();
}

// Loads a metric's buckets in every section (visible first) and applies the rules that use it.
async function loadMetric(metric) {
  const t0 = performance.now();
  const order = visibleFirst();
  let visibleDone = null;
  const nVisible = order.filter(s => s.visible).length;
  let done = 0, doneVisible = 0;
  await Promise.all(order.map(s => limit(async () => {
    if (s.metrics.has(metric) || !s.ready) { done++; return; }
    const { bucket, starts, order: ord } = await call('metric', { base: s.base, table: s.table, metric });
    if (!bucket || s.metrics.has(metric)) return;
    const kept = new Uint32Array(N_BUCKETS);
    for (let i = 0; i < bucket.length; i++) { const b = bucket[i]; if (b !== MISSING && s.fail[i] === 0) kept[b]++; }
    const md = { bucket, starts, order: ord, kept };
    s.metrics.set(metric, md); s.keptList.push(md);
    for (const h of S.hists) if (h.metric === metric && inRule(h, s)) moveRange(s, md, 0, N_BUCKETS, h.lo, h.hi);
    if (s.visible && ++doneVisible === nVisible) visibleDone = performance.now() - t0;
    done++;
    if (S.segMode) requestSort(); else schedule();
  })));
  const rec = { metric, ms: performance.now() - t0, visibleMs: visibleDone ?? performance.now() - t0, sections: done };
  schedule(() => { rec.drawnMs = performance.now() - t0; perf.metric.push(rec); });
  return rec;
}
// A metric no histogram uses any more: its rule is undone (it should be at 0..1000 already) and its data dropped.
function dropMetric(metric) {
  if (S.hists.some(h => h.metric === metric) || (S.score.by === 'median' && S.score.metric === metric)) return;
  for (const s of S.sections) {
    const md = s.metrics.get(metric);
    if (!md) continue;
    s.metrics.delete(metric); s.keptList = s.keptList.filter(x => x !== md);
  }
}

// ---- charts' numbers (from the stored counts; from the cell data where it is loaded) -----------------------------
const countsWithin = (c, lo, hi) => { let k = 0; for (let b = lo; b < hi; b++) k += c[b]; return k; };
const sum = c => countsWithin(c, 0, N_BUCKETS);
// Excluded cells of a section: exact when the cell data of every histogram metric is loaded; otherwise the largest
// exclusion of a single rule (a lower bound), from the stored counts.
function sectionExcluded(s) {
  if (!s.ready) return { n: null, exact: false };
  const rules = S.hists.filter(h => inRule(h, s) && (h.lo > 0 || h.hi < N_BUCKETS));
  if (rules.every(h => s.metrics.has(h.metric) || !s.counts.get(h.metric))) return { n: s.nExclTotal, exact: true };
  let best = 0;
  for (const h of rules) { const c = s.counts.get(h.metric); if (c) best = Math.max(best, sum(c) - countsWithin(c, h.lo, h.hi)); }
  return { n: Math.max(best, s.nExclTotal), exact: false };
}
// Histogram of the kept cells of a section for a metric.
function keptCounts(s, metric) {
  const md = s.metrics.get(metric);
  if (md) return md.kept;
  const c = s.counts.get(metric);
  if (!c) return null;
  const h = S.hists.find(x => x.metric === metric);
  if (!h) return c;
  const out = new Uint32Array(N_BUCKETS); for (let b = h.lo; b < h.hi; b++) out[b] = c[b]; return out;
}
function medianBucket(c) {
  const total = sum(c); if (!total) return null;
  let acc = 0; for (let b = 0; b < N_BUCKETS; b++) { acc += c[b]; if (acc * 2 >= total) return b; }
  return N_BUCKETS - 1;
}
const fmt = v => (v == null || Number.isNaN(v) ? '–' : Math.abs(v) >= 1000 || Number.isInteger(v) ? String(Math.round(v * 100) / 100) : String(Number(v.toPrecision(3))));
const count = n => (n == null ? '–' : n.toLocaleString('en-US'));
const bucketValue = (metric, b) => { const e = S.edges.get(metric); return e ? (e[b] + e[Math.min(b + 1, N_BUCKETS)]) / 2 : null; };
const edgeValue = (metric, b) => S.edges.get(metric)?.[b];

// ---- sections: loading -------------------------------------------------------------------------------------------
async function loadSection(s) {
  const [unsMeta, obsMeta] = await Promise.all([
    fetch(`${s.base}tables/${s.table}/uns/qc_viewer/zarr.json`).then(r => (r.ok ? r.json() : null)),
    fetch(`${s.base}tables/${s.table}/obs/zarr.json`).then(r => (r.ok ? r.json() : null)),
  ]);
  const summary = unsMeta?.attributes?.summary;
  if (!summary) { s.error = 'no precomputed viewer data (uns/qc_viewer)'; return; }
  s.summary = summary; s.columns = obsMeta?.attributes?.['column-order'] || [];
  s.n = summary.n_cells; s.umPerPx = summary.um_per_px;
  for (const [m, d] of Object.entries(summary.metrics)) {
    if (!S.scales.has(m)) { S.scales.set(m, d.scale); S.metricNames.push(m); }
  }
  const metric = S.hists[0]?.metric || DEFAULT_METRIC;
  const [sec, cnt] = await Promise.all([call('section', { base: s.base, table: s.table }), call('counts', { base: s.base, table: s.table, metric })]);
  s.key = sec.key; s.nCells = sec.nCells; s.preview = sec.preview;
  s.counts.set(metric, cnt.counts);
  s.fail = new Uint8Array(s.n); s.nExcl = new Uint32Array(TILE * TILE); s.nExclTotal = 0;
  s.state = new Uint8Array(TILE * TILE);
  for (let i = 0; i < s.state.length; i++) s.state[i] = s.nCells[i] ? 0 : 255;
  s.ready = true;
  if (perf.visibleTilesMs == null && S.sections.every(x => !x.visible || x.ready || x.error)) perf.visibleTilesMs = performance.now(); // first screen drawn
  gpu.uploadSection(s);
  schedule();
}
async function ensureCounts(metric) {
  await Promise.all(S.sections.filter(s => s.ready && !s.counts.has(metric)).map(s => limit(async () => {
    s.counts.set(metric, (await call('counts', { base: s.base, table: s.table, metric })).counts);
  })));
  if (!S.edges.has(metric)) {
    const s = S.sections.find(x => x.counts.get(metric));
    if (s) S.edges.set(metric, (await call('edges', { base: s.base, table: s.table, metric })).edges);
  }
  schedule();
}

// ---- layout and scrolling ----------------------------------------------------------------------------------------
// Tiles fill the width: tile size = (width - margins - gaps) / tiles per row. Only vertical scrolling (cam.y).
const PITCH_GAP = 14, LABEL_H = 18, MARGIN = 12, TOP = 44;
const cam = { x: -MARGIN, y: 0, z: 1 }; // world -> screen: (p - cam) * z; z stays 1, x stays fixed
let order = [];
// Section score (higher = better), chosen in the "Section score" picker; view state: "score": {by, metric}.
//   pct_kept  % of the section's cells kept under the current thresholds (default)
//   kept      number of kept cells
//   median    median of a metric over the kept cells (bucket midpoint; needs that metric's cell data)
// The ranking, "best only" and the tile header all use it, and it updates live with the thresholds.
function score(s) {
  const e = sectionExcluded(s);
  if (e.n == null || !s.n) return NaN;
  if (S.score.by === 'kept') return s.n - e.n;
  if (S.score.by === 'median') { const c = s.ready && keptCounts(s, S.score.metric); const b = c && medianBucket(c); return b == null ? NaN : bucketValue(S.score.metric, b) ?? b; }
  return 100 * (1 - e.n / s.n);
}
function scoreText(s, exact = true) {
  const v = score(s);
  if (Number.isNaN(v)) return '';
  if (S.score.by === 'kept') return `${count(v)}${exact ? '' : '≤'}`;
  if (S.score.by === 'median') return fmt(v);
  return `${v.toFixed(1)} %${exact ? '' : '≤'}`;
}
const scoreName = () => (S.score.by === 'kept' ? 'kept cells' : S.score.by === 'median' ? `median ${S.score.metric} (kept cells)` : '% kept cells');
async function setScore(by, metric = null) {
  const old = S.score;
  S.score = { by, metric: by === 'median' ? metric : null };
  if (old.by === 'median' && old.metric !== S.score.metric) dropMetric(old.metric);
  if (by === 'median') { await ensureCounts(metric); await loadMetric(metric); }
  requestSort();
}
function sortValue(s) {
  const k = S.sort.key;
  if (k === 'score') return score(s);
  if (k === 'name') return s.name;
  if (k === 'cells') return s.n ?? NaN;
  if (k === 'pct') { const e = sectionExcluded(s); return e.n == null ? NaN : e.n / s.n; }
  if (k.startsWith('median:')) { const c = s.ready && keptCounts(s, k.slice(7)); const b = c && medianBucket(c); return b == null ? NaN : b; }
  return NaN;
}
function applySort() {
  const vals = new Map(S.sections.map(s => [s, sortValue(s)]));
  const dir = S.sort.dir === 'asc' ? 1 : -1;
  // best tile of each object = highest score
  S.best = new Set();
  if (S.segMode) {
    const top = new Map();
    for (const s of S.sections) { const v = score(s), b = top.get(s.object); if (!Number.isNaN(v) && (!b || v > b.v)) top.set(s.object, { s, v }); }
    for (const { s } of top.values()) S.best.add(s);
  }
  order = [...S.sections].sort((a, b) => {
    const x = vals.get(a), y = vals.get(b);
    if (typeof x === 'string') return dir * x.localeCompare(y);
    if (Number.isNaN(x) || Number.isNaN(y)) return Number.isNaN(x) - Number.isNaN(y);
    return dir * (x - y) || a.name.localeCompare(b.name);
  });
  if (S.segMode && S.bestOnly) order = order.filter(s => S.best.has(s) || !S.sections.some(x => x.object === s.object && S.best.has(x)));
  layout();
}
// Re-sorting (and "best only") follows the thresholds LIVE: a threshold move asks for a sort, and the next animation
// frame sorts before drawing (at most once per frame, no waiting for the mouse to be released).
let sortWanted = false;
function requestSort() { sortWanted = true; schedule(); }
function settleSort() {
  if (!S.segMode && (S.sort.key === 'name' || S.sort.key === 'cells')) return;
  requestSort();
}
function tileSize() { const { width } = stageSize(); return Math.max(24, (width - 2 * MARGIN - (S.cols - 1) * PITCH_GAP) / S.cols); }
let nRows = 0;
function contentHeight() { return nRows * (tileSize() + PITCH_GAP + LABEL_H) + TOP; }
function clampScroll() { const { height } = stageSize(); cam.y = Math.max(-TOP, Math.min(cam.y, contentHeight() - height - TOP + 16)); }
function layout() {
  const T = tileSize();
  for (const s of S.sections) { s.wx = -1e6; s.wy = -1e6; s.wsize = 0; } // tiles not in the order are hidden
  // one grid for all tiles (every object x segmentation), filled left to right
  order.forEach((s, k) => { s.wx = (k % S.cols) * (T + PITCH_GAP); s.wy = Math.floor(k / S.cols) * (T + PITCH_GAP + LABEL_H) + LABEL_H; s.wsize = T; });
  nRows = Math.ceil(order.length / S.cols);
  clampScroll();
  gpu.updateInstances();
  schedule();
}
// + / −: fewer or more tiles per row; the row at the top of the view stays at the top.
function setCols(n) {
  n = Math.max(1, Math.min(16, n));
  if (n === S.cols) return;
  const T = tileSize(), topRow = Math.max(0, Math.floor((cam.y + TOP) / (T + PITCH_GAP + LABEL_H)));
  const s = order.find(x => Math.round((x.wy - LABEL_H) / (T + PITCH_GAP + LABEL_H)) >= topRow);
  S.cols = n; layout();
  if (s) { cam.y = s.wy - LABEL_H - TOP + 8; clampScroll(); }
  schedule();
}
function fit() { cam.y = -TOP; schedule(); }
function stageSize() { const r = $('stage').getBoundingClientRect(); return { width: r.width, height: r.height }; }
function visibleFirst() {
  const { width, height } = stageSize();
  for (const s of S.sections) {
    const x = (s.wx - cam.x) * cam.z, y = (s.wy - cam.y) * cam.z, w = s.wsize * cam.z;
    s.visible = w > 0 && x + w > 0 && y + w > 0 && x < width && y < height;
  }
  return [...S.sections].sort((a, b) => b.visible - a.visible);
}

// ---- WebGL -------------------------------------------------------------------------------------------------------
// Three 128² atlases (one tile slot per section): DAPI, the threshold state (share of excluded cells per pixel, 255 =
// no cells) and the chosen SpoQC layer (255 = no data). The fragment shader reads all three with texelFetch at the
// same texel, so they line up by construction and nothing is smoothed.
const gpu = (() => {
  const canvas = $('gl');
  const gl = canvas.getContext('webgl2', { antialias: false, premultipliedAlpha: false });
  const vs = `#version 300 es
    in vec2 a_corner; in vec3 a_rect; in vec2 a_slot;
    uniform vec2 u_cam; uniform vec2 u_view;
    out vec2 v_local; flat out ivec2 v_slot;
    void main() {
      vec2 p = a_rect.xy + a_corner * a_rect.z - u_cam;
      gl_Position = vec4(p.x / u_view.x * 2.0 - 1.0, 1.0 - p.y / u_view.y * 2.0, 0.0, 1.0);
      v_local = a_corner * 128.0;
      v_slot = ivec2(a_slot);
    }`;
  const fs = `#version 300 es
    precision mediump float;
    in vec2 v_local; flat in ivec2 v_slot;
    uniform sampler2D u_dapi; uniform sampler2D u_state; uniform sampler2D u_layer;
    uniform vec3 u_show; uniform int u_layerKind; out vec4 o;
    vec3 ramp(float t) {                        // maps: low quality dark purple -> high quality yellow
      vec3 a = vec3(0.23, 0.05, 0.40), b = vec3(0.85, 0.30, 0.35), c = vec3(0.99, 0.91, 0.25);
      return t < 0.5 ? mix(a, b, t * 2.0) : mix(b, c, t * 2.0 - 1.0);
    }
    void main() {
      ivec2 px = v_slot * 128 + clamp(ivec2(floor(v_local)), ivec2(0), ivec2(127));
      vec3 col = vec3(0.03) + (u_show.x > 0.5 ? vec3(texelFetch(u_dapi, px, 0).r * 0.80) : vec3(0.0));
      if (u_show.z > 0.5) {
        float l = texelFetch(u_layer, px, 0).r * 255.0;
        if (l < 254.5) {
          float v = l / 254.0;
          col = u_layerKind == 0 ? mix(col, ramp(v), 0.75) : mix(col, vec3(1.0, 0.25, 1.0), 0.85 * v);
        }
      }
      if (u_show.y > 0.5) {
        float st = texelFetch(u_state, px, 0).r * 255.0;
        if (st < 254.5) {                       // 255 = no cells in this pixel
          float share = st / 254.0;             // grey = all kept, red = all excluded
          vec3 c = mix(vec3(0.62), vec3(0.95, 0.16, 0.13), share);
          col = mix(col, c, 0.30 + 0.55 * sqrt(share));
        }
      }
      o = vec4(col, 1.0);
    }`;
  const sh = (type, src) => { const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s); if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s)); return s; };
  const prog = gl.createProgram();
  gl.attachShader(prog, sh(gl.VERTEX_SHADER, vs)); gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, fs)); gl.linkProgram(prog);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog));
  const U = n => gl.getUniformLocation(prog, n), A = n => gl.getAttribLocation(prog, n);
  const vao = gl.createVertexArray(); gl.bindVertexArray(vao);
  const quad = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, quad);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 0, 1, 1, 0, 1, 1]), gl.STATIC_DRAW);
  gl.enableVertexAttribArray(A('a_corner')); gl.vertexAttribPointer(A('a_corner'), 2, gl.FLOAT, false, 0, 0);
  const inst = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, inst);
  gl.enableVertexAttribArray(A('a_rect')); gl.vertexAttribPointer(A('a_rect'), 3, gl.FLOAT, false, 20, 0); gl.vertexAttribDivisor(A('a_rect'), 1);
  gl.enableVertexAttribArray(A('a_slot')); gl.vertexAttribPointer(A('a_slot'), 2, gl.FLOAT, false, 20, 12); gl.vertexAttribDivisor(A('a_slot'), 1);
  let atlasCols = 8, atlasW = 1024, atlasH = 128, dapiTex = null, stateTex = null, layerTex = null, nInst = 0;
  const tex = (w, h) => {
    const t = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.R8, w, h);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    return t;
  };
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
  const slotOf = s => [s.slot % atlasCols, Math.floor(s.slot / atlasCols)];
  const put = (t, s, data) => { const [sx, sy] = slotOf(s); gl.bindTexture(gl.TEXTURE_2D, t); gl.texSubImage2D(gl.TEXTURE_2D, 0, sx * TILE, sy * TILE, TILE, TILE, gl.RED, gl.UNSIGNED_BYTE, data); };
  return {
    get texBytes() { return 3 * atlasW * atlasH; },
    init(n) {
      atlasCols = Math.ceil(Math.sqrt(n)); atlasW = atlasCols * TILE; atlasH = Math.ceil(n / atlasCols) * TILE;
      dapiTex = tex(atlasW, atlasH); stateTex = tex(atlasW, atlasH); layerTex = tex(atlasW, atlasH);
      const empty = new Uint8Array(atlasW * atlasH).fill(255);
      gl.bindTexture(gl.TEXTURE_2D, layerTex); gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, atlasW, atlasH, gl.RED, gl.UNSIGNED_BYTE, empty);
    },
    uploadSection(s) { put(dapiTex, s, s.preview); put(stateTex, s, s.state); },
    uploadLayer(s, data) { put(layerTex, s, data); },
    // Only the changed pixels: their values are recomputed and the bounding box of them is uploaded.
    flush(s) {
      if (!s.dirty.length) return 0;
      let x0 = TILE, y0 = TILE, x1 = -1, y1 = -1;
      for (const idx of s.dirty) {
        const n = s.nCells[idx];
        s.state[idx] = n ? (s.nExcl[idx] ? Math.max(1, Math.round(254 * s.nExcl[idx] / n)) : 0) : 255;
        s.dirtyFlag[idx] = 0;
        const x = idx % TILE, y = (idx / TILE) | 0;
        if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
      }
      const k = s.dirty.length; s.dirty.length = 0;
      const [sx, sy] = slotOf(s);
      gl.bindTexture(gl.TEXTURE_2D, stateTex);
      gl.pixelStorei(gl.UNPACK_ROW_LENGTH, TILE); gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, x0); gl.pixelStorei(gl.UNPACK_SKIP_ROWS, y0);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, sx * TILE + x0, sy * TILE + y0, x1 - x0 + 1, y1 - y0 + 1, gl.RED, gl.UNSIGNED_BYTE, s.state);
      gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0); gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, 0); gl.pixelStorei(gl.UNPACK_SKIP_ROWS, 0);
      return k;
    },
    updateInstances() {
      const data = new Float32Array(S.sections.length * 5);
      S.sections.forEach((s, k) => { const [sx, sy] = slotOf(s); data.set([s.wx ?? 0, s.wy ?? 0, s.wsize ?? 0, sx, sy], k * 5); });
      gl.bindBuffer(gl.ARRAY_BUFFER, inst); gl.bufferData(gl.ARRAY_BUFFER, data, gl.DYNAMIC_DRAW); nInst = S.sections.length;
    },
    draw() {
      const dpr = window.devicePixelRatio || 1, { width, height } = stageSize();
      if (canvas.width !== Math.round(width * dpr) || canvas.height !== Math.round(height * dpr)) { canvas.width = Math.round(width * dpr); canvas.height = Math.round(height * dpr); }
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.clearColor(0.067, 0.067, 0.067, 1); gl.clear(gl.COLOR_BUFFER_BIT);
      if (!dapiTex) return;
      gl.useProgram(prog); gl.bindVertexArray(vao);
      gl.uniform2f(U('u_cam'), cam.x, cam.y); gl.uniform2f(U('u_view'), width, height);
      gl.uniform3f(U('u_show'), S.show.dapi ? 1 : 0, S.show.cells ? 1 : 0, S.layer ? 1 : 0);
      gl.uniform1i(U('u_layerKind'), S.layer?.kind === 'mask' ? 1 : 0);
      gl.uniform1i(U('u_dapi'), 0); gl.uniform1i(U('u_state'), 1); gl.uniform1i(U('u_layer'), 2);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, dapiTex);
      gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, stateTex);
      gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, layerTex);
      gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, nInst);
      gl.activeTexture(gl.TEXTURE0);
    },
  };
})();

// ---- SpoQC layers (128², on the same grid; loaded per section only when picked) -----------------------------------
// S.layer = {kind: 'map' | 'mask', element, channel} or null. Each section's layer arrays are cached once loaded.
async function showLayer(choice) {
  S.layer = choice;
  const t0 = performance.now();
  if (choice) {
    await Promise.all(visibleFirst().filter(s => s.ready).map(s => limit(async () => {
      const entry = s.summary.layers?.[choice.element];
      const ch = entry ? entry.channels.findIndex(c => (choice.kind === 'mask' ? maskKind(c) : c) === choice.channel) : -1;
      let data = new Uint8Array(TILE * TILE).fill(255);
      if (ch >= 0) {
        if (!s.layerCache.has(choice.element)) s.layerCache.set(choice.element, (await call('layer', { base: s.base, path: entry.path })).data);
        data = s.layerCache.get(choice.element).subarray(ch * TILE * TILE, (ch + 1) * TILE * TILE);
      }
      if (S.layer === choice) { gpu.uploadLayer(s, data); schedule(); }
    })));
  }
  perf.layer = { ms: performance.now() - t0, choice };
  schedule();
}
// spoqc_mask_hqpr_<staining> -> 'hqpr' etc., so the same mask can be picked in every section.
const maskKind = name => (name === 'spoqc_mask' ? 'mask' : name.replace(/^spoqc_mask_/, '').replace(/^hqpr_.*/, 'hqpr'));
function renderLayerOptions() {
  const sel = $('layerPick'), cur = sel.value; sel.textContent = '';
  sel.add(new Option('none', ''));
  const maps = new Set(), masks = new Set();
  for (const s of S.sections) {
    const L = s.summary?.layers || {};
    (L.viewer_spoqc_maps?.channels || []).forEach(c => maps.add(c));
    (L.viewer_spoqc_masks?.channels || []).forEach(c => masks.add(maskKind(c)));
  }
  const g1 = document.createElement('optgroup'); g1.label = 'SpoQC maps (mean probability)';
  for (const c of maps) g1.append(new Option(`map ${c}`, `map:viewer_spoqc_maps:${c}`));
  const g2 = document.createElement('optgroup'); g2.label = 'SpoQC masks (share of pixels)';
  for (const c of masks) g2.append(new Option(c === 'mask' ? 'mask spoqc_mask' : `mask ${c}`, `mask:viewer_spoqc_masks:${c}`));
  sel.append(g1, g2); sel.value = cur;
}

// ---- overlay: names, % excluded, scale bars, selection -----------------------------------------------------------
const overlay = $('overlay'), octx = overlay.getContext('2d');
function niceLength(um) { const p = 10 ** Math.floor(Math.log10(um)); for (const m of [5, 2, 1]) if (m * p <= um) return m * p; return p; }
function drawOverlay() {
  const dpr = window.devicePixelRatio || 1, { width, height } = stageSize();
  if (overlay.width !== Math.round(width * dpr)) { overlay.width = Math.round(width * dpr); overlay.height = Math.round(height * dpr); }
  octx.setTransform(dpr, 0, 0, dpr, 0, 0); octx.clearRect(0, 0, width, height);
  octx.font = '11px system-ui, sans-serif'; octx.textBaseline = 'bottom';
  for (const s of S.sections) {
    if (!s.visible) continue;
    const x = (s.wx - cam.x) * cam.z, y = (s.wy - cam.y) * cam.z, w = s.wsize * cam.z;
    const e = sectionExcluded(s);
    if (S.segMode) { drawSegLabel(s, x, y, w, e); if (s.error) { octx.fillStyle = '#e5484d'; octx.fillText(s.error, x + 4, y + 16); continue; } }
    const pctText = e.n == null ? '' : ` · ${(100 * e.n / s.n).toFixed(1)}%${e.exact ? '' : '≥'}`;
    octx.fillStyle = s.error ? '#e5484d' : '#bbb';
    let label = s.name;
    const room = w - octx.measureText(pctText).width;
    while (label.length > 4 && octx.measureText(label).width > room) label = label.slice(0, -2);
    if (label !== s.name) label = `${label.slice(0, -1)}…`;
    if (!S.segMode) octx.fillText(label + pctText, x, y - 3);
    if (s.error) { octx.fillText(s.error, x + 4, y + 16); continue; }
    // scale bar: the tile spans the grid extent (image pixels) × µm per pixel
    if (s.summary && s.umPerPx) {
      const ext = s.summary.grid.extent, sideUm = (ext[2] - ext[0]) * s.umPerPx;
      const len = niceLength(sideUm * 0.25), px = len / sideUm * w;
      octx.fillStyle = '#eee'; octx.fillRect(x + w - px - 6, y + w - 8, px, 2);
      octx.textAlign = 'right'; octx.fillText(len >= 1000 ? `${len / 1000} mm` : `${len} µm`, x + w - 6, y + w - 10); octx.textAlign = 'left';
    }
    if (S.segMode) { octx.strokeStyle = '#555'; octx.lineWidth = 1; octx.strokeRect(x - 0.5, y - 0.5, w + 1, w + 1); } // same plain frame for every panel
    if (S.selected === s || S.hover === s) {
      octx.strokeStyle = S.selected === s ? '#ff7bff' : '#fff'; octx.lineWidth = S.selected === s ? 2.5 : 1;
      octx.strokeRect(x - 2, y - 2, w + 4, w + 4);
    }
  }
}

// Segmentation mode: header on top ("ID <n>" left, score right, in the segmentation's colour if it is the best of its
// object); the segmentation's name as a pill in the bottom-left corner inside the panel (white fill, coloured outline,
// dark text, as in the mock-up).
// Name = the table name without its suffix (cell_table -> cell, cellpose_boundaries -> cellpose).
const segLabel = s => (s.table || '').replace(/_(boundaries|table|labels|shapes)$/, '') || s.table;
const SEG_COLORS = ['#2bb5b8', '#f5a54a', '#8b7cf6', '#e5484d', '#46a758', '#d6409f'];
const segColors = new Map();
function segColor(s) {
  const k = segLabel(s);
  if (!segColors.has(k)) segColors.set(k, SEG_COLORS[segColors.size % SEG_COLORS.length]);
  return segColors.get(k);
}
function drawSegLabel(s, x, y, w, e) {
  const col = segColor(s);
  const right = scoreText(s, e.exact);
  octx.textBaseline = 'bottom';
  // the same for every tile of a given size: "ID 7" (big tiles), "7" with a smaller font, or the score only
  const id = w >= 120 ? `ID ${s.objIdx + 1}` : w >= 75 ? String(s.objIdx + 1) : '';
  octx.font = `bold ${w >= 120 ? 13 : w >= 75 ? 10 : 9}px system-ui, sans-serif`;
  octx.textAlign = 'right'; octx.fillStyle = '#ccc'; octx.fillText(right, x + w, y - 3);
  octx.textAlign = 'left'; octx.fillStyle = '#ddd'; octx.fillText(id, x, y - 3);
  // pill, bottom-left inside the panel
  const fs = Math.max(10, Math.min(14, w / 22)), label = segLabel(s);
  octx.font = `${fs}px system-ui, sans-serif`;
  const pw = octx.measureText(label).width + fs * 1.6, ph = fs * 1.9, px = x + 8, py = y + w - ph - 8;
  if (w > 80) {
    octx.beginPath(); octx.roundRect(px, py, pw, ph, ph / 2);
    octx.fillStyle = '#fff'; octx.fill(); octx.lineWidth = 2; octx.strokeStyle = col; octx.stroke();
    octx.fillStyle = '#1c2b3a'; octx.textBaseline = 'middle'; octx.fillText(label, px + fs * 0.8, py + ph / 2 + 0.5);
    octx.textBaseline = 'bottom';
  }
  octx.font = '11px system-ui, sans-serif';
}

// ---- histograms ----------------------------------------------------------------------------------------------------
function addHist(metric) {
  const used = new Set(S.hists.map(h => h.color));
  const h = { id: nextHistId++, metric, lo: 0, hi: N_BUCKETS, level: 100, sections: 'all', color: HIST_COLORS.find(c => !used.has(c)) || HIST_COLORS[0] };
  S.hists.push(h);
  renderHistCards();
  ensureCounts(metric).then(() => { schedule(); return loadMetric(metric); });
  return h;
}
function removeHist(h) {
  setRule(h, 0, N_BUCKETS);
  S.hists = S.hists.filter(x => x !== h);
  dropMetric(h.metric); renderHistCards(); schedule();
}
function changeHistMetric(h, metric) {
  if (S.hists.some(x => x.metric === metric)) return renderHistCards();
  setRule(h, 0, N_BUCKETS);
  const old = h.metric; h.metric = metric; dropMetric(old);
  ensureCounts(metric).then(() => loadMetric(metric));
  renderHistCards(); renderSortOptions(); schedule();
}
function renderHistCards() {
  const box = $('hists'); box.textContent = '';
  for (const h of S.hists) {
    const card = document.createElement('div'); card.className = 'card'; card.style.borderLeft = `3px solid ${h.color}`;
    const head = document.createElement('div'); head.className = 'hist-head';
    const sel = document.createElement('select'); sel.className = 'metric'; sel.setAttribute('aria-label', 'Metric');
    const names = [...S.metricNames].sort((a, b) => (b === DEFAULT_METRIC) - (a === DEFAULT_METRIC) || a.localeCompare(b));
    for (const m of names) sel.add(new Option(m, m, false, m === h.metric));
    sel.onchange = () => changeHistMetric(h, sel.value);
    const lvl = document.createElement('select'); lvl.setAttribute('aria-label', 'Bars');
    for (const n of [10, 100, 1000]) lvl.add(new Option(`${n} bars`, n, false, n === h.level));
    lvl.onchange = () => { h.level = Number(lvl.value); schedule(); };
    const rm = document.createElement('button'); rm.textContent = '×'; rm.title = 'Remove histogram'; rm.disabled = S.hists.length < 2;
    rm.onclick = () => removeHist(h);
    head.append(sel, lvl, rm);
    const cv = document.createElement('canvas'); cv.height = 110; cv.setAttribute('aria-label', `Histogram of ${h.metric}`);
    const foot = document.createElement('div'); foot.className = 'hist-foot';
    card.append(head, cv, foot); box.append(card);
    h.canvas = cv; h.foot = foot;
    histInteraction(h, cv);
  }
  schedule();
}
const HPAD = { l: 6, r: 6, t: 6, b: 16 };
function histInteraction(h, cv) {
  let handle = null;
  const bucketAt = ev => { const r = cv.getBoundingClientRect(); return Math.round((ev.clientX - r.left - HPAD.l) / (r.width - HPAD.l - HPAD.r) * N_BUCKETS); };
  const move = ev => { const b = Math.max(0, Math.min(N_BUCKETS, bucketAt(ev))); if (handle === 'lo') setRule(h, Math.min(b, h.hi), h.hi); else setRule(h, h.lo, Math.max(b, h.lo)); };
  cv.addEventListener('pointerdown', ev => {
    const b = bucketAt(ev);
    handle = Math.abs(b - h.lo) <= Math.abs(b - h.hi) ? 'lo' : 'hi';
    cv.setPointerCapture(ev.pointerId); move(ev);
  });
  cv.addEventListener('pointermove', ev => { if (handle) move(ev); });
  cv.addEventListener('pointerup', () => { handle = null; });
  cv.addEventListener('keydown', ev => {
    const step = ev.shiftKey ? 10 : 1;
    if (ev.key === 'ArrowRight') setRule(h, Math.min(h.lo + step, h.hi), h.hi);
    if (ev.key === 'ArrowLeft') setRule(h, Math.max(h.lo - step, 0), h.hi);
  });
  cv.tabIndex = 0;
}
function drawHist(h) {
  const cv = h.canvas; if (!cv) return;
  const dpr = window.devicePixelRatio || 1, W = cv.clientWidth, H = 110;
  if (cv.width !== Math.round(W * dpr)) cv.width = Math.round(W * dpr);
  cv.height = Math.round(H * dpr);
  const g = cv.getContext('2d'); g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, W, H);
  const all = new Float64Array(N_BUCKETS), kept = new Float64Array(N_BUCKETS);
  let exclByRule = 0, cellsWithValue = 0;
  for (const s of S.sections) {
    const c = s.counts.get(h.metric); if (!c) continue;
    for (let b = 0; b < N_BUCKETS; b++) all[b] += c[b];
    const k = keptCounts(s, h.metric); for (let b = 0; b < N_BUCKETS; b++) kept[b] += k[b];
    const t = sum(c); cellsWithValue += t; if (inRule(h, s)) exclByRule += t - countsWithin(c, h.lo, h.hi);
  }
  const per = N_BUCKETS / h.level, A = new Float64Array(h.level), K = new Float64Array(h.level);
  for (let b = 0; b < N_BUCKETS; b++) { A[Math.floor(b / per)] += all[b]; K[Math.floor(b / per)] += kept[b]; }
  const maxA = Math.max(1, ...A), pw = W - HPAD.l - HPAD.r, ph = H - HPAD.t - HPAD.b, bw = pw / h.level;
  const y = v => HPAD.t + ph - Math.sqrt(v / maxA) * ph;
  for (let i = 0; i < h.level; i++) {
    const x = HPAD.l + i * bw;
    g.fillStyle = '#555'; g.fillRect(x, y(A[i]), Math.max(bw - (bw > 3 ? 1 : 0), 0.6), HPAD.t + ph - y(A[i]));
    g.fillStyle = h.color; g.fillRect(x, y(K[i]), Math.max(bw - (bw > 3 ? 1 : 0), 0.6), HPAD.t + ph - y(K[i]));
  }
  const xl = HPAD.l + h.lo / N_BUCKETS * pw, xh = HPAD.l + h.hi / N_BUCKETS * pw;
  g.fillStyle = 'rgba(229,72,77,0.16)'; g.fillRect(HPAD.l, HPAD.t, xl - HPAD.l, ph); g.fillRect(xh, HPAD.t, HPAD.l + pw - xh, ph);
  g.strokeStyle = '#eee'; g.setLineDash([4, 3]); g.lineWidth = 1.2;
  for (const x of [xl, xh]) { g.beginPath(); g.moveTo(x, HPAD.t); g.lineTo(x, HPAD.t + ph); g.stroke(); }
  g.setLineDash([]);
  g.fillStyle = '#999'; g.font = '10px system-ui, sans-serif'; g.textBaseline = 'bottom';
  g.textAlign = 'left'; g.fillText(fmt(edgeValue(h.metric, 0)), HPAD.l, H);
  g.textAlign = 'right'; g.fillText(fmt(edgeValue(h.metric, N_BUCKETS)), W - HPAD.r, H);
  g.textAlign = 'center'; g.fillText(`${h.metric} (${S.scales.get(h.metric) || ''})`, W / 2, H);
  h.foot.textContent = '';
  const a = document.createElement('span'); a.textContent = `keep ${fmt(edgeValue(h.metric, h.lo))} – ${fmt(edgeValue(h.metric, h.hi))}`;
  const b = document.createElement('span'); b.textContent = `excluded ${count(exclByRule)} (${cellsWithValue ? (100 * exclByRule / cellsWithValue).toFixed(1) : '0.0'}%)`;
  h.foot.append(a, b);
}

// ---- bubble chart --------------------------------------------------------------------------------------------------
const bub = $('bubbles');
let bubbles = [];
function drawBubbles() {
  const dpr = window.devicePixelRatio || 1, W = bub.clientWidth, H = 200;
  if (bub.width !== Math.round(W * dpr)) bub.width = Math.round(W * dpr);
  bub.height = Math.round(H * dpr);
  const g = bub.getContext('2d'); g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, W, H);
  const pad = { l: 44, r: 16, t: 8, b: 18 }, pw = W - pad.l - pad.r, ph = H - pad.t - pad.b;
  const metric = S.hists[0]?.metric;
  $('bubbleY').textContent = metric ? `y: median ${metric} (kept cells)` : '';
  g.strokeStyle = '#333'; g.strokeRect(pad.l, pad.t, pw, ph);
  g.fillStyle = '#888'; g.font = '10px system-ui, sans-serif';
  g.textAlign = 'center'; g.textBaseline = 'top'; for (const p of [0, 50, 100]) g.fillText(`${p}%`, pad.l + p / 100 * pw, pad.t + ph + 3);
  g.textAlign = 'right'; g.textBaseline = 'middle';
  g.fillText(fmt(edgeValue(metric, N_BUCKETS)), pad.l - 3, pad.t + 4); g.fillText(fmt(edgeValue(metric, 0)), pad.l - 3, pad.t + ph - 4);
  const maxN = Math.max(1, ...S.sections.map(s => s.n || 0)), rMax = Math.max(5, Math.min(14, 80 / Math.sqrt(S.sections.length || 1)));
  bubbles = [];
  for (const s of S.sections) {
    if (!s.ready || !metric) continue;
    const e = sectionExcluded(s), kc = keptCounts(s, metric), mb = kc && medianBucket(kc);
    if (mb == null || e.n == null) continue;
    bubbles.push({ s, x: pad.l + (e.n / s.n) * pw, y: pad.t + ph - ((mb + 0.5) / N_BUCKETS) * ph, r: Math.max(2, Math.sqrt(s.n / maxN) * rMax), exact: e.exact, mb, pct: 100 * e.n / s.n });
  }
  for (const b of bubbles.sort((a, c) => c.r - a.r)) {
    g.beginPath(); g.arc(b.x, b.y, b.r, 0, 2 * Math.PI);
    if (b.exact) { g.globalAlpha = 0.75; g.fillStyle = '#5fd0c0'; g.fill(); g.globalAlpha = 1; } else { g.strokeStyle = '#5fd0c0'; g.lineWidth = 1; g.stroke(); }
    if (S.selected === b.s || S.hover === b.s) { g.strokeStyle = S.selected === b.s ? '#ff7bff' : '#fff'; g.lineWidth = 2; g.beginPath(); g.arc(b.x, b.y, b.r + 3, 0, 2 * Math.PI); g.stroke(); }
  }
}
function bubbleAt(ev) {
  const r = bub.getBoundingClientRect(), x = ev.clientX - r.left, y = ev.clientY - r.top;
  let best = null, bd = Infinity;
  for (const b of bubbles) { const d = Math.hypot(b.x - x, b.y - y) - Math.max(b.r, 4); if (d < bd) { bd = d; best = b; } }
  return bd <= 2 ? best : null;
}
const tip = $('tip');
function showTip(ev, text) { if (!text) { tip.style.display = 'none'; return; } tip.textContent = text; tip.style.display = 'block'; tip.style.left = `${ev.clientX + 12}px`; tip.style.top = `${ev.clientY + 12}px`; }
bub.addEventListener('pointermove', ev => {
  const b = bubbleAt(ev); S.hover = b?.s || null;
  showTip(ev, b && `${b.s.name}\ncells ${count(b.s.n)} · excluded ${b.pct.toFixed(1)}%${b.exact ? '' : ' (at least; cell data loading)'}\nmedian ${S.hists[0].metric}: ${fmt(bucketValue(S.hists[0].metric, b.mb))}`);
  schedule();
});
bub.addEventListener('pointerleave', () => { S.hover = null; showTip(null); schedule(); });
bub.addEventListener('click', ev => { const b = bubbleAt(ev); select(b?.s || null); if (b) reveal(b.s); });

// ---- selection and info --------------------------------------------------------------------------------------------
function select(s) { S.selected = s; renderInfo(); schedule(); }
function reveal(s) {
  const { height } = stageSize(), y = (s.wy - cam.y) * cam.z;
  if (y < 40 || y + s.wsize * cam.z > height) cam.y = s.wy - (height / 2 - s.wsize * cam.z / 2) / cam.z;
  clampScroll(); schedule();
}
function renderInfo() {
  const box = $('info'), s = S.selected;
  box.textContent = '';
  if (!s) { box.textContent = 'Click a section or a bubble.'; return; }
  const e = sectionExcluded(s);
  const lines = [s.name, S.segMode ? `${segLabel(s)} · table ${s.table}` : '',
                 S.segMode ? `score ${scoreText(s)} (${scoreName()})` : '', `${count(s.n)} cells · excluded ${count(e.n)}${e.exact ? '' : ' (at least)'} (${e.n == null ? '–' : (100 * e.n / s.n).toFixed(1)}%)`,
                 s.umPerPx ? `${s.umPerPx.toFixed(4)} µm per image pixel` : '', s.path || ''];
  for (const t of lines.filter(Boolean)) { const d = document.createElement('div'); d.textContent = t; if (t !== s.name) d.className = 'muted'; box.append(d); }
  // the samplesheet's extra columns, in its column order (none are hard-coded)
  const cols = S.dataset.columns.length ? S.dataset.columns : Object.keys(s.meta);
  if (cols.length) {
    const tbl = document.createElement('table'); tbl.className = 'meta';
    for (const c of cols) {
      const tr = tbl.insertRow(); tr.insertCell().textContent = c; tr.insertCell().textContent = s.meta[c] ?? '';
    }
    box.append(tbl);
  }
  const cmd = `python -c "import spatialdata as sd, napari_spatialdata as ns; ns.Interactive(sd.read_zarr('${s.path || s.base}'))"`;
  const code = document.createElement('code'); code.textContent = cmd;
  const btn = document.createElement('button'); btn.textContent = 'Copy "open in napari" command';
  btn.onclick = async () => { try { await navigator.clipboard.writeText(cmd); btn.textContent = 'Copied'; } catch { btn.textContent = 'Select the text above to copy'; } };
  box.append(code, btn);
}
// ---- stage interaction: wheel scrolls vertically (no horizontal panning), click selects -----------------------------
{
  const stage = $('gl');
  let down = null;
  stage.addEventListener('pointerdown', ev => { down = { x: ev.clientX, y: ev.clientY }; });
  stage.addEventListener('pointermove', ev => { const s = tileAt(ev); if (s !== S.hover) { S.hover = s; schedule(); } });
  stage.addEventListener('pointerup', ev => { if (down && Math.hypot(ev.clientX - down.x, ev.clientY - down.y) <= 4) select(tileAt(ev)); down = null; });
  stage.addEventListener('wheel', ev => {
    ev.preventDefault(); // also stops the browser's page zoom on Ctrl/⌘ + wheel
    if (ev.ctrlKey || ev.metaKey) return;
    cam.y += ev.deltaY; clampScroll(); schedule();
  }, { passive: false });
  window.addEventListener('keydown', ev => {
    if (ev.target !== document.body) return;
    if (ev.key === '+' || ev.key === '=') setCols(S.cols - 1);
    if (ev.key === '-') setCols(S.cols + 1);
    if (ev.key === '0') fit();
  });
}
function tileAt(ev) {
  const r = $('gl').getBoundingClientRect(), wx = cam.x + (ev.clientX - r.left) / cam.z, wy = cam.y + (ev.clientY - r.top) / cam.z;
  return S.sections.find(s => s.wsize > 0 && wx >= s.wx && wx <= s.wx + s.wsize && wy >= s.wy && wy <= s.wy + s.wsize) || null;
}

// ---- toolbar -------------------------------------------------------------------------------------------------------
function renderSortOptions() {
  const sel = $('sortKey'), cur = S.sort.key; sel.textContent = '';
  const opts = [...(S.segMode ? [['score', 'section score']] : []), ['name', 'name'], ['cells', 'cells'], ['pct', '% excluded'], ...S.hists.map(h => [`median:${h.metric}`, `median ${h.metric}`])];
  for (const [v, t] of opts) sel.add(new Option(t, v, false, v === cur));
}
$('sortKey').onchange = ev => { S.sort.key = ev.target.value; applySort(); };
$('sortDir').onclick = () => { S.sort.dir = S.sort.dir === 'asc' ? 'desc' : 'asc'; $('sortDir').textContent = S.sort.dir === 'asc' ? '↓' : '↑'; applySort(); };
// "Section score" picker: % kept, kept cells, median of a metric over the kept cells; custom (later) shown disabled
function renderScoreOptions() {
  const sel = $('scoreBy'); sel.textContent = '';
  sel.add(new Option('% kept cells', 'pct_kept')); sel.add(new Option('number of kept cells', 'kept'));
  const g = document.createElement('optgroup'); g.label = 'median over kept cells';
  const names = [...S.metricNames].sort((a, b) => (b === DEFAULT_METRIC) - (a === DEFAULT_METRIC) || a.localeCompare(b));
  for (const m of names) g.append(new Option(`median ${m}`, `median:${m}`));
  const custom = new Option('Custom… (not implemented yet)', 'custom'); custom.disabled = true;
  sel.append(g, custom);
  sel.value = S.score.by === 'median' ? `median:${S.score.metric}` : S.score.by;
}
$('scoreBy').onchange = ev => { const v = ev.target.value; if (v.startsWith('median:')) setScore('median', v.slice(7)); else setScore(v); };
window.qcView.score = (by, metric) => (by ? setScore(by, metric).then(() => renderScoreOptions()) : { ...S.score });
$('bestOnly').onchange = ev => { S.bestOnly = ev.target.checked; applySort(); };
$('bigger').onclick = () => setCols(S.cols - 1);
$('smaller').onclick = () => setCols(S.cols + 1);
$('fit').onclick = fit;
$('showDapi').onchange = ev => { S.show.dapi = ev.target.checked; schedule(); };
$('showCells').onchange = ev => { S.show.cells = ev.target.checked; schedule(); };
$('layerPick').onchange = ev => { const [kind, element, channel] = ev.target.value.split(':'); showLayer(ev.target.value ? { kind, element, channel } : null); };
$('addHist').onclick = () => { const shown = new Set(S.hists.map(h => h.metric)); const m = S.metricNames.find(n => !shown.has(n)); if (m) addHist(m); renderSortOptions(); };
window.addEventListener('resize', () => layout());

// ---- frame -------------------------------------------------------------------------------------------------------
let frameQueued = false;
const afterFrame = [];
function schedule(fn) { if (fn) afterFrame.push(fn); if (!frameQueued) { frameQueued = true; requestAnimationFrame(frame); } }
function frame() {
  frameQueued = false;
  if (sortWanted) { sortWanted = false; applySort(); }
  visibleFirst();
  for (const s of S.sections) if (s.ready) gpu.flush(s);
  gpu.draw(); drawOverlay();
  S.hists.forEach(drawHist); drawBubbles();
  if (S.selected) renderInfoCounts();
  $('summary').textContent = summaryText();
  const cbs = afterFrame.splice(0); cbs.forEach(fn => fn());
}
let infoKey = '';
function renderInfoCounts() { const e = sectionExcluded(S.selected), k = `${S.selected.id}|${e.n}|${e.exact}`; if (k !== infoKey) { infoKey = k; renderInfo(); } }
function summaryText() {
  const ready = S.sections.filter(s => s.ready), cells = ready.reduce((a, s) => a + s.n, 0);
  const excl = ready.reduce((a, s) => a + (sectionExcluded(s).n || 0), 0);
  if (S.segMode) return `${new Set(S.sections.map(s => s.object)).size} object(s) · ${ready.length}/${S.sections.length} segmentations · ${count(cells)} objects · excluded ${count(excl)} (${cells ? (100 * excl / cells).toFixed(1) : '0.0'}%)`;
  return `${ready.length}/${S.sections.length} sections · ${count(cells)} cells · excluded ${count(excl)} (${cells ? (100 * excl / cells).toFixed(1) : '0.0'}%)`;
}
function memory() {
  let typed = 0;
  for (const s of S.sections) {
    for (const a of [s.key, s.nCells, s.nExcl, s.state, s.fail, s.preview]) typed += a?.byteLength || 0;
    for (const md of s.metrics.values()) typed += md.bucket.byteLength + md.starts.byteLength + md.order.byteLength + md.kept.byteLength;
    for (const c of s.counts.values()) typed += c?.byteLength || 0;
    for (const a of s.layerCache.values()) typed += a.byteLength;
  }
  return { typedArraysMB: +(typed / 2 ** 20).toFixed(1), gpuTexturesMB: +(gpu.texBytes / 2 ** 20).toFixed(1),
           jsHeapMB: performance.memory ? +(performance.memory.usedJSHeapSize / 2 ** 20).toFixed(1) : null };
}

// ---- start -------------------------------------------------------------------------------------------------------
async function start() {
  // sections.json from scripts/build_app.py: {samplesheet, columns, sections: [{id, name, path, meta, ...}]} (or a plain
  // list). With several segmentations per object an entry also has sdata (the link name), table, object, segmentation.
  const doc = await (await fetch('sections.json')).json();
  const list = Array.isArray(doc) ? doc : doc.sections;
  S.dataset = { samplesheet: doc.samplesheet || null, columns: doc.columns || [] };
  const objects = [...new Set(list.map(d => d.object || d.sdata || d.id))];
  S.sections = list.map((d, k) => ({
    slot: k, id: d.id, name: d.name || d.id, path: d.path, meta: d.meta || {}, base: new URL(`sdata/${encodeURIComponent(d.sdata || d.id)}/`, location.href).href,
    table: d.table || 'table', object: d.object || d.sdata || d.id, objIdx: objects.indexOf(d.object || d.sdata || d.id),
    segmentation: d.segmentation,
    ready: false, metrics: new Map(), keptList: [], counts: new Map(), dirty: [], dirtyFlag: new Uint8Array(TILE * TILE), layerCache: new Map(),
  }));
  S.segMode = list.some(d => d.segmentation);
  S.sections.forEach(segColor); // one fixed colour per segmentation name, in sections.json order
  if (S.segMode) {
    S.sort = { key: 'score', dir: 'desc' }; $('sortDir').textContent = '↑';
    document.body.classList.add('seg');
    document.title = 'Segmentations QC';
    for (const h of document.querySelectorAll('#side h2')) h.textContent = h.textContent.replace(/^Sections$/, 'Segmentations').replace(/^Selected section$/, 'Selected segmentation');
    $('side').querySelector('h1').textContent = 'Segmentations QC';
  }
  gpu.init(S.sections.length);
  S.cols = Math.min(16, Math.max(2, Math.round(Math.sqrt(S.sections.length * stageSize().width / stageSize().height))));
  S.hists.push({ id: nextHistId++, metric: DEFAULT_METRIC, lo: 0, hi: N_BUCKETS, level: 100, sections: 'all', color: HIST_COLORS[0] });
  applySort(); fit(); layout();
  $('status').textContent = `Loading ${S.sections.length} sections…`;
  let firstAll = false;
  await Promise.all(visibleFirst().map(s => limit(() => loadSection(s).catch(err => { s.error = err.message; }))));
  if (!S.metricNames.includes(DEFAULT_METRIC) && S.metricNames.length) S.hists[0].metric = S.metricNames[0];
  await ensureCounts(S.hists[0].metric);
  renderHistCards(); renderSortOptions(); renderLayerOptions(); if (S.segMode) renderScoreOptions(); applySort();
  schedule(() => {
    if (!firstAll) { firstAll = true; perf.firstTilesMs = performance.now(); perf.startupMs = performance.now(); }
    $('status').textContent = `${S.sections.filter(s => s.ready).length} ${S.segMode ? 'segmentations' : 'sections'} in ${(perf.startupMs / 1000).toFixed(2)} s · loading cell data of ${S.hists[0].metric}…`;
  });
  const rec = await loadMetric(S.hists[0].metric);
  schedule(() => { $('status').textContent = `${S.sections.filter(s => s.ready).length} ${S.segMode ? 'segmentations' : 'sections'} in ${(perf.startupMs / 1000).toFixed(2)} s · ${S.hists[0].metric} cell data in ${(rec.ms / 1000).toFixed(2)} s`; });
}
start().catch(err => { $('status').textContent = `Could not load: ${err.message}`; console.error(err); });
