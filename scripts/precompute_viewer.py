"""Precompute what the WebGL viewer (app/) needs (`lightbox precompute`).

usage:
  precompute_viewer.py SAMPLESHEET.csv [--precompute-dir DIR] [--force] [--only ID ...] [--dry-run]
                       [--tables TABLE ...] [--metrics COLUMN ...] [--image NAME]
  precompute_viewer.py SAMPLESHEET.csv | SDATA [SDATA ...] --into-sdata --backup-dir DIR

Default output: a precompute folder next to the samplesheet (<samplesheet folder>/lightbox/<id>/ and <id>.json), never the
SpatialData; sections whose precompute is up to date are skipped (see "precompute folder" below and docs/DEVELOPMENT.md).
<id>/viewer_repr.txt is print(sdata) of the section (the associated Zarr store as its folder name only, no absolute
path), shown in the viewer's (i) panel; an up-to-date entry without it gets it on the next run.
--into-sdata writes into each SpatialData instead (add-only, backup first; --undo takes it out again).

Found by itself (the flags override):
  segmentations  every table whose region is a shapes or labels element and that has obsm/spatial, except tables of
                 nucleus_boundaries_<method>; one tile each, named as in RFC 6: table_<method> -> <method> (vendor,
                 proseg, ...), any other table -> unknown, unknown 2, ... (--tables)
  QC metrics     numeric obs columns (see "Metrics" below) (--metrics: only these)
  preview image  morphology_focus, else morphology_mip, else the first image with a channel named DAPI, else the
                 first image; the DAPI channel (by name, else channel 0) (--image)
  SpoQC          images/spoqc_maps and labels/spoqc_mask*, if present

Everything below is done per table (tables/<TABLE>/obs, tables/<TABLE>/uns/qc_viewer); the bucket edges are shared
over all tables of all sections, so their histograms are comparable, and the tables of one section share one grid
extent (over all their centroids) and one set of 128² layers. The summary also names the table, its region and, if
the table has uns["segmentation"] = {name, synthetic, description}, that.

Pass 1 (read-only, over ALL given sections): the global min/max of every numeric QC metric, so the bucket edges
are identical in every section. Pass 2 (per section, or only the --only sections):
  obs["viewer_cell_key"]   uint32  Z-curve (Morton) key of the cell centroid on a 1024x1024 grid over the section
                                   extent (x in the even bits). key >> 2 = 512² pixel, key >> 6 = 128² pixel.
  obs["<metric>__bucket"]  uint16  bucket 0..999 on the metric's fixed edges, 65535 = no value (NaN).
  obs["spoqc_mean_hqcr_hqtr_hqpr"] float32, the mean of spoqc_hqcr_mean, spoqc_hqtr_mean and spoqc_hqpr_mean (NaN if
                                   any is missing), a metric like the others.
  uns["qc_viewer"]         {version, n_buckets, missing, grid: {size, extent}, metric_names,
                            metrics: {<m>: {scale, min, max, edges float32[1001], counts uint32[1000], n_missing}}}
                           plus a compact JSON copy without edges/counts in the group's "summary" attribute, so a
                           browser gets everything it needs at start-up in one request.
  images["viewer_preview"], ["viewer_spoqc_maps"], ["viewer_spoqc_masks"]: (c, 128, 128) uint8 layers over EXACTLY
                           the grid extent, with the cell keys' rule (a source pixel goes to the 128² pixel that
                           contains its centre): DAPI; the spoqc_maps channels (mean of valid values, 255 = no data);
                           one channel per spoqc_mask* label (share of mask pixels x 254, 255 = no data). So every
                           layer shares the cell grid (key >> 6).
Existing arrays are never rewritten. The only existing files that change are the obs column list
(tables/table/obs/zarr.json) and the root's consolidated metadata (zarr.json); both are backed up first, together
with table.obs as parquet and table.uns as JSON. After writing, every other pre-existing file is checked to be
unchanged (size and mtime; the JSON metadata by content).

Metrics: numeric obs columns (int/float) except ids, coordinates, z_level, 0/1 flags and columns constant over all
sections. Scale: linear for bounded metrics (all values within [0, 1], or pct_* within [0, 100]) and for metrics with
negative values, otherwise log1p.

--layers (for sections written before the 128² layers existed) replaces viewer_preview (it was not exactly on the
grid extent; the old one is moved into the backup) and adds viewer_spoqc_maps / viewer_spoqc_masks; backs up the root
zarr.json and uns/qc_viewer/zarr.json first, rolls back on failure, checks that nothing else changed.

--undo NAME ... takes this script's additions out of those sections again (moved into their latest backup folder,
never deleted) and restores the two metadata files from that backup; only if the section is exactly in the state
this script left it in.
"""
import argparse, collections, datetime, hashlib, json, os, re, shutil, sys
from pathlib import Path

import warnings

import numpy as np
import zarr

sys.path.insert(0, str(Path(__file__).resolve().parent))
from build_app import segmentation_labels  # noqa: E402  (the segmentation names, shared with the site builder)

for _m in ("zarr", "spatialdata", "anndata", "dask", "xarray_schema"):  # library notices, not about this run
    warnings.filterwarnings("ignore", module=_m)

VERSION = 1
N_BUCKETS, MISSING, GRID = 1000, 65535, 1024
COMBINED = ("spoqc_mean_hqcr_hqtr_hqpr", ["spoqc_hqcr_mean", "spoqc_hqtr_mean", "spoqc_hqpr_mean"])
NOT_A_METRIC = re.compile(r"^(cell_id|cell_labels|z_level|x_centroid|y_centroid|region|viewer_.*|.*__bucket)$"
                          r"|(_id|_ids|_idx|_idxs|_index|_label|_labels)$")
TBL, TNAME = "tables/table", "table"  # the table being processed (--tables: one per segmentation)


def use_table(name):
    global TBL, TNAME
    TBL, TNAME = f"tables/{name}", name


def allowed():
    """The only pre-existing files this script changes: the root's consolidated metadata and the table's obs list."""
    return {"zarr.json", f"{TBL}/obs/zarr.json"}


def log(*a):
    print(datetime.datetime.now().strftime("%H:%M:%S"), *a, flush=True)


# ---- reading --------------------------------------------------------------------------------------------------
def obs_columns(sd: Path):
    """column -> (encoding, dtype) for every obs column, from the zarr metadata only."""
    obs = sd / f"{TBL}/obs"
    order = json.loads((obs / "zarr.json").read_text())["attributes"]["column-order"]
    cols = {}
    for c in order:
        z = json.loads((obs / c / "zarr.json").read_text())
        cols[c] = (z.get("attributes", {}).get("encoding-type", "array"), z.get("data_type"))
    return order, cols


