"""Precompute what the WebGL viewer (app/) needs, into each section's SpatialData (add-only).

usage:
  precompute_viewer.py SDATA [SDATA ...] --backup-dir DIR [--only NAME ...] [--dry-run] [--preview-png DIR]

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
  images["viewer_preview"] 128x128 uint8, channel 0 of the morphology image over the same extent.
Existing arrays are never rewritten. The only existing files that change are the obs column list
(tables/table/obs/zarr.json) and the root's consolidated metadata (zarr.json); both are backed up first, together
with table.obs as parquet and table.uns as JSON. After writing, every other pre-existing file is checked to be
unchanged (size and mtime; the JSON metadata by content).

Metrics: numeric obs columns (int/float) except ids, coordinates, z_level, 0/1 flags and columns constant over all
sections. Scale: linear for bounded metrics (all values within [0, 1], or pct_* within [0, 100]) and for metrics with
negative values, otherwise log1p.

--undo NAME ... takes this script's additions out of those sections again (moved into their latest backup folder,
never deleted) and restores the two metadata files from that backup; only if the section is exactly in the state
this script left it in.
"""
import argparse, datetime, hashlib, json, os, re, shutil, sys
from pathlib import Path

import numpy as np
import zarr

VERSION = 1
N_BUCKETS, MISSING, GRID = 1000, 65535, 1024
PREVIEW = 128
COMBINED = ("spoqc_mean_hqcr_hqtr_hqpr", ["spoqc_hqcr_mean", "spoqc_hqtr_mean", "spoqc_hqpr_mean"])
NOT_A_METRIC = re.compile(r"^(cell_id|cell_labels|z_level|x_centroid|y_centroid|region|viewer_.*|.*__bucket)$"
                          r"|(_id|_ids|_idx|_idxs|_index|_label|_labels)$")
ALLOWED_CHANGES = {"zarr.json", "tables/table/obs/zarr.json"}


def log(*a):
    print(datetime.datetime.now().strftime("%H:%M:%S"), *a, flush=True)


# ---- reading --------------------------------------------------------------------------------------------------
def obs_columns(sd: Path):
    """column -> (encoding, dtype) for every obs column, from the zarr metadata only."""
    obs = sd / "tables/table/obs"
    order = json.loads((obs / "zarr.json").read_text())["attributes"]["column-order"]
    cols = {}
    for c in order:
        z = json.loads((obs / c / "zarr.json").read_text())
        cols[c] = (z.get("attributes", {}).get("encoding-type", "array"), z.get("data_type"))
    return order, cols


def numeric_candidates(sd: Path, extra_skip=()):
    order, cols = obs_columns(sd)
    tattrs = json.loads((sd / "tables/table/zarr.json").read_text())["attributes"]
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
    return np.asarray(zarr.open_array(sd / "tables/table/obs" / name, mode="r")[:], dtype=np.float64)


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


def image_element(sd: Path):
    for name in ("morphology_focus", "morphology_mip"):
        if (sd / "images" / name / "zarr.json").exists():
            return name
    names = sorted(p.name for p in (sd / "images").iterdir() if (p / "zarr.json").exists() and p.name != "viewer_preview")
    if not names:
        raise RuntimeError("no image element")
    return names[0]


def image_to_global(sd: Path, name):
    a = json.loads((sd / "images" / name / "zarr.json").read_text())["attributes"]
    ms = a.get("ome", a)["multiscales"][0]
    gl = [t for t in ms.get("coordinateTransformations", []) if t.get("output", {}).get("name") == "global"]
    return ngff_matrix(gl[:1] if gl else [])


def centroids_px(sd: Path, img):
    """Cell centroids in the image's pixel space (level 0): obsm/spatial in the table's region element's space ->
    global (that element's transform) -> image pixels (inverse of the image's transform)."""
    tattrs = json.loads((sd / "tables/table/zarr.json").read_text())["attributes"]
    region = tattrs["region"][0] if isinstance(tattrs["region"], list) else tattrs["region"]
    sattrs = json.loads((sd / "shapes" / region / "zarr.json").read_text())["attributes"]
    gl = [t for t in sattrs.get("coordinateTransformations", []) if t.get("output", {}).get("name") == "global"]
    to_global = ngff_matrix(gl[:1])
    m = np.linalg.inv(image_to_global(sd, img)) @ to_global
    xy = zarr.open_array(sd / "tables/table/obsm/spatial", mode="r")[:].astype(np.float64)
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


