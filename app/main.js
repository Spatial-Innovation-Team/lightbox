// Lightbox, the multi-section QC viewer (without Vitessce): one WebGL2 canvas for all sections, charts from the stored counts, and
// thresholds that only touch the cells in the crossed buckets. Data layout: DATA_SPECS.md; goals: SPECS.md.
// Every layer of a section (DAPI, threshold colours, a colour layer from an obs column or a gene) is ONE 128x128 grid
// over the same square extent, so the layers always line up. Zoom works like a photos app: + / − change the tiles per row and the same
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
  segMode: false, bestOnly: false, bestUpdate: 'delayed', best: new Set(), score: { by: 'pct_kept', metric: null },
  charts: [],                                     // Overview charts (see plots); hists = Filter cells histograms
  colour: null,                                   // colour layer {kind: 'obs' | 'gene', name, type: 'num' | 'cat', ...} or null
  side: false, info: false,                       // sidebar open; selected-section info shown
  sel: new Set(), anchor: null,                  // selected tiles (click, Shift-click range, Cmd/Ctrl-click toggle)
  group: [], groups: null, collapsed: new Set(),  // group levels, e.g. ['tissue', 'decision']; view state "group"
};
let nextHistId = 0;
// the best segmentation of each section (S.bestTiles, recomputed live in applySort); used by the charts' Best options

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

// One load at a time per key: a second caller (the UI and an agent call) waits for the running one.
function once(map, key, fn) { if (!map.has(key)) map.set(key, fn().finally(() => map.delete(key))); return map.get(key); }
const loadingMetric = new Map(), loadingCounts = new Map(), loadingCategory = new Map();
// Loads a metric's buckets in every section (visible first) and applies the rules that use it.
function loadMetric(metric) { return once(loadingMetric, metric, () => loadMetricNow(metric)); }
async function loadMetricNow(metric) {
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
  if (S.hists.some(h => h.metric === metric) || (S.score.by === 'median' && S.score.metric === metric)
      || S.charts.some(c => [c.x, c.y, c.color].some(k => aggMetric(k) === metric))) return;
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
  const rules = S.hists.filter(h => inRule(h, s) && (h.kind === 'cat' ? h.excluded.size > 0 : h.lo > 0 || h.hi < N_BUCKETS));
  if (rules.every(h => s.metrics.has(h.metric) || (h.kind !== 'cat' && !s.counts.get(h.metric)))) return { n: s.nExclTotal, exact: true };
  let best = 0;
  for (const h of rules) {
    const c = s.counts.get(h.metric); if (!c) continue;
    best = Math.max(best, h.kind === 'cat' ? [...h.excluded].reduce((a, k) => a + c[k], 0) : sum(c) - countsWithin(c, h.lo, h.hi));
  }
  return { n: Math.max(best, s.nExclTotal), exact: false };
}
// Histogram of the kept cells of a section for a metric.
function keptCounts(s, metric) {
  const md = s.metrics.get(metric);
  if (md) return md.kept;
  const c = s.counts.get(metric);
  if (!c) return null;
  const h = S.hists.find(x => x.metric === metric);
  if (!h || h.kind === 'cat') return c;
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
  s.region = summary.region;
  if (!s.region) { // older summaries: the table's region attribute (e.g. cell_circles)
    const r = (await fetch(`${s.base}tables/${s.table}/zarr.json`).then(x => (x.ok ? x.json() : null)))?.attributes?.region;
    s.region = Array.isArray(r) ? r[0] : r;
  }
  s.n = summary.n_cells; s.umPerPx = summary.um_per_px;
  for (const [m, d] of Object.entries(summary.metrics)) {
    if (!S.scales.has(m)) { S.scales.set(m, d.scale); S.metricNames.push(m); }
  }
  const sec = await call('section', { base: s.base, table: s.table });
  s.key = sec.key; s.nCells = sec.nCells; s.preview = sec.preview;
  s.fail = new Uint8Array(s.n); s.nExcl = new Uint32Array(TILE * TILE); s.nExclTotal = 0;
  s.state = new Uint8Array(TILE * TILE);
  for (let i = 0; i < s.state.length; i++) s.state[i] = s.nCells[i] ? 0 : 255;
  s.ready = true;
  if (perf.visibleTilesMs == null && S.sections.every(x => !x.visible || x.ready || x.error)) perf.visibleTilesMs = performance.now(); // first screen drawn
  gpu.uploadSection(s);
  schedule();
}
function ensureCounts(metric) { return once(loadingCounts, metric, () => ensureCountsNow(metric)); }
async function ensureCountsNow(metric) {
  // the bucket edges first (one request), so axes and threshold inputs work while the per-section counts load
  if (!S.edges.has(metric)) {
    const s = S.sections.find(x => x.ready && x.summary?.metrics?.[metric]);
    if (s) { S.edges.set(metric, (await call('edges', { base: s.base, table: s.table, metric })).edges); renderSettingsIfOpen(); }
  }
  await Promise.all(visibleFirst().filter(s => s.ready && !s.counts.has(metric)).map(s => limit(async () => {
    s.counts.set(metric, (await call('counts', { base: s.base, table: s.table, metric })).counts);
    schedule();
  })));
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
  // S.rank: object -> its segmentations by section score (best first; ties and no score keep the samplesheet order).
  // While a threshold is dragged, best stays as it was when the drag started (segDrag); on release it is recomputed.
  S.best = new Set();
  if (S.segMode) {
    S.rank = new Map();
    for (const s of S.sections) { if (!S.rank.has(s.object)) S.rank.set(s.object, []); S.rank.get(s.object).push(s); }
    for (const list of S.rank.values()) {
      const v = new Map(list.map(s => [s, score(s)]));
      list.sort((a, b) => { const x = v.get(a), y = v.get(b); return Number.isNaN(x) || Number.isNaN(y) ? Number.isNaN(x) - Number.isNaN(y) : y - x; });
      if (!Number.isNaN(v.get(list[0]))) S.best.add(list[0]);
    }
    if (segDrag.on) S.best = segDrag.best;
  }
  order = [...S.sections].sort((a, b) => {
    const x = vals.get(a), y = vals.get(b);
    if (typeof x === 'string') return dir * x.localeCompare(y);
    if (Number.isNaN(x) || Number.isNaN(y)) return Number.isNaN(x) - Number.isNaN(y);
    return dir * (x - y) || a.name.localeCompare(b.name);
  });
  const full = order;
  // best = the highest-scoring segmentation of each section (a section without scores: all its tiles), recomputed
  // live (every animation frame while a threshold moves). The toolbar switch "best only" only decides which tiles are
  // SHOWN. Each Filter cells histogram (rule.best) and each Overview chart (chart.best) have their own Best option for what they COUNT;
  // a histogram with "remove others" sums the stored per-section 1000-bucket counts of the best tiles only, so a change
  // of best swaps that section's contribution without cell-level work. Thresholds -> scores -> best -> what counts;
  // the charts never feed back into the thresholds.
  const withBest = new Set([...S.best].map(s => s.object));
  S.bestTiles = new Set(S.sections.filter(s => S.best.has(s) || !withBest.has(s.object)));
  if (S.segMode && S.bestOnly) order = order.filter(s => S.bestTiles.has(s));
  S.groups = S.group.length ? buildGroups(full, order) : null;
  // the selection holds displayed tiles only (a tile hidden by "best only" can't be selected or decided)
  const inOrder = new Set(order);
  if ([...S.sel].some(s => !inOrder.has(s))) { S.sel = new Set([...S.sel].filter(s => inOrder.has(s))); if (S.selected && !inOrder.has(S.selected)) S.selected = [...S.sel].at(-1) || null; renderInfo(); }
  layout();
}
// Re-sorting (and "best only") follows the thresholds LIVE: a threshold move asks for a sort, and the next animation
// frame sorts before drawing (at most once per frame, no waiting for the mouse to be released).
let sortWanted = false;
// Best menu "Update" (S.bestUpdate):
// - delayed (default): a threshold drag (histogram handle) freezes the best segmentation of each object and the order
//   of the header dots; the dots then grow or shrink with score / 1st score. On release best is recomputed and the dots
//   animate to the new order at equal size (see drawSegDots).
// - instant: nothing is frozen; best, the shown tile and the dot order follow the thresholds live, dots stay equal.
const segDrag = { on: false, best: null, rank: null };
function beginSegDrag() {
  if (!S.segMode || segDrag.on || !S.rank || S.bestUpdate === 'instant') return;
  Object.assign(segDrag, { on: true, best: new Set(S.best), rank: new Map([...S.rank].map(([k, v]) => [k, [...v]])) });
}
function endSegDrag() {
  if (!segDrag.on) return;
  Object.assign(segDrag, { on: false, best: null, rank: null });
  requestSort();
}
function requestSort() { sortWanted = true; schedule(); }
function settleSort() {
  if (!S.segMode && (S.sort.key === 'name' || S.sort.key === 'cells')) return;
  requestSort();
}
function tileSize() { const { width } = stageSize(); return Math.max(24, (width - 2 * MARGIN - (S.cols - 1) * PITCH_GAP) / S.cols); }
const GROUP_H = 30;
let contentH = 0, shown = []; // shown = the tiles in display order (for Shift-click ranges)
function contentHeight() { return contentH + TOP; }
function clampScroll() { const { height } = stageSize(); cam.y = Math.max(-TOP, Math.min(cam.y, contentHeight() - height - TOP + 16)); }
function layout() {
  const T = tileSize();
  for (const s of S.sections) { s.wx = -1e6; s.wy = -1e6; s.wsize = 0; } // tiles not in the order are hidden
  // one grid for all tiles (every object x segmentation), filled left to right; with "Group by", one such grid per group
  // under a collapsible header
  const rowH = T + PITCH_GAP + LABEL_H;
  let y = 0; shown = [];
  let hiddenUnder = null; // key of a collapsed header: its whole subtree is hidden
  for (const g of S.groups || [{ key: null, tiles: order }]) {
    if (hiddenUnder && g.key.startsWith(hiddenUnder)) { g.wy = null; continue; }
    hiddenUnder = null;
    if (g.key !== null) { g.wy = y; y += GROUP_H; if (S.collapsed.has(g.key)) { hiddenUnder = g.key + '|'; continue; } }
    if (!g.tiles) continue;
    g.tiles.forEach((s, k) => { s.wx = (k % S.cols) * (T + PITCH_GAP); s.wy = y + Math.floor(k / S.cols) * rowH + LABEL_H; s.wsize = T; shown.push(s); });
    y += Math.ceil(g.tiles.length / S.cols) * rowH;
  }
  contentH = y;
  clampScroll();
  gpu.updateInstances();
  schedule();
}
// + / −: fewer or more tiles per row; the row at the top of the view stays at the top.
function setCols(n) {
  n = Math.max(1, Math.min(16, n));
  if (n === S.cols) return;
  const s = shown.find(x => x.wy + x.wsize > cam.y + TOP);
  S.cols = n; layout(); writeURL();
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
// no cells) and the colour layer (an obs column or a gene per pixel; 255 = no data). The fragment shader reads all three with texelFetch at the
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
    uniform vec3 u_show; uniform int u_layerKind; uniform vec3 u_pal[10]; out vec4 o;
    vec3 ramp(float t) {                        // viridis-like: low dark purple -> high yellow
      vec3 a = vec3(0.27, 0.00, 0.33), b = vec3(0.13, 0.57, 0.55), c = vec3(0.99, 0.91, 0.14);
      return t < 0.5 ? mix(a, b, t * 2.0) : mix(b, c, t * 2.0 - 1.0);
    }
    void main() {
      ivec2 px = v_slot * 128 + clamp(ivec2(floor(v_local)), ivec2(0), ivec2(127));
      vec3 col = vec3(0.03) + (u_show.x > 0.5 ? vec3(texelFetch(u_dapi, px, 0).r * 0.80) : vec3(0.0));
      if (u_show.z > 0.5) {
        float l = texelFetch(u_layer, px, 0).r * 255.0;
        if (l < 254.5) {
          vec3 lc = u_layerKind == 2 ? u_pal[int(l) % 10] : ramp(l / 254.0);   // 2: categories (palette index)
          col = mix(col, lc, 0.8);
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
    clearLayers() { const empty = new Uint8Array(atlasW * atlasH).fill(255); gl.bindTexture(gl.TEXTURE_2D, layerTex); gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, atlasW, atlasH, gl.RED, gl.UNSIGNED_BYTE, empty); },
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
      gl.uniform3f(U('u_show'), S.show.dapi ? 1 : 0, S.show.cells ? 1 : 0, S.colour ? 1 : 0);
      gl.uniform1i(U('u_layerKind'), S.colour?.type === 'cat' ? 2 : 0);
      gl.uniform3fv(U('u_pal[0]'), PALETTE_GL);
      gl.uniform1i(U('u_dapi'), 0); gl.uniform1i(U('u_state'), 1); gl.uniform1i(U('u_layer'), 2);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, dapiTex);
      gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, stateTex);
      gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, layerTex);
      gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, nInst);
      gl.activeTexture(gl.TEXTURE0);
    },
  };
})();

// ---- colour layer: any obs column or any gene, per 128² pixel, the same scale in every section ----------------------
// Loaded only when picked (visible sections first). Numeric values: the mean over the pixel's cells; the colour scale
// is the 1st-99th percentile of the pixel means over all loaded sections (log1p when the values span more than 50x),
// so every section uses the same scale. Categories: the most frequent category of the pixel's cells (one global list).
// Genes: the per-cell expression from the table's X (CSR or CSC) and var/_index; see worker.js.
const PALETTE = ['#5fd0c0', '#E69F00', '#56B4E9', '#CC79A7', '#F0E442', '#0072B2', '#D55E00', '#009E73', '#b0b0b0', '#ff7bff'];
const PALETTE_GL = new Float32Array(PALETTE.flatMap(h => [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16) / 255)));
const COLOUR_CATS = 64;
function pixelsOf(s) { // 128² pixel (row-major) of every cell, cached
  if (!s.pix) { const p = new Uint16Array(s.n); for (let i = 0; i < s.n; i++) p[i] = LUT128[s.key[i] >>> 6]; s.pix = p; }
  return s.pix;
}
function meanPixels(s, values) {
  const pix = pixelsOf(s), sumv = new Float64Array(TILE * TILE), cnt = new Uint32Array(TILE * TILE);
  for (let i = 0; i < values.length; i++) { const v = values[i]; if (Number.isFinite(v)) { sumv[pix[i]] += v; cnt[pix[i]]++; } }
  const mean = new Float32Array(TILE * TILE);
  for (let k = 0; k < mean.length; k++) mean[k] = cnt[k] ? sumv[k] / cnt[k] : NaN;
  return mean;
}
function catPixels(s, codes, categories, C) {
  if (!C.cats) { C.cats = []; C.catIndex = new Map(); }
  const map = categories.map(name => { if (!C.catIndex.has(name)) { if (C.cats.length >= COLOUR_CATS) return -1; C.catIndex.set(name, C.cats.length); C.cats.push(name); } return C.catIndex.get(name); });
  const pix = pixelsOf(s), cnt = new Uint32Array(TILE * TILE * COLOUR_CATS);
  for (let i = 0; i < codes.length; i++) { const c = codes[i] >= 0 ? map[codes[i]] : -1; if (c >= 0) cnt[pix[i] * COLOUR_CATS + c]++; }
  const out = new Uint8Array(TILE * TILE).fill(255);
  for (let k = 0; k < TILE * TILE; k++) { let best = -1, bn = 0; for (let c = 0; c < COLOUR_CATS; c++) { const n = cnt[k * COLOUR_CATS + c]; if (n > bn) { bn = n; best = c; } } if (best >= 0) out[k] = best; }
  return out;
}
function rescale(C, key) {
  const vals = [];
  for (const s of S.sections) { const px = s.layerCache.get(key); if (px?.mean) for (const v of px.mean) if (Number.isFinite(v)) vals.push(v); }
  if (!vals.length) return;
  vals.sort((a, b) => a - b);
  const q = p => vals[Math.min(vals.length - 1, Math.floor(p * vals.length))];
  C.lo = q(0.01); C.hi = q(0.99); if (C.hi <= C.lo) C.hi = C.lo + 1;
  C.log = C.lo >= 0 && C.hi / Math.max(C.lo, C.hi * 1e-3) > 50;
  for (const s of S.sections) { const px = s.layerCache.get(key); if (px) encodeColour(s, px, C); }
}
function encodeColour(s, px, C) {
  const out = new Uint8Array(TILE * TILE).fill(255);
  if (px.cat) out.set(px.cat);
  else if (px.mean && C.lo != null) {
    const f = C.log ? Math.log1p : x => x, lo = f(C.lo), span = f(C.hi) - lo;
    for (let k = 0; k < out.length; k++) { const v = px.mean[k]; if (Number.isFinite(v)) out[k] = Math.max(0, Math.min(254, Math.round(254 * (f(Math.max(v, C.log ? 0 : v)) - lo) / span))); }
  }
  gpu.uploadLayer(s, out);
}
let colourToken = 0;
// sel = {kind: 'obs' | 'gene', name} or null
async function setColour(sel) {
  const token = ++colourToken;
  S.colour = sel ? { kind: sel.kind, name: sel.name, type: null, lo: null, hi: null, log: false, cats: null, error: null } : null;
  gpu.clearLayers(); writeURL(); renderColourLegend(); schedule();
  if (!sel) return;
  const C = S.colour, key = `${sel.kind}:${sel.name}`;
  const todo = visibleFirst().filter(s => s.ready), nVisible = todo.filter(s => s.visible).length;
  let done = 0;
  await Promise.all(todo.map(s => limit(async () => {
    if (token !== colourToken) return;
    let px = s.layerCache.get(key);
    if (!px) {
      let r = null;
      try { r = await call(sel.kind === 'gene' ? 'gene' : 'column', { base: s.base, table: s.table, name: sel.name }); } catch (err) { C.error = String(err.message || err); }
      px = !r ? { none: true } : r.kind === 'cat' ? { cat: catPixels(s, r.codes, r.categories, C) } : { mean: meanPixels(s, r.values) };
      s.layerCache.set(key, px);
    } else if (px.cat && !C.cats) { C.cats = S.colourCats?.get(key) || null; }
    if (token !== colourToken) return;
    C.type = C.type || (px.cat ? 'cat' : px.mean ? 'num' : null);
    done++;
    if (C.type === 'num' && (C.lo == null || done === nVisible)) rescale(C, key); else encodeColour(s, px, C);
    renderColourLegend(); schedule();
  })));
  if (token !== colourToken) return;
  if (C.type === 'num') rescale(C, key);
  if (C.cats) (S.colourCats ||= new Map()).set(key, C.cats);
  perf.colour = { key, sections: done };
  renderColourLegend(); schedule();
}
// Layers popover: DAPI, excluded cells, and "colour cells by" an obs column or a gene (search lists)
S.genes = null;
async function loadGeneNames() {
  if (S.genes) return;
  S.genes = [];
  const names = new Set(), seen = new Set();
  await Promise.all(S.sections.filter(s => s.ready).map(s => limit(async () => {
    const k = `${s.base}|${s.table}`; if (seen.has(k)) return; seen.add(k);
    try { for (const g of (await call('genes', { base: s.base, table: s.table })).names) names.add(g); } catch { /* no X / var */ }
  })));
  S.genes = [...names].sort((a, b) => a.localeCompare(b));
  renderLayersPop();
}
function obsColumns() {
  const cols = new Set(); for (const s of S.sections) for (const c of s.columns || []) if (!/^viewer_|__bucket$/.test(c)) cols.add(c);
  return [...cols].sort();
}
function renderLayersPop() {
  const fill = (id, items) => { const dl = $(id); dl.textContent = ''; for (const v of items) dl.append(Object.assign(document.createElement('option'), { value: v })); };
  fill('obsList', obsColumns());
  fill('geneList', S.genes || []);
  $('obsPick').value = S.colour?.kind === 'obs' ? S.colour.name : '';
  $('genePick').value = S.colour?.kind === 'gene' ? S.colour.name : '';
  $('geneRow').style.display = S.genes && !S.genes.length ? 'none' : '';
  renderColourLegend();
}
function renderColourLegend() {
  const box = $('colourLegend'); if (!box) return; box.textContent = '';
  const C = S.colour; if (!C) return;
  if (C.error) { box.append(Object.assign(document.createElement('div'), { className: 'warn', textContent: C.error })); }
  if (C.type === 'num' && C.lo != null) {
    box.append(Object.assign(document.createElement('span'), { textContent: fmt(C.lo) }), Object.assign(document.createElement('i'), { className: 'grad' }),
               Object.assign(document.createElement('span'), { textContent: `${fmt(C.hi)}${C.log ? ' (log)' : ''}` }));
  } else if (C.type === 'cat' && C.cats) {
    C.cats.slice(0, 10).forEach((c, i) => { const sp = document.createElement('span'); sp.innerHTML = '<b>●</b> '; sp.firstChild.style.color = PALETTE[i % 10]; sp.append(c); box.append(sp); });
  }
}
$('obsPick').onchange = ev => { const v = ev.target.value; if (obsColumns().includes(v)) setColour({ kind: 'obs', name: v }); else if (!v) setColour(null); };
$('genePick').onchange = ev => { const v = ev.target.value; if (S.genes?.includes(v)) setColour({ kind: 'gene', name: v }); else if (!v) setColour(null); };
$('genePick').onfocus = () => loadGeneNames();
$('colourNone').onclick = () => setColour(null);

