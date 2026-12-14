// Reads the precomputed viewer data of a section (DATA_SPECS.md) with zarrita and does the per-cell work off the main
// thread. Every request carries the section's absolute base URL (…/sdata/<id>/) and its table (one per segmentation,
// default 'table'); results are transferred, not copied.
import * as zarr from 'https://cdn.jsdelivr.net/npm/zarrita@0.7.5/+esm';

const N_BUCKETS = 1000, MISSING = 65535;

async function readArray(base, path) {
  const store = new zarr.FetchStore(base);
  const node = await zarr.open.v3(zarr.root(store).resolve(path), { kind: 'array' });
  return (await zarr.get(node)).data;
}

// The path of an image element's full-resolution level, from its multiscales metadata (OME-NGFF 0.4 / 0.5): spatialdata
// up to 0.7 writes "0", newer versions "s0". One request per section and image; "0" if the metadata can't be read.
const levelPaths = new Map();
function level0(base, image) {
  const k = `${base}images/${image}`;
  if (!levelPaths.has(k)) levelPaths.set(k, fetch(`${k}/zarr.json`).then(r => (r.ok ? r.json() : null)).then(j => {
    const a = j?.attributes || {}, ms = (a.ome || a).multiscales;
    return ms?.[0]?.datasets?.[0]?.path || '0';
  }).catch(() => '0'));
  return levelPaths.get(k);
}

// Morton index of a 128² pixel -> row-major index (y * 128 + x).
const compact = v => {
  v &= 0x55555555; v = (v | (v >>> 1)) & 0x33333333; v = (v | (v >>> 2)) & 0x0f0f0f0f;
  v = (v | (v >>> 4)) & 0x00ff00ff; return (v | (v >>> 8)) & 0x0000ffff;
};