def numeric_candidates(sd: Path, extra_skip=()):
    order, cols = obs_columns(sd)
    tattrs = json.loads((sd / f"{TBL}/zarr.json").read_text())["attributes"]
    skip = {tattrs.get("instance_key"), tattrs.get("region_key"), *extra_skip}
    out = []
    for c in order:
        enc, dt = cols[c]
        if c in skip or NOT_A_METRIC.search(c) or enc != "array" or not isinstance(dt, str):
            continue
        if re.match(r"^(u?int|float)", dt):
            out.append(c)
    return order, out


def read_column(sd: Path, name):
    return np.asarray(zarr.open_array(sd / f"{TBL}/obs" / name, mode="r")[:], dtype=np.float64)


def combined_values(sd: Path, have):
    name, inputs = COMBINED
    if not all(i in have for i in inputs):
        return None
    return np.mean(np.stack([read_column(sd, i) for i in inputs]), axis=0)  # NaN if any input is NaN


# ---- coordinates ----------------------------------------------------------------------------------------------
def ngff_matrix(cts, axes=("x", "y")):
    """3x3 affine (x, y) of an NGFF coordinateTransformations list (identity, scale, translation, affine, sequence)."""
    m = np.eye(3)
    for t in cts or []:
        kind = t["type"]
        names = [a["name"] if isinstance(a, dict) else a for a in (t.get("input", {}) or {}).get("axes", [])] or None
        if kind == "identity":
            step = np.eye(3)
        elif kind in ("scale", "translation"):
            vals = t[kind]
            names = names or (["c", "y", "x"][-len(vals):] if len(vals) <= 3 else None)
            d = dict(zip(names, vals))
            step = np.eye(3)
            if kind == "scale":
                step[0, 0], step[1, 1] = d.get("x", 1), d.get("y", 1)
            else:
                step[0, 2], step[1, 2] = d.get("x", 0), d.get("y", 0)
        elif kind == "sequence":
            step = ngff_matrix(t["transformations"])
        else:
            raise ValueError(f"unsupported transformation {kind}")
        m = step @ m
    return m


IMAGE = None  # --image: the image element for the DAPI preview (default: auto, see image_element)


def channel_names(sd: Path, name, kind="images"):
    """Channel labels from the image's omero metadata (spatialdata writes its c_coords there); [] if none."""
    try:
        a = json.loads((sd / kind / name / "zarr.json").read_text())["attributes"]
        return [str(c.get("label", "")) for c in a.get("ome", a).get("omero", {}).get("channels", [])]
    except (FileNotFoundError, KeyError):
        return []


def image_element(sd: Path):
    """The image for the DAPI preview: --image if given, else morphology_focus, morphology_mip, the first image with a
    channel named DAPI, the first other image (viewer_* and spoqc_maps never)."""
    if IMAGE:
        if not (sd / "images" / IMAGE / "zarr.json").exists():
            raise RuntimeError(f"no image element {IMAGE!r}")
        return IMAGE
    for name in ("morphology_focus", "morphology_mip"):
        if (sd / "images" / name / "zarr.json").exists():
            return name
    names = sorted(p.name for p in (sd / "images").iterdir() if (p / "zarr.json").exists()
                   and not p.name.startswith("viewer_") and p.name != "spoqc_maps") if (sd / "images").exists() else []
    if not names:
        raise RuntimeError("no image element")
    return next((n for n in names if any(c.upper() == "DAPI" for c in channel_names(sd, n))), names[0])


def dapi_channel(sd: Path, img):
    """Index of the channel named DAPI (any case), else 0."""
    return next((i for i, c in enumerate(channel_names(sd, img)) if c.upper() == "DAPI"), 0)


def image_to_global(sd: Path, name, kind="images"):
    a = json.loads((sd / kind / name / "zarr.json").read_text())["attributes"]
    ms = a.get("ome", a)["multiscales"][0]
    gl = [t for t in ms.get("coordinateTransformations", []) if t.get("output", {}).get("name") == "global"]
    return ngff_matrix(gl[:1] if gl else [])


def level0_path(sd: Path, name, kind="images"):
    """The path of an element's full-resolution level as its multiscales metadata names it: "0" (spatialdata <= 0.7) or
    "s0" (newer). "0" if the element doesn't exist (yet)."""
    try:
        a = json.loads((sd / kind / name / "zarr.json").read_text())["attributes"]
        return a.get("ome", a)["multiscales"][0]["datasets"][0]["path"]
    except (FileNotFoundError, KeyError, IndexError):
        return "0"


def detect_tables(sd: Path):
    """The segmentations of a section: every table whose region is a shapes or labels element of this SpatialData and
    that has cell centroids (obsm/spatial). Tables of nucleus_boundaries_<method> are left out: nuclei are not a
    segmentation (RFC 6). Each one's name: build_app.segmentation_labels (table_<method> -> <method>, else unknown)."""
    out = []
    for z in sorted((sd / "tables").glob("*/zarr.json")) if (sd / "tables").exists() else []:
        name = z.parent.name
        region = json.loads(z.read_text()).get("attributes", {}).get("region")
        region = region[0] if isinstance(region, list) and region else region
        if not isinstance(region, str) or not any((sd / k / region / "zarr.json").exists() for k in ("shapes", "labels")):
            continue
        if re.fullmatch(r"nucleus_boundaries_.+", region):
            log(f"{sd.name}: table {name} annotates {region} (nuclei, not a segmentation); skipped")
            continue
        if not (sd / "tables" / name / "obsm" / "spatial" / "zarr.json").exists():
            log(f"{sd.name}: table {name} annotates {region} but has no obsm/spatial (cell centroids); skipped")
            continue
        out.append(name)
    return out


def table_region(sd: Path):
    tattrs = json.loads((sd / f"{TBL}/zarr.json").read_text())["attributes"]
    return tattrs["region"][0] if isinstance(tattrs["region"], list) else tattrs["region"]


def centroids_px(sd: Path, img):
    """Cell centroids in the image's pixel space (level 0): obsm/spatial in the table's region element's space ->
    global (that element's transform) -> image pixels (inverse of the image's transform)."""
    region = table_region(sd)
    if (sd / "shapes" / region / "zarr.json").exists():
        sattrs = json.loads((sd / "shapes" / region / "zarr.json").read_text())["attributes"]
        gl = [t for t in sattrs.get("coordinateTransformations", []) if t.get("output", {}).get("name") == "global"]
        to_global = ngff_matrix(gl[:1])
    else:  # a labels element: obsm/spatial is in its pixel space (level 0)
        to_global = image_to_global(sd, region, "labels")
    m = np.linalg.inv(image_to_global(sd, img)) @ to_global
    xy = zarr.open_array(sd / f"{TBL}/obsm/spatial", mode="r")[:].astype(np.float64)
    # obsm["spatial"] is in µm (Xenium), so one image pixel is 1 / (the linear scale of m) µm.
    um_per_px = 1 / np.sqrt(abs(np.linalg.det(m[:2, :2])))
    return xy @ m[:2, :2].T + m[:2, 2], float(um_per_px)