// ---- overlay: names, % excluded, scale bars, selection -----------------------------------------------------------
const overlay = $('overlay'), octx = overlay.getContext('2d');
function niceLength(um) { const p = 10 ** Math.floor(Math.log10(um)); for (const m of [5, 2, 1]) if (m * p <= um) return m * p; return p; }
function drawOverlay() {
  const dpr = window.devicePixelRatio || 1, { width, height } = stageSize();
  if (overlay.width !== Math.round(width * dpr)) { overlay.width = Math.round(width * dpr); overlay.height = Math.round(height * dpr); }
  octx.setTransform(dpr, 0, 0, dpr, 0, 0); octx.clearRect(0, 0, width, height);
  octx.font = '11px system-ui, sans-serif'; octx.textBaseline = 'bottom';
  dotHits = []; pillHits = [];
  for (const s of S.sections) {
    if (!s.visible) continue;
    const x = (s.wx - cam.x) * cam.z, y = (s.wy - cam.y) * cam.z, w = s.wsize * cam.z;
    const e = sectionExcluded(s);
    if (S.segMode) { drawSegLabel(s, x, y, w, e); if (s.error) { octx.fillStyle = '#e5484d'; octx.fillText(s.error, x + 4, y + 16); continue; } }
    octx.fillStyle = s.error ? '#e5484d' : '#bbb';
    let label = s.name;
    const room = w;
    while (label.length > 4 && octx.measureText(label).width > room) label = label.slice(0, -2);
    if (label !== s.name) label = `${label.slice(0, -1)}…`;
    if (!S.segMode) octx.fillText(label, x, y - 3);
    if (s.error) { octx.fillText(s.error, x + 4, y + 16); continue; }
    // scale bar: the tile spans the grid extent (image pixels) × µm per pixel
    if (s.summary && s.umPerPx) {
      const ext = s.summary.grid.extent, sideUm = (ext[2] - ext[0]) * s.umPerPx;
      const len = niceLength(sideUm * 0.25), px = len / sideUm * w;
      octx.fillStyle = '#eee'; octx.fillRect(x + w - px - 6, y + w - 8, px, 2);
      octx.textAlign = 'right'; octx.fillText(len >= 1000 ? `${len / 1000} mm` : `${len} µm`, x + w - 6, y + w - 10); octx.textAlign = 'left';
    }
    if (S.segMode) { octx.strokeStyle = '#555'; octx.lineWidth = 1; octx.strokeRect(x - 0.5, y - 0.5, w + 1, w + 1); } // same plain frame for every panel
    if (S.charts.length && chartFails(s).length) { octx.strokeStyle = '#e5484d'; octx.lineWidth = 2; octx.strokeRect(x - 1, y - 1, w + 2, w + 2); } // fails an Overview threshold
    if (S.sel.has(s)) { octx.strokeStyle = '#ff7bff'; octx.lineWidth = 2.5; octx.strokeRect(x - 2, y - 2, w + 4, w + 4); } // only selected tiles are marked
  }
  drawGroupHeaders(width, height);
  dotTime = performance.now();
}

// Segmentation mode: header on top of each tile: the samplesheet id left (shortened with … on narrow tiles), section score right, the segmentation in the middle.
// - all segmentations shown: the segmentation's name as a pill in its colour;
// - best only: one small dot per segmentation, overlapping, in its colour, best first (on top), all the same size;
//   resting the mouse on a dot (or a click) opens it to show that segmentation's name, in its place in the stack.
//   Update "delayed": while a threshold is dragged, the order stays as it was (the tile keeps showing that first
//   segmentation) and the other dots are sized by score / 1st score (capped to fit the header); on release they move to
//   the new order and back to the same size in a short animation. Update "instant": the order follows live.
// Name (RFC 6): table_<method> -> <method> (vendor, proseg, cellpose, ...); any other table -> unknown, unknown 2, ...
// per section (sections.json "label", else segmentationLabels below). The table name shows on hover.
// Same rule as segmentation_labels() in scripts/build_app.py.
function segmentationLabels(tables) {
  const out = new Map(tables.filter(t => t.length > 6 && t.startsWith('table_')).map(t => [t, t.slice(6)]));
  const used = new Set(out.values());
  let n = 0;
  for (const t of tables) {
    if (out.has(t)) continue;
    let l; do { n++; l = n === 1 ? 'unknown' : `unknown ${n}`; } while (used.has(l));
    out.set(t, l); used.add(l);
  }
  return out;
}
const segLabel = s => s.label || s.table;
// The segmentation a decision names: its label (decisions made with the earlier names are not converted)
const segName = segLabel;
const SEG_COLORS = ['#2bb5b8', '#f5a54a', '#8b7cf6', '#e5484d', '#46a758', '#d6409f'];
const segColors = new Map();
function segColor(s) {
  const k = segLabel(s);
  if (!segColors.has(k)) segColors.set(k, SEG_COLORS[segColors.size % SEG_COLORS.length]);
  return segColors.get(k);
}
const SEG_TEXT = '#000'; // segmentation names on their colour: always black
function pill(text, col, cx, cy, h, minX, maxX, fs) {
  octx.font = `600 ${fs}px system-ui, sans-serif`;
  let label = text;
  const room = maxX - minX - h;
  while (label.length > 1 && octx.measureText(label).width > room) label = label.slice(0, -1);
  if (label !== text) label = label.length > 1 ? `${label.slice(0, -1)}…` : '';
  const pw = octx.measureText(label).width + h, px = Math.max(minX, Math.min(cx - pw / 2, maxX - pw));
  octx.beginPath(); octx.roundRect(px, cy - h / 2, pw, h, h / 2); octx.fillStyle = col; octx.fill();
  octx.fillStyle = SEG_TEXT; octx.textAlign = 'center'; octx.textBaseline = 'middle';
  octx.fillText(label, px + pw / 2, cy + 0.5);
  octx.textAlign = 'left'; octx.textBaseline = 'bottom';
  return { x: px, y: cy - h / 2, w: pw, h };
}
const DOT_R = 5, DOT_MAX = 1.6, DOT_MIN = 0.3, DOT_TAU = 70; // radius; size cap / floor (× DOT_R); easing (ms)
const dotState = new Map();  // object -> Map(section -> {x, r}): the dots as last drawn (for the animation)
let dotHits = [], dotOpen = null, dotTime = 0; // click targets; the opened dot (a section); time of the last frame
let pillHits = []; // the name pills drawn (all segmentations shown): hover shows the table name
function dotTargets(obj) {
  const list = (segDrag.on ? segDrag.rank : S.rank)?.get(obj) || [];
  const ref = score(list[0] || {});
  const rs = list.map((s, i) => {
    if (!segDrag.on || i === 0) return DOT_R;
    const v = score(s), q = ref > 0 && Number.isFinite(v) ? v / ref : 1;
    return DOT_R * Math.max(DOT_MIN, Math.min(DOT_MAX, q));
  });
  const xs = [0]; for (let i = 1; i < rs.length; i++) xs.push(xs[i - 1] + 0.62 * (rs[i - 1] + rs[i]));
  const mid = (xs.at(-1) || 0) / 2;
  return list.map((s, i) => ({ s, x: xs[i] - mid, r: rs[i] }));
}
function drawSegDots(s, cx, cy, minX, maxX, edgeX) {
  const now = performance.now(), dt = Math.min(33, now - (dotTime || now));
  const targets = dotTargets(s.object);
  let cur = dotState.get(s.object);
  if (!cur) { cur = new Map(); dotState.set(s.object, cur); }
  const k = segDrag.on || S.bestUpdate === 'instant' ? 1 : 1 - Math.exp(-dt / DOT_TAU);
  let moving = false;
  for (const t of targets) {
    const c = cur.get(t.s) || { x: t.x, r: t.r };
    c.x += (t.x - c.x) * k; c.r += (t.r - c.r) * k;
    if (Math.abs(t.x - c.x) > 0.05 || Math.abs(t.r - c.r) > 0.05) moving = true; else { c.x = t.x; c.r = t.r; }
    cur.set(t.s, c);
  }
  if (moving) schedule();
  // keep the dots inside the middle of the header
  const lo = Math.min(...targets.map(t => cur.get(t.s).x - cur.get(t.s).r)), hi = Math.max(...targets.map(t => cur.get(t.s).x + cur.get(t.s).r));
  const shift = Math.max(minX - (cx + lo), Math.min(0, maxX - (cx + hi)));
  // worst first, best last = on top. An opened dot is drawn as its name pill in the same place in the stack: it
  // extends to the right from its dot; better dots stay on top of its left end, worse dots lie under it.
  for (let i = targets.length - 1; i >= 0; i--) {
    const d = targets[i].s, c = cur.get(d), x = cx + shift + c.x;
    if (d === dotOpen) {
      // the text starts right of the better dots that cover the pill's left end
      const cover = Math.max(x - c.r, ...targets.slice(0, i).map(t => cx + shift + cur.get(t.s).x + cur.get(t.s).r));
      const b = namePill(segLabel(d), segColor(d), x, cy, cover, maxX, edgeX);
      dotHits.push({ s: d, tile: s, ...b });
      continue;
    }
    octx.beginPath(); octx.arc(x, cy, c.r, 0, 2 * Math.PI);
    octx.fillStyle = segColor(d); octx.fill(); octx.lineWidth = 1; octx.strokeStyle = '#111'; octx.stroke();
    dotHits.push({ s: d, tile: s, x: x - Math.max(c.r, 5), y: cy - 7, w: 2 * Math.max(c.r, 5), h: 14 });
  }
}
// an opened dot: a pill whose left end is centred on the dot (x) and that extends to the right; the text starts after
// `cover` (the right edge of the dots on top of it) and is shortened to end before maxX (or, if too little room is
// left, before the tile's right edge)
function namePill(text, col, x, cy, cover, maxX, edgeX) {
  const h = 14, pad = 5;
  octx.font = '600 10px system-ui, sans-serif';
  const tx = Math.max(x + pad, cover + 3);
  const fit = end => { let l = text; while (l.length > 1 && octx.measureText(l).width > end - pad - tx) l = l.slice(0, -1); return l === text ? l : l.length > 1 ? `${l.slice(0, -1)}…` : ''; };
  let label = fit(maxX);
  if (label.length < Math.min(4, text.length)) label = fit(edgeX);
  const px = x - h / 2, pw = Math.max(h, tx + octx.measureText(label).width + pad - px);
  octx.beginPath(); octx.roundRect(px, cy - h / 2, pw, h, h / 2); octx.fillStyle = col; octx.fill();
  octx.lineWidth = 1; octx.strokeStyle = '#111'; octx.stroke();
  octx.fillStyle = SEG_TEXT; octx.textAlign = 'left'; octx.textBaseline = 'middle';
  octx.fillText(label, tx, cy + 0.5);
  octx.textBaseline = 'bottom';
  return { x: px, y: cy - h / 2, w: pw, h };
}
// text shortened with … to fit `room` px in the current font; '' if fewer than `min` characters would be left
function fitText(text, room, min = 1) {
  if (octx.measureText(text).width <= room) return text;
  let l = text;
  while (l.length > min && octx.measureText(`${l}…`).width > room) l = l.slice(0, -1);
  return octx.measureText(`${l}…`).width <= room ? `${l}…` : '';
}
function drawSegLabel(s, x, y, w, e) {
  const right = scoreText(s, e.exact);
  octx.textBaseline = 'bottom';
  octx.font = `bold ${w >= 120 ? 13 : w >= 75 ? 10 : 9}px system-ui, sans-serif`;
  // left: the samplesheet id (s.object), shortened with … so that the score and the segmentation label (the dots, or
  // the pill down to a dot) keep their room; hidden when not even 3 characters fit (very small tiles)
  const rightW = right ? octx.measureText(right).width + 8 : 0;
  // the middle: the dots' width; the name pill at its full width, but at most half of what the score leaves (>= a dot)
  const n = S.rank?.get(s.object)?.length || 1, font = octx.font;
  octx.font = `600 ${w >= 120 ? 11 : 10}px system-ui, sans-serif`;
  const pillW = octx.measureText(segLabel(s)).width + Math.min(15, LABEL_H - 3); octx.font = font;
  const mid = S.bestOnly ? 2 * DOT_R * (1 + 0.62 * (n - 1)) + 4 : Math.min(pillW, Math.max(16, (w - rightW) / 2 - 8));
  const id = fitText(s.object, Math.min(w * 0.5, w - rightW - mid - 8), 3);
  octx.textAlign = 'right'; octx.fillStyle = '#ccc'; octx.fillText(right, x + w, y - 3);
  octx.textAlign = 'left'; octx.fillStyle = '#ddd'; octx.fillText(id, x, y - 3);
  const minX = x + (id ? octx.measureText(id).width + 8 : 0), maxX = x + w - rightW;
  const cy = y - LABEL_H / 2 - 1;
  if (maxX - minX >= 12) {
    if (S.bestOnly) drawSegDots(s, x + w / 2, cy, minX, maxX, x + w);
    else pillHits.push({ s, ...pill(segLabel(s), segColor(s), x + w / 2, cy, Math.min(15, LABEL_H - 3), minX, maxX, w >= 120 ? 11 : 10) });
  }
  octx.font = '11px system-ui, sans-serif';
}
// A header dot opens (shows its name) when the mouse rests on it for DOT_HOVER_MS, so passing over it (moving the mouse,
// scrolling) opens nothing; leaving it closes it. A click (touchscreens) opens it too; a click on a dot opened by a
// click, or anywhere else, closes it. A click on a dot doesn't select the tile.
const DOT_HOVER_MS = 300;
let dotPinned = false, dotCand = null, dotTimer = 0; // opened by a click; the dot under the mouse; its hover timer
function dotAt(ev) {
  const r = $('gl').getBoundingClientRect(), px = ev.clientX - r.left, py = ev.clientY - r.top;
  return dotHits.findLast(d => px >= d.x && px <= d.x + d.w && py >= d.y && py <= d.y + d.h) || null; // topmost
}
function setDotOpen(s, pinned = false) { if (s !== dotOpen) schedule(); dotOpen = s; dotPinned = !!s && pinned; }
function hoverDot(ev) {
  if (ev && ev.pointerType === 'touch') return;
  const s = ev ? dotAt(ev)?.s || null : null;
  if (s !== dotCand) {
    clearTimeout(dotTimer); dotCand = s;
    if (s && s !== dotOpen) dotTimer = setTimeout(() => { if (dotCand === s) setDotOpen(s); }, DOT_HOVER_MS);
  }
  if (dotOpen && s !== dotOpen) setDotOpen(null);
}
// returns true if the click was on a dot
function clickDot(ev) {
  const hit = dotAt(ev);
  clearTimeout(dotTimer);
  if (!hit) setDotOpen(null);
  else if (hit.s === dotOpen && dotPinned) setDotOpen(null);
  else setDotOpen(hit.s, true);
  return !!hit;
}
const overDot = ev => !!dotAt(ev);
// the segmentation under the mouse (its name pill, or its dot): its table name shows as a tooltip
function nameAt(ev) {
  const r = $('gl').getBoundingClientRect(), px = ev.clientX - r.left, py = ev.clientY - r.top;
  return dotAt(ev)?.s || pillHits.find(d => px >= d.x && px <= d.x + d.w && py >= d.y && py <= d.y + d.h)?.s || null;
}

// ---- plots in the sidebar: "Filter cells" (histogram) and "Overview" (bubble chart) ------------------------------
// The sidebar starts closed and empty; its "+" adds a plot. Every plot has ONE settings button (gear) that opens a
// popover with all its settings (as in the v0.1.0 viewer); the plot itself shows only the graph.
const CAT_MAX = 64;                       // categories / flag values a "Filter cells" histogram can tick
const PLOT_H = { hist: 110, chart: 220 };
S.plots = [];                             // [{type: 'hist', h} | {type: 'chart', c}] in the order they were added
let nextChartId = 0;
function addPlot(type, opts = {}) {
  if (type === 'hist') {
    const metric = opts.metric || (S.metricNames.includes(DEFAULT_METRIC) ? DEFAULT_METRIC : S.metricNames[0]);
    if (!metric) return null;
    const h = addHist(metric, opts);
    return h;
  }
  const first = S.hists[0]?.metric || (S.metricNames.includes(DEFAULT_METRIC) ? DEFAULT_METRIC : S.metricNames[0]);
  const c = { id: nextChartId++, x: opts.x || 'pct_excluded', y: opts.y || (first ? `median:${first}` : 'cells'),
              color: opts.color || (S.group.length ? 'group' : 'none'), best: opts.best || 'colour',
              thr: { x: { on: false, value: null, bad: null }, y: { on: false, value: null, bad: null } }, bubbles: [] };
  S.charts.push(c); S.plots.push({ type: 'chart', c });
  chartKeysChanged(c);
  renderPlots();
  return c;
}
function removePlot(p) {
  S.plots = S.plots.filter(x => x !== p);
  if (p.type === 'hist') removeHist(p.h);
  else { S.charts = S.charts.filter(c => c !== p.c); for (const k of [p.c.x, p.c.y, p.c.color]) if (aggMetric(k)) dropMetric(aggMetric(k)); }
  closeSettings(); renderPlots(); requestSort();
}

