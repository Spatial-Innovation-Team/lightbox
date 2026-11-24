"""Link each section's SpatialData zarr into the served data folder, for the viewer's "Filter cells" panel.

Usage: python link_spatialdata.py <samplesheet.csv> <data_dir> [--no-describe]

The samplesheet needs the columns `section` (the uid is the section name with every character other than letters,
digits, _ and - replaced by _, as in the export) and `path` (the SpatialData zarr). For every row this creates the
symlink <data_dir>/sdata/<uid> -> <path>. The viewer then reads each section's per-cell table from
sdata/<uid>/tables/table/obs over HTTP. Nothing is copied and nothing is written into the SpatialData.
An existing link is replaced; anything else at that place is left alone.

It also writes <data_dir>/sdata/<uid>.repr.json, the description the viewer's "Section info" pane shows: what
print(sdata) shows (images, labels, points, shapes, tables with their shapes and columns, coordinate systems). The
SpatialData is opened read-only with spatialdata.read_zarr; the JSON is written next to the link, never into it.
Needs the spatialdata package; without it (or with --no-describe) only the links are made.
"""
import csv
import json
import re
import sys
from pathlib import Path


def describe(path):
    """A JSON-friendly description of one SpatialData object (lazy: no image, label or point data is read)."""
    import spatialdata as sd
    from spatialdata.transformations import get_transformation

    sdata = sd.read_zarr(path)

    def systems(element):
        try:
            return sorted(get_transformation(element, get_all=True).keys())
        except Exception:
            return []

    def raster(element):
        # Multiscale elements are DataTrees (one node per scale); single-scale ones are DataArrays.
        if hasattr(element, "children") and element.children:
            scales = [next(iter(element[k].ds.data_vars.values())) for k in element.children]
            first = scales[0]
            return {"dims": list(first.dims), "shape": list(first.shape), "dtype": str(first.dtype), "scales": len(scales)}
        return {"dims": list(element.dims), "shape": list(element.shape), "dtype": str(element.dtype), "scales": 1}

    def n_points(name):
        # Row count from the parquet metadata, so the points are not loaded.
        try:
            import pyarrow.parquet as pq
            files = sorted((Path(path) / "points" / name).rglob("*.parquet"))
            files = [f for f in files if f.is_file()]
            return sum(pq.ParquetFile(f).metadata.num_rows for f in files) if files else None
        except Exception:
            return None

    elements = {"images": {}, "labels": {}, "points": {}, "shapes": {}, "tables": {}}
    for name, el in sdata.images.items():
        elements["images"][name] = {**raster(el), "coordinate_systems": systems(el)}
    for name, el in sdata.labels.items():
        elements["labels"][name] = {**raster(el), "coordinate_systems": systems(el)}
    for name, el in sdata.points.items():
        elements["points"][name] = {"n": n_points(name), "columns": [str(c) for c in el.columns],
                                    "coordinate_systems": systems(el)}
    for name, el in sdata.shapes.items():
        geometry = str(el.geometry.geom_type.iloc[0]) if len(el) else None
        elements["shapes"][name] = {"n": int(len(el)), "geometry": geometry, "radius": "radius" in el.columns,
                                    "columns": [str(c) for c in el.columns if c != "geometry"],
                                    "coordinate_systems": systems(el)}
    for name, t in sdata.tables.items():
        attrs = t.uns.get("spatialdata_attrs", {}) or {}
        region = attrs.get("region")
        elements["tables"][name] = {
            "n_obs": int(t.n_obs), "n_vars": int(t.n_vars), "obs": [str(c) for c in t.obs.columns],
            "obsm": [str(k) for k in t.obsm.keys()], "layers": [str(k) for k in t.layers.keys()],
            "uns": [str(k) for k in t.uns.keys()],
            "region": list(region) if isinstance(region, (list, tuple)) or hasattr(region, "tolist") else region,
            "region_key": attrs.get("region_key"), "instance_key": attrs.get("instance_key"),
        }
    by_system = {}
    for kind in ("images", "labels", "points", "shapes"):
        for name, info in elements[kind].items():
            for cs in info["coordinate_systems"]:
                by_system.setdefault(cs, []).append(name)
    return {"path": str(path), "repr": str(sdata), "elements": elements, "coordinate_systems": by_system}


args = [a for a in sys.argv[1:] if not a.startswith("--")]
sheet, data_dir = Path(args[0]), Path(args[1])
want_description = "--no-describe" not in sys.argv
if want_description:
    try:
        import spatialdata  # noqa: F401
    except Exception as err:  # not installed, or fails to import (e.g. numba without a writable NUMBA_CACHE_DIR)
        print(f"spatialdata can't be imported ({type(err).__name__}: {err}): no sdata/<uid>.repr.json written")
        want_description = False

links = data_dir / "sdata"
links.mkdir(parents=True, exist_ok=True)
with open(sheet, newline="") as f:
    rows = [{k.strip(): (v or "").strip() for k, v in row.items()} for row in csv.DictReader(f)]
for row in rows:
    uid = re.sub(r"[^A-Za-z0-9_-]", "_", row["section"])
    target = Path(row["path"])
    link = links / uid
    if not (target / "tables" / "table").is_dir():
        print(f"skip {uid}: no tables/table in {target}")
        continue
    if link.is_symlink():
        link.unlink()
    elif link.exists():
        print(f"skip {uid}: {link} exists and is not a link")
        continue
    link.symlink_to(target.resolve(), target_is_directory=True)
    print(f"{link} -> {target}")
    if want_description:
        out = links / f"{uid}.repr.json"
        try:
            out.write_text(json.dumps(describe(target.resolve()), indent=1, default=str))
            print(f"  described in {out.name}")
        except Exception as err:  # one unreadable section must not stop the others
            print(f"  no description for {uid}: {type(err).__name__}: {err}")
