"""Write a rechunked, read-only copy of each section's images and labels for the viewer.

Usage: python cache_spatialdata.py <samplesheet.csv> <cache_dir> [--row N] [--chunk 512] [--force]

SpatialData writers often store images and labels in big chunks (Xenium: 4096 x 4096, i.e. 32-64 MB per chunk
uncompressed), so the viewer downloads 32-64 MB pieces at medium and close zoom. This copies every image and label
element whose chunks are larger than --chunk (default 512) in y/x into <cache_dir>/<uid>.zarr, with chunks of
--chunk x --chunk in y/x and otherwise the same: zarr v3, the same pyramid levels, dtype, codecs and metadata
(multiscales, coordinate transformations, omero channels). Elements already chunked small enough are not copied; the
viewer reads them from the SpatialData. Nothing is written into the SpatialData.

<cache_dir>/<uid>.json lists the cached elements; the viewer reads an element from the cache only when it is listed
there (written after the element is complete), else from the SpatialData. Elements already listed are skipped unless
--force. Tables are not copied: the viewer keeps reading tables/table/obs from the SpatialData.

The samplesheet needs the columns `section` (uid = section name with every character other than letters, digits,
_ and - replaced by _) and `path` (the SpatialData zarr). --row N handles one row (0-based, for a SLURM array).
"""
import argparse
import csv
import json
import re
import shutil
import time
from pathlib import Path

import numpy as np
import zarr

ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
ap.add_argument("samplesheet", type=Path)
ap.add_argument("cache_dir", type=Path)
ap.add_argument("--row", type=int, help="only this row of the samplesheet (0-based)")
ap.add_argument("--chunk", type=int, default=512, help="chunk size in y and x (default 512)")
ap.add_argument("--force", action="store_true", help="rewrite elements that are already cached")
args = ap.parse_args()


def read_json(path):
    return json.loads(Path(path).read_text())


def write_json(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, indent=2))


def levels(element_dir):
    """Paths of the pyramid levels of a multiscale image/label group (OME-NGFF 0.4 or 0.5 attributes)."""
    attrs = read_json(element_dir / "zarr.json").get("attributes", {})
    ms = (attrs.get("ome") or attrs).get("multiscales") or []
    return [d["path"] for d in ms[0]["datasets"]] if ms else []


def big_chunks(meta, chunk):
    shape = meta["chunk_grid"]["configuration"]["chunk_shape"]
    return any(c > chunk for c in shape[-2:])


def copy_level(src, dst, chunk):
    """Copy one array with chunks of `chunk` in the last two (y, x) dimensions; everything else stays the same."""
    meta = read_json(src / "zarr.json")
    shape = meta["shape"]
    old_chunks = meta["chunk_grid"]["configuration"]["chunk_shape"]
    new_chunks = [*old_chunks[:-2], *[min(chunk, n) for n in shape[-2:]]]
    out = dict(meta, chunk_grid={"name": "regular", "configuration": {"chunk_shape": new_chunks}})
    if dst.exists():
        shutil.rmtree(dst)
    write_json(dst / "zarr.json", out)
    a = zarr.open_array(str(src), mode="r")
    b = zarr.open_array(str(dst), mode="r+")
    # Row strips one source chunk high: a whole source chunk row is decompressed once.
    step = old_chunks[-2]
    for y0 in range(0, shape[-2], step):
        block = a[..., y0:y0 + step, :]
        if np.any(block) or meta.get("fill_value", 0) != 0:
            b[..., y0:y0 + step, :] = block
    # Spot check: a few random windows read back equal to the source.
    rng = np.random.default_rng(0)
    for _ in range(4):
        y, x = (int(rng.integers(0, max(1, n - chunk))) for n in shape[-2:])
        if not np.array_equal(a[..., y:y + chunk, x:x + chunk], b[..., y:y + chunk, x:x + chunk]):
            raise RuntimeError(f"{dst}: copy differs from {src} at y={y}, x={x}")


def cache_section(row):
    uid = re.sub(r"[^A-Za-z0-9_-]", "_", row["section"])
    src = Path(row["path"])
    dst = args.cache_dir / f"{uid}.zarr"
    manifest_path = args.cache_dir / f"{uid}.json"
    manifest = read_json(manifest_path) if manifest_path.exists() else {}
    if manifest.get("source") != str(src):
        manifest = {}
    manifest.update(source=str(src), chunk=args.chunk)
    done = set(manifest.get("elements", []))
    # Root and kind groups: the same attributes, without the consolidated metadata (it would list the old chunks).
    root = read_json(src / "zarr.json")
    root.pop("consolidated_metadata", None)
    write_json(dst / "zarr.json", root)
    for kind in ("images", "labels"):
        if not (src / kind).is_dir():
            continue
        write_json(dst / kind / "zarr.json", {"attributes": {}, "zarr_format": 3, "node_type": "group"})
        for element_dir in sorted(p for p in (src / kind).iterdir() if (p / "zarr.json").is_file()):
            name = f"{kind}/{element_dir.name}"
            paths = levels(element_dir)
            if not paths:
                print(f"{uid} {name}: no multiscales, skipped")
                continue
            if not any(big_chunks(read_json(element_dir / p / "zarr.json"), args.chunk) for p in paths):
                print(f"{uid} {name}: chunks already <= {args.chunk}, read from the SpatialData")
                done.discard(name)
                continue
            if name in done and not args.force:
                print(f"{uid} {name}: cached already")
                continue
            done.discard(name)
            t = time.time()
            out = dst / kind / element_dir.name
            write_json(out / "zarr.json", read_json(element_dir / "zarr.json"))
            for p in paths:
                copy_level(element_dir / p, out / p, args.chunk)
            done.add(name)
            manifest["elements"] = sorted(done)
            write_json(manifest_path, manifest)  # listed only once complete
            print(f"{uid} {name}: {len(paths)} levels in {time.time() - t:.0f} s")
    manifest["elements"] = sorted(done)
    write_json(manifest_path, manifest)


with open(args.samplesheet, newline="") as f:
    rows = [{k.strip(): (v or "").strip() for k, v in r.items()} for r in csv.DictReader(f)]
for i, r in enumerate(rows):
    if args.row is None or i == args.row:
        cache_section(r)