// ---- Filter cells (histogram) ----
// A numeric metric: a rule on the 1,000 stored buckets, exclude below (keep >= min), above (keep < max) or both. A flag or
// categorical obs column: tick boxes; each ticked value excludes its cells (the column is loaded per cell when picked).
function addHist(metric, opts = {}) {
  const used = new Set(S.hists.map(h => h.color));
  const h = { id: nextHistId++, metric, kind: 'num', lo: 0, hi: N_BUCKETS, dir: opts.dir || 'below', level: 100, sections: 'all',
              best: 'none', excluded: new Set(), color: opts.color || HIST_COLORS.find(c => !used.has(c)) || HIST_COLORS[0] };
  S.hists.push(h); S.plots.push({ type: 'hist', h });
  setHistMetric(h, metric, true);
  return h;
}
function setHistMetric(h, metric, fresh = false) {
  if (!fresh) {
    if (S.hists.some(x => x !== h && x.metric === metric)) return;
    clearRule(h);
    const old = h.metric; h.metric = metric; dropMetric(old);
  }
  h.excluded = new Set(); h.lo = 0; h.hi = N_BUCKETS; h.error = null;
  h.kind = S.metricNames.includes(metric) ? 'num' : 'cat';
  if (h.kind === 'num') ensureCounts(metric).then(() => loadMetric(metric)).then(() => { renderSettingsIfOpen(); schedule(); });
  else loadCategory(metric).then(() => { renderSettingsIfOpen(); schedule(); });
  renderPlots(); renderSortOptions(); requestSort();
}
function clearRule(h) {
  if (h.kind === 'num') setRule(h, 0, N_BUCKETS);
  else for (const c of [...h.excluded]) setCategory(h, c, false);
}
function removeHist(h) {
  clearRule(h);
  S.hists = S.hists.filter(x => x !== h);
  dropMetric(h.metric); renderSortOptions(); schedule();
}
// exclude below | above | both: the other side's threshold goes back to the end of the range
function setDir(h, dir) {
  h.dir = dir;
  if (dir === 'below') setRule(h, h.lo, N_BUCKETS);
  if (dir === 'above') setRule(h, 0, h.hi);
}
// value -> bucket: the bucket whose lower edge is the largest edge <= v. A value within 1e-5 (relative) below an edge
// counts as that edge, so a threshold read back from the view state (rounded to 6 digits) maps to the same bucket
// again: value -> bucket -> value is stable however often rules are re-applied (agent, URL, rule files).
const bucketOf = (metric, v) => {
  const e = S.edges.get(metric); if (!e || !Number.isFinite(v)) return null;
  const w = v + Math.abs(v) * 1e-5 + 1e-12;
  let b = 0; while (b < N_BUCKETS && e[b + 1] <= w) b++;
  return Math.min(N_BUCKETS, Math.max(0, w >= e[N_BUCKETS] ? N_BUCKETS : b));
};
// Categories (and 0/1 flags) of an obs column: one global list over all sections, loaded per cell when picked.
S.cats = new Map(); // column -> {names: [], index: Map(name -> idx), error}
function loadCategory(metric) { return once(loadingCategory, metric, () => loadCategoryNow(metric)); }
async function loadCategoryNow(metric) {
  if (!S.cats.has(metric)) S.cats.set(metric, { names: [], index: new Map(), error: null });
  const cat = S.cats.get(metric);
  await Promise.all(visibleFirst().map(s => limit(async () => {
    if (!s.ready || s.metrics.has(metric) || cat.error) return;
    let r;
    try { r = await call('column', { base: s.base, table: s.table, name: metric }); } catch (err) { cat.error = String(err.message || err); return; }
    if (!r) return;
    let local, codes;
    if (r.kind === 'cat') { local = r.categories.map(String); codes = r.codes; }
    else { // numeric: usable as categories if it has few distinct values (flags 0/1, small codes)
      const vals = new Set(); for (const v of r.values) { if (Number.isFinite(v)) { vals.add(v); if (vals.size > CAT_MAX) break; } }
      if (vals.size > CAT_MAX) { cat.error = `${metric} has more than ${CAT_MAX} values; only precomputed metrics can be thresholded`; return; }
      local = [...vals].sort((a, b) => a - b).map(String);
      const pos = new Map([...vals].sort((a, b) => a - b).map((v, k) => [v, k]));
      codes = Int32Array.from(r.values, v => (Number.isFinite(v) ? pos.get(v) : -1));
    }
    const map = local.map(name => { if (!cat.index.has(name)) { if (cat.names.length >= CAT_MAX) return -1; cat.index.set(name, cat.names.length); cat.names.push(name); } return cat.index.get(name); });
    const n = codes.length, bucket = new Uint16Array(n), counts = new Uint32Array(CAT_MAX);
    for (let i = 0; i < n; i++) { const c = codes[i] >= 0 ? map[codes[i]] : -1; bucket[i] = c >= 0 ? c : MISSING; if (c >= 0) counts[c]++; }
    const starts = new Uint32Array(CAT_MAX + 2);
    for (let i = 0; i < n; i++) starts[(bucket[i] === MISSING ? CAT_MAX : bucket[i]) + 1]++;
    for (let b = 0; b <= CAT_MAX; b++) starts[b + 1] += starts[b];
    const next = starts.slice(0, CAT_MAX + 1), ord = new Uint32Array(n);
    for (let i = 0; i < n; i++) ord[next[bucket[i] === MISSING ? CAT_MAX : bucket[i]]++] = i;
    const kept = new Uint32Array(CAT_MAX);
    for (let i = 0; i < n; i++) if (bucket[i] !== MISSING && s.fail[i] === 0) kept[bucket[i]]++;
    const md = { bucket, starts, order: ord, kept, cat: true };
    s.metrics.set(metric, md); s.keptList.push(md); s.counts.set(metric, counts);
    for (const h of S.hists) if (h.metric === metric && inRule(h, s)) for (const c of h.excluded) flip(s, md, c, c + 1, 1);
    if (settingsFor?.h?.metric === metric && document.querySelectorAll('#plotPop .ticks label').length !== cat.names.length) renderSettingsIfOpen();
    if (S.segMode) requestSort(); else schedule();
  })));
}
function setCategory(h, c, on) {
  if (on === h.excluded.has(c)) return;
  if (on) h.excluded.add(c); else h.excluded.delete(c);
  const t0 = performance.now(); let cells = 0;
  for (const s of S.sections) { const md = s.metrics.get(h.metric); if (md && inRule(h, s)) cells += flip(s, md, c, c + 1, on ? 1 : -1); }
  perf.threshold.push({ update: performance.now() - t0, cells, frame: null });
  settleSort(); schedule();
}
const HPAD = { l: 6, r: 6, t: 6, b: 16 };
function histInteraction(h, cv) {
  let handle = null;
  const frac = ev => { const r = cv.getBoundingClientRect(); return (ev.clientX - r.left - HPAD.l) / (r.width - HPAD.l - HPAD.r); };
  const move = ev => {
    const b = Math.max(0, Math.min(N_BUCKETS, Math.round(frac(ev) * N_BUCKETS)));
    if (handle === 'lo') setRule(h, Math.min(b, h.hi), h.hi); else setRule(h, h.lo, Math.max(b, h.lo));
  };
  cv.addEventListener('pointerdown', ev => {
    if (h.kind === 'cat') { // a click on a category's bar ticks or unticks it
      const names = S.cats.get(h.metric)?.names || [], k = Math.floor(frac(ev) * names.length);
      if (k >= 0 && k < names.length) { setCategory(h, k, !h.excluded.has(k)); renderSettingsIfOpen(); }
      return;
    }
    const b = frac(ev) * N_BUCKETS;
    handle = h.dir === 'below' ? 'lo' : h.dir === 'above' ? 'hi' : Math.abs(b - h.lo) <= Math.abs(b - h.hi) ? 'lo' : 'hi';
    beginSegDrag(); cv.setPointerCapture(ev.pointerId); move(ev);
  });
  cv.addEventListener('pointermove', ev => { if (handle) move(ev); });
  cv.addEventListener('pointerup', () => { handle = null; endSegDrag(); renderSettingsIfOpen(); });
  cv.addEventListener('lostpointercapture', () => { if (handle) { handle = null; renderSettingsIfOpen(); } endSegDrag(); });
  cv.addEventListener('keydown', ev => {
    const step = ev.shiftKey ? 10 : 1;
    if (h.dir === 'above') { if (ev.key === 'ArrowRight') setRule(h, h.lo, Math.min(h.hi + step, N_BUCKETS)); if (ev.key === 'ArrowLeft') setRule(h, h.lo, Math.max(h.hi - step, h.lo)); return; }
    if (ev.key === 'ArrowRight') setRule(h, Math.min(h.lo + step, h.hi), h.hi);
    if (ev.key === 'ArrowLeft') setRule(h, Math.max(h.lo - step, 0), h.hi);
  });
  cv.tabIndex = 0;
}
function drawHist(h) {
  const cv = h.canvas; if (!cv) return;
  const dpr = window.devicePixelRatio || 1, W = cv.clientWidth, H = PLOT_H.hist;
  if (cv.width !== Math.round(W * dpr)) cv.width = Math.round(W * dpr);
  cv.height = Math.round(H * dpr);
  const g = cv.getContext('2d'); g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, W, H);
  const onlyBest = S.segMode && h.best === 'remove';
  const nb = h.kind === 'cat' ? (S.cats.get(h.metric)?.names.length || 0) : N_BUCKETS;
  const all = new Float64Array(Math.max(nb, 1)), kept = new Float64Array(Math.max(nb, 1));
  for (const s of S.sections) {
    if (onlyBest && !S.bestTiles?.has(s)) continue; // Best: remove others
    const c = s.counts.get(h.metric); if (!c) continue;
    const k = keptCounts(s, h.metric) || c;
    for (let b = 0; b < nb; b++) { all[b] += c[b]; kept[b] += k[b]; }
  }
  const pw = W - HPAD.l - HPAD.r, ph = H - HPAD.t - HPAD.b;
  g.fillStyle = '#999'; g.font = '10px system-ui, sans-serif'; g.textBaseline = 'bottom';
  if (h.kind === 'cat') {
    const names = S.cats.get(h.metric)?.names || [], err = S.cats.get(h.metric)?.error;
    if (err || !names.length) { g.textAlign = 'center'; g.fillText(err || `${h.metric}: loading…`, W / 2, H / 2); return; }
    const maxA = Math.max(1, ...all), bw = pw / names.length;
    const y = v => HPAD.t + ph - Math.sqrt(v / maxA) * ph;
    names.forEach((name, i) => {
      const x = HPAD.l + i * bw, w = Math.max(bw - 4, 1);
      g.fillStyle = '#555'; g.fillRect(x + 2, y(all[i]), w, HPAD.t + ph - y(all[i]));
      g.fillStyle = h.excluded.has(i) ? 'rgba(229,72,77,0.55)' : h.color; g.fillRect(x + 2, y(kept[i]), w, HPAD.t + ph - y(kept[i]));
      g.fillStyle = h.excluded.has(i) ? '#e5484d' : '#999'; g.textAlign = 'center';
      g.fillText(name.length > 10 ? `${name.slice(0, 9)}…` : name, x + bw / 2, H);
    });
    return;
  }
  const per = N_BUCKETS / h.level, A = new Float64Array(h.level), K = new Float64Array(h.level);
  for (let b = 0; b < N_BUCKETS; b++) { A[Math.floor(b / per)] += all[b]; K[Math.floor(b / per)] += kept[b]; }
  const maxA = Math.max(1, ...A), bw = pw / h.level;
  const y = v => HPAD.t + ph - Math.sqrt(v / maxA) * ph;
  for (let i = 0; i < h.level; i++) {
    const x = HPAD.l + i * bw;
    g.fillStyle = '#555'; g.fillRect(x, y(A[i]), Math.max(bw - (bw > 3 ? 1 : 0), 0.6), HPAD.t + ph - y(A[i]));
    g.fillStyle = h.color; g.fillRect(x, y(K[i]), Math.max(bw - (bw > 3 ? 1 : 0), 0.6), HPAD.t + ph - y(K[i]));
  }
  const xl = HPAD.l + h.lo / N_BUCKETS * pw, xh = HPAD.l + h.hi / N_BUCKETS * pw;
  g.fillStyle = 'rgba(229,72,77,0.16)'; g.fillRect(HPAD.l, HPAD.t, xl - HPAD.l, ph); g.fillRect(xh, HPAD.t, HPAD.l + pw - xh, ph);
  g.strokeStyle = '#eee'; g.setLineDash([4, 3]); g.lineWidth = 1.2;
  for (const [x, on] of [[xl, h.dir !== 'above'], [xh, h.dir !== 'below']]) if (on) { g.beginPath(); g.moveTo(x, HPAD.t); g.lineTo(x, HPAD.t + ph); g.stroke(); }
  g.setLineDash([]);
  g.fillStyle = '#999';
  g.textAlign = 'left'; g.fillText(fmt(edgeValue(h.metric, 0)), HPAD.l, H);
  g.textAlign = 'right'; g.fillText(fmt(edgeValue(h.metric, N_BUCKETS)), W - HPAD.r, H);
  g.textAlign = 'center'; g.fillText(h.metric, W / 2, H);
}