# ---- preview ----------------------------------------------------------------------------------------------------
def preview(sd: Path, img, extent):
    """128x128 uint8 of channel 0 over the extent, from the coarsest level that still has >= 2 pixels per preview
    pixel; area mean, then contrast 0.5-99.5 % of the non-empty pixels."""
    a = json.loads((sd / "images" / img / "zarr.json").read_text())["attributes"]
    ms = a.get("ome", a)["multiscales"][0]
    x0, y0, x1, y1 = extent
    want = (x1 - x0) / PREVIEW
    best = None
    for d in ms["datasets"]:
        s = ngff_matrix(d.get("coordinateTransformations"))[0, 0]
        if s <= want / 2:
            best = (d["path"], s)
    path, s = best or (ms["datasets"][0]["path"], 1.0)
    arr = zarr.open_array(sd / "images" / img / path, mode="r")
    H, W = arr.shape[-2:]
    f = max(1, int(round((x1 - x0) / s / PREVIEW)))  # level pixels per preview pixel
    n = f * PREVIEW
    ix0, iy0 = int(np.floor(x0 / s)), int(np.floor(y0 / s))
    out = np.zeros((n, n), np.float32)  # outside the image stays 0
    sx0, sy0 = max(ix0, 0), max(iy0, 0)
    sx1, sy1 = min(ix0 + n, W), min(iy0 + n, H)
    if sx1 > sx0 and sy1 > sy0:
        sel = arr[(0,) * (arr.ndim - 2) + (slice(sy0, sy1), slice(sx0, sx1))]
        out[sy0 - iy0:sy1 - iy0, sx0 - ix0:sx1 - ix0] = sel
    mean = out.reshape(PREVIEW, f, PREVIEW, f).mean(axis=(1, 3))
    nz = mean[mean > 0]
    lo, hi = (np.percentile(nz, [0.5, 99.5]) if nz.size else (0, 1))
    covered = [ix0 * s, iy0 * s, (ix0 + n) * s, (iy0 + n) * s]  # within a level pixel of the extent
    return np.clip((mean - lo) / max(hi - lo, 1e-9) * 255, 0, 255).astype(np.uint8), path, s, covered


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
    tg = zarr.open_group(sd / "tables/table", mode="r")
    obs = ad.io.read_elem(tg["obs"])
    obs.to_parquet(dest / "table.obs.parquet")
    uns = ad.io.read_elem(tg["uns"])
    (dest / "table.uns.json").write_text(json.dumps(uns, default=lambda o: o.tolist() if hasattr(o, "tolist") else str(o), indent=1))
    for rel in ALLOWED_CHANGES:
        (dest / rel).parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(sd / rel, dest / rel)
    return dest


# ---- main -------------------------------------------------------------------------------------------------------
def global_stats(paths):
    """metric -> {min, max, flag} over all sections."""
    stats = {}
    for sd in paths:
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
        log(f"pass 1 {sd.name}: {len(cols)} numeric columns")
    return {c: s for c, s in stats.items() if not s["flag"] and s["max"] > s["min"]}


def write_array(group, name, data, attrs):
    chunks = (min(len(data), 1 << 20),)
    a = group.create_array(name, shape=data.shape, dtype=data.dtype, chunks=chunks,
                           compressors=zarr.codecs.ZstdCodec(level=3), fill_value=0)
    a[:] = data
    a.attrs.update(attrs)