def square_extent(xy):
    lo, hi = np.nanmin(xy, 0), np.nanmax(xy, 0)
    side = float((hi - lo).max()) * 1.02 + 1
    c = (lo + hi) / 2
    return [float(c[0] - side / 2), float(c[1] - side / 2), float(c[0] + side / 2), float(c[1] + side / 2)]


def part1by1(n):
    n = n.astype(np.uint32) & 0x3FF
    n = (n | (n << 8)) & 0x00FF00FF
    n = (n | (n << 4)) & 0x0F0F0F0F
    n = (n | (n << 2)) & 0x33333333
    return (n | (n << 1)) & 0x55555555


def cell_keys(xy, extent):
    x0, y0, x1, y1 = extent
    gx = np.clip(np.floor((xy[:, 0] - x0) / (x1 - x0) * GRID), 0, GRID - 1)
    gy = np.clip(np.floor((xy[:, 1] - y0) / (y1 - y0) * GRID), 0, GRID - 1)
    return (part1by1(gx) | (part1by1(gy) << 1)).astype(np.uint32)


# ---- buckets ----------------------------------------------------------------------------------------------------
def metric_scale(name, lo, hi):
    """linear for bounded metrics (all values within [0, 1], or pct_* within [0, 100]) and for metrics with negative
    values; log1p for open-ended ones (counts, areas, ...)."""
    if lo < 0 or (lo >= 0 and hi <= 1) or (name.startswith("pct_") and lo >= 0 and hi <= 100):
        return "linear"
    return "log1p"


def edges_of(scale, lo, hi):
    if scale == "linear":
        return np.linspace(lo, hi, N_BUCKETS + 1)
    return np.expm1(np.linspace(np.log1p(lo), np.log1p(hi), N_BUCKETS + 1))


def buckets(values, edges):
    b = np.clip(np.searchsorted(edges, values, side="right") - 1, 0, N_BUCKETS - 1).astype(np.uint16)
    b[~np.isfinite(values)] = MISSING
    return b


# ---- 128² layers on the cell grid ---------------------------------------------------------------------------
# Every layer the viewer draws (DAPI, SpoQC maps, SpoQC masks) is a 128² image over exactly the grid extent of
# viewer_cell_key, built with the same rule as the cell keys: a source pixel goes to the 128² pixel that contains its
# centre (floor((x - x0) / (x1 - x0) * 128)). So the layers and the threshold colours (key >> 6) share one grid.
LAYER = 128
MAP_CHANNELS = ["hqpr", "hqtr", "hqcr"]  # spoqc_maps channel order (hqpr_<staining>, hqtr, hqcr)


def grid_sums(sd: Path, kind, name, img, extent, reduce, channels=None):
    """Per channel, per 128² pixel: (sum, weight) of the source pixels whose centres fall in it. The source level is
    the coarsest with <= half a 128² pixel per source pixel (else the finest). reduce: 'mean' (all pixels), 'valid'
    (pixels != 255), 'share' (value > 0 counts as 1)."""
    a = json.loads((sd / kind / name / "zarr.json").read_text())["attributes"]
    ms = a.get("ome", a)["multiscales"][0]
    to_img = np.linalg.inv(image_to_global(sd, img)) @ image_to_global(sd, name, kind)
    x0, y0, x1, y1 = extent
    side = x1 - x0
    want = side / LAYER
    levels = []
    for d in ms["datasets"]:
        T = to_img @ ngff_matrix(d.get("coordinateTransformations"))
        if abs(T[0, 1]) > 1e-9 or abs(T[1, 0]) > 1e-9:
            raise RuntimeError(f"{kind}/{name}: rotated/sheared transform not supported")
        levels.append((d["path"], T))
    ok = [l for l in levels if max(l[1][0, 0], l[1][1, 1]) <= want / 2] or levels[:1]
    path, T = ok[-1]
    arr = zarr.open_array(sd / kind / name / path, mode="r")
    H, W = arr.shape[-2:]
    sx, tx, sy, ty = T[0, 0], T[0, 2], T[1, 1], T[1, 2]
    ix0, ix1 = max(0, int(np.ceil((x0 - tx) / sx - 0.5))), min(W, int(np.floor((x1 - tx) / sx - 0.5)) + 1)
    iy0, iy1 = max(0, int(np.ceil((y0 - ty) / sy - 0.5))), min(H, int(np.floor((y1 - ty) / sy - 0.5)) + 1)
    nc = arr.shape[0] if arr.ndim == 3 else 1
    chans = list(range(nc)) if channels is None else list(channels)  # output channel k = source channel chans[k]
    nc = len(chans)
    acc = np.zeros((nc, LAYER, LAYER)); wgt = np.zeros((nc, LAYER, LAYER))
    if ix1 <= ix0 or iy1 <= iy0:
        return acc, wgt, path
    gx = np.clip(np.floor(((np.arange(ix0, ix1) + 0.5) * sx + tx - x0) / side * LAYER).astype(int), 0, LAYER - 1)
    gy = np.clip(np.floor(((np.arange(iy0, iy1) + 0.5) * sy + ty - y0) / side * LAYER).astype(int), 0, LAYER - 1)
    cx = np.flatnonzero(np.r_[True, np.diff(gx) > 0]); cy = np.flatnonzero(np.r_[True, np.diff(gy) > 0])
    block = np.ix_(gy[cy], gx[cx])
    for c, sc in enumerate(chans):
        src = np.asarray(arr[sc, iy0:iy1, ix0:ix1] if arr.ndim == 3 else arr[iy0:iy1, ix0:ix1])
        if reduce == "valid":
            w = (src != 255).astype(np.float64); v = np.where(src != 255, src, 0).astype(np.float64)
        elif reduce == "share":
            w = np.ones(src.shape); v = (src > 0).astype(np.float64)
        else:
            w = np.ones(src.shape); v = src.astype(np.float64)
        sumr = lambda m: np.add.reduceat(np.add.reduceat(m, cx, axis=1), cy, axis=0)
        acc[c][block] = sumr(v); wgt[c][block] = sumr(w)
    return acc, wgt, path


def dapi_layer(sd, img, extent):
    """DAPI (the channel named DAPI, else channel 0, of the preview image): mean per 128² pixel, contrast 0.5-99.5 % of
    the non-empty pixels."""
    acc, wgt, path = grid_sums(sd, "images", img, img, extent, "mean", channels=[dapi_channel(sd, img)])
    mean = acc[0] / np.maximum(wgt[0], 1)
    nz = mean[mean > 0]
    lo, hi = (np.percentile(nz, [0.5, 99.5]) if nz.size else (0, 1))
    return np.clip((mean - lo) / max(hi - lo, 1e-9) * 255, 0, 255).astype(np.uint8)[None], path


