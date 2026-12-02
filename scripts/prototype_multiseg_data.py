"""PROTOTYPE DATA: one SpatialData object with two segmentations, built on a COPY (the source is only read).

usage: prototype_multiseg_data.py SRC DEST

No SpatialData with several segmentations exists yet, so this builds one from a Xenium object:
  cell_table     the source's cell table (Xenium cell segmentation, region cell_circles), without the viewer columns
                 of precompute_viewer.py (viewer_cell_key, *__bucket, spoqc_mean_hqcr_hqtr_hqpr, uns/qc_viewer).
  nucleus_table  SYNTHETIC: one row per Xenium nucleus (shapes/nucleus_boundaries), with metrics computed here:
                   cell_area            nucleus polygon area (µm²)  -- the area of the segmented object
                   transcript_counts    transcripts with overlaps_nucleus == 1 and qv >= 20, per cell_id
                   spoqc_hq{pr,tr,cr}_mean  spoqc_maps value at the nucleus centroid (level 1), /254; NOT the mean
                                        over the nucleus as in the cell table (an approximation for the prototype)
                 Same column names as the cell table where the meaning is the same, so one threshold applies to both.
The images, labels, shapes and points are copied unchanged (shutil.copytree), except the viewer_* images. Writes DEST/repr.txt
(print(sdata)) for the viewer's object panel.
"""
import json, shutil, sys
from pathlib import Path

import numpy as np
import pandas as pd
import zarr

src, dest = Path(sys.argv[1]).resolve(), Path(sys.argv[2])
done = dest / ".copied_by_prototype_multiseg_data"  # a rerun after a failure skips the copy
if dest.exists() and not done.exists():
    sys.exit(f"{dest} exists; not overwritten")
assert dest.resolve() != src and not str(dest.resolve()).startswith(str(src) + "/")

# 1) copy everything except the tables and the viewer images, then rebuild the consolidated metadata of the copy
def skip(d, names):
    rel = Path(d).resolve().relative_to(src)
    return [n for n in names if (rel == Path("tables") and n == "table") or (rel == Path("images") and n.startswith("viewer_"))]


if not done.exists():
    shutil.copytree(src, dest, ignore=skip, symlinks=False)
    zarr.consolidate_metadata(zarr.storage.LocalStore(dest))
    done.touch()
if (dest / "tables/cell_table").exists() or (dest / "tables/nucleus_table").exists():
    sys.exit("tables already written")
print("copied", flush=True)

import anndata as ad
import geopandas as gpd
import spatialdata as sd
from spatialdata.models import TableModel

# 2) cell_table: the source table without this repo's viewer additions
t = ad.read_zarr(src / "tables/table")
drop = [c for c in t.obs.columns if c == "viewer_cell_key" or c.endswith("__bucket") or c == "spoqc_mean_hqcr_hqtr_hqpr"]
t.obs = t.obs.drop(columns=drop)
t.uns.pop("qc_viewer", None)
t.uns.pop("spatialdata_attrs", None)  # set again by TableModel.parse below
t.uns["segmentation"] = {"name": "cell (Xenium)", "synthetic": False, "description": "Xenium cell segmentation; table as in the source"}

# 3) nucleus_table (synthetic)
nuc = gpd.read_parquet(dest / "shapes/nucleus_boundaries/shapes.parquet")
ids = nuc.index.astype(str)
cent = np.c_[nuc.geometry.centroid.x, nuc.geometry.centroid.y]
obs = pd.DataFrame(index=pd.Index(ids, name=None))
obs["cell_id"] = ids
obs["cell_area"] = nuc.geometry.area.to_numpy()
tx = pd.read_parquet(dest / "points/transcripts/points.parquet", columns=["cell_id", "overlaps_nucleus", "qv"])
tx = tx[(tx["overlaps_nucleus"] == 1) & (tx["qv"] >= 20)]
obs["transcript_counts"] = tx.groupby(tx["cell_id"].astype(str)).size().reindex(ids).fillna(0).to_numpy(np.float64)
# shapes are in µm; global = image pixels (the shapes' scale transform); spoqc_maps level 0 = image pixels
sattrs = json.loads((dest / "shapes/nucleus_boundaries/zarr.json").read_text())["attributes"]
scale = [tr for tr in sattrs["coordinateTransformations"] if tr["output"]["name"] == "global"][0]["scale"]
mattrs = json.loads((dest / "images/spoqc_maps/zarr.json").read_text())["attributes"]["ome"]
l1 = mattrs["multiscales"][0]["datasets"][1]
f = l1["coordinateTransformations"][0]["scale"]  # (c, y, x)
maps = np.asarray(zarr.open_array(dest / "images/spoqc_maps" / l1["path"], mode="r")[:])
px = np.clip((cent[:, 0] * scale[0] / f[2]).astype(int), 0, maps.shape[2] - 1)
py = np.clip((cent[:, 1] * scale[1] / f[1]).astype(int), 0, maps.shape[1] - 1)
for c, name in enumerate(["hqpr", "hqtr", "hqcr"]):
    v = maps[c, py, px].astype(np.float64)
    obs[f"spoqc_{name}_mean"] = np.where(v == 255, np.nan, v / 254)
obs["region"] = pd.Categorical(["nucleus_boundaries"] * len(obs))
nt = ad.AnnData(obs=obs, obsm={"spatial": cent})
nt.uns["segmentation"] = {"name": "nucleus (Xenium, SYNTHETIC table)", "synthetic": True,
                          "description": "PROTOTYPE: Xenium nucleus_boundaries with metrics computed by "
                                         "scripts/prototype_multiseg_data.py (area, nuclear transcripts, SpoQC map "
                                         "value at the centroid)"}

# 4) write both tables into the copy
sdata = sd.read_zarr(dest)
sdata.tables["cell_table"] = TableModel.parse(t, region="cell_circles", region_key="region", instance_key="cell_id")
sdata.tables["nucleus_table"] = TableModel.parse(nt, region="nucleus_boundaries", region_key="region", instance_key="cell_id")
sdata.write_element("cell_table")
sdata.write_element("nucleus_table")
sdata.write_consolidated_metadata()
sdata = sd.read_zarr(dest)
(dest / "repr.txt").write_text(str(sdata))
print(sdata, flush=True)
print("cell_table", sdata.tables["cell_table"].shape, "nucleus_table", sdata.tables["nucleus_table"].shape)
print(sdata.tables["nucleus_table"].obs.describe().T.to_string())