def process(sd: Path, stats, args):
    order, cands = numeric_candidates(sd)
    img = image_element(sd)
    xy, um_per_px = centroids_px(sd, img)
    extent = square_extent(xy)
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
    prev, level, lvl_scale, covered = preview(sd, img, extent)
    n = len(keys)
    pix = np.bincount(keys >> 6, minlength=PREVIEW * PREVIEW)
    log(f"{sd.name}: {n} cells, {um_per_px:.4f} µm/px, image {img} (preview from level {level}, {lvl_scale:.1f} px), extent "
        f"{[round(v) for v in extent]}, {len(metrics)} metrics, occupied 128² pixels {int((pix > 0).sum())}, "
        f"max cells per 128² pixel {int(pix.max())}")
    if args.preview_png:
        from PIL import Image
        Path(args.preview_png).mkdir(parents=True, exist_ok=True)
        Image.fromarray(prev).save(Path(args.preview_png) / f"{sd.name}.png")
    if args.dry_run:
        for c, m in list(metrics.items())[:80]:
            print(f"    {c:40s} {m['scale']:6s} [{m['min']:.4g}, {m['max']:.4g}] missing {m['n_missing']}")
        return
    # ---- write (add-only) ----
    order_now, _ = obs_columns(sd)
    if order_now != order:
        raise RuntimeError("obs columns changed while reading; not written")
    new_cols = ["viewer_cell_key", *(([COMBINED[0]]) if COMBINED[0] in metrics else []), *bucket_cols]
    clash = [c for c in new_cols if c in order]
    if clash:
        raise RuntimeError(f"columns already exist (run once only): {clash[:5]}")
    if (sd / "tables/table/uns/qc_viewer").exists() or (sd / "images/viewer_preview").exists():
        raise RuntimeError("uns/qc_viewer or images/viewer_preview already exists")
    before = manifest(sd)
    dest = backup(sd, Path(args.backup_dir) / sd.name / datetime.datetime.now().strftime("%Y%m%d-%H%M%S"))
    log(f"  backup in {dest}")
    added = [f"tables/table/obs/{c}" for c in new_cols] + ["tables/table/uns/qc_viewer", "images/viewer_preview"]
    try:
        write_all(sd, keys, values, metrics, bucket_cols, extent, covered, img, prev, n, order, new_cols, um_per_px)
    except BaseException:
        rollback(sd, dest, added)
        raise
    verify(sd, before, new_cols)


def rollback(sd: Path, dest: Path, added):
    """Back to the state before this run: new paths are moved into the backup folder (not deleted), the changed
    metadata files are restored from the backup."""
    out = dest / "rolled_back"
    for rel in added:
        if (sd / rel).exists():
            (out / rel).parent.mkdir(parents=True, exist_ok=True)
            shutil.move(str(sd / rel), str(out / rel))
    for rel in ALLOWED_CHANGES:
        shutil.copy2(dest / rel, sd / rel)
    log(f"  ROLLED BACK: new paths moved to {out}, metadata restored")


def undo(sd: Path, backups: Path):
    dest = sorted(d for d in backups.iterdir() if (d / "table.obs.parquet").exists())[-1]
    old = json.loads((dest / "tables/table/obs/zarr.json").read_text())["attributes"]["column-order"]
    now = json.loads((sd / "tables/table/obs/zarr.json").read_text())["attributes"]["column-order"]
    added_cols = now[len(old):]
    if now[:len(old)] != old or not added_cols or not all(
            c == "viewer_cell_key" or c == COMBINED[0] or c.endswith("__bucket") for c in added_cols):
        raise RuntimeError(f"{sd.name}: obs is not in the state this script left it in; not undone")
    before = manifest(sd)
    added = [f"tables/table/obs/{c}" for c in added_cols] + ["tables/table/uns/qc_viewer", "images/viewer_preview"]
    out = dest / "undone"
    for rel in added:
        if (sd / rel).exists():
            (out / rel).parent.mkdir(parents=True, exist_ok=True)
            shutil.move(str(sd / rel), str(out / rel))
    for rel in ALLOWED_CHANGES:
        shutil.copy2(dest / rel, sd / rel)
    after = manifest(sd)
    changed = [p for p, v in after.items() if p not in ALLOWED_CHANGES and before.get(p) != v]
    if changed:
        raise RuntimeError(f"{sd.name}: unexpected changes {changed[:5]}")
    log(f"{sd.name}: undone ({len(added_cols)} columns, uns/qc_viewer, viewer_preview moved to {out}; metadata restored)")


