"""Synthetic example data for Lightbox: SpatialData objects, each with 2-3 segmentations, at a configurable size.

usage: make_dummy_data.py OUT_DIR [--n-objects 100] [--min-cells 20000] [--max-cells 500000] [--seed 0]
                          [--part I --parts K]   (generate only objects with index % K == I, for array jobs)
       lightbox example [OUT_DIR] [...]   the same, with small defaults: OUT_DIR ./lightbox-example, --n-objects 3,
                                          --min-cells 5000, --max-cells 50000

Writes OUT_DIR/data/section_<NNN>/ (zarr v3 SpatialData) and OUT_DIR/samplesheet.csv (id, path relative to the
samplesheet, so the folder can be moved or shared, plus two example
metadata columns: tissue (text) and batch (1-6), drawn per object). Each object:
  images/morphology_focus  DAPI-like image (uint16, 2 µm per pixel, multiscale) rendered from the cell positions
  shapes/cell_boundaries_<seg>  circles at the cell centroids (µm; identity to global)
  tables/table_<seg>       obs: cell_id, region, cell_area, transcript_counts, control_probe_counts,
                           spoqc_hqpr_mean, spoqc_hqtr_mean, spoqc_hqcr_mean; obsm["spatial"] (µm)
<seg> (named as in RFC 6) is vendor and proseg, plus cellpose in about half of the objects. Cell counts are drawn log-uniformly between
--min-cells and --max-cells, independently per segmentation. The tissue is a random smooth blob (sum of Gaussians,
thresholded); cell density and a "quality" field vary smoothly over it, and the QC metrics follow the quality
field, so thresholds remove spatially coherent regions as in real data. Deterministic for a given --seed. Never
touches existing data: refuses an object folder that already exists.
"""
import argparse, csv
from pathlib import Path

import numpy as np

GRID = 256  # resolution of the blob, density and quality fields
SEGS = {"vendor": 60.0, "proseg": 75.0, "cellpose": 45.0}  # median object area (µm²)


def smooth_field(rng, n_bumps, width):
    """Sum of random Gaussian bumps on a GRID² square, scaled to [0, 1]."""
    y, x = np.mgrid[0:GRID, 0:GRID] / GRID
    f = np.zeros((GRID, GRID))
    for _ in range(n_bumps):
        cx, cy = rng.uniform(0.15, 0.85, 2)
        s = rng.uniform(0.5, 1.5) * width
        f += rng.uniform(0.4, 1.0) * np.exp(-((x - cx) ** 2 + (y - cy) ** 2) / (2 * s * s))
    return (f - f.min()) / max(f.max() - f.min(), 1e-9)


def sample_cells(rng, density, n, side_um):
    p = density.ravel() / density.sum()
    idx = rng.choice(p.size, size=n, p=p)
    gy, gx = np.divmod(idx, GRID)
    return np.c_[(gx + rng.random(n)) / GRID * side_um, (gy + rng.random(n)) / GRID * side_um]


def at(field, xy, side_um):
    g = np.clip((xy / side_um * GRID).astype(int), 0, GRID - 1)
    return field[g[:, 1], g[:, 0]]


def metrics(rng, seg, xy, quality, side_um):
    n = len(xy)
    q = np.clip(at(quality, xy, side_um) + rng.normal(0, 0.08, n), 0, 1)
    area = rng.lognormal(np.log(SEGS[seg]), 0.45, n)
    counts = rng.poisson(rng.lognormal(np.log(1.2), 0.5, n) * area * (0.3 + 1.2 * q)).astype(np.float64)
    hqpr = np.clip(rng.beta(8, 2, n) * (0.55 + 0.45 * q), 0, 1)
    hqtr = np.clip(0.35 + 0.55 * q + rng.normal(0, 0.06, n), 0, 1)
    hqcr = np.clip(q ** 1.5 + rng.normal(0, 0.1, n), 0, 1)
    hqcr[rng.random(n) < 0.25 * (1 - q)] = 0.0  # as in real data, a share of cells with no high-quality coverage
    return {"cell_area": area, "transcript_counts": counts,
            "control_probe_counts": rng.poisson(0.2 + 1.5 * (1 - q)).astype(np.float64),
            "spoqc_hqpr_mean": hqpr, "spoqc_hqtr_mean": hqtr, "spoqc_hqcr_mean": hqcr}