// ---- Overview (bubble chart): one bubble per tile; x, y and colour from a per-section key -------------------------
// Keys: pct_excluded, pct_kept, cells, kept, score (several segmentations), <stat>:<metric> (median | mean | min | max of a
// metric over the kept cells, from the per-section bucket counts), meta:<column> (numeric samplesheet column).
// Colour also: none, group (the first Group level), meta:<column> (categories). Axis thresholds: sections on the bad
// side are flagged (a red frame in the grid; right-click a chart to select or annotate them). Best: colour (best highlighted, others muted) | remove (only best) | none.
const STATS = ['median', 'mean', 'min', 'max'];
const aggMetric = k => (k && k.includes(':') && STATS.includes(k.split(':')[0]) ? k.slice(k.indexOf(':') + 1) : null);
function keyLabel(k) {
  return { pct_excluded: '% excluded', pct_kept: '% kept', cells: 'cells', kept: 'kept cells', score: 'segmentation score', none: 'none', group: 'group (Group by)' }[k]
    || (k?.startsWith('meta:') ? k.slice(5) : aggMetric(k) ? `${k.split(':')[0]} ${aggMetric(k)} (kept cells)` : k);
}
function chartKeys(colour = false) {
  const keys = ['pct_excluded', 'pct_kept', 'cells', 'kept', ...(S.segMode ? ['score'] : [])];
  for (const m of [...S.metricNames].sort()) for (const st of STATS) keys.push(`${st}:${m}`);
  const meta = S.dataset.columns.filter(c => S.sections.some(s => isNum(s.meta[c])) && S.sections.every(s => !s.meta[c] || isNum(s.meta[c])));
  keys.push(...meta.map(c => `meta:${c}`));
  if (colour) return ['none', 'group', ...S.dataset.columns.filter(c => !meta.includes(c)).map(c => `meta:${c}`), ...keys];
  return keys;
}
function chartKeysChanged(c) {
  for (const k of [c.x, c.y, c.color]) { const m = aggMetric(k); if (m) ensureCounts(m).then(() => loadMetric(m)).then(() => schedule()); }
}
function keyValue(s, k) {
  if (!s.ready) return NaN;
  const e = sectionExcluded(s);
  if (k === 'pct_excluded') return e.n == null ? NaN : 100 * e.n / s.n;
  if (k === 'pct_kept') return e.n == null ? NaN : 100 * (1 - e.n / s.n);
  if (k === 'cells') return s.n;
  if (k === 'kept') return e.n == null ? NaN : s.n - e.n;
  if (k === 'score') return score(s);
  if (k?.startsWith('meta:')) { const v = s.meta[k.slice(5)]; return isNum(v) ? Number(v) : NaN; }
  const m = aggMetric(k); if (!m) return NaN;
  const kc = keptCounts(s, m); if (!kc) return NaN;
  const st = k.split(':')[0], total = sum(kc); if (!total) return NaN;
  if (st === 'median') return bucketValue(m, medianBucket(kc));
  if (st === 'mean') { let a = 0; for (let b = 0; b < N_BUCKETS; b++) if (kc[b]) a += kc[b] * bucketValue(m, b); return a / total; }
  if (st === 'min') { for (let b = 0; b < N_BUCKETS; b++) if (kc[b]) return edgeValue(m, b); }
  if (st === 'max') { for (let b = N_BUCKETS - 1; b >= 0; b--) if (kc[b]) return edgeValue(m, b + 1); }
  return NaN;
}
const isPct = k => k === 'pct_excluded' || k === 'pct_kept';
// the bad side of an axis threshold: set by the user, or by default high for % excluded, low otherwise
const badSide = (k, t) => t.bad || (k === 'pct_excluded' ? 'high' : 'low');
function chartFails(s, charts = S.charts) { // the chart thresholds a section fails: [text]
  const out = [];
  for (const c of charts) for (const ax of ['x', 'y']) {
    const t = c.thr[ax], k = c[ax]; if (!t.on || !Number.isFinite(t.value)) continue;
    const v = keyValue(s, k); if (!Number.isFinite(v)) continue;
    const bad = badSide(k, t);
    if ((bad === 'high' && v > t.value) || (bad === 'low' && v < t.value)) out.push(`${keyLabel(k)} ${bad === 'high' ? '>' : '<'} ${fmt(t.value)}`);
  }
  return out;
}
// Flagged: a tile on the bad side of an Overview threshold (x or y; failing either one is enough), shown with a red
// frame in the grid. Only shown tiles count (with best segmentation only: the best ones), as for the selection.
const chartHasThreshold = c => ['x', 'y'].some(ax => c.thr[ax].on && Number.isFinite(c.thr[ax].value));
const flaggedTiles = (charts = S.charts) => order.filter(s => chartFails(s, charts).length);
const viridis = t => { const c = [[68, 1, 84], [59, 82, 139], [33, 145, 140], [94, 201, 98], [253, 231, 37]], x = Math.max(0, Math.min(1, t)) * 4, i = Math.min(3, Math.floor(x)), f = x - i; return `rgb(${c[i].map((v, j) => Math.round(v + (c[i + 1][j] - v) * f)).join(',')})`; };
const CPAD = { l: 46, r: 12, t: 8, b: 30 };
function axisOf(c, ax, tiles) {
  const k = c[ax], vals = tiles.map(s => keyValue(s, k)).filter(Number.isFinite);
  if (isPct(k)) return { lo: 0, hi: 100, log: false };
  let lo = Math.min(...vals), hi = Math.max(...vals);
  if (!vals.length) { lo = 0; hi = 1; }
  const t = c.thr[ax]; if (t.on && Number.isFinite(t.value)) { lo = Math.min(lo, t.value); hi = Math.max(hi, t.value); }
  const log = (k === 'cells' || k === 'kept') && lo > 0 && hi / lo > 30;
  if (hi === lo) { hi += 1; lo -= log ? 0 : 1; }
  if (!log) { const p = (hi - lo) * 0.06; lo -= p; hi += p; }
  return { lo, hi, log };
}
function drawChart(c) {
  const cv = c.canvas; if (!cv) return;
  const dpr = window.devicePixelRatio || 1, W = cv.clientWidth, H = PLOT_H.chart;
  if (cv.width !== Math.round(W * dpr)) cv.width = Math.round(W * dpr);
  cv.height = Math.round(H * dpr);
  const g = cv.getContext('2d'); g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, W, H);
  const pw = W - CPAD.l - CPAD.r, ph = H - CPAD.t - CPAD.b;
  const mode = S.segMode ? c.best : 'none', inOrder = new Set(order);
  const isBest = s => !S.bestTiles || S.bestTiles.has(s);
  const tiles = S.sections.filter(s => s.ready && !(mode === 'remove' && !isBest(s)));
  const X = axisOf(c, 'x', tiles), Y = axisOf(c, 'y', tiles);
  const f = (A, v) => (A.log ? (Math.log10(v) - Math.log10(A.lo)) / (Math.log10(A.hi) - Math.log10(A.lo)) : (v - A.lo) / (A.hi - A.lo));
  c.px = v => CPAD.l + f(X, v) * pw; c.py = v => CPAD.t + ph - f(Y, v) * ph;
  c.vx = x => { const t = (x - CPAD.l) / pw; return X.log ? 10 ** (Math.log10(X.lo) + t * (Math.log10(X.hi) - Math.log10(X.lo))) : X.lo + t * (X.hi - X.lo); };
  c.vy = y => { const t = (CPAD.t + ph - y) / ph; return Y.log ? 10 ** (Math.log10(Y.lo) + t * (Math.log10(Y.hi) - Math.log10(Y.lo))) : Y.lo + t * (Y.hi - Y.lo); };
  g.strokeStyle = '#333'; g.strokeRect(CPAD.l, CPAD.t, pw, ph);
  g.fillStyle = '#888'; g.font = '10px system-ui, sans-serif';
  g.textAlign = 'center'; g.textBaseline = 'top';
  for (const t of [0, 0.5, 1]) g.fillText(fmt(c.vx(CPAD.l + t * pw)), CPAD.l + t * pw, CPAD.t + ph + 2);
  g.fillText(keyLabel(c.x), CPAD.l + pw / 2, CPAD.t + ph + 15);
  g.textAlign = 'right'; g.textBaseline = 'middle';
  for (const t of [0, 0.5, 1]) g.fillText(fmt(c.vy(CPAD.t + ph - t * ph)), CPAD.l - 3, CPAD.t + ph - t * ph);
  g.save(); g.translate(9, CPAD.t + ph / 2); g.rotate(-Math.PI / 2); g.textAlign = 'center'; g.fillText(keyLabel(c.y), 0, 0); g.restore();
  // colour
  const ck = c.color, catVals = ck === 'group' || (ck?.startsWith('meta:') && !chartKeys().includes(ck));
  let colourOf = () => null, legend = [];
  if (ck === 'group') colourOf = s => bubbleGroupColor(s);
  else if (catVals) {
    const col = ck.slice(5), vals = [...new Set(S.sections.map(s => s.meta[col] || MISSING_V))].sort((a, b) => compareValues(col, a, b));
    colourOf = s => GROUP_COLORS[vals.indexOf(s.meta[col] || MISSING_V) % GROUP_COLORS.length]; legend = vals.map((v, i) => [GROUP_COLORS[i % GROUP_COLORS.length], v]);
  } else if (ck && ck !== 'none') {
    const vs = tiles.map(s => keyValue(s, ck)).filter(Number.isFinite), lo = Math.min(...vs), hi = Math.max(...vs);
    colourOf = s => { const v = keyValue(s, ck); return Number.isFinite(v) ? viridis(hi > lo ? (v - lo) / (hi - lo) : 0.5) : '#555'; };
    legend = [['gradient', `${fmt(lo)} – ${fmt(hi)}`]];
  }
  c.legend = legend;
  const maxN = Math.max(1, ...S.sections.map(s => s.n || 0)), rMax = Math.max(5, Math.min(14, 80 / Math.sqrt(S.sections.length || 1)));
  c.bubbles = [];
  for (const s of tiles) {
    const xv = keyValue(s, c.x), yv = keyValue(s, c.y);
    if (!Number.isFinite(xv) || !Number.isFinite(yv) || (X.log && xv <= 0) || (Y.log && yv <= 0)) continue;
    c.bubbles.push({ s, xv, yv, x: c.px(xv), y: c.py(yv), r: Math.max(2, Math.sqrt(s.n / maxN) * rMax), exact: sectionExcluded(s).exact,
                     muted: mode === 'colour' && !isBest(s), pickable: inOrder.has(s) });
  }
  for (const b of c.bubbles.sort((a, d) => (d.muted - a.muted) || (d.r - a.r))) {
    g.beginPath(); g.arc(b.x, b.y, b.r, 0, 2 * Math.PI);
    const bc = b.muted ? '#5a5a5a' : colourOf(b.s) || (mode === 'colour' ? '#3ff0d8' : '#5fd0c0');
    if (b.exact) { g.globalAlpha = b.muted ? 0.45 : 0.8; g.fillStyle = bc; g.fill(); g.globalAlpha = 1; } else { g.strokeStyle = bc; g.lineWidth = 1; g.stroke(); }
  }
  for (const b of c.bubbles) if (S.sel.has(b.s)) { g.strokeStyle = '#ff7bff'; g.lineWidth = 2; g.beginPath(); g.arc(b.x, b.y, b.r + 3, 0, 2 * Math.PI); g.stroke(); }
  // axis thresholds: dashed red lines, the bad side shaded
  for (const ax of ['x', 'y']) {
    const t = c.thr[ax]; if (!t.on || !Number.isFinite(t.value)) continue;
    const bad = badSide(c[ax], t);
    g.fillStyle = 'rgba(229,72,77,0.10)'; g.strokeStyle = '#e5484d'; g.setLineDash([5, 3]); g.lineWidth = 1.3; g.beginPath();
    if (ax === 'x') { const x = c.px(t.value); if (bad === 'high') g.fillRect(x, CPAD.t, CPAD.l + pw - x, ph); else g.fillRect(CPAD.l, CPAD.t, x - CPAD.l, ph); g.moveTo(x, CPAD.t); g.lineTo(x, CPAD.t + ph); }
    else { const y = c.py(t.value); if (bad === 'high') g.fillRect(CPAD.l, CPAD.t, pw, y - CPAD.t); else g.fillRect(CPAD.l, y, pw, CPAD.t + ph - y); g.moveTo(CPAD.l, y); g.lineTo(CPAD.l + pw, y); }
    g.stroke(); g.setLineDash([]);
  }
  renderChartLegend(c);
}
function renderChartLegend(c) {
  const key = JSON.stringify(c.legend) + c.best;
  if (!c.legendBox || key === c.legendKey) return; c.legendKey = key; c.legendBox.textContent = '';
  const item = (color, text) => { const sp = document.createElement('span'); if (color === 'gradient') { sp.innerHTML = '<i class="grad"></i> '; } else { sp.innerHTML = '<b>●</b> '; sp.firstChild.style.color = color; } sp.append(text); c.legendBox.append(sp); };
  for (const [col, text] of c.legend) item(col, text);
}
function chartInteraction(c, cv) {
  let drag = null;
  const at = ev => { const r = cv.getBoundingClientRect(); return { x: ev.clientX - r.left, y: ev.clientY - r.top }; };
  const near = ({ x, y }) => {
    for (const ax of ['x', 'y']) { const t = c.thr[ax]; if (!t.on || !Number.isFinite(t.value) || !c.px) continue; if (ax === 'x' ? Math.abs(x - c.px(t.value)) <= 5 : Math.abs(y - c.py(t.value)) <= 5) return ax; }
    const W = cv.clientWidth, H = PLOT_H.chart; // pressing in the axis margins places a threshold there
    if (y > H - CPAD.b && x > CPAD.l) return 'x';
    if (x < CPAD.l && y < H - CPAD.b) return 'y';
    return null;
  };
  const bubbleAt = p => { let best = null, bd = Infinity; for (const b of c.bubbles) { if (!b.pickable) continue; const d = Math.hypot(b.x - p.x, b.y - p.y) - Math.max(b.r, 4); if (d < bd) { bd = d; best = b; } } return bd <= 2 ? best : null; };
  const setThr = (ax, p) => { const t = c.thr[ax]; t.on = true; t.value = ax === 'x' ? c.vx(p.x) : c.vy(p.y); schedule(); };
  cv.addEventListener('pointerdown', ev => {
    if (ev.button !== 0 || (IS_MAC && ev.ctrlKey)) return; // a right-click (macOS: Ctrl-click): the menu opens on contextmenu
    const p = at(ev), ax = near(p);
    if (ax) { drag = ax; cv.setPointerCapture(ev.pointerId); setThr(ax, p); return; }
    const b = bubbleAt(p); select(b?.s || null); if (b) reveal(b.s);
  });
  cv.addEventListener('pointermove', ev => {
    const p = at(ev);
    if (drag) { setThr(drag, p); return; }
    const ax = near(p); cv.style.cursor = ax === 'x' ? 'ew-resize' : ax === 'y' ? 'ns-resize' : 'default';
    const b = ax ? null : bubbleAt(p);
    if (b) cv.style.cursor = 'pointer';
    S.hover = b?.s || null;
    showTip(ev, b && tipText(c, b));
    schedule();
  });
  cv.addEventListener('pointerup', () => { if (drag) { drag = null; renderSettingsIfOpen(); requestSort(); } });
  cv.addEventListener('contextmenu', ev => {
    ev.preventDefault();
    if (ev.ctrlKey && ev.button === 0 && !IS_MAC) return; // as in the grid
    showTip(null); openFlaggedMenu(c, ev.clientX, ev.clientY);
  });
  cv.addEventListener('pointerleave', () => { S.hover = null; showTip(null); schedule(); });
}
function tipText(c, b) {
  const s = b.s, e = sectionExcluded(s);
  const lines = [s.name, `cells kept ${count(s.n - (e.n || 0))}/${count(s.n)} (${e.n == null ? '–' : (100 * e.n / s.n).toFixed(1)}% excluded)`,
                 `x · ${keyLabel(c.x)}: ${fmt(b.xv)}`, `y · ${keyLabel(c.y)}: ${fmt(b.yv)}`];
  if (c.color && c.color !== 'none') lines.push(`colour · ${keyLabel(c.color)}: ${c.color === 'group' ? (S.groups?.find(g => g.depth === 0 && g.tiles?.includes(s))?.value ?? '') : c.color.startsWith('meta:') && !chartKeys().includes(c.color) ? s.meta[c.color.slice(5)] : fmt(keyValue(s, c.color))}`);
  if (S.segMode) lines.push(`segmentation score: ${scoreText(s)}`);
  const fails = chartFails(s);
  if (fails.length) lines.push(`flagged (red frame): ${fails.join(', ')}`);
  lines.push('click: show this section');
  return lines.join('\n');
}
const tip = $('tip');
function showTip(ev, text) { if (!text) { tip.style.display = 'none'; return; } tip.textContent = text; tip.style.display = 'block'; tip.style.left = `${ev.clientX + 12}px`; tip.style.top = `${ev.clientY + 12}px`; }

// ---- plot cards and their settings popover ----
const GEAR = '<svg class="line-icon" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 7h-9"/><path d="M14 17H5"/><path d="M14 7a3 3 0 1 0 -6 0a3 3 0 1 0 6 0"/><path d="M20 17a3 3 0 1 0 -6 0a3 3 0 1 0 6 0"/></svg>';
function renderPlots() {
  const box = $('plots'); box.textContent = '';
  for (const p of S.plots) {
    const card = document.createElement('div'); card.className = 'card plot';
    const gear = document.createElement('button'); gear.className = 'gear'; gear.innerHTML = GEAR;
    gear.title = p.type === 'hist' ? `Settings: ${p.h.metric}` : 'Chart settings'; gear.setAttribute('aria-label', gear.title);
    gear.onclick = ev => { ev.stopPropagation(); openSettings(p, gear); };
    const cv = document.createElement('canvas'); cv.style.height = `${PLOT_H[p.type]}px`;
    card.append(gear, cv);
    if (p.type === 'hist') { card.style.borderLeft = `3px solid ${p.h.color}`; cv.setAttribute('aria-label', `Histogram of ${p.h.metric}`); p.h.canvas = cv; histInteraction(p.h, cv); }
    else { cv.setAttribute('aria-label', 'Overview: one bubble per section; tiles on the bad side of a threshold are flagged (red frame); right-click for the flagged tiles'); p.c.canvas = cv; const lg = document.createElement('div'); lg.className = 'legend'; card.append(lg); p.c.legendBox = lg; p.c.legendKey = null; chartInteraction(p.c, cv); }
    box.append(card);
  }
  schedule();
}
let settingsFor = null;
function closeSettings() { $('plotPop').style.display = 'none'; settingsFor = null; }
function renderSettingsIfOpen() { if (settingsFor) renderSettings(settingsFor); }
function openSettings(p, anchor) {
  if (settingsFor === p) { closeSettings(); return; }
  closePops(); settingsFor = p; renderSettings(p);
  const pop = $('plotPop'); pop.style.display = 'block';
  const r = anchor.getBoundingClientRect();
  pop.style.left = `${Math.max(8, Math.min(r.right - pop.offsetWidth, innerWidth - pop.offsetWidth - 8))}px`;
  pop.style.top = `${Math.min(r.bottom + 6, innerHeight - pop.offsetHeight - 8)}px`;
}
const el = (tag, props = {}, ...kids) => { const e = Object.assign(document.createElement(tag), props); e.append(...kids.filter(k => k != null)); return e; };
function selectOf(options, value, onchange, label) {
  const s = el('select', { onchange: () => onchange(s.value) }); s.setAttribute('aria-label', label);
  for (const [v, t] of options) s.add(new Option(t, v, false, v === value));
  return s;
}
function numberInput(value, onCommit, label) {
  const i = el('input', { type: 'number', step: 'any', value: Number.isFinite(value) ? Number(value.toPrecision(4)) : '' }); i.setAttribute('aria-label', label);
  i.onchange = () => { const v = Number(i.value); if (i.value !== '' && Number.isFinite(v)) onCommit(v); };
  return i;
}
function renderSettings(p) {
  const pop = $('plotPop'); pop.textContent = '';
  const add = (...k) => pop.append(...k);
  const lab = t => el('label', { className: 'pop-label', textContent: t });
  if (p.type === 'hist') {
    const h = p.h;
    // metric: search over the precomputed metrics and the flag / categorical obs columns
    const list = el('datalist', { id: 'metricList' });
    for (const m of [...S.metricNames].sort()) list.append(el('option', { value: m }));
    for (const c of catColumns()) list.append(el('option', { value: c, label: 'categories / flag' }));
    const inp = el('input', { type: 'search', value: h.metric, placeholder: 'search metrics…' }); inp.setAttribute('list', 'metricList'); inp.setAttribute('aria-label', 'Metric');
    inp.onchange = () => { if ((S.metricNames.includes(inp.value) || catColumns().includes(inp.value)) && inp.value !== h.metric) { setHistMetric(h, inp.value); renderSettings(p); } };
    add(lab('Metric'), inp, list);
    if (h.kind === 'num') {
      add(lab('Exclude'), el('div', { className: 'pop-row' },
        selectOf([['below', 'below'], ['above', 'above'], ['both', 'both']], h.dir, v => { setDir(h, v); renderSettings(p); }, 'Exclude'),
        h.dir !== 'above' ? numberInput(edgeValue(h.metric, h.lo), v => { const b = bucketOf(h.metric, v); if (b != null) setRule(h, Math.min(b, h.hi), h.hi); }, 'min') : null,
        h.dir !== 'below' ? numberInput(edgeValue(h.metric, h.hi), v => { const b = bucketOf(h.metric, v); if (b != null) setRule(h, h.lo, Math.max(b, h.lo)); }, 'max') : null));
      add(lab('Bars'), selectOf([[10, '10'], [100, '100'], [1000, '1000']].map(([v, t]) => [String(v), t]), String(h.level), v => { h.level = Number(v); schedule(); }, 'Bars'));
    } else {
      const cat = S.cats.get(h.metric);
      add(lab('Exclude (ticked)'));
      if (cat?.error) add(el('div', { className: 'warn', textContent: cat.error }));
      const ticks = el('div', { className: 'ticks' });
      (cat?.names || []).forEach((name, i) => {
        const cb = el('input', { type: 'checkbox', checked: h.excluded.has(i), onchange: () => setCategory(h, i, cb.checked) });
        ticks.append(el('label', {}, cb, ` ${name}`));
      });
      add(ticks);
    }
    const sw = el('div', { className: 'swatches' });
    for (const col of HIST_COLORS) { const b = el('button', { className: 'swatch', title: col, onclick: () => { h.color = col; renderPlots(); renderSettings(p); } }); b.style.background = col; b.setAttribute('aria-checked', String(col === h.color)); sw.append(b); }
    const ci = el('input', { type: 'color', value: h.color, title: 'Other colour', oninput: () => { h.color = ci.value.toUpperCase(); renderPlots(); } }); sw.append(ci);
    add(lab('Colour'), sw);
    if (S.segMode) add(lab('Best'), selectOf([['none', 'none (all segmentations)'], ['remove', 'best segmentation only']], h.best, v => { h.best = v; schedule(); }, 'Best'));
  } else {
    const c = p.c, keys = chartKeys(), ckeys = chartKeys(true);
    const thrRow = ax => {
      const t = c.thr[ax];
      const cb = el('input', { type: 'checkbox', checked: t.on, onchange: () => { t.on = cb.checked; if (t.on && !Number.isFinite(t.value)) t.value = c[ax === 'x' ? 'vx' : 'vy']?.(ax === 'x' ? CPAD.l + (c.canvas.clientWidth - CPAD.l - CPAD.r) / 2 : CPAD.t + (PLOT_H.chart - CPAD.t - CPAD.b) / 2); renderSettings(p); schedule(); requestSort(); } });
      return el('div', { className: 'pop-row thr' }, el('label', { className: 'pop-check' }, cb, ' threshold'),
        t.on ? numberInput(t.value, v => { t.value = v; schedule(); requestSort(); }, `${ax} threshold`) : null,
        t.on ? el('button', { textContent: `bad: ${badSide(c[ax], t) === 'high' ? 'above' : 'below'} ⇅`, title: 'Which side is bad; click to flip', onclick: () => { t.bad = badSide(c[ax], t) === 'high' ? 'low' : 'high'; renderSettings(p); schedule(); } }) : null);
    };
    for (const ax of ['x', 'y']) {
      add(lab(ax), selectOf(keys.map(k => [k, keyLabel(k)]), c[ax], v => { c[ax] = v; c.thr[ax] = { on: false, value: null, bad: null }; chartKeysChanged(c); renderSettings(p); schedule(); }, ax), thrRow(ax));
    }
    add(lab('Colour'), selectOf(ckeys.map(k => [k, keyLabel(k)]), c.color, v => { c.color = v; chartKeysChanged(c); schedule(); }, 'Colour'));
    if (S.segMode) add(lab('Best'), selectOf([['colour', 'colour (best highlighted)'], ['remove', 'best only'], ['none', 'none']], c.best, v => { c.best = v; schedule(); }, 'Best'));
  }
  add(el('div', { className: 'pop-row' }, el('button', { textContent: '− Remove', onclick: () => removePlot(p) })));
}
// flag / categorical obs columns that can be ticked: categorical, bool, or numeric columns that aren't precomputed metrics
// (ids, coordinates and viewer columns left out); the values are checked when the column is loaded.
const NOT_A_FILTER = /^(cell_id|cell_labels|z_level|x_centroid|y_centroid|viewer_.*|.*__bucket)$|(_id|_ids|_idx|_idxs|_index|_label|_labels)$/;
function catColumns() {
  const cols = new Set(); for (const s of S.sections) for (const c of s.columns || []) cols.add(c);
  return [...cols].filter(c => !S.metricNames.includes(c) && !NOT_A_FILTER.test(c)).sort();
}