def maps_layer(sd, img, extent):
    """spoqc_maps: mean of the valid values (0-254 = probability 0-1) per 128² pixel; 255 = no data there."""
    acc, wgt, path = grid_sums(sd, "images", "spoqc_maps", img, extent, "valid")
    out = np.where(wgt > 0, np.clip(np.round(acc / np.maximum(wgt, 1)), 0, 254), 255).astype(np.uint8)
    return out, path


def mask_names(sd: Path):
    return sorted(p.name for p in (sd / "labels").iterdir() if p.name.startswith("spoqc_mask") and (p / "zarr.json").exists()) \
        if (sd / "labels").exists() else []


def masks_layer(sd, img, extent, names):
    """spoqc_mask*: share of mask pixels (value > 0) per 128² pixel, 0-254; 255 = outside the mask image."""
    out = []
    for name in names:
        acc, wgt, _ = grid_sums(sd, "labels", name, img, extent, "share")
        out.append(np.where(wgt[0] > 0, np.round(254 * acc[0] / np.maximum(wgt[0], 1)), 255).astype(np.uint8))
    return np.stack(out)


def grid_layers(sd: Path, img, extent):
    """All 128² layers of a section: {element name: (array (c,128,128) uint8, channel names, summary entry)}."""
    dapi, lvl = dapi_layer(sd, img, extent)
    layers = {"viewer_preview": (dapi, ["dapi"], {"source": f"images/{img} channel {dapi_channel(sd, img)} (level {lvl})",
                                                 "values": "DAPI mean, contrast 0.5-99.5 %, 0-255"})}
    if (sd / "images/spoqc_maps/zarr.json").exists():
        maps, lvl = maps_layer(sd, img, extent)
        layers["viewer_spoqc_maps"] = (maps, MAP_CHANNELS[:maps.shape[0]], {"source": f"images/spoqc_maps (level {lvl})",
                                       "values": "mean probability x 254 (0-254), 255 = no data"})
    names = mask_names(sd)
    if names:
        layers["viewer_spoqc_masks"] = (masks_layer(sd, img, extent, names), names, {"source": "labels/" + ", labels/".join(names),
                                        "values": "share of mask pixels (value > 0) x 254 (0-254), 255 = no data"})
    return layers


def write_layers(sd: Path, img, extent, layers):
    """Writes each layer as a single-scale image element (spatialdata), transform to global = image transform ∘
    (128² pixel -> image pixel on the grid extent). Returns the summary's "layers" entry."""
    import spatialdata as sdlib
    from spatialdata.models import Image2DModel
    from spatialdata.transformations import Affine
    x0, y0, x1, _ = extent
    s = (x1 - x0) / LAYER
    m = image_to_global(sd, img) @ np.array([[s, 0, x0], [0, s, y0], [0, 0, 1]])
    sdata = sdlib.read_zarr(sd, selection=("images",))
    entry = {}
    for name, (data, channels, info) in layers.items():
        sdata.images[name] = Image2DModel.parse(data, dims=("c", "y", "x"), c_coords=channels,
                                                transformations={"global": Affine(m, input_axes=("x", "y"), output_axes=("x", "y"))})
        sdata.write_element(name)
        entry[name] = {"path": f"images/{name}/{level0_path(sd, name)}", "size": LAYER, "channels": channels, **info}
    return entry


# ---- safety -----------------------------------------------------------------------------------------------------
def manifest(sd: Path):
    out = {}
    for root, _, files in os.walk(sd):
        for f in files:
            p = Path(root) / f
            st = p.stat()
            rel = str(p.relative_to(sd))
            digest = hashlib.sha1(p.read_bytes()).hexdigest() if f == "zarr.json" else None
            out[rel] = (st.st_size, st.st_mtime_ns, digest)
    return out


def backup(sd: Path, dest: Path):
    import anndata as ad
    dest.mkdir(parents=True, exist_ok=False)
    tg = zarr.open_group(sd / f"{TBL}", mode="r")
    obs = ad.io.read_elem(tg["obs"])
    obs.to_parquet(dest / f"{TNAME}.obs.parquet")
    uns = ad.io.read_elem(tg["uns"])
    (dest / f"{TNAME}.uns.json").write_text(json.dumps(uns, default=lambda o: o.tolist() if hasattr(o, "tolist") else str(o), indent=1))
    for rel in allowed():
        (dest / rel).parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(sd / rel, dest / rel)
    return dest


# ---- main -------------------------------------------------------------------------------------------------------
def global_stats(paths, stats=None, final=True):
    """metric -> {min, max, flag} over all sections (and, called once per table with final=False, over all tables)."""
    stats = {} if stats is None else stats
    for sd in paths:
        if not (sd / TBL).exists():  # --tables: a section needn't have every table
            continue
        _, cands = numeric_candidates(sd)
        cols = {c: read_column(sd, c) for c in cands}
        comb = combined_values(sd, cands)
        if comb is not None:
            cols[COMBINED[0]] = comb
        for c, v in cols.items():
            f = v[np.isfinite(v)]
            if not f.size:
                continue
            s = stats.setdefault(c, {"min": np.inf, "max": -np.inf, "flag": True, "sections": 0})
            s["min"], s["max"] = min(s["min"], float(f.min())), max(s["max"], float(f.max()))
            s["flag"] = s["flag"] and bool(np.isin(f, (0, 1)).all())
            s["sections"] += 1
        log(f"pass 1 {sd.name} {TNAME}: {len(cols)} numeric columns")
    if not final:
        return stats
    return {c: s for c, s in stats.items() if not s["flag"] and s["max"] > s["min"]}


def write_array(group, name, data, attrs):
    chunks = (min(len(data), 1 << 20),)
    a = group.create_array(name, shape=data.shape, dtype=data.dtype, chunks=chunks,
                           compressors=zarr.codecs.ZstdCodec(level=3), fill_value=0)
    a[:] = data
    a.attrs.update(attrs)