def make_object(k, out: Path, args):
    import anndata as ad
    import geopandas as gpd
    import pandas as pd
    import spatialdata as sd
    from scipy.ndimage import gaussian_filter
    from shapely.geometry import Point  # noqa: F401  (geopandas.points_from_xy below)
    from spatialdata.models import Image2DModel, ShapesModel, TableModel
    from spatialdata.transformations import Identity, Scale

    rng = np.random.default_rng([args.seed, k])
    name = f"section_{k + 1:03d}"
    dest = out / "data" / name
    if dest.exists():
        print(f"{name}: exists, skipped", flush=True)
        return name, dest
    side_um = rng.uniform(3000, 8000)
    blob = smooth_field(rng, rng.integers(3, 9), 0.12)
    mask = blob > rng.uniform(0.25, 0.45)
    density = mask * (0.3 + smooth_field(rng, 12, 0.06))
    quality = smooth_field(rng, 6, 0.15)
    segs = ["vendor", "proseg"] + (["cellpose"] if rng.random() < 0.5 else [])
    lo, hi = np.log(args.min_cells), np.log(args.max_cells)
    shapes, tables, all_xy = {}, {}, []
    for seg in segs:
        n = int(np.exp(rng.uniform(lo, hi)))
        xy = sample_cells(rng, density, n, side_um)
        all_xy.append(xy)
        gdf = gpd.GeoDataFrame({"radius": np.sqrt(SEGS[seg] / np.pi) * np.ones(n)},
                               geometry=gpd.points_from_xy(xy[:, 0], xy[:, 1]))
        region = f"cell_boundaries_{seg}"
        shapes[region] = ShapesModel.parse(gdf, transformations={"global": Identity()})
        obs = pd.DataFrame(metrics(rng, seg, xy, quality, side_um))
        obs.insert(0, "cell_id", np.arange(n))
        obs["region"] = pd.Categorical([region] * n)
        obs.index = obs.index.astype(str)
        tables[f"table_{seg}"] = TableModel.parse(ad.AnnData(obs=obs, obsm={"spatial": xy}), region=region,
                                                 region_key="region", instance_key="cell_id")
    # DAPI-like image at 2 µm per pixel: cell density + nuclei texture + background noise
    um_px = 2.0
    size = int(np.ceil(side_um / um_px))
    xy = np.concatenate(all_xy)
    h, _, _ = np.histogram2d(xy[:, 1], xy[:, 0], bins=size, range=[[0, side_um], [0, side_um]])
    img = gaussian_filter(h, 1.2) * 900 + gaussian_filter(rng.random((size, size)), 3) * 300 + rng.random((size, size)) * 120
    img = np.clip(img, 0, 65535).astype(np.uint16)[None]
    images = {"morphology_focus": Image2DModel.parse(img, dims=("c", "y", "x"), scale_factors=[2, 2, 2],
                                                     transformations={"global": Scale([um_px, um_px], axes=("x", "y"))})}
    sdata = sd.SpatialData(images=images, shapes=shapes, tables=tables)
    sdata.write(dest)
    print(f"{name}: {', '.join(f'{s} {len(a):,}' for s, a in zip(segs, all_xy))} cells, {side_um / 1000:.1f} mm, "
          f"image {size}²", flush=True)
    return name, dest


def main(argv=None, example=False):
    """example: `lightbox example` (OUT_DIR optional, default ./lightbox-example; a small dataset by default)."""
    p = argparse.ArgumentParser(prog="lightbox example" if example else None, description=__doc__,
                                formatter_class=argparse.RawDescriptionHelpFormatter)
    if example:
        p.add_argument("out", type=Path, nargs="?", default=Path("lightbox-example"))
    else:
        p.add_argument("out", type=Path)
    p.add_argument("--n-objects", type=int, default=3 if example else 100)
    p.add_argument("--min-cells", type=int, default=5000 if example else 20000)
    p.add_argument("--max-cells", type=int, default=50000 if example else 500000)
    p.add_argument("--seed", type=int, default=0)
    p.add_argument("--part", type=int, default=0)
    p.add_argument("--parts", type=int, default=1)
    args = p.parse_args(argv)
    (args.out / "data").mkdir(parents=True, exist_ok=True)
    for k in range(args.n_objects):
        if k % args.parts == args.part:
            make_object(k, args.out, args)
    if args.part == 0:  # the samplesheet lists all objects (id, path); written by part 0
        with open(args.out / "samplesheet.csv", "w", newline="") as f:
            w = csv.writer(f)
            w.writerow(["id", "path", "tissue", "batch"])
            for k in range(args.n_objects):
                meta = np.random.default_rng([args.seed, k, 1])  # independent of the data, so it can be rewritten
                # paths relative to the samplesheet, so the project folder can be moved or shared as a whole
                w.writerow([f"section_{k + 1:03d}", f"data/section_{k + 1:03d}",
                            meta.choice(["Breast", "Skin", "Lung", "Brain", "Colon"]), int(meta.integers(1, 7))])
        if example:
            sheet = args.out / "samplesheet.csv"
            print(f"example data in {args.out}; next: lightbox precompute {sheet} && lightbox launch {sheet}")


if __name__ == "__main__":
    main()