// ---- selection and info --------------------------------------------------------------------------------------------
function select(s) { S.sel = new Set(s ? [s] : []); S.anchor = s; S.selected = s; selectionChanged(); }
function selectionChanged() { renderInfo(); schedule(); }
// macOS: Ctrl-click (e.g. on a trackpad) is a right-click there, so it opens the menu; ⌘-click adds/removes one tile
const IS_MAC = /mac|iphone|ipad/i.test(navigator.userAgentData?.platform || navigator.platform || navigator.userAgent);
// click = select one, Shift-click = range (in display order, from the last clicked tile), Cmd/Ctrl-click = add/remove one
function clickTile(s, ev) {
  if (!s) { if (!ev.shiftKey && !ev.metaKey && !ev.ctrlKey) select(null); return; }
  if (ev.shiftKey && S.anchor && shown.includes(S.anchor)) {
    const a = shown.indexOf(S.anchor), b = shown.indexOf(s);
    const range = shown.slice(Math.min(a, b), Math.max(a, b) + 1);
    S.sel = new Set(ev.metaKey || ev.ctrlKey ? [...S.sel, ...range] : range);
  } else if (ev.metaKey || ev.ctrlKey) {
    if (S.sel.has(s)) S.sel.delete(s); else S.sel.add(s);
    S.anchor = s;
  } else { S.sel = new Set([s]); S.anchor = s; }
  S.selected = S.sel.has(s) ? s : [...S.sel].at(-1) || null;
  selectionChanged();
}
function reveal(s) {
  const { height } = stageSize(), y = (s.wy - cam.y) * cam.z;
  if (y < 40 || y + s.wsize * cam.z > height) cam.y = s.wy - (height / 2 - s.wsize * cam.z / 2) / cam.z;
  clampScroll(); schedule();
}
// (i) "Selected section": only print(sdata) of the selected section's SpatialData, precomputed into the cache
// (<id>/viewer_repr.txt, precompute_viewer.py) and loaded the first time it is shown
const reprs = new Map();   // url -> Promise<text | null>
function renderInfo() {
  const box = $('info'), s = S.selected, key = s && S.info ? `${s.base}|${s.repr}` : '';
  if (box.dataset.key === key) return;   // already shows it
  box.dataset.key = key; box.textContent = '';
  if (!key) return;
  const hint = () => { box.textContent = 'No print(sdata) for this section yet: re-run lightbox precompute.'; };
  if (!s.repr) return hint();
  const url = new URL(s.repr, s.base).href;
  if (!reprs.has(url)) reprs.set(url, fetch(url).then(r => (r.ok ? r.text() : null)).catch(() => null));
  reprs.get(url).then(text => {
    if (box.dataset.key !== key) return;
    if (text == null) return hint();
    box.textContent = ''; const pre = document.createElement('pre'); pre.textContent = text; box.append(pre);
  });
}
// ---- stage interaction: wheel scrolls vertically (no horizontal panning), click selects -----------------------------
{
  const stage = $('gl');
  let down = null;
  stage.addEventListener('pointerdown', ev => { down = { x: ev.clientX, y: ev.clientY }; });
  stage.addEventListener('pointermove', ev => {
    const s = tileAt(ev); stage.style.cursor = overDot(ev) ? 'pointer' : ''; hoverDot(ev); if (s !== S.hover) { S.hover = s; schedule(); }
    const named = ev.pointerType === 'touch' ? null : nameAt(ev); showTip(ev, named?.table);
  });
  stage.addEventListener('pointerleave', () => { hoverDot(null); showTip(null); });
  stage.addEventListener('pointerup', ev => {
    if (IS_MAC && ev.ctrlKey) { down = null; return; } // macOS: Ctrl-click is a right-click (the menu opens on contextmenu)
    if (ev.button === 0 && down && Math.hypot(ev.clientX - down.x, ev.clientY - down.y) <= 4) {
      if (clickDot(ev)) { down = null; return; }
      const g = groupAt(ev);
      if (g) { if (S.collapsed.has(g.key)) S.collapsed.delete(g.key); else S.collapsed.add(g.key); layout(); } else clickTile(tileAt(ev), ev);
    }
    down = null;
  });
  // right-click: context menu on the selection (a tile outside the selection is selected first)
  stage.addEventListener('contextmenu', ev => {
    ev.preventDefault();
    if (ev.ctrlKey && ev.button === 0 && !IS_MAC) return; // elsewhere Ctrl-click adds to the selection; on macOS it is a right-click
    const s = tileAt(ev);
    if (s && !S.sel.has(s)) select(s);
    if (S.sel.size) openMenu(ev.clientX, ev.clientY);
  });
  stage.addEventListener('wheel', ev => {
    ev.preventDefault(); // also stops the browser's page zoom on Ctrl/⌘ + wheel
    if (ev.ctrlKey || ev.metaKey) return;
    cam.y += ev.deltaY; clampScroll(); schedule();
    clearTimeout(dotTimer); dotCand = null; if (dotOpen && !dotPinned) setDotOpen(null); // scrolling opens nothing
  }, { passive: false });
  window.addEventListener('keydown', ev => {
    if (ev.target !== document.body) return;
    if (ev.key === '+' || ev.key === '=') setCols(S.cols - 1);
    if (ev.key === '-') setCols(S.cols + 1);
    if (ev.key === '0') fit();
    if (ev.key === 'Escape') { closeMenu(); select(null); }
  });
}
function tileAt(ev) {
  const r = $('gl').getBoundingClientRect(), wx = cam.x + (ev.clientX - r.left) / cam.z, wy = cam.y + (ev.clientY - r.top) / cam.z;
  return S.sections.find(s => s.wsize > 0 && wx >= s.wx && wx <= s.wx + s.wsize && wy >= s.wy && wy <= s.wy + s.wsize) || null;
}

// ---- toolbar -------------------------------------------------------------------------------------------------------
function renderSortOptions() {
  const sel = $('sortKey'), cur = S.sort.key; sel.textContent = '';
  const opts = [...(S.segMode ? [['score', 'segmentation score']] : []), ['name', 'name'], ['cells', 'cells'], ['pct', '% excluded'], ...S.hists.map(h => [`median:${h.metric}`, `median ${h.metric}`])];
  if (cur.startsWith('median:') && !opts.some(([v]) => v === cur)) opts.push([cur, `median ${cur.slice(7)}`]);   // e.g. from the URL
  for (const [v, t] of opts) { const o = new Option(t, v, false, v === cur); o.title = t; sel.add(o); }
  fullTitle(sel);
}
// a select is at most 240 px wide (long metric names end in …): its title gives the chosen option's full name
function fullTitle(sel) { sel.title = sel.selectedOptions[0]?.text || ''; }
$('sortKey').onchange = ev => { fullTitle(ev.target); S.sort.key = ev.target.value; applySort(); writeURL(); };
$('sortDir').onclick = () => { S.sort.dir = S.sort.dir === 'asc' ? 'desc' : 'asc'; renderSortDir(); applySort(); writeURL(); };
// "Segmentation score" picker: % kept, kept cells, median of a metric over the kept cells; custom (later) shown disabled
function renderScoreOptions() {
  const sel = $('scoreBy'); sel.textContent = '';
  sel.add(new Option('% kept cells', 'pct_kept')); sel.add(new Option('number of kept cells', 'kept'));
  const g = document.createElement('optgroup'); g.label = 'median over kept cells';
  const names = [...S.metricNames].sort((a, b) => (b === DEFAULT_METRIC) - (a === DEFAULT_METRIC) || a.localeCompare(b));
  for (const m of names) { const o = new Option(`median ${m}`, `median:${m}`); o.title = o.text; g.append(o); }
  const custom = new Option('Custom… (not implemented yet)', 'custom'); custom.disabled = true;
  sel.append(g, custom);
  sel.value = S.score.by === 'median' ? `median:${S.score.metric}` : S.score.by;
  fullTitle(sel);
}
$('scoreBy').onchange = ev => { fullTitle(ev.target); const v = ev.target.value; if (v.startsWith('median:')) setScore('median', v.slice(7)); else setScore(v); };
window.qcView.score = (by, metric) => (by ? setScore(by, metric).then(() => renderScoreOptions()) : { ...S.score });
$('bestOnly').onchange = ev => { S.bestOnly = ev.target.checked; applySort(); };
function setBestUpdate(v) {
  S.bestUpdate = v === 'instant' ? 'instant' : 'delayed';
  for (const b of document.querySelectorAll('#bestUpdate button')) b.setAttribute('aria-pressed', String(b.dataset.v === S.bestUpdate));
  updateToolbarTitles(); writeURL();
}
for (const b of document.querySelectorAll('#bestUpdate button')) b.onclick = () => setBestUpdate(b.dataset.v);
window.qcView.bestUpdate = v => { if (v) setBestUpdate(v); return S.bestUpdate; };
$('bigger').onclick = () => setCols(S.cols - 1);
$('smaller').onclick = () => setCols(S.cols + 1);
$('showDapi').onchange = ev => { S.show.dapi = ev.target.checked; schedule(); };
$('showCells').onchange = ev => { S.show.cells = ev.target.checked; schedule(); };
window.addEventListener('resize', () => layout());