def process(sd: Path, stats, args, extent=None, layer_entry=None, name=None):
    """One table of a section. extent: the grid extent shared by all tables of the section (default: from this
    table's centroids). layer_entry: the 128² layers were already written for an earlier table of this section; they
    are shared, not written again. Returns the summary's layers entry."""
    name = name or sd.name
    order, cands = numeric_candidates(sd)
    img = image_element(sd)
    xy, um_per_px = centroids_px(sd, img)
    extent = extent or square_extent(xy)
    keys = cell_keys(xy, extent)
    values = {c: read_column(sd, c) for c in cands if c in stats}
    comb = combined_values(sd, cands)
    if comb is not None and COMBINED[0] in stats:
        values[COMBINED[0]] = comb
    metrics, bucket_cols = {}, {}
    for c, v in values.items():
        s = stats[c]
        scale = metric_scale(c, s["min"], s["max"])
        e = edges_of(scale, s["min"], s["max"])
        b = buckets(v, e)
        counts = np.bincount(b[b != MISSING], minlength=N_BUCKETS).astype(np.uint32)
        metrics[c] = {"scale": scale, "min": s["min"], "max": s["max"], "edges": e.astype(np.float32),
                      "counts": counts, "n_missing": int((b == MISSING).sum())}
        bucket_cols[f"{c}__bucket"] = b
    layers = grid_layers(sd, img, extent) if layer_entry is None else {}
    n = len(keys)
    pix = np.bincount(keys >> 6, minlength=LAYER * LAYER)
    log(f"{name} {TNAME}: {n} cells, {um_per_px:.4f} µm/px, image {img}, layers {list(layers)}, extent "
        f"{[round(v) for v in extent]}, {len(metrics)} metrics, occupied 128² pixels {int((pix > 0).sum())}, "
        f"max cells per 128² pixel {int(pix.max())}")
    if args.preview_png and layers:
        from PIL import Image
        Path(args.preview_png).mkdir(parents=True, exist_ok=True)
        Image.fromarray(layers["viewer_preview"][0][0]).save(Path(args.preview_png) / f"{name}.png")
    if args.dry_run:
        for c, m in list(metrics.items())[:80]:
            print(f"    {c:40s} {m['scale']:6s} [{m['min']:.4g}, {m['max']:.4g}] missing {m['n_missing']}")
        return layer_entry or {}
    # ---- write (add-only) ----
    order_now, _ = obs_columns(sd)
    if order_now != order:
        raise RuntimeError("obs columns changed while reading; not written")
    new_cols = ["viewer_cell_key", *(([COMBINED[0]]) if COMBINED[0] in metrics else []), *bucket_cols]
    clash = [c for c in new_cols if c in order]
    if clash:
        raise RuntimeError(f"columns already exist (run once only): {clash[:5]}")
    if (sd / f"{TBL}/uns/qc_viewer").exists() or any((sd / "images" / l).exists() for l in layers):
        raise RuntimeError("uns/qc_viewer or a viewer_* image already exists")
    before = manifest(sd)
    dest = backup(sd, Path(args.backup_dir) / name / (datetime.datetime.now().strftime("%Y%m%d-%H%M%S")
                                                       + ("" if TNAME == "table" else f"-{TNAME}")))
    log(f"  backup in {dest}")
    added = [f"{TBL}/obs/{c}" for c in new_cols] + [f"{TBL}/uns/qc_viewer"] + [f"images/{l}" for l in layers]
    try:
        entry = write_all(sd, keys, values, metrics, bucket_cols, extent, img, layers, n, order, new_cols, um_per_px, layer_entry)
    except BaseException:
        rollback(sd, dest, added)
        raise
    verify(sd, before, new_cols)
    return entry


def rollback(sd: Path, dest: Path, added):
    """Back to the state before this run: new paths are moved into the backup folder (not deleted), the changed
    metadata files are restored from the backup."""
    out = dest / "rolled_back"
    for rel in added:
        if (sd / rel).exists():
            (out / rel).parent.mkdir(parents=True, exist_ok=True)
            shutil.move(str(sd / rel), str(out / rel))
    for rel in allowed():
        shutil.copy2(dest / rel, sd / rel)
    log(f"  ROLLED BACK: new paths moved to {out}, metadata restored")


def undo(sd: Path, backups: Path):
    dest = sorted(d for d in backups.iterdir() if (d / f"{TNAME}.obs.parquet").exists())[-1]
    old = json.loads((dest / f"{TBL}/obs/zarr.json").read_text())["attributes"]["column-order"]
    now = json.loads((sd / f"{TBL}/obs/zarr.json").read_text())["attributes"]["column-order"]
    added_cols = now[len(old):]
    if now[:len(old)] != old or not added_cols or not all(
            c == "viewer_cell_key" or c == COMBINED[0] or c.endswith("__bucket") for c in added_cols):
        raise RuntimeError(f"{sd.name}: obs is not in the state this script left it in; not undone")
    before = manifest(sd)
    added = [f"{TBL}/obs/{c}" for c in added_cols] + [f"{TBL}/uns/qc_viewer"] + \
        [f"images/{l}" for l in ("viewer_preview", "viewer_spoqc_maps", "viewer_spoqc_masks")]
    out = dest / "undone"
    for rel in added:
        if (sd / rel).exists():
            (out / rel).parent.mkdir(parents=True, exist_ok=True)
            shutil.move(str(sd / rel), str(out / rel))
    for rel in allowed():
        shutil.copy2(dest / rel, sd / rel)
    after = manifest(sd)
    changed = [p for p, v in after.items() if p not in allowed() and before.get(p) != v]
    if changed:
        raise RuntimeError(f"{sd.name}: unexpected changes {changed[:5]}")
    log(f"{sd.name}: undone ({len(added_cols)} columns, uns/qc_viewer, viewer_preview moved to {out}; metadata restored)")


def write_all(sd, keys, values, metrics, bucket_cols, extent, img, layers, n, order, new_cols, um_per_px, layer_entry=None):
    # Without the consolidated metadata (zarr refuses to edit a store opened through it); it is rebuilt at the end.
    # The new arrays and groups come first; the obs column list (which makes them part of the table) and the
    # consolidated metadata are switched last.
    root = zarr.open_group(sd, mode="r+", use_consolidated=False)
    obs = root[f"{TBL}/obs"]
    enc = {"encoding-type": "array", "encoding-version": "0.2.0"}
    write_array(obs, "viewer_cell_key", keys, enc)
    if COMBINED[0] in metrics:
        write_array(obs, COMBINED[0], values[COMBINED[0]].astype(np.float32), enc)
    for c, b in bucket_cols.items():
        write_array(obs, c, b, enc)
    import anndata as ad
    uns = {"version": VERSION, "n_buckets": N_BUCKETS, "missing": MISSING,
           "grid": {"size": GRID, "extent": np.array(extent, np.float64)},
           "metric_names": np.array(list(metrics), dtype=object),
           "metrics": {c: {k: (np.float64(v) if k in ("min", "max") else v) for k, v in m.items()} for c, m in metrics.items()}}
    ad.io.write_elem(root[f"{TBL}/uns"], "qc_viewer", uns)
    summary = {"version": VERSION, "n_buckets": N_BUCKETS, "missing": MISSING, "n_cells": n,
               "grid": {"size": GRID, "extent": extent}, "image": img, "um_per_px": um_per_px,
               "preview": {"path": f"images/viewer_preview/{level0_path(sd, 'viewer_preview')}", "size": LAYER, "extent": extent},
               "metrics": {c: {"scale": m["scale"], "min": m["min"], "max": m["max"], "n_missing": m["n_missing"]}
                           for c, m in metrics.items()}}
    summary["table"], summary["region"] = TNAME, table_region(sd)
    try:
        seg = root[f"{TBL}/uns/segmentation"]
    except KeyError:
        seg = None
    if seg is not None:  # optional uns["segmentation"] = {name, synthetic, description}: shown in the viewer
        summary["segmentation"] = {k: (v.item() if hasattr(v, "item") else v) for k, v in ad.io.read_elem(seg).items()}
    summary["layers"] = layer_entry if layer_entry is not None else write_layers(sd, img, extent, layers)
    summary["preview"]["path"] = f"images/viewer_preview/{level0_path(sd, 'viewer_preview')}"  # now that it exists
    root[f"{TBL}/uns/qc_viewer"].attrs["summary"] = summary
    obs.attrs["column-order"] = order + new_cols
    zarr.consolidate_metadata(zarr.storage.LocalStore(sd))
    return summary["layers"]