def write_all(sd, keys, values, metrics, bucket_cols, extent, covered, img, prev, n, order, new_cols, um_per_px):
    # Without the consolidated metadata (zarr refuses to edit a store opened through it); it is rebuilt at the end.
    # The new arrays and groups come first; the obs column list (which makes them part of the table) and the
    # consolidated metadata are switched last.
    root = zarr.open_group(sd, mode="r+", use_consolidated=False)
    obs = root["tables/table/obs"]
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
    ad.io.write_elem(root["tables/table/uns"], "qc_viewer", uns)
    summary = {"version": VERSION, "n_buckets": N_BUCKETS, "missing": MISSING, "n_cells": n,
               "grid": {"size": GRID, "extent": extent}, "image": img, "um_per_px": um_per_px,
               "preview": {"path": "images/viewer_preview/0", "size": PREVIEW, "extent": covered},
               "metrics": {c: {"scale": m["scale"], "min": m["min"], "max": m["max"], "n_missing": m["n_missing"]}
                           for c, m in metrics.items()}}
    root["tables/table/uns/qc_viewer"].attrs["summary"] = summary
    write_preview(sd, img, prev, covered)
    obs.attrs["column-order"] = order + new_cols
    zarr.consolidate_metadata(zarr.storage.LocalStore(sd))


def write_preview(sd: Path, img, prev, extent):
    """images/viewer_preview, written by spatialdata itself (so it reads back like any other image): one channel
    'preview', one level, transform to global = image transform ∘ (scale to the image pixels, then translation to
    the extent's corner)."""
    import spatialdata as sdlib
    from spatialdata.models import Image2DModel
    from spatialdata.transformations import Affine
    x0, y0, x1, _ = extent
    s = (x1 - x0) / PREVIEW
    m = image_to_global(sd, img) @ np.array([[s, 0, x0], [0, s, y0], [0, 0, 1]])
    sdata = sdlib.read_zarr(sd, selection=("images",))
    sdata.images["viewer_preview"] = Image2DModel.parse(
        prev[None], dims=("c", "y", "x"), c_coords=["preview"],
        transformations={"global": Affine(m, input_axes=("x", "y"), output_axes=("x", "y"))})
    sdata.write_element("viewer_preview")


def verify(sd: Path, before, new_cols):
    after = manifest(sd)
    changed = [p for p, v in before.items() if p not in ALLOWED_CHANGES and after.get(p) != v]
    if changed:
        raise RuntimeError(f"pre-existing files changed: {changed[:10]}")
    import spatialdata as sdlib
    both = sdlib.read_zarr(sd, selection=("tables", "images"))
    t = both["table"]
    if "viewer_preview" not in both.images:
        raise RuntimeError("viewer_preview not readable back")
    missing = [c for c in new_cols if c not in t.obs.columns]
    if missing or "qc_viewer" not in t.uns:
        raise RuntimeError(f"not readable back: {missing[:5]}")
    log(f"  verified: {len(new_cols)} new obs columns, uns['qc_viewer'] with {len(t.uns['qc_viewer']['metrics'])} "
        f"metrics, other files unchanged ({len(before)} checked)")


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("sdata", nargs="+", type=Path)
    p.add_argument("--only", nargs="*", help="write only these sections (by folder name); the stats use all")
    p.add_argument("--backup-dir", required=True)
    p.add_argument("--dry-run", action="store_true")
    p.add_argument("--preview-png", help="also save each preview as a PNG here")
    p.add_argument("--stats", help="cache the global stats in this JSON (reused if it exists)")
    p.add_argument("--undo", nargs="*", help="undo this script's additions in these sections (see above)")
    args = p.parse_args()
    if args.undo:
        for sd in args.sdata:
            if sd.name in args.undo:
                undo(sd, Path(args.backup_dir) / sd.name)
        return
    paths = [s.resolve() if not s.is_symlink() else s for s in args.sdata]
    if args.stats and Path(args.stats).exists():
        stats = json.loads(Path(args.stats).read_text())
    else:
        stats = global_stats(paths)
        if args.stats:
            Path(args.stats).write_text(json.dumps(stats, indent=1))
    log(f"{len(stats)} metrics over {len(paths)} sections")
    for c, s in sorted(stats.items()):
        print(f"  {c:40s} {metric_scale(c, s['min'], s['max']):6s} [{s['min']:.4g}, {s['max']:.4g}] in {s['sections']} sections")
    failed = []
    for sd in paths:
        if args.only and sd.name not in args.only:
            continue
        try:
            process(sd, stats, args)
        except Exception as err:
            failed.append(sd.name)
            log(f"FAILED {sd.name}: {err}")
            break  # stop at the first failure (that section is rolled back); fix, then run the rest
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