// ---- decisions (decisions.csv next to the samplesheet; DATA_SPECS / API_SPECS) -------------------------------------
// One row per decision: id (samplesheet id), decision, rule_set. decision = a segmentation name (goes downstream, with
// its rule file filter/<datetime>.json), 'discard', 'resegment', or empty (undecided, NaN). Every samplesheet id has at
// least one row. Saved through the server (scripts/serve_cors.py, POST api/decisions) after every action.
// Older files wrote 'exclude' for 'discard': it is read as 'discard' and written back as 'discard'.
const D = { rows: [], ids: [], status: 'not loaded', saved: null, unsaved: false, filters: {} }; // filters: rule files made in this page
const isDownstream = d => !!d && d !== 'discard' && d !== 'resegment';
const readDecision = d => (d === 'exclude' ? 'discard' : d || '');
// section level: done (>= 1 segmentation downstream), discard, resegment or NaN
function sectionDecision(id) {
  const rows = D.rows.filter(r => r.id === id);
  if (rows.some(r => isDownstream(r.decision))) return 'done';
  return rows.find(r => r.decision)?.decision || 'NaN';
}
const decisionRows = id => { const r = D.rows.filter(x => x.id === id); return r.length ? r : [{ id, decision: '', rule_set: '' }]; };
function parseCSV(text) {
  const rows = []; let row = [], f = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === '"') { if (text[i + 1] === '"') { f += '"'; i++; } else q = false; } else f += c; }
    else if (c === '"') q = true;
    else if (c === ',') { row.push(f); f = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && text[i + 1] === '\n') i++; row.push(f); rows.push(row); row = []; f = ''; }
    else f += c;
  }
  if (f || row.length) { row.push(f); rows.push(row); }
  return rows.filter(r => r.some(x => x !== ''));
}
const csvField = v => (/[",\n\r]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
function toCSV() {
  const pos = new Map(D.ids.map((id, k) => [id, k]));
  const rows = [...D.rows].map((r, k) => ({ r, k })).sort((a, b) => (pos.get(a.r.id) ?? 1e9) - (pos.get(b.r.id) ?? 1e9) || a.k - b.k).map(x => x.r);
  return ['id,decision,rule_set', ...rows.map(r => [r.id, r.decision, r.rule_set].map(csvField).join(','))].join('\n') + '\n';
}
// every samplesheet id gets at least one row (an empty decision = NaN)
function fillUndecided() { const have = new Set(D.rows.map(r => r.id)); for (const id of D.ids) if (!have.has(id)) D.rows.push({ id, decision: '', rule_set: '' }); }
async function loadDecisions() {
  if (S.remote) { D.status = 'website: decisions are kept in this page only; use Download'; fillUndecided(); renderDecisionStatus(); return; }
  try {
    const r = await fetch('api/decisions', { cache: 'no-store' });
    if (r.status === 204 || r.status === 404) D.status = 'no decisions.csv yet (written on the first decision)';
    else if (r.ok) {
      const [head, ...body] = parseCSV(await r.text());
      const ix = ['id', 'decision', 'rule_set'].map(c => head.indexOf(c));
      if (ix[0] < 0 || ix[1] < 0) throw new Error('decisions.csv needs the columns id, decision, rule_set');
      D.rows = body.map(x => ({ id: x[ix[0]], decision: readDecision(x[ix[1]]), rule_set: ix[2] >= 0 ? x[ix[2]] || '' : '' }));
      D.status = `loaded decisions.csv (${D.rows.length} rows)`;
    } else D.status = `could not read decisions (${r.status}); use Download`;
  } catch (err) { D.status = `could not read decisions (${err.message}); use Download`; }
  fillUndecided(); renderDecisionStatus();
}
async function saveDecisions(filters = {}) {
  if (S.remote) { D.unsaved = true; D.status = 'website: not saved on a server; use Download (top)'; renderDecisionStatus(); return false; }
  D.status = 'saving…'; renderDecisionStatus();
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const r = await fetch('api/decisions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ csv: toCSV(), filters }) });
      const res = await r.json().catch(() => ({}));
      if (r.ok) { D.saved = new Date(); D.unsaved = false; D.status = `saved ${D.saved.toLocaleTimeString()} → ${res.decisions}`; renderDecisionStatus(); return true; }
      if (r.status === 409 && Object.keys(filters).length) { // a rule file of that name exists: new name, same content
        const rename = n => n.replace(/\.json$/, `_${attempt + 2}.json`);
        for (const r2 of D.rows) if (filters[r2.rule_set]) r2.rule_set = rename(r2.rule_set);
        filters = Object.fromEntries(Object.entries(filters).map(([k, v]) => [rename(k), v]));
        continue;
      }
      throw new Error(res.error || r.status);
    } catch (err) { D.unsaved = true; D.status = `NOT saved (${err.message}); use Download (top)`; renderDecisionStatus(); return false; }
  }
  return false;
}
function renderDecisionStatus() { // no status text; a toast only when reading or saving failed
  if (!(D.status.startsWith('NOT') || D.status.startsWith('could'))) return;
  const t = $('toast'); t.textContent = D.status; t.style.display = 'block'; clearTimeout(t.timer); t.timer = setTimeout(() => { t.style.display = 'none'; }, 6000);
}
// Download: ONE zip with decisions.csv and the filter/*.json rule files. From the server (the saved files) when the
// last save worked; otherwise built here from the table in the page and the rule files of this session.
async function downloadDecisions() {
  let blob = null;
  if (!D.unsaved) { try { const r = await fetch('api/decisions.zip', { cache: 'no-store' }); if (r.ok) blob = await r.blob(); } catch { /* fall back */ } }
  if (!blob) blob = makeZip([['decisions.csv', toCSV()], ...Object.entries(D.filters).map(([k, v]) => [k, JSON.stringify(v, null, 1)])]);
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob);
  a.download = 'decisions.zip'; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
// minimal zip writer (stored, no compression)
const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
function makeZip(files) {
  const enc = new TextEncoder(), parts = [], central = []; let off = 0;
  for (const [name, text] of files) {
    const nb = enc.encode(name), db = enc.encode(text); let c = 0xffffffff; for (const x of db) c = CRC[(c ^ x) & 0xff] ^ (c >>> 8); c = (c ^ 0xffffffff) >>> 0;
    const h = new DataView(new ArrayBuffer(30)); h.setUint32(0, 0x04034b50, true); h.setUint16(4, 20, true); h.setUint32(14, c, true); h.setUint32(18, db.length, true); h.setUint32(22, db.length, true); h.setUint16(26, nb.length, true);
    const cd = new DataView(new ArrayBuffer(46)); cd.setUint32(0, 0x02014b50, true); cd.setUint16(4, 20, true); cd.setUint16(6, 20, true); cd.setUint32(16, c, true); cd.setUint32(20, db.length, true); cd.setUint32(24, db.length, true); cd.setUint16(28, nb.length, true); cd.setUint32(42, off, true);
    parts.push(h, nb, db); central.push(cd, nb); off += 30 + nb.length + db.length;
  }
  const size = central.reduce((a, x) => a + x.byteLength, 0), end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true); end.setUint16(8, files.length, true); end.setUint16(10, files.length, true); end.setUint32(12, size, true); end.setUint32(16, off, true);
  return new Blob([...parts, ...central, end], { type: 'application/zip' });
}
// The current rules in the view-state format ({id, metric, keep: [lo, hi], sections, bars}; null = open end) and as text.
function currentRules() {
  const rules = S.hists.map((h, k) => (h.kind === 'cat'
    ? { id: `r${k + 1}`, metric: h.metric, exclude: [...h.excluded].map(c => S.cats.get(h.metric)?.names[c]), sections: h.sections, color: h.color, ...(S.segMode ? { best: h.best || 'none' } : {}) }
    : { id: `r${k + 1}`, metric: h.metric, dir: h.dir, keep: [h.lo > 0 ? edgeValue(h.metric, h.lo) : null, h.hi < N_BUCKETS ? edgeValue(h.metric, h.hi) : null], sections: h.sections, bars: h.level, color: h.color, ...(S.segMode ? { best: h.best || 'none' } : {}) }));
  const text = [];
  for (const r of rules) {
    if (r.exclude) { if (r.exclude.length) text.push(`${r.metric} not ${r.exclude.join(', ')}`); continue; }
    if (r.keep[0] != null) text.push(`${r.metric} ≥ ${fmt(r.keep[0])}`); if (r.keep[1] != null) text.push(`${r.metric} ≤ ${fmt(r.keep[1])}`);
  }
  return { rules, text: text.length ? text : ['no thresholds (all cells kept)'] };
}
function pctKept(tiles) {
  let n = 0, ex = 0;
  for (const s of tiles) { const e = sectionExcluded(s); if (e.n == null) continue; n += s.n; ex += e.n; }
  return n ? 100 * (1 - ex / n) : null;
}
const stamp = () => { const d = new Date(), p = x => String(x).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}`; };
const describe = rows => rows.map(r => r.decision + (r.rule_set ? ` (${r.rule_set})` : '')).join(', ');
// Apply current rule: one row per selected tile = the segmentation shown in it, all with one new rule file. Replaces the
// section's row of the same segmentation and its discard / resegment row (asks first); NaN rows are replaced silently.
async function applyRule(tiles) {
  const file = `filter/${stamp()}.json`;
  const pairs = new Map(); // id -> Set of segmentations
  for (const s of tiles) { if (!pairs.has(s.object)) pairs.set(s.object, new Set()); pairs.get(s.object).add(segName(s)); }
  const replaced = [];
  for (const [id, segs] of pairs) {
    const old = D.rows.filter(r => r.id === id && r.decision && (segs.has(r.decision) || !isDownstream(r.decision)));
    if (old.length) replaced.push(`${id}: ${describe(old)} → ${[...segs].join(', ')}`);
  }
  if (replaced.length && !window.confirm(`This replaces existing decisions:\n\n${replaced.join('\n')}\n\nContinue?`)) return false;
  for (const [id, segs] of pairs) {
    D.rows = D.rows.filter(r => r.id !== id || (r.decision && isDownstream(r.decision) && !segs.has(r.decision)));
    for (const seg of segs) D.rows.push({ id, decision: seg, rule_set: file });
  }
  const { rules } = currentRules();
  const content = { version: 1, saved: new Date().toISOString(), dataset: { samplesheet: S.dataset.samplesheet }, rules,
                    pct_kept: pctKept(S.sections.filter(s => s.ready)),
                    sections: Object.fromEntries([...pairs].map(([id, segs]) => [id, Object.fromEntries([...segs].map(g => [g, pctKept(tiles.filter(s => s.object === id && segName(s) === g))]))])) };
  decisionsChanged();
  D.filters[file] = content;
  return saveDecisions({ [file]: content });
}
// Discard / Resegment: all of the section's rows become one row (asks first if a non-empty decision would change).
async function decideSections(tiles, decision) {
  const ids = [...new Set(tiles.map(s => s.object))];
  const replaced = [];
  for (const id of ids) {
    const old = D.rows.filter(r => r.id === id && r.decision);
    if (old.length && !(old.length === 1 && old[0].decision === decision)) replaced.push(`${id}: ${describe(old)} → ${decision}`);
  }
  if (replaced.length && !window.confirm(`This replaces existing decisions:\n\n${replaced.join('\n')}\n\nContinue?`)) return false;
  for (const id of ids) { D.rows = D.rows.filter(r => r.id !== id); D.rows.push({ id, decision, rule_set: '' }); }
  decisionsChanged();
  return saveDecisions();
}
// Reset annotations: the selected segmentations go back to undecided. Per tile: its segmentation's row, and the
// section's discard / resegment row; a section left without rows gets one NaN row. Asks if a decision is removed.
async function resetTiles(tiles) {
  const drop = new Set();
  for (const s of tiles) for (const r of D.rows) if (r.id === s.object && r.decision && (r.decision === segName(s) || !isDownstream(r.decision))) drop.add(r);
  if (!drop.size) return true;
  const byId = new Map(); for (const r of drop) { if (!byId.has(r.id)) byId.set(r.id, []); byId.get(r.id).push(r); }
  if (!window.confirm(`This removes existing decisions (back to undecided):\n\n${[...byId].map(([id, rows]) => `${id}: ${describe(rows)}`).join('\n')}\n\nContinue?`)) return false;
  D.rows = D.rows.filter(r => !drop.has(r));
  decisionsChanged();
  return saveDecisions();
}
function decisionsChanged() { fillUndecided(); if (S.group.length) applySort(); renderInfo(); schedule(); }

// ---- context menu ----
const menu = $('ctx');
// The grid's menu (the selection) and an Overview's menu (its flagged tiles) share these parts and the same decisions.
function menuParts() {
  menu.textContent = '';
  const add = (tag, cls, txt) => { const el = document.createElement(tag); if (cls) el.className = cls; el.textContent = txt; menu.append(el); return el; };
  const act = (label, fn) => { const b = add('button', 'ctx-item', label); b.onclick = async () => { closeMenu(); await fn(); }; return b; };
  const subs = [];
  // label ▸ (submenu: Apply current rule / Discard / Resegment) for these tiles
  const annotate = (label, tiles) => {
    const ann = add('div', 'ctx-item ctx-parent', label); ann.dataset.action = 'annotate'; ann.tabIndex = 0;
    const sub = document.createElement('div'); sub.className = 'ctx-submenu'; ann.append(sub); subs.push(sub);
    const subAct = (text, action, fn) => { const b = document.createElement('button'); b.className = 'ctx-item'; b.textContent = text; b.dataset.action = action; b.onclick = async ev => { ev.stopPropagation(); closeMenu(); await fn(); }; sub.append(b); };
    subAct('Apply current rule', 'apply', () => applyRule(tiles));
    subAct('Discard', 'discard', () => decideSections(tiles, 'discard'));
    subAct('Resegment', 'resegment', () => decideSections(tiles, 'resegment'));
    ann.onclick = () => ann.classList.add('open');
    return ann;
  };
  const rules = tiles => {
    const { text } = currentRules(), kept = pctKept(tiles);
    add('div', 'ctx-sub', 'Current rule');
    for (const r of text) add('div', 'ctx-rule', r);
    add('div', 'ctx-rule', `kept: ${kept == null ? '–' : kept.toFixed(1)} % of cells`);
  };
  const show = (x, y) => {
    menu.style.display = 'block';
    const r = menu.getBoundingClientRect();
    menu.style.left = `${Math.min(x, innerWidth - r.width - 8)}px`; menu.style.top = `${Math.min(y, innerHeight - r.height - 8)}px`;
    if (Math.min(x, innerWidth - r.width - 8) + r.width + 200 > innerWidth) for (const sub of subs) Object.assign(sub.style, { left: 'auto', right: '100%', marginRight: '4px' });
  };
  return { add, act, annotate, rules, show };
}
function openMenu(x, y) {
  const tiles = [...S.sel], ids = new Set(tiles.map(s => s.object)), m = menuParts();
  m.add('div', 'ctx-head', `${ids.size} section${ids.size === 1 ? '' : 's'} selected${tiles.length !== ids.size ? ` (${tiles.length} tiles)` : ''}`);
  m.annotate('Annotate', tiles);
  m.act('Reset annotations', () => resetTiles(tiles)).dataset.action = 'reset';
  m.rules(tiles);
  m.show(x, y);
}
// An Overview's menu: its flagged tiles (this chart's thresholds; only shown tiles). Select flagged = a multi-selection
// in the grid; Annotate flagged = the grid's Annotate on them. Disabled, with the reason, without a threshold or flagged tiles.
function openFlaggedMenu(c, x, y) {
  const tiles = chartHasThreshold(c) ? flaggedTiles([c]) : [], m = menuParts();
  const head = !chartHasThreshold(c) ? 'No threshold set' : `${tiles.length} flagged tile${tiles.length === 1 ? '' : 's'}`;
  m.add('div', 'ctx-head', head).dataset.flagged = String(tiles.length);
  const sel = m.act('Select flagged', () => { S.sel = new Set(tiles); S.anchor = tiles[0] || null; S.selected = tiles.at(-1) || null; selectionChanged(); if (tiles[0]) reveal(tiles[0]); });
  sel.dataset.action = 'select-flagged';
  const ann = m.annotate('Annotate flagged', tiles);
  if (!tiles.length) {
    sel.disabled = true; ann.classList.add('disabled'); ann.setAttribute('aria-disabled', 'true'); ann.onclick = null; ann.tabIndex = -1;
    m.add('div', 'ctx-rule', chartHasThreshold(c) ? 'No tile is on the bad side of a threshold.' : 'Set a threshold in the chart settings or drag in an axis margin.');
  } else m.rules(tiles);
  m.show(x, y);
}
function closeMenu() { menu.style.display = 'none'; }
window.addEventListener('pointerdown', ev => { if (!menu.contains(ev.target)) closeMenu(); });
$('gl').addEventListener('wheel', closeMenu);

// ---- grouping (as in v0.1.0): one or more levels, each 'decision' or a samplesheet column ----
// Headers show the value and the count ("› Skin   12 sections"), nested levels indented; groups ordered by value
// (numbers numerically), empty values in '(missing)' at the end. decision is on section level: done (>= 1 segmentation
// goes downstream), discard, resegment, NaN; each group shows the sections' displayed tiles (after "best only").
// Inside a group the current sort order is kept and tiles per row applies per group. Collapsed groups aren't drawn.
const MISSING_V = '(missing)';
const isNum = v => v !== '' && v != null && !Number.isNaN(Number(v));
// 'decision', 'segmentation' (vendor / proseg / cellpose …), 'id' (one group per section) + text columns + numeric
// columns with <= 12 distinct values that aren't QC metrics
function groupColumns() {
  const out = ['decision', 'segmentation', 'id'];
  for (const c of S.dataset.columns) {
    const vals = [...new Set(S.sections.map(s => s.meta[c] ?? '').filter(v => v !== ''))];
    if (!vals.length) continue;
    if (vals.every(isNum) && (vals.length > 12 || S.metricNames.includes(c))) continue;
    out.push(c);
  }
  return out;
}
const DECISION_ORDER = { done: 0, discard: 1, resegment: 2, NaN: 3 };
function compareValues(col, a, b) {
  if (a === b) return 0;
  if (col === 'decision') return (DECISION_ORDER[a] ?? 9) - (DECISION_ORDER[b] ?? 9) || a.localeCompare(b);
  if (a === MISSING_V || b === MISSING_V) return a === MISSING_V ? 1 : -1;
  if (isNum(a) && isNum(b)) return Number(a) - Number(b);
  return a.localeCompare(b, undefined, { numeric: true });
}
// The value(s) of one section for a column, each with the tiles it shows: [{value, tiles, downstream}].
function valuesOf(col, item, tilesOf) {
  if (col === 'id') return [{ value: item.id, tiles: item.tiles }];
  if (col === 'segmentation') { // one value per segmentation of the section, each with its own tile(s)
    const by = new Map(); for (const s of item.tiles) { const k = segName(s); if (!by.has(k)) by.set(k, []); by.get(k).push(s); }
    return by.size ? [...by].map(([value, tiles]) => ({ value, tiles })) : [{ value: MISSING_V, tiles: [] }];
  }
  if (col !== 'decision') return [{ value: item.tiles[0]?.meta[col] || item.meta[col] || MISSING_V, tiles: item.tiles }];
  return [{ value: sectionDecision(item.id), tiles: item.tiles }];
}
function buildGroups(full, visible) {
  const rank = new Map(full.map((s, k) => [s, k])), vis = new Set(visible), tilesOf = new Map();
  for (const s of S.sections) { if (!tilesOf.has(s.object)) tilesOf.set(s.object, []); tilesOf.get(s.object).push(s); }
  const items = [...tilesOf].map(([id, tiles]) => ({ id, meta: tiles[0].meta, tiles: tiles.filter(s => vis.has(s)) }));
  const out = [], placed = new Set();
  const walk = (items, depth, prefix) => {
    const col = S.group[depth], byVal = new Map();
    for (const it of items) for (const v of valuesOf(col, it, tilesOf)) {
      if (!byVal.has(v.value)) byVal.set(v.value, { items: [] });
      byVal.get(v.value).items.push({ ...it, tiles: v.tiles });
    }
    for (const value of [...byVal.keys()].sort((a, b) => compareValues(col, a, b))) {
      const g = byVal.get(value), key = `${prefix}${col}=${value}`, n = new Set(g.items.map(i => i.id)).size;
      const node = { key, depth, col, value, title: `${value}   ${n} section${n === 1 ? '' : 's'}` };
      out.push(node);
      if (depth + 1 < S.group.length) walk(g.items, depth + 1, key + '|');
      else {
        node.tiles = [];
        for (const it of g.items) for (const s of it.tiles) if (!placed.has(s)) { placed.add(s); node.tiles.push(s); }
        node.tiles.sort((a, b) => rank.get(a) - rank.get(b));
      }
    }
  };
  walk(items, 0, '');
  return out;
}
function drawGroupHeaders(width, height) {
  if (!S.groups) return;
  for (const g of S.groups) {
    if (g.wy == null) continue;
    const y = g.wy - cam.y;
    if (y + GROUP_H < 0 || y > height) continue;
    const x = MARGIN + g.depth * 20;
    octx.textBaseline = 'middle'; octx.textAlign = 'left';
    octx.font = '13px system-ui, sans-serif'; octx.fillStyle = '#999';
    octx.fillText(S.collapsed.has(g.key) ? '›' : '⌄', x, y + GROUP_H / 2 - 1);
    const [label, rest] = g.title.split('   ');
    octx.font = 'bold 13px system-ui, sans-serif'; octx.fillStyle = '#ddd'; octx.fillText(label, x + 16, y + GROUP_H / 2);
    octx.font = '12px system-ui, sans-serif'; octx.fillStyle = '#8a8a8a'; octx.fillText(rest, x + 28 + octx.measureText(label).width + 12, y + GROUP_H / 2);
    octx.textBaseline = 'bottom'; octx.font = '11px system-ui, sans-serif';
  }
}
function groupAt(ev) {
  if (!S.groups) return null;
  const r = $('gl').getBoundingClientRect(), wy = cam.y + (ev.clientY - r.top);
  return S.groups.find(g => g.wy != null && wy >= g.wy && wy < g.wy + GROUP_H) || null;
}
// Group popover: one dropdown per level (1., 2., …), + adds a level, × removes one; Expand all / Collapse all.
function setGroup(levels) {
  const seen = new Set();
  S.group = levels.filter(c => c && !seen.has(c) && seen.add(c));
  S.collapsed.clear(); writeURL(); renderGroupPopover(); applySort(); fit();
}
function renderGroupPopover() {
  const pop = $('groupPop'), cols = groupColumns(); pop.textContent = '';
  const levels = S.group.length ? S.group : [''];
  levels.forEach((c, k) => {
    const row = document.createElement('div'); row.className = 'grow';
    const num = document.createElement('span'); num.textContent = `${k + 1}.`; num.className = 'muted';
    const sel = document.createElement('select'); sel.setAttribute('aria-label', `Group level ${k + 1}`);
    sel.add(new Option('none', ''));
    for (const col of cols) if (col === c || !S.group.slice(0, k).includes(col)) sel.add(new Option(col, col, false, col === c));
    sel.onchange = () => { const next = [...S.group]; if (sel.value) next[k] = sel.value; else next.splice(k); setGroup(next); };
    const rm = document.createElement('button'); rm.textContent = '×'; rm.title = 'Remove this level'; rm.disabled = !c;
    rm.onclick = () => { const next = [...S.group]; next.splice(k, 1); setGroup(next); };
    row.append(num, sel, rm); pop.append(row);
  });
  const foot = document.createElement('div'); foot.className = 'grow';
  const add = document.createElement('button'); add.textContent = '+'; add.title = 'Add a level';
  add.disabled = !S.group.length || S.group.length >= cols.length;
  add.onclick = () => { const next = cols.find(c => !S.group.includes(c)); if (next) setGroup([...S.group, next]); };
  const ex = document.createElement('button'); ex.textContent = 'Expand all'; ex.onclick = () => { S.collapsed.clear(); layout(); };
  const co = document.createElement('button'); co.textContent = 'Collapse all'; co.onclick = () => { S.collapsed = new Set((S.groups || []).map(g => g.key)); layout(); };
  foot.append(add, ex, co); pop.append(foot);
  updateToolbarTitles();
}
// ---- toolbar (as in v0.1.0): icon-only pills, each opening a popover; one open at a time; click outside or Esc closes
function closePops(except) {
  for (const b of document.querySelectorAll('#toolbar [data-pop]')) {
    if (b.dataset.pop === except) continue;
    $(b.dataset.pop).style.display = 'none'; b.setAttribute('aria-expanded', 'false');
  }
}
for (const b of document.querySelectorAll('#toolbar [data-pop]')) {
  b.onclick = () => {
    const pop = $(b.dataset.pop), open = pop.style.display !== 'block';
    closePops(); closeMenu();
    if (!open) return;
    if (b.dataset.pop === 'groupPop') renderGroupPopover();
    if (b.dataset.pop === 'layersPop') renderLayersPop();
    pop.style.display = 'block'; b.setAttribute('aria-expanded', 'true');
    const r = b.getBoundingClientRect();
    pop.style.left = `${Math.max(8, Math.min(r.left, innerWidth - pop.offsetWidth - 8))}px`; pop.style.top = `${r.bottom + 6}px`;
  };
}
window.addEventListener('pointerdown', ev => { if (!ev.target.closest('.pop, #toolbar [data-pop]')) closePops(); });
window.addEventListener('keydown', ev => { if (ev.key === 'Escape') { closePops(); closeMenu(); closeSettings(); $('addMenu').style.display = 'none'; } });
// (i): show or hide the selected-section info (in the sidebar, which it opens); the sidebar pill at the right end
function setInfo(on) { S.info = on; renderInfo(); document.body.classList.toggle('noinfo', !on); $('infoBtn').setAttribute('aria-pressed', String(on)); if (on && !S.side) setSide(true); writeURL(); updateToolbarTitles(); }
function setSide(open) {
  S.side = open; document.body.classList.toggle('noside', !open); $('sideBtn').setAttribute('aria-pressed', String(open));
  if (!open) { closeSettings(); $('addMenu').style.display = 'none'; }
  writeURL(); layout(); updateToolbarTitles();
}
$('infoBtn').onclick = () => setInfo(!S.info);
// Sidebar width: drag its inner edge (240 px to 60 % of the window), double-click for the default; remembered per
// browser (localStorage). The grid re-lays out at most once per frame while dragging; the plots follow their width.
const SIDE_W = 360, SIDE_KEY = 'lb-side-width';
const clampSide = w => Math.round(Math.max(240, Math.min(w, window.innerWidth * 0.6)));
function setSideWidth(w, save = true) {
  const v = w == null ? SIDE_W : clampSide(w);
  $('side').style.width = `${v}px`;
  if (save) { try { if (w == null) localStorage.removeItem(SIDE_KEY); else localStorage.setItem(SIDE_KEY, String(v)); } catch { /* private mode */ } }
  return v;
}
{
  let saved = null; try { saved = Number(localStorage.getItem(SIDE_KEY)) || null; } catch { /* private mode */ }
  if (saved) setSideWidth(saved, false);
  const edge = $('sideEdge'); let drag = null, pending = false;
  const relayout = () => { if (pending) return; pending = true; requestAnimationFrame(() => { pending = false; layout(); }); };
  edge.addEventListener('pointerdown', ev => {
    if (ev.button !== 0) return;
    ev.preventDefault(); try { edge.setPointerCapture(ev.pointerId); } catch { /* a synthetic pointer */ }
    drag = { x: ev.clientX, w: $('side').getBoundingClientRect().width }; document.body.classList.add('resizing');
  });
  edge.addEventListener('pointermove', ev => { if (!drag) return; setSideWidth(drag.w + drag.x - ev.clientX, false); relayout(); });
  const end = () => { if (!drag) return; drag = null; document.body.classList.remove('resizing'); setSideWidth($('side').getBoundingClientRect().width); layout(); };
  edge.addEventListener('pointerup', end); edge.addEventListener('pointercancel', end);
  edge.addEventListener('dblclick', () => { setSideWidth(null); layout(); });
  window.addEventListener('resize', () => { const w = $('side').getBoundingClientRect().width; if (w && clampSide(w) !== Math.round(w)) { setSideWidth(w, false); layout(); } });
}
$('sideBtn').onclick = () => setSide(!S.side);
// the sidebar's "+": Filter cells (histogram) or Overview (bubble chart)
$('addPlot').onclick = ev => { ev.stopPropagation(); const m = $('addMenu'); m.style.display = m.style.display === 'block' ? 'none' : 'block'; };
$('addHistBtn').onclick = () => { $('addMenu').style.display = 'none'; addPlot('hist'); };
$('addChartBtn').onclick = () => { $('addMenu').style.display = 'none'; addPlot('chart'); };
window.addEventListener('pointerdown', ev => {
  if (!ev.target.closest('#addMenu, #addPlot')) $('addMenu').style.display = 'none';
  if (!ev.target.closest('#plotPop, .gear')) closeSettings();
});
// Tooltips show the name and the current value (no labels in the bar)
function updateToolbarTitles() {
  const sortLabel = $('sortKey').selectedOptions[0]?.textContent || S.sort.key;
  $('sortBtn').title = `Sort: ${sortLabel} ${S.sort.dir === 'asc' ? '↓' : '↑'}`;
  $('bestBtn').title = `Best: ${S.bestOnly ? 'best segmentation only' : 'all segmentations shown'} · segmentation score: ${scoreName()} · update: ${S.bestUpdate}`;
  $('layersBtn').title = `Layers: DAPI ${S.show.dapi ? 'on' : 'off'}, excluded cells ${S.show.cells ? 'on' : 'off'}, colour ${S.colour ? `${S.colour.kind === 'gene' ? 'gene ' : ''}${S.colour.name}` : 'none'}`;
  $('groupBtn').title = `Group by: ${S.group.join(' → ') || 'none'}`;
  $('colsPill').title = `Tiles: ${S.cols} per row`;
  $('bigger').title = `Bigger tiles: ${Math.max(1, S.cols - 1)} per row (+)`; $('bigger').disabled = S.cols <= 1;
  $('smaller').title = `Smaller tiles: ${Math.min(16, S.cols + 1)} per row (−)`; $('smaller').disabled = S.cols >= 16;
  $('infoBtn').title = `Selected section: ${S.info ? 'shown' : 'hidden'}`;
  $('sideBtn').title = `Sidebar (plots): ${S.side ? 'open' : 'closed'}`;
}
const renderSortDir = () => { $('sortDir').textContent = S.sort.dir === 'asc' ? '↓ Ascending' : '↑ Descending'; };
// In the URL: ?group=tissue,decision&cols=4&sort=score&dir=desc&side=1&info=1&layer=obs:transcript_counts (or gene:ACTB)&best_update=instant
function writeURL() {
  if (!S.started) return;
  const u = new URL(location.href), set = (k, v) => (v ? u.searchParams.set(k, v) : u.searchParams.delete(k));
  set('group', S.group.join(',')); u.searchParams.set('cols', S.cols);
  const defaultSort = S.sort.key === 'name' && S.sort.dir === 'asc';   // the default isn't written
  set('sort', defaultSort ? '' : S.sort.key); set('dir', defaultSort ? '' : S.sort.dir);
  set('side', S.side ? '1' : ''); set('info', S.info ? '1' : '');
  set('layer', S.colour ? `${S.colour.kind}:${S.colour.name}` : '');
  set('best_update', S.bestUpdate === 'instant' ? 'instant' : ''); // the default (delayed) isn't written
  u.searchParams.delete('chart_best');
  history.replaceState(null, '', u);
}
function readURL() {
  const u = new URL(location.href), g = u.searchParams.get('group'), c = Number(u.searchParams.get('cols'));
  if (g) S.group = g.split(',').filter(Boolean);
  if (c >= 1 && c <= 16) S.cols = c;
  // sort: by name, ascending, unless the URL gives one (?sort=score&dir=desc, ?sort=median:<metric>)
  const sk = u.searchParams.get('sort'), sd = u.searchParams.get('dir');
  S.sort = { key: sk || 'name', dir: sd === 'desc' || sd === 'asc' ? sd : 'asc' };
  renderSortDir();
  setBestUpdate(u.searchParams.get('best_update'));
  const layer = u.searchParams.get('layer');
  return { side: u.searchParams.get('side') === '1', info: u.searchParams.get('info') === '1',
           layer: layer && /^(obs|gene):./.test(layer) ? { kind: layer.slice(0, layer.indexOf(':')), name: layer.slice(layer.indexOf(':') + 1) } : null };
}
// bubble colour by the first group level (as in v0.1.0)
const GROUP_COLORS = ['#5fd0c0', '#E69F00', '#56B4E9', '#CC79A7', '#F0E442', '#0072B2', '#D55E00', '#009E73', '#b0b0b0'];
function bubbleGroupColor(s) {
  if (!S.groups || !S.group.length) return null;
  const col = S.group[0], tops = S.groups.filter(g => g.depth === 0);
  const v = col === 'decision' ? sectionDecision(s.object) : col === 'segmentation' ? segName(s) : col === 'id' ? s.object : (s.meta[col] || MISSING_V);
  const k = tops.findIndex(g => g.value === v);
  return k < 0 ? '#666' : GROUP_COLORS[k % GROUP_COLORS.length];
}
$('decDownload').onclick = downloadDecisions;
window.qcView.decisions = () => ({ rows: D.rows.map(r => ({ ...r })), status: D.status, csv: toCSV() });
window.qcView.groups = () => (S.groups || []).map(g => ({ key: g.key, depth: g.depth, title: g.title, tiles: (g.tiles || []).map(s => s.id), collapsed: S.collapsed.has(g.key), y: g.wy == null ? null : g.wy - cam.y }));
window.qcView.selection = () => [...S.sel].map(s => s.id);
window.qcView.pills = () => pillHits.map(d => ({ id: d.s.id, label: segLabel(d.s), table: d.s.table, x: d.x, y: d.y, w: d.w, h: d.h }));
window.qcView.counted = () => ({ shown: order.length, best: S.bestTiles ? S.bestTiles.size : null, bubbles: S.charts.map(c => c.bubbles.length), summary: summaryText(),
  hists: S.hists.map(h => ({ metric: h.metric, kind: h.kind, best: h.best, lo: h.lo, hi: h.hi, dir: h.dir, excluded: [...h.excluded] })) });
window.qcView.histBest = (k, v) => { const h = S.hists[k]; if (v) { h.best = v; schedule(); } return h.best; };
window.qcView.addPlot = (type, opts) => { if (!S.side) setSide(true); const x = addPlot(type, opts); return type === 'hist' ? S.hists.indexOf(x) : S.charts.indexOf(x); };
window.qcView.plots = () => S.plots.map(p => (p.type === 'hist' ? { type: 'hist', metric: p.h.metric, kind: p.h.kind } : { type: 'chart', x: p.c.x, y: p.c.y, color: p.c.color, best: p.c.best, thr: p.c.thr, bubbles: p.c.bubbles.length }));
window.qcView.colour = sel => (sel !== undefined ? setColour(sel) : S.colour && { kind: S.colour.kind, name: S.colour.name, type: S.colour.type, lo: S.colour.lo, hi: S.colour.hi, cats: S.colour.cats, error: S.colour.error });
window.qcView.side = open => { if (open !== undefined) setSide(open); return S.side; };
window.qcView.setRule = (k, lo, hi) => setRule(S.hists[k], lo, hi);
window.qcView.setCategory = (k, c, on) => setCategory(S.hists[k], c, on);
window.qcView.loaded = () => ({ edges: [...S.edges.keys()], cats: [...S.cats].map(([k, v]) => ({ column: k, values: v.names, error: v.error })) });
window.qcView.fails = () => S.sections.filter(s => chartFails(s).length).map(s => s.id);
window.qcView.dots = () => dotHits.map(d => ({ id: d.s.id, tile: d.tile.id, seg: segLabel(d.s), r: dotState.get(d.s.object)?.get(d.s)?.r, x: d.x, y: d.y, w: d.w, h: d.h, open: d.s === dotOpen }));
window.qcView.reveal = id => { const s = S.sections.find(x => x.id === id); if (s && s.wsize) reveal(s); };
window.qcView.group = levels => (levels ? setGroup(levels) : [...S.group]);

// ---- window.qcViewer: the JS API of the page (API_SPECS.md, sections 1 and 4) ---------------------------------------
// getState() / setState(patch) in the view-state JSON (names, not positions; thresholds as real values), the decision
// table, and read-only summaries (sections, one section, a histogram, a screenshot) - never per-cell data. The agent
// bridge (bridge.js) goes through this API only; so can any browser automation.
let startedResolve;
const startedP = new Promise(r => { startedResolve = r; });
const nextFrame = () => new Promise(r => schedule(r));
const round = (v, d = 4) => (v == null || !Number.isFinite(v) ? null : Number(v.toPrecision(d)));
// sections by tile id (e.g. "Skin_C1:table_cellpose") or by samplesheet id (all its segmentations)
function tilesFor(ids, segmentation = null) {
  if (!Array.isArray(ids) || !ids.length) throw new Error('give one or more section ids');
  const out = [];
  for (const id of ids) {
    let t = S.sections.filter(s => s.id === id);
    if (!t.length) t = S.sections.filter(s => s.object === id);
    if (!t.length) throw new Error(`unknown section ${id} (ids: ${[...new Set(S.sections.map(s => s.object))].slice(0, 20).join(', ')}…)`);
    if (segmentation) {
      t = t.filter(s => [segName(s), segLabel(s), s.table, s.segmentation].includes(segmentation));
      if (!t.length) throw new Error(`${id} has no segmentation ${segmentation}`);
    }
    out.push(...t);
  }
  return [...new Set(out)];
}
function firstVisible() { const s = shown.find(x => x.wy + x.wsize > cam.y + TOP); return s ? s.id : null; }
function sortOut() {
  const k = S.sort.key;
  return k.startsWith('median:') ? { by: 'median', metric: k.slice(7), dir: S.sort.dir } : { by: k === 'pct' ? 'pct_excluded' : k, dir: S.sort.dir };
}
// the metrics whose kept-cell medians are worth reporting: rules, score, sort, charts
function statMetrics() {
  const m = new Set(S.hists.filter(h => h.kind === 'num').map(h => h.metric));
  if (S.score.by === 'median' && S.score.metric) m.add(S.score.metric);
  if (S.sort.key.startsWith('median:')) m.add(S.sort.key.slice(7));
  for (const c of S.charts) for (const k of [c.x, c.y, c.color]) if (aggMetric(k)) m.add(aggMetric(k));
  return [...m].filter(x => S.metricNames.includes(x));
}
function sectionSummary(s, metrics = statMetrics()) {
  const e = sectionExcluded(s);
  const o = { id: s.id, cells: s.n ?? null, excluded: e.n, pct_excluded: e.n == null || !s.n ? null : round(100 * e.n / s.n) };
  if (e.n != null && !e.exact) o.excluded_at_least = true;          // the cell data of a rule is still loading
  if (S.segMode) { o.object = s.object; o.segmentation = segName(s); o.score = round(score(s)); o.best = S.best.has(s); }
  const med = {};
  for (const m of metrics) { const c = s.ready && keptCounts(s, m); const b = c && medianBucket(c); if (b != null) med[m] = round(bucketValue(m, b)); }
  if (Object.keys(med).length) o.median_kept = med;
  if (!s.ready) o.loaded = false;
  if (s.error) o.error = s.error;
  return o;
}
function totals() {
  let cells = 0, ex = 0;
  for (const s of S.sections) if (s.ready) { cells += s.n; ex += sectionExcluded(s).n || 0; }
  return { sections: S.sections.length, loaded: S.sections.filter(s => s.ready).length, cells, excluded: ex, pct_excluded: cells ? round(100 * ex / cells) : null };
}
function getState({ computed = true } = {}) {
  const st = {
    version: 1, dataset: { samplesheet: S.dataset.samplesheet },
    selected: S.selected?.id ?? null,
    view: { tiles_per_row: S.cols, first_visible: firstVisible(), sidebar: S.side, info: S.info, ...(S.segMode ? { best_only: S.bestOnly } : {}) },
    layers: { dapi: S.show.dapi, excluded: S.show.cells, colour: S.colour ? { kind: S.colour.kind, name: S.colour.name } : null },
    rules: currentRules().rules.map(r => (r.keep ? { ...r, keep: r.keep.map(v => (v == null ? null : round(v, 6))) } : r)),
    sort: sortOut(), score: { ...S.score }, group: [...S.group],
    charts: S.charts.map((c, k) => ({ id: `c${k + 1}`, type: 'bubble', x: c.x, y: c.y, color: c.color, ...(S.segMode ? { best: c.best } : {}),
      thresholds: Object.fromEntries(['x', 'y'].map(ax => { const t = c.thr[ax]; return [ax, t.on && Number.isFinite(t.value) ? { value: round(t.value, 6), bad: badSide(c[ax], t) } : null]; })) })),
  };
  if (computed) {
    const metrics = statMetrics();
    st.computed = { order: order.map(s => s.id), sections: Object.fromEntries(S.sections.map(s => { const o = sectionSummary(s, metrics); delete o.id; return [s.id, o]; })), totals: totals() };
    if (S.segMode) st.computed.best = S.sections.filter(s => S.best.has(s)).map(s => s.id);
  }
  return st;
}
// what can be set: metrics, columns, keys (for agents: names to choose from)
function options() {
  return {
    several_segmentations: S.segMode,
    metrics: [...S.metricNames].sort(), category_columns: catColumns(), colour_columns: obsColumns(),
    group_columns: groupColumns(), sort_by: ['name', 'cells', 'pct_excluded', ...(S.segMode ? ['score'] : []), 'median'],
    score_by: S.segMode ? ['pct_kept', 'kept', 'median'] : [], chart_keys: chartKeys(), chart_colours: chartKeys(true).filter(k => !chartKeys().includes(k)),
    samplesheet_columns: S.dataset.columns, sections: S.sections.length, objects: new Set(S.sections.map(s => s.object)).size,
  };
}
async function setRules(rules) {
  if (!Array.isArray(rules)) throw new Error('rules must be a list');
  const cats = catColumns(), seen = new Set();
  for (const r of rules) {
    if (!r || !r.metric) throw new Error('every rule needs a metric');
    if (!S.metricNames.includes(r.metric) && !cats.includes(r.metric)) throw new Error(`unknown metric or column ${r.metric} (metrics: ${S.metricNames.join(', ')}; categories: ${cats.join(', ')})`);
    if (seen.has(r.metric)) throw new Error(`two rules for ${r.metric}`); seen.add(r.metric);
    if (r.sections != null && r.sections !== 'all') throw new Error('rules apply to "all" sections for now');
  }
  for (const h of [...S.hists]) if (!seen.has(h.metric)) removePlot(S.plots.find(p => p.h === h));
  for (const r of rules) {
    let h = S.hists.find(x => x.metric === r.metric);
    if (!h) { if (!S.side) setSide(true); h = addHist(r.metric, { dir: r.dir, color: r.color }); }
    if (r.color) h.color = r.color;
    if (r.bars != null) { if (![10, 100, 1000].includes(Number(r.bars))) throw new Error('bars: 10, 100 or 1000'); h.level = Number(r.bars); }
    if (r.best) { if (!['none', 'remove'].includes(r.best)) throw new Error('rule best: none or remove'); h.best = r.best; }
    if (h.kind === 'cat') {
      await loadCategory(h.metric);
      const cat = S.cats.get(h.metric); if (cat.error) throw new Error(cat.error);
      const ex = (r.exclude || []).map(String), bad = ex.filter(x => !cat.index.has(x));
      if (bad.length) throw new Error(`${h.metric} has no value ${bad.join(', ')} (values: ${cat.names.join(', ')})`);
      const want = new Set(ex.map(x => cat.index.get(x)));
      for (let c = 0; c < cat.names.length; c++) setCategory(h, c, want.has(c));
    } else {
      if (r.exclude) throw new Error(`${h.metric} is a number: use keep [min, max], not exclude`);
      await ensureCounts(h.metric);
      const [kmin, kmax] = r.keep || [null, null];
      const num = v => { const x = Number(v); if (!Number.isFinite(x)) throw new Error(`threshold ${v} is not a number`); return x; };
      const dir = r.dir || (kmin != null && kmax != null ? 'both' : kmax != null ? 'above' : 'below');
      if (!['below', 'above', 'both'].includes(dir)) throw new Error('dir: below, above or both');
      const lo = dir === 'above' || kmin == null ? 0 : bucketOf(h.metric, num(kmin));
      const hi = dir === 'below' || kmax == null ? N_BUCKETS : bucketOf(h.metric, num(kmax));
      if (lo == null || hi == null) throw new Error(`no bucket edges for ${h.metric}`);
      if (lo > hi) throw new Error(`min ${kmin} is above max ${kmax}`);
      h.dir = dir; setRule(h, lo, hi);
      await loadMetric(h.metric);
    }
  }
  renderPlots(); renderSettingsIfOpen(); renderSortOptions(); requestSort();
}
function setCharts(charts) {
  if (!Array.isArray(charts)) throw new Error('charts must be a list');
  const keys = chartKeys(), ckeys = chartKeys(true);
  for (const c of charts) {
    for (const ax of ['x', 'y']) if (c[ax] != null && !keys.includes(c[ax])) throw new Error(`chart ${ax}: unknown key ${c[ax]} (keys: ${keys.join(', ')})`);
    if (c.color != null && !ckeys.includes(c.color)) throw new Error(`chart color: unknown key ${c.color}`);
    if (c.best != null && !['colour', 'remove', 'none'].includes(c.best)) throw new Error('chart best: colour, remove or none');
  }
  for (const p of S.plots.filter(x => x.type === 'chart')) removePlot(p);
  for (const spec of charts) {
    if (!S.side) setSide(true);
    const c = addPlot('chart', { x: spec.x, y: spec.y, color: spec.color, best: spec.best });
    for (const ax of ['x', 'y']) {
      const t = spec.thresholds?.[ax];
      if (t && Number.isFinite(Number(t.value))) c.thr[ax] = { on: true, value: Number(t.value), bad: t.bad === 'low' || t.bad === 'high' ? t.bad : null };
    }
  }
  renderPlots(); requestSort();
}
async function setSortSpec(sp) {
  const by = sp.by || sortOut().by, dir = sp.dir || S.sort.dir;
  if (!['asc', 'desc'].includes(dir)) throw new Error('dir: asc or desc');
  let key;
  if (by === 'median') {
    if (!S.metricNames.includes(sp.metric)) throw new Error(`sort by median: unknown metric ${sp.metric}`);
    key = `median:${sp.metric}`;
  } else if (['name', 'cells', 'pct_excluded'].includes(by) || (by === 'score' && S.segMode)) key = by === 'pct_excluded' ? 'pct' : by;
  else throw new Error(`sort by: ${options().sort_by.join(', ')}`);
  S.sort = { key, dir };
  renderSortOptions(); renderSortDir();
  if (by === 'median') { await ensureCounts(sp.metric); await loadMetric(sp.metric); }
  applySort(); writeURL();
}
let stateCalls = 0; // setState calls in progress (the page doesn't reload during one)
async function setState(p = {}) {
  stateCalls++;
  try { return await setStateNow(p); } finally { stateCalls--; }
}
async function setStateNow(p) {
  await startedP;
  if (!p || typeof p !== 'object') throw new Error('setState takes a view-state object (API_SPECS.md)');
  if (p.version != null && p.version !== 1) throw new Error(`view-state version ${p.version} is not supported (1)`);
  if (p.dataset?.samplesheet && S.dataset.samplesheet && p.dataset.samplesheet !== S.dataset.samplesheet) throw new Error(`this page shows ${S.dataset.samplesheet}, not ${p.dataset.samplesheet}`);
  const v = p.view || {};
  if (p.group) {
    const cols = groupColumns(), bad = p.group.filter(c => !cols.includes(c));
    if (bad.length) throw new Error(`can't group by ${bad.join(', ')} (columns: ${cols.join(', ')})`);
    setGroup(p.group);
  }
  if (p.score && !S.segMode && p.score.by === 'pct_kept') { /* the default; nothing to set with one segmentation */ }
  else if (p.score) {
    if (!S.segMode) throw new Error('the segmentation score is for several segmentations per section');
    if (!['pct_kept', 'kept', 'median'].includes(p.score.by)) throw new Error('score by: pct_kept, kept or median');
    if (p.score.by === 'median' && !S.metricNames.includes(p.score.metric)) throw new Error(`score: unknown metric ${p.score.metric}`);
    if (p.score.by !== S.score.by || (p.score.metric ?? null) !== S.score.metric) { await setScore(p.score.by, p.score.metric); renderScoreOptions(); }
  }
  if ('best_only' in v) { if (!S.segMode) throw new Error('best_only is for several segmentations per section'); S.bestOnly = !!v.best_only; $('bestOnly').checked = S.bestOnly; applySort(); }
  if (p.rules) await setRules(p.rules);
  if (p.charts) setCharts(p.charts);
  if (p.sort) await setSortSpec(p.sort);
  if (p.layers) {
    const L = p.layers;
    if ('dapi' in L) { S.show.dapi = !!L.dapi; $('showDapi').checked = S.show.dapi; }
    if ('excluded' in L) { S.show.cells = !!L.excluded; $('showCells').checked = S.show.cells; }
    if ('colour' in L) {
      const c = L.colour;
      if (!c) { if (S.colour) await setColour(null); }
      else {
        if (c.kind === 'obs' && !obsColumns().includes(c.name)) throw new Error(`no obs column ${c.name}`);
        if (c.kind === 'gene') { await loadGeneNames(); if (!S.genes.includes(c.name)) throw new Error(`no gene ${c.name} in the tables' var`); }
        if (!['obs', 'gene'].includes(c.kind)) throw new Error('colour kind: obs or gene');
        if (S.colour?.kind !== c.kind || S.colour?.name !== c.name) await setColour({ kind: c.kind, name: c.name });
        if (S.colour?.error) throw new Error(S.colour.error);
      }
    }
    schedule();
  }
  if ('sidebar' in v && !!v.sidebar !== S.side) setSide(!!v.sidebar);
  if ('info' in v && !!v.info !== S.info) setInfo(!!v.info);
  if (v.tiles_per_row != null) { const n = Number(v.tiles_per_row); if (!(n >= 1 && n <= 16)) throw new Error('tiles_per_row: 1 to 16'); setCols(Math.round(n)); }
  applySort();
  if ('selected' in p) {
    if (p.selected == null) select(null);
    else {
      const tiles = tilesFor([p.selected]).filter(s => order.includes(s));
      if (!tiles.length) throw new Error(`${p.selected} isn't shown (best segmentation only?)`);
      S.sel = new Set(tiles); S.anchor = tiles[0]; S.selected = tiles[0]; selectionChanged(); reveal(tiles[0]);
    }
  }
  if (v.first_visible) {
    const s = tilesFor([v.first_visible]).find(x => order.includes(x));
    if (s) { cam.y = s.wy - LABEL_H - TOP + 8; clampScroll(); }
  }
  writeURL(); updateToolbarTitles(); await nextFrame();
  return getState();
}
// all sections (tiles) in display order, then the hidden ones (best only)
function sectionsList() {
  const metrics = statMetrics(), shownSet = new Set(order);
  return [...order, ...S.sections.filter(s => !shownSet.has(s))].map(s => ({ ...sectionSummary(s, metrics), shown: shownSet.has(s), decision: sectionDecision(s.object), meta: s.meta }));
}
async function sectionInfo(id) {
  await startedP;
  const tiles = tilesFor([id]);
  return tiles.map(s => {
    const o = { ...sectionSummary(s, [...new Set([...statMetrics(), ...S.metricNames.filter(m => s.counts.has(m))])]), shown: order.includes(s), meta: s.meta, path: s.path,
                um_per_px: s.umPerPx ?? null, decision: sectionDecision(s.object), decision_rows: decisionRows(s.object).map(r => ({ ...r })) };
    const fails = chartFails(s); if (fails.length) o.overview_thresholds_failed = fails;
    return o;
  });
}
const QS = [0.01, 0.05, 0.25, 0.5, 0.75, 0.95, 0.99];
function quantiles(metric, c) {
  const total = sum(c); if (!total) return null;
  const out = {}; let acc = 0, k = 0;
  for (let b = 0; b < N_BUCKETS && k < QS.length; b++) { acc += c[b]; while (k < QS.length && acc >= QS[k] * total) { out[`p${Math.round(QS[k] * 100)}`] = round(bucketValue(metric, b)); k++; } }
  return out;
}
async function histogram(metric, { bins = 20, sections = null } = {}) {
  await startedP;
  const tiles = sections ? tilesFor(sections) : S.sections.filter(s => s.ready);
  const rule = getState({ computed: false }).rules.find(r => r.metric === metric) || null;
  if (S.metricNames.includes(metric)) {
    await ensureCounts(metric); await loadMetric(metric);
    const e = S.edges.get(metric), nb = Math.max(1, Math.min(100, Math.round(bins))), all = new Float64Array(N_BUCKETS), kept = new Float64Array(N_BUCKETS);
    for (const s of tiles) { const c = s.counts.get(metric); if (!c) continue; const k = keptCounts(s, metric) || c; for (let b = 0; b < N_BUCKETS; b++) { all[b] += c[b]; kept[b] += k[b]; } }
    const per = N_BUCKETS / nb, out = [];
    for (let i = 0; i < nb; i++) { const b0 = Math.round(i * per), b1 = Math.round((i + 1) * per); out.push({ from: round(e[b0]), to: round(e[b1]), cells: countsWithin(all, b0, b1), kept: countsWithin(kept, b0, b1) }); }
    return { metric, kind: 'number', scale: S.scales.get(metric) ?? null, sections: tiles.length, range: [round(e[0]), round(e[N_BUCKETS])],
             cells: sum(all), kept: sum(kept), quantiles: { all: quantiles(metric, all), kept: quantiles(metric, kept) }, rule, bins: out,
             note: 'values are 1,000-bucket midpoints (DATA_SPECS.md); cells without a value are not counted' };
  }
  if (catColumns().includes(metric)) {
    await loadCategory(metric);
    const cat = S.cats.get(metric); if (cat.error) throw new Error(cat.error);
    const all = new Float64Array(cat.names.length), kept = new Float64Array(cat.names.length);
    for (const s of tiles) { const c = s.counts.get(metric), k = keptCounts(s, metric); if (!c) continue; for (let i = 0; i < cat.names.length; i++) { all[i] += c[i]; kept[i] += k ? k[i] : c[i]; } }
    return { metric, kind: 'categories', sections: tiles.length, rule, values: cat.names.map((name, i) => ({ value: name, cells: all[i], kept: kept[i] })) };
  }
  throw new Error(`unknown metric or column ${metric}`);
}
// the grid (WebGL + labels) as a JPEG, at most maxWidth px wide; read right after a frame is drawn
function screenshot({ maxWidth = 1280 } = {}) {
  return new Promise((resolve, reject) => schedule(() => {
    try {
      const gl = $('gl'), ov = $('overlay'), f = Math.min(1, maxWidth / gl.width);
      const c = document.createElement('canvas'); c.width = Math.round(gl.width * f); c.height = Math.round(gl.height * f);
      const g = c.getContext('2d'); g.fillStyle = '#111'; g.fillRect(0, 0, c.width, c.height);
      g.drawImage(gl, 0, 0, c.width, c.height); g.drawImage(ov, 0, 0, c.width, c.height);
      resolve({ mime: 'image/jpeg', width: c.width, height: c.height, data: c.toDataURL('image/jpeg', 0.85).split(',')[1] });
    } catch (err) { reject(err); }
  }));
}
// Annotate (decisions.csv): apply_rule (the current rules, one row per segmentation), discard, resegment or reset; the
// page asks the user before a non-empty decision is replaced, as for the context menu.
async function decide({ sections, action, segmentation = null } = {}) {
  await startedP;
  if (action === 'exclude') action = 'discard'; // the older name
  if (!['apply_rule', 'discard', 'resegment', 'reset'].includes(action)) throw new Error('action: apply_rule, discard, resegment or reset');
  const flagged = Array.isArray(sections) && sections.length === 1 && sections[0] === 'flagged';
  const tiles = flagged ? flaggedTiles() : tilesFor(sections, segmentation);
  if (flagged && !tiles.length) throw new Error('no flagged tiles (none on the bad side of an Overview threshold)');
  const hidden = tiles.filter(s => !order.includes(s));
  if (hidden.length) throw new Error(`not shown, so not decidable (best segmentation only): ${hidden.map(s => s.id).join(', ')}`);
  if (action === 'apply_rule' && S.segMode && !segmentation && !flagged) {
    const multi = sections.filter(id => !S.sections.some(s => s.id === id) && S.sections.filter(s => s.object === id).length > 1);
    if (multi.length) throw new Error(`${multi.join(', ')}: several segmentations; pass segmentation (${[...new Set(S.sections.filter(s => s.object === multi[0]).map(segName))].join(', ')}) or tile ids`);
  }
  const unsavedBefore = D.unsaved;
  const ok = action === 'apply_rule' ? await applyRule(tiles) : action === 'reset' ? await resetTiles(tiles) : await decideSections(tiles, action);
  const ids = new Set(tiles.map(s => s.object));
  const rows = D.rows.filter(r => ids.has(r.id)).map(r => ({ ...r }));
  if (ok === false) return { done: false, reason: D.unsaved && !unsavedBefore ? D.status : 'the user cancelled (confirmation)', rows };
  return { done: true, rows, saved: !D.unsaved, ...(action === 'apply_rule' ? { rules: currentRules().text } : {}) };
}
// undo of an agent's decision: the rows as they were (saved like any change; the server keeps a backup)
async function restoreDecisions(rows) {
  D.rows = rows.map(r => ({ id: r.id, decision: readDecision(r.decision), rule_set: r.rule_set || '' }));
  decisionsChanged();
  return saveDecisions();
}
window.qcViewer = {
  version: 1,
  ready: () => startedP,
  getState, setState: patch => setState(patch), options,
  sections: async () => { await startedP; return sectionsList(); },
  section: sectionInfo, histogram, screenshot, decide, restoreDecisions,
  getDecisions: () => ({ rows: D.rows.map(r => ({ ...r })), csv: toCSV(), status: D.status }),
  // annotations (notes, tags) come later (API_SPECS.md section 3)
  getAnnotations: () => ({ version: 1, dataset: { samplesheet: S.dataset.samplesheet }, tags: [], sections: {} }),
  setAnnotation: async () => { throw new Error('annotations (notes, tags) are not available yet (API_SPECS.md section 3)'); },
};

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
  if (S.side) { S.hists.forEach(drawHist); S.charts.forEach(drawChart); }
  updateToolbarTitles();
  const cbs = afterFrame.splice(0); cbs.forEach(fn => fn());
}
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
    for (const a of s.layerCache.values()) typed += (a.mean || a.cat)?.byteLength || 0;
  }
  return { typedArraysMB: +(typed / 2 ** 20).toFixed(1), gpuTexturesMB: +(gpu.texBytes / 2 ** 20).toFixed(1),
           jsHeapMB: performance.memory ? +(performance.memory.usedJSHeapSize / 2 ** 20).toFixed(1) : null };
}