def migrate_layers(sd: Path, backups: Path, dry_run=False):
    """For a section written before the 128² layers existed: replaces its viewer_preview (which was not exactly on the
    grid extent) and adds viewer_spoqc_maps / viewer_spoqc_masks, all on the cell grid. Backs up the two metadata files
    that change (root zarr.json, uns/qc_viewer/zarr.json) and MOVES the old viewer_preview into the backup; rolls back
    on failure; then checks that no other pre-existing file changed."""
    uns = sd / f"{TBL}/uns/qc_viewer/zarr.json"
    summary = json.loads(uns.read_text())["attributes"]["summary"]
    if "layers" in summary:
        log(f"{sd.name}: layers already written; skipped"); return
    img, extent = summary["image"], summary["grid"]["extent"]
    layers = grid_layers(sd, img, extent)
    log(f"{sd.name}: layers {[(k, v[0].shape, v[1]) for k, v in layers.items()]}")
    if dry_run:
        return
    new = [f"images/{l}" for l in layers]
    if any((sd / p).exists() for p in new if p != "images/viewer_preview"):
        raise RuntimeError("a viewer_spoqc_* element already exists")
    before = manifest(sd)
    dest = backups / sd.name / (datetime.datetime.now().strftime("%Y%m%d-%H%M%S") + "-layers")
    changed = ["zarr.json", f"{TBL}/uns/qc_viewer/zarr.json"]
    for rel in changed:
        (dest / rel).parent.mkdir(parents=True, exist_ok=True); shutil.copy2(sd / rel, dest / rel)
    (dest / "moved/images").mkdir(parents=True)
    shutil.move(str(sd / "images/viewer_preview"), str(dest / "moved/images/viewer_preview"))
    try:
        zarr.consolidate_metadata(zarr.storage.LocalStore(sd))  # without the moved element
        entry = write_layers(sd, img, extent, layers)
        g = zarr.open_group(sd / f"{TBL}/uns/qc_viewer", mode="r+", use_consolidated=False)
        s = dict(g.attrs["summary"])
        s["preview"] = {"path": f"images/viewer_preview/{level0_path(sd, 'viewer_preview')}", "size": LAYER, "extent": extent}
        s["layers"] = entry
        g.attrs["summary"] = s
        zarr.consolidate_metadata(zarr.storage.LocalStore(sd))
    except BaseException:
        for p in new:
            if (sd / p).exists():
                (dest / "rolled_back" / p).parent.mkdir(parents=True, exist_ok=True); shutil.move(str(sd / p), str(dest / "rolled_back" / p))
        shutil.move(str(dest / "moved/images/viewer_preview"), str(sd / "images/viewer_preview"))
        for rel in changed:
            shutil.copy2(dest / rel, sd / rel)
        log(f"  ROLLED BACK ({dest})")
        raise
    after = manifest(sd)
    gone = [p for p in before if p not in after and not p.startswith("images/viewer_preview/")]
    diff = [p for p, v in before.items() if p in after and p not in changed and not p.startswith("images/viewer_preview/") and after[p] != v]
    extra = [p for p in after if p not in before and not any(p.startswith(n + "/") for n in new)]
    if gone or diff or extra:
        raise RuntimeError(f"unexpected changes: gone {gone[:3]} changed {diff[:3]} new {extra[:3]}")
    import spatialdata as sdlib
    ims = sdlib.read_zarr(sd, selection=("images",)).images
    for l, (data, ch, _) in layers.items():
        if l not in ims or tuple(ims[l].shape) != data.shape:
            raise RuntimeError(f"{l} not readable back")
    log(f"  verified: {list(layers)} written, old viewer_preview moved to {dest / 'moved'}, "
        f"other files unchanged ({len(before)} checked)")


def verify(sd: Path, before, new_cols):
    after = manifest(sd)
    changed = [p for p, v in before.items() if p not in allowed() and after.get(p) != v]
    if changed:
        raise RuntimeError(f"pre-existing files changed: {changed[:10]}")
    import spatialdata as sdlib
    both = sdlib.read_zarr(sd, selection=("tables", "images"))
    t = both[TNAME]
    if "viewer_preview" not in both.images:
        raise RuntimeError("viewer_preview not readable back")
    missing = [c for c in new_cols if c not in t.obs.columns]
    if missing or "qc_viewer" not in t.uns:
        raise RuntimeError(f"not readable back: {missing[:5]}")
    log(f"  verified: {len(new_cols)} new obs columns, uns['qc_viewer'] with {len(t.uns['qc_viewer']['metrics'])} "
        f"metrics, other files unchanged ({len(before)} checked)")


# ---- cache folder (default) -------------------------------------------------------------------------------
# <cache>/<id>/ holds only what this script adds to a section, laid out like the SpatialData (tables/<t>/obs/
# viewer_cell_key, .../<metric>__bucket, tables/<t>/uns/qc_viewer, images/viewer_*) plus copies of the metadata files it
# changes (zarr.json of the root, images, tables, tables/<t>, its obs and uns). No symlinks and no absolute paths, so
# the project folder (samplesheet + cache) can be moved or copied as a whole. build_app.py lays the cache over the
# SpatialData (found through the samplesheet) when it builds the site.
#
# How: a temporary overlay (<id>.tmp: real folders for the groups that change, symlinks for everything else) gets the
# usual add-only writing; then the symlinks are removed and it is renamed to <id>. The SpatialData's own files are
# checked to be unchanged before and after.
OVERLAY_REAL = lambda tables: [".", "images", "tables", *[f"tables/{t}{s}" for t in tables for s in ("", "/obs", "/uns")]]


REPR_FILE = "viewer_repr.txt"


def sdata_repr(src: Path):
    """print(sdata) of a section's SpatialData, with the associated Zarr store as its folder name (no absolute path)."""
    import spatialdata as sd
    text = repr(sd.read_zarr(src))
    for full in sorted({str(src), str(src.resolve())}, key=len, reverse=True):
        text = text.replace(full, src.name)
    return re.sub(r"(Zarr store: ).*?([^/\\]+?)[/\\]?$", r"\1\2", text, flags=re.M)