const handlers = {
  // Start-up: the pixel of every cell and the 128² preview. n_cells per 128² pixel comes from a counting pass.
  async section({ base, table }) {
    const [key, preview] = await Promise.all([readArray(base, `tables/${table}/obs/viewer_cell_key`), level0(base, 'viewer_preview').then(p => readArray(base, `images/viewer_preview/${p}`))]);
    const keys = key instanceof Uint32Array ? key : Uint32Array.from(key);
    const nCells = new Uint32Array(128 * 128);
    for (let i = 0; i < keys.length; i++) {
      const m = keys[i] >>> 6;
      nCells[compact(m >>> 1) * 128 + compact(m)] += 1;
    }
    const prev = preview instanceof Uint8Array ? preview : Uint8Array.from(preview);
    return { result: { key: keys, nCells, preview: prev }, transfer: [keys.buffer, nCells.buffer, prev.buffer] };
  },
  // The stored histogram of one metric in this section (null if the section doesn't have the metric).
  async counts({ base, table, metric }) {
    try {
      const c = await readArray(base, `tables/${table}/uns/qc_viewer/metrics/${metric}/counts`);
      const counts = Uint32Array.from(c);
      return { result: { counts }, transfer: [counts.buffer] };
    } catch { return { result: { counts: null } }; }
  },
  // One obs column, for a colour layer or a flag / category filter: {kind: 'num', values} (bool -> 0/1, nullable -> NaN
  // where masked) or {kind: 'cat', codes, categories}. Text columns can't be shown.
  async column({ base, table, name }) {
    const dir = `tables/${table}/obs/${name}`;
    const meta = await (await fetch(`${base}${dir}/zarr.json`)).json();
    const enc = meta.attributes?.['encoding-type'];
    if (enc === 'categorical') {
      const [codes, cats] = await Promise.all([readArray(base, `${dir}/codes`), readArray(base, `${dir}/categories`)]);
      const c = Int32Array.from(codes);
      return { result: { kind: 'cat', codes: c, categories: Array.from(cats, String) }, transfer: [c.buffer] };
    }
    if (enc === 'string-array') throw new Error(`${name} is a text column`);
    let raw, mask = null;
    if (enc?.startsWith('nullable')) [raw, mask] = await Promise.all([readArray(base, `${dir}/values`), readArray(base, `${dir}/mask`)]);
    else if (meta.node_type === 'array') raw = await readArray(base, dir);
    else throw new Error(`${name}: not supported (${enc})`);
    const n = raw.length, values = new Float32Array(n), get = typeof raw.get === 'function' && !ArrayBuffer.isView(raw) ? i => raw.get(i) : i => raw[i];
    for (let i = 0; i < n; i++) values[i] = mask && (typeof mask.get === 'function' ? mask.get(i) : mask[i]) ? NaN : Number(get(i));
    return { result: { kind: 'num', values }, transfer: [values.buffer] };
  },
  // The gene names of a table (var/_index); empty without var.
  async genes({ base, table }) {
    try { return { result: { names: Array.from(await readArray(base, `tables/${table}/var/_index`), String) } }; } catch { return { result: { names: [] } }; }
  },
  // One gene's per-cell expression from the table's X: CSR (reads indptr, indices and data, then picks the column),
  // CSC (reads only that column's slice) or a dense array (reads the column). null if the table hasn't the gene.
  async gene({ base, table, name }) {
    let names; try { names = Array.from(await readArray(base, `tables/${table}/var/_index`), String); } catch { return { result: null }; }
    const j = names.indexOf(name); if (j < 0) return { result: null };
    const meta = await (await fetch(`${base}tables/${table}/X/zarr.json`)).json();
    const enc = meta.attributes?.['encoding-type'], [nRows] = meta.attributes?.shape || meta.shape;
    const values = new Float32Array(nRows);
    if (enc === 'csr_matrix') {
      const [indptr, indices, data] = await Promise.all(['indptr', 'indices', 'data'].map(k => readArray(base, `tables/${table}/X/${k}`)));
      for (let r = 0; r < nRows; r++) for (let k = indptr[r], e = indptr[r + 1]; k < e; k++) if (indices[k] === j) { values[r] = data[k]; break; }
    } else if (enc === 'csc_matrix') {
      const indptr = await readArray(base, `tables/${table}/X/indptr`), store = new zarr.FetchStore(base);
      const sl = zarr.slice(Number(indptr[j]), Number(indptr[j + 1]));
      const open = k => zarr.open.v3(zarr.root(store).resolve(`tables/${table}/X/${k}`), { kind: 'array' });
      const [rows, data] = await Promise.all(['indices', 'data'].map(async k => (await zarr.get(await open(k), [sl])).data));
      for (let k = 0; k < rows.length; k++) values[rows[k]] = data[k];
    } else {
      const store = new zarr.FetchStore(base), node = await zarr.open.v3(zarr.root(store).resolve(`tables/${table}/X`), { kind: 'array' });
      const col = (await zarr.get(node, [null, j])).data; for (let r = 0; r < nRows; r++) values[r] = Number(col[r]);
    }
    return { result: { kind: 'num', values }, transfer: [values.buffer] };
  },
  async edges({ base, table, metric }) {
    const e = Float32Array.from(await readArray(base, `tables/${table}/uns/qc_viewer/metrics/${metric}/edges`));
    return { result: { edges: e }, transfer: [e.buffer] };
  },
  // Selecting a metric: the bucket of every cell, then a counting sort -> starts[1001] (+ missing at the end) and
  // order[n] (cell indices grouped by bucket).
  async metric({ base, table, metric }) {
    let raw;
    try { raw = await readArray(base, `tables/${table}/obs/${metric}__bucket`); } catch { return { result: { bucket: null } }; }
    const bucket = raw instanceof Uint16Array ? raw : Uint16Array.from(raw);
    const n = bucket.length;
    const starts = new Uint32Array(N_BUCKETS + 2); // [0..999] buckets, [1000] missing, [1001] = n
    for (let i = 0; i < n; i++) { const b = bucket[i]; starts[(b === MISSING ? N_BUCKETS : b) + 1] += 1; }
    for (let b = 0; b <= N_BUCKETS; b++) starts[b + 1] += starts[b];
    const next = starts.slice(0, N_BUCKETS + 1);
    const order = new Uint32Array(n);
    for (let i = 0; i < n; i++) { const b = bucket[i]; order[next[b === MISSING ? N_BUCKETS : b]++] = i; }
    return { result: { bucket, starts, order }, transfer: [bucket.buffer, starts.buffer, order.buffer] };
  },
};

self.onmessage = async ({ data: { id, type, ...args } }) => {
  const t0 = performance.now();
  try {
    const { result, transfer = [] } = await handlers[type](args);
    self.postMessage({ id, ok: true, result, ms: performance.now() - t0 }, transfer);
  } catch (err) {
    self.postMessage({ id, ok: false, error: String(err?.message || err) });
  }
};