// ---- dataset -----------------------------------------------------------------------------------------------------
// Without parameters the dataset is the site's own sections.json (scripts/build_app.py), with sdata/<id>/ next to it.
// ?samplesheet=<URL> loads it from a URL instead (the website, #39): either a sections.json, or a CSV samplesheet with
// id, path (the SpatialData's URL, relative to the CSV) and any metadata columns. The tables of each section are read
// from the optional `tables` column (names separated by spaces or ;) or from the consolidated metadata in its root
// zarr.json (tables with uns/qc_viewer). print(sdata) for the (i) panel is <path>/viewer_repr.txt (export_viewer_data.py
// copies it; if it is missing the panel asks for a re-run). The page only fetches from these URLs; nothing is sent anywhere.
// Without ?samplesheet= and without a sections.json next to the page (the website on GitHub Pages), the page opens the
// public demo. A page served by lightbox launch / build_app.py always has its sections.json, so local use is unchanged.
const DEMO_SAMPLESHEET = 'https://luisheinzlmeier.github.io/lightbox-demo/samplesheet.csv';
S.remote = new URL(location.href).searchParams.get('samplesheet');
async function loadDataset() {
  const local = d => new URL(`sdata/${encodeURIComponent(d.sdata || d.id)}/`, location.href).href;
  if (!S.remote) {
    const r = await fetch('sections.json');
    if (r.ok) return { doc: await r.json(), base: local };
    if (r.status !== 404) throw new Error(`sections.json: ${r.status}`);
    S.remote = DEMO_SAMPLESHEET; // not in the address bar: the plain site URL keeps opening the demo
  }
  const url = new URL(S.remote, location.href);
  const r = await fetch(url);
  if (!r.ok) throw new Error(`samplesheet ${url.href}: ${r.status}`);
  const text = await r.text();
  if (/^\s*[[{]/.test(text)) { // sections.json: sdata/<id>/ (or an entry's url) relative to it
    const doc = JSON.parse(text);
    if (!Array.isArray(doc)) doc.samplesheet = url.href;
    return { doc, base: d => new URL(d.url || `sdata/${encodeURIComponent(d.sdata || d.id)}/`, url).href };
  }
  const [head, ...rows] = parseCSV(text);
  const ix = c => head.indexOf(c);
  if (ix('id') < 0 || ix('path') < 0) throw new Error(`samplesheet ${url.href} needs the columns id and path`);
  const extra = head.filter(c => !['id', 'path', 'tables'].includes(c));
  const sections = [], ids = [];
  await Promise.all(rows.map(async (row, k) => {
    const id = row[ix('id')], dir = new URL(row[ix('path')].replace(/\/?$/, '/'), url).href;
    ids[k] = id;
    let tables = ix('tables') >= 0 ? (row[ix('tables')] || '').split(/[\s;]+/).filter(Boolean) : [];
    if (!tables.length) {
      const root = await fetch(new URL('zarr.json', dir)).then(x => (x.ok ? x.json() : null)).catch(() => null);
      const keys = Object.keys(root?.consolidated_metadata?.metadata || {});
      tables = keys.map(p => p.match(/^tables\/([^/]+)\/uns\/qc_viewer$/)?.[1]).filter(Boolean).sort();
    }
    if (!tables.length) tables = ['table'];
    const meta = Object.fromEntries(extra.map(c => [c, row[ix(c)] ?? '']));
    sections[k] = tables.length === 1 && tables[0] === 'table'
      ? [{ id, name: id, path: dir, meta, url: dir, repr: 'viewer_repr.txt' }]
      : tables.map(t => ({ id: `${id}:${t}`, name: `${id} · ${t}`, path: dir, meta, url: dir, sdata: id, table: t, object: id, segmentation: t, repr: 'viewer_repr.txt' }));
  }));
  return { doc: { samplesheet: url.href, columns: extra, ids, sections: sections.flat() }, base: d => d.url };
}

// ---- start -------------------------------------------------------------------------------------------------------
async function start() {
  // sections.json from scripts/build_app.py: {samplesheet, columns, sections: [{id, name, path, meta, ...}]} (or a plain
  // list). With several segmentations per object an entry also has sdata (the link name), table, object, segmentation.
  const { doc, base } = await loadDataset();
  const list = Array.isArray(doc) ? doc : doc.sections;
  S.dataset = { samplesheet: doc.samplesheet || null, columns: doc.columns || [] };
  D.ids = doc.ids || [...new Set(list.map(d => d.object || d.sdata || d.id))];
  const objects = [...new Set(list.map(d => d.object || d.sdata || d.id))];
  S.sections = list.map((d, k) => ({
    slot: k, id: d.id, name: d.name || d.id, path: d.path, meta: d.meta || {}, base: base(d),
    table: d.table || 'table', object: d.object || d.sdata || d.id, objIdx: objects.indexOf(d.object || d.sdata || d.id),
    segmentation: d.segmentation, label: d.label, repr: d.repr,
    ready: false, metrics: new Map(), keptList: [], counts: new Map(), dirty: [], dirtyFlag: new Uint8Array(TILE * TILE), layerCache: new Map(),
  }));
  S.segMode = list.some(d => d.segmentation);
  for (const obj of objects) { // labels missing (a CSV samplesheet from a URL, an older sections.json, one table): the same rule
    const segs = S.sections.filter(s => s.object === obj);
    if (!segs.length || segs.every(s => s.label)) continue;
    const labels = segmentationLabels(segs.map(s => s.table));
    for (const s of segs) { s.label = labels.get(s.table); if (s.name === `${s.object} · ${s.table}`) s.name = `${s.object} · ${s.label}`; }
  }
  S.sections.forEach(segColor); // one fixed colour per segmentation name, in sections.json order
  if (S.segMode) {
    document.body.classList.add('seg');
    for (const h of document.querySelectorAll('#side h2')) h.textContent = h.textContent.replace(/^Sections$/, 'Segmentations');
  }
  gpu.init(S.sections.length);
  S.cols = Math.min(16, Math.max(2, Math.round(Math.sqrt(S.sections.length * stageSize().width / stageSize().height))));
  // start: only the grid and the toolbar; the sidebar is closed and has no plots until "+" adds one
  const url = readURL();
  document.body.classList.add('noside', 'noinfo');
  applySort(); fit(); layout();
  await Promise.all(visibleFirst().map(s => limit(() => loadSection(s).catch(err => { s.error = err.message; }))));
  await loadDecisions();
  renderSortOptions(); S.group = S.group.filter(c => groupColumns().includes(c)); renderGroupPopover(); if (S.segMode) renderScoreOptions(); applySort();
  S.started = true; startedResolve();
  if (url.side) setSide(true);
  if (url.info) setInfo(true);
  if (url.layer) setColour(url.layer);
  if (S.sort.key.startsWith('median:') && S.metricNames.includes(S.sort.key.slice(7))) { // sort from the URL by a metric's median
    const m = S.sort.key.slice(7); ensureCounts(m).then(() => loadMetric(m)).then(() => requestSort());
  }
  writeURL();
  await restoreAfterReload();
  if (doc.precomputing) watchSections(list);
  schedule(() => { perf.firstTilesMs = perf.startupMs = performance.now(); });
}
// lightbox launch precomputes the missing sections in the background (sections.json: pending, precomputing) and adds
// each one to sections.json when it is ready. The page then reloads itself and keeps its view state (getState ->
// sessionStorage -> setState, and the scroll position); the agent bridge reconnects on its own after a reload.
let pointersDown = 0;
window.addEventListener('pointerdown', () => { pointersDown++; }, true);
window.addEventListener('pointerup', () => { pointersDown = Math.max(0, pointersDown - 1); }, true);
window.addEventListener('pointercancel', () => { pointersDown = 0; }, true);
const busy = () => pointersDown > 0 || stateCalls > 0 || D.unsaved || menu.style.display === 'block'
  || /^(INPUT|SELECT|TEXTAREA)$/.test(document.activeElement?.tagName || '')
  || [...document.querySelectorAll('#toolbar [data-pop]')].some(b => b.getAttribute('aria-expanded') === 'true');
function watchSections(list) {
  const ids = JSON.stringify(list.map(d => d.id));
  const timer = setInterval(async () => {
    let doc;
    try { doc = await (await fetch('sections.json', { cache: 'no-store' })).json(); } catch { return; }
    if (JSON.stringify((doc.sections || []).map(d => d.id)) !== ids) { clearInterval(timer); reloadKeepingView(); }
    else if (!doc.precomputing) clearInterval(timer);
  }, 3000);
}
function reloadKeepingView() {
  if (busy()) { setTimeout(reloadKeepingView, 1000); return; } // not while the user drags, types or has a menu open
  try { sessionStorage.setItem('lb-reload', JSON.stringify({ state: getState({ computed: false }), y: cam.y })); } catch { /* private mode */ }
  location.reload();
}
async function restoreAfterReload() {
  let saved = null;
  try { saved = JSON.parse(sessionStorage.getItem('lb-reload') || 'null'); sessionStorage.removeItem('lb-reload'); } catch { return; }
  if (!saved) return;
  const { first_visible, ...view } = saved.state.view || {}; // the scroll position is restored as it was instead
  try { await setState({ ...saved.state, view }); } catch (err) { console.warn('view state not restored:', err.message); }
  layout(); cam.y = saved.y ?? -TOP; clampScroll(); schedule();
}
start().catch(err => { $('status').textContent = `Could not load: ${err.message}`; console.error(err); });