def write_repr(src: Path, dst: Path):
    """dst/viewer_repr.txt = sdata_repr(src); a failure only leaves it out (the panel then asks for a re-run)."""
    try:
        (dst / REPR_FILE).write_text(sdata_repr(src).rstrip() + "\n")
        return True
    except Exception as err:  # noqa: BLE001  (spatialdata may fail on odd data: the precompute itself is done)
        log(f"WARNING: print(sdata) of {src.name} not written: {err}")
        return False


def make_overlay(src: Path, dst: Path, tables):
    real = OVERLAY_REAL(tables)
    for rel in real:
        d = dst / rel
        d.mkdir(parents=True, exist_ok=False)
        if not (src / rel).exists():  # no images / no uns: an empty group
            zarr.open_group(d, mode="w")
            continue
        for c in sorted((src / rel).iterdir()):
            r = str(Path(rel) / c.name).removeprefix("./")
            if c.name == "zarr.json":
                shutil.copy2(c, d / c.name)
            elif r not in real:
                os.symlink(c.resolve(), d / c.name)


def strip_overlay(dst: Path):
    """Removes the overlay's symlinks: what stays is this script's output and the copied metadata."""
    for root, dirs, files in os.walk(dst):
        for n in dirs + files:
            if (Path(root) / n).is_symlink():
                (Path(root) / n).unlink()


def fingerprint(src: Path, tables, img):
    """Changes when an input of the precompute changes; from the contents only (no paths, no file times), so it
    survives copying the data or the project folder. Inputs: per segmentation table its metadata, obs (all columns),
    obsm/spatial and uns/segmentation, and the metadata of its region element; the metadata of the preview image and
    of the SpoQC maps and masks; this script's version and the chosen tables and image."""
    h = hashlib.sha1(f"{VERSION}:{img}:{','.join(tables)}".encode())
    def add(rel):
        p = src / rel
        files = [p] if p.is_file() else sorted(Path(r) / f for r, _, fs in os.walk(p, followlinks=True) for f in fs) \
            if p.exists() else []
        for f in files:
            h.update(str(f.relative_to(src)).encode()); h.update(f.read_bytes())
    for t in tables:
        use_table(t)
        for rel in (f"tables/{t}/zarr.json", f"tables/{t}/obs", f"tables/{t}/obsm/spatial", f"tables/{t}/uns/segmentation"):
            add(rel)
        region = table_region(src)
        add(f"shapes/{region}/zarr.json"); add(f"labels/{region}/zarr.json")
    add(f"images/{img}/zarr.json"); add("images/spoqc_maps/zarr.json")
    for m in mask_names(src):
        add(f"labels/{m}/zarr.json")
    return h.hexdigest()


def stats_hash(stats):
    return hashlib.sha1(json.dumps(stats, sort_keys=True).encode()).hexdigest()


def safe_rmtree(path: Path, inside: Path):
    """Removes a folder of the cache (rmtree never follows symlinks: they are unlinked, their targets stay)."""
    path, inside = Path(path), Path(inside).resolve()
    if path.is_symlink() or inside not in path.resolve().parents:
        raise RuntimeError(f"refusing to remove {path}")
    shutil.rmtree(path)


def cache_state(cache: Path, sid):
    """The state of <cache>/<sid>: its state file, or None if it isn't a complete cache entry."""
    f = cache / f"{sid}.json"
    if not (f.exists() and (cache / sid).is_dir()):
        return None
    try:
        return json.loads(f.read_text())
    except ValueError:
        return None


def section_extent(src: Path, tables):
    """The grid extent shared by all tables of a section (over all their centroids); None for one table (its own)."""
    extent = None
    img = image_element(src)
    if len(tables) > 1:  # one grid for all segmentations of the section: over all their centroids
        xy = []
        for t in tables:
            use_table(t)
            xy.append(centroids_px(src, img)[0])
        extent = square_extent(np.concatenate(xy))
    return extent


def run_cache(sid, src: Path, tables, stats, args, cache: Path):
    """Precompute one section into <cache>/<sid>/ (built in <sid>.tmp, then renamed). Skipped if up to date."""
    inplace = [t for t in tables if (src / f"tables/{t}/uns/qc_viewer").exists()]
    if inplace:
        if inplace == tables:
            log(f"{sid}: already precomputed inside the SpatialData (--into-sdata); used from there, skipped")
            return "skipped"
        raise RuntimeError(f"only some tables are precomputed inside the SpatialData ({inplace}); --undo those first")
    img = image_element(src)
    fp, sh = fingerprint(src, tables, img), stats_hash(stats)
    state_file, dst = cache / f"{sid}.json", cache / sid
    st = cache_state(cache, sid)
    if st and not args.force and st.get("fingerprint") == fp and st.get("stats") == sh:
        if not (dst / REPR_FILE).exists() and not args.dry_run and write_repr(src, dst):
            state_file.write_text(json.dumps({**st, "repr": REPR_FILE}, indent=1))  # a new stamp: build_app relinks
            log(f"{sid}: up to date; print(sdata) added")
        else:
            log(f"{sid}: up to date, skipped")
        return "skipped"
    tmp = cache / f"{sid}.tmp"
    if tmp.exists():
        safe_rmtree(tmp, cache)
    before = manifest(src)
    make_overlay(src, tmp, tables)
    sub = argparse.Namespace(**{**vars(args), "backup_dir": str(cache / ".backup")})
    try:
        extent = section_extent(src, tables)
        entry = None
        for t in tables:
            use_table(t)
            entry = process(tmp, stats, sub, extent, entry, name=sid)
    except BaseException:
        if manifest(src) != before:
            log(f"WARNING {sid}: files of the SpatialData changed during a failed run")
        safe_rmtree(tmp, cache)
        raise
    if manifest(src) != before:
        raise RuntimeError(f"{sid}: files of the SpatialData changed; its precompute was not kept")
    if args.dry_run:
        safe_rmtree(tmp, cache)
        return "dry-run"
    strip_overlay(tmp)
    has_repr = write_repr(src, tmp)
    if state_file.exists():
        state_file.unlink()  # the entry is incomplete until the new state file is written
    if dst.exists():
        safe_rmtree(dst, cache)
    tmp.rename(dst)
    if (cache / ".backup" / sid).exists():
        safe_rmtree(cache / ".backup" / sid, cache)
    state_file.write_text(json.dumps({"id": sid, "fingerprint": fp, "stats": sh, "tables": tables,
                                      "labels": segmentation_labels(tables),
                                      "image": img, "version": VERSION, **({"repr": REPR_FILE} if has_repr else {}),
                                      "written": datetime.datetime.now().isoformat(timespec="seconds")}, indent=1))
    log(f"{sid}: written to {dst}")
    return "written"


def run_inplace(sid, src: Path, tables, stats, args):
    """The --into-sdata mode: add-only into the SpatialData, with a backup first (as before)."""
    done = [t for t in tables if (src / f"tables/{t}/uns/qc_viewer").exists()]
    if done == tables:
        log(f"{sid}: already precomputed in the SpatialData, skipped (--undo first to redo)")
        return "skipped"
    if done:
        raise RuntimeError(f"{sid}: only some tables are precomputed ({done}); --undo first")
    extent = section_extent(src, tables)
    entry = None
    for t in tables:
        use_table(t)
        entry = process(src, stats, args, extent, entry, name=sid)
    return "written"


def read_sections(inputs, cache_dir=None):
    """(samplesheet or None, [(id, SpatialData path)]) from one samplesheet CSV (build_app.py's format: columns id and
    path, paths relative to its folder) or from SpatialData folders (id = folder name). Sections whose SpatialData
    isn't there but that are in the cache (a shared project folder) are left out, with a message."""
    if len(inputs) == 1 and inputs[0].suffix.lower() == ".csv":
        sys.path.insert(0, str(Path(__file__).resolve().parent))
        from build_app import read_samplesheet
        sheet = inputs[0].resolve()
        _, rows = read_samplesheet(sheet, (cache_dir or sheet.parent / "lightbox").resolve())
        for r in rows:
            if not r["_dir"].is_dir():
                log(f"{r['id']}: SpatialData not found ({r['_dir']}); kept as it is in the precompute folder")
        return sheet, [(r["id"], r["_dir"].resolve()) for r in rows if r["_dir"].is_dir()]
    return None, [(s.name, s.resolve() if not s.is_symlink() else s) for s in inputs]


def main(argv=None):
    global IMAGE
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("inputs", nargs="+", type=Path, help="a samplesheet CSV (id, path), or SpatialData folders")
    p.add_argument("--precompute-dir", "--cache-dir", dest="cache_dir", type=Path, metavar="DIR",
                   help="where the precomputed data goes (default: <samplesheet folder>/lightbox)")
    p.add_argument("--into-sdata", action="store_true",
                   help="write into the SpatialData instead (add-only, backup first; needs --backup-dir)")
    p.add_argument("--backup-dir", help="backups for --into-sdata / --undo / --layers")
    p.add_argument("--force", action="store_true", help="redo sections that are up to date in the precompute folder")
    p.add_argument("--only", nargs="*", help="write only these sections (by id); the stats use all")
    p.add_argument("--dry-run", action="store_true")
    p.add_argument("--preview-png", help="also save each preview as a PNG here")
    p.add_argument("--stats", help="save the global stats in this JSON (reused if it exists); the precompute folder "
                   "always gets a copy, stats.json, which lightbox launch reuses for the sections it adds")
    p.add_argument("--undo", nargs="*", help="undo this script's additions in these sections (--into-sdata data)")
    p.add_argument("--layers", action="store_true",
                   help="sections written before the 128² layers: replace viewer_preview, add viewer_spoqc_maps/masks")
    p.add_argument("--tables", nargs="+",
                   help="the segmentation tables (default: every table that annotates shapes or labels)")
    p.add_argument("--metrics", nargs="+", help="only these numeric obs columns (default: all numeric QC columns)")
    p.add_argument("--image", help="the image element for the DAPI preview (default: morphology_focus, a DAPI channel, …)")
    args = p.parse_args(argv)
    IMAGE = args.image
    sheet, sections = read_sections(args.inputs, args.cache_dir)
    if args.layers or args.undo is not None:
        if not args.backup_dir:
            sys.exit("--layers and --undo need --backup-dir")
        use_table((args.tables or ["table"])[0])
        for sid, sd in sections:
            if args.layers and (not args.only or sid in args.only):
                migrate_layers(sd, Path(args.backup_dir), args.dry_run)
            elif args.undo and sid in args.undo:
                undo(sd, Path(args.backup_dir) / sd.name)
        return
    if args.into_sdata and not args.backup_dir:
        sys.exit("--into-sdata needs --backup-dir")
    cache = None
    if not args.into_sdata:
        cache = args.cache_dir or (sheet.parent / "lightbox" if sheet else None)
        if cache is None:
            sys.exit("give a samplesheet, or --precompute-dir (or --into-sdata --backup-dir)")
        cache = cache.resolve()
        cache.mkdir(parents=True, exist_ok=True)
    tables_of = {}
    for sid, sd in sections:
        ts = [t for t in args.tables if (sd / "tables" / t).exists()] if args.tables else detect_tables(sd)
        tables_of[sid] = ts
        names = ", ".join(f"{t} -> {l}" for t, l in segmentation_labels(ts).items())
        log(f"{sid}: segmentations {names or 'none'}" + ("" if args.tables else " (detected)"))
    if args.stats and Path(args.stats).exists():
        stats = json.loads(Path(args.stats).read_text())
    else:
        raw = {}
        for t in sorted({t for ts in tables_of.values() for t in ts}):
            use_table(t)
            global_stats([sd for sid, sd in sections if t in tables_of[sid]], raw, final=False)
        stats = {c: s for c, s in raw.items() if not s["flag"] and s["max"] > s["min"]}
        if args.metrics:
            missing = [m for m in args.metrics if m not in stats]
            if missing:
                log(f"--metrics not found (or constant / 0-1 flags): {missing}")
            stats = {c: s for c, s in stats.items() if c in args.metrics}
        if args.stats:
            Path(args.stats).write_text(json.dumps(stats, indent=1))
    if cache and not args.dry_run:
        (cache / "stats.json").write_text(json.dumps(stats, indent=1))  # the metric ranges of this cache
    log(f"{len(stats)} metrics over {len(sections)} sections" + (f"; precompute folder {cache}" if cache else "; into the SpatialData"))
    for c, s in sorted(stats.items()):
        print(f"  {c:40s} {metric_scale(c, s['min'], s['max']):6s} [{s['min']:.4g}, {s['max']:.4g}] in {s['sections']} sections")
    failed, done = [], collections.Counter()
    for sid, sd in sections:
        if args.only and sid not in args.only:
            continue
        try:
            if not tables_of[sid]:
                raise RuntimeError("no segmentation table (a table annotating shapes or labels, with obsm/spatial)")
            done[run_inplace(sid, sd, tables_of[sid], stats, args) if args.into_sdata
                 else run_cache(sid, sd, tables_of[sid], stats, args, cache)] += 1
        except Exception as err:
            failed.append(sid)
            log(f"FAILED {sid}: {err}")
            if args.into_sdata:
                break  # stop at the first failure (that section is rolled back); fix, then run the rest
    log(f"done: {dict(done)}" + (f"; FAILED: {failed}" if failed else ""))
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
