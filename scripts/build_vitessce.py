# /// script
# requires-python = ">=3.10"
# dependencies = ["vitessce==3.9.8", "tifffile", "numpy", "pandas"]
# ///
"""Build the multi-section Vitessce grid and install the sortable viewer next to the data.

Usage: uv run scripts/build_vitessce.py <data_dir> <section_ranking.csv> [--base-url URL] [--name NAME]

Writes config.json, viewer.html and section_ranking.csv into <data_dir>.
"""
import argparse, json, math, shutil
from pathlib import Path
import numpy as np, pandas as pd, tifffile
from vitessce import VitessceConfig, CoordinationLevel as CL, hconcat
from vitessce.wrappers import ImageOmeTiffWrapper, ObsSegmentationsOmeTiffWrapper

# Settings to adapt to your data
COLUMNS = 3  # image panels per grid row
CAMERA = {"spatialTargetX": 500, "spatialTargetY": 500, "spatialZoom": -1.9}  # view units are um (1 mm crop)
# (channel index in the OME-TIFF, display color, initially visible). Viv renders at most 6 channels per
# image layer, so a 7th makes panels vanish on redraw. Other channels stay selectable in the layer controller.
PRESET_CHANNELS = [
    (0, [80, 120, 255], True),
    (1, [255, 0, 255], True),
    (3, [0, 255, 0], False),
    (4, [255, 0, 0], False),
    (5, [0, 255, 0], False),
    (6, [0, 0, 255], False),
]

GRID_WIDTH, PANEL_HEIGHT = 9, 3  # the 12-column layout gives 9 columns to images, 3 to the controllers

ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
ap.add_argument("data_dir", type=Path, help="folder with <uid>_img.ome.tif and <uid>_seg.ome.tif")
ap.add_argument("ranking", type=Path, help="CSV with columns section, uid, qc_score_mean_rank (higher = worse)")
ap.add_argument("--base-url", default="http://localhost:8791", help="URL the data folder is served from")
ap.add_argument("--name", default="Spatial omics QC grid", help="name of the Vitessce config")
args = ap.parse_args()

vdir, base = args.data_dir, args.base_url
ranking = pd.read_csv(args.ranking).sort_values("qc_score_mean_rank", ascending=False).reset_index(drop=True)  # worst first

# shared contrast windows: pooled 1st/99.7th percentiles over all sections, so panels are directly comparable
samples = {idx: [] for idx, _, _ in PRESET_CHANNELS}
for uid in ranking.uid:
    with tifffile.TiffFile(vdir / f"{uid}_img.ome.tif") as t:
        lowest_level = t.series[0].levels[-1].asarray()
    for idx in samples:
        samples[idx].append(lowest_level[idx].ravel()[::7])
win = {idx: [int(np.percentile(np.concatenate(v), 1)), int(np.percentile(np.concatenate(v), 99.7))]
       for idx, v in samples.items()}

vc = VitessceConfig(schema_version="1.0.17", name=args.name)
views, dsets = [], []
for i, r in ranking.iterrows():
    tag = "worst" if i == 0 else ("best" if i == len(ranking) - 1 else "")
    failing = f" · {r.pct_cells_flagged:.0f}% cells fail" if "pct_cells_flagged" in ranking else ""
    title = f"#{i+1}{' (' + tag + ')' if tag else ''} {r.section} · score {r.qc_score_mean_rank:.2f}{failing}"
    ds = vc.add_dataset(name=title).add_object(ImageOmeTiffWrapper(img_url=f"{base}/{r.uid}_img.ome.tif"))
    ds.add_object(ObsSegmentationsOmeTiffWrapper(img_url=f"{base}/{r.uid}_seg.ome.tif", obs_types_from_channel_names=True))
    dsets.append(ds)
    views.append(vc.add_view("spatialBeta", dataset=ds).set_props(title=title))
lc = vc.add_view("layerControllerBeta", dataset=dsets[0])

image_layer = {
    "imageLayer": CL([{
        "fileUid": "image", "spatialLayerOpacity": 1.0, "spatialLayerVisible": True,
        "photometricInterpretation": "BlackIsZero",
        "imageChannel": CL([
            {"spatialTargetC": idx, "spatialChannelColor": color, "spatialChannelVisible": visible,
             "spatialChannelOpacity": 1.0, "spatialChannelWindow": win[idx]}
            for idx, color, visible in PRESET_CHANNELS
        ]),
    }]),
}
segmentation_layer = {
    "segmentationLayer": CL([{
        "fileUid": "segmentation", "spatialLayerVisible": True, "spatialLayerOpacity": 1.0,
        "segmentationChannel": CL([
            {"obsType": "Cells", "spatialTargetC": 0, "spatialChannelColor": [255, 255, 255], "spatialChannelVisible": True,
             "spatialChannelOpacity": 0.6, "spatialSegmentationFilled": False, "spatialSegmentationStrokeWidth": 1.0,
             "obsColorEncoding": "spatialChannelColor"},
            {"obsType": "QC fail", "spatialTargetC": 1, "spatialChannelColor": [255, 40, 40], "spatialChannelVisible": True,
             "spatialChannelOpacity": 0.45, "spatialSegmentationFilled": True, "spatialSegmentationStrokeWidth": 1.0,
             "obsColorEncoding": "spatialChannelColor"},
        ]),
    }]),
}
# pan/zoom is independent per panel (own camera scope); layers/contrast stay shared via the one controller
for k, v in enumerate(views):
    vc.link_views_by_dict([v], CAMERA, meta=False, scope_prefix=f"cam{k}")
vc.link_views_by_dict(views + [lc], {**image_layer, **segmentation_layer}, meta=True)

vc.layout(hconcat(*views, lc))
cfg = vc.to_dict(base_url=base)

# Explicit grid positions, so any number of sections gets equally sized panels
panel_width = GRID_WIDTH // COLUMNS
n_rows = math.ceil(len(views) / COLUMNS)
for i, view in enumerate(cfg["layout"][:-1]):
    view.update(x=panel_width * (i % COLUMNS), y=PANEL_HEIGHT * (i // COLUMNS), w=panel_width, h=PANEL_HEIGHT)
cfg["layout"][-1].update(x=GRID_WIDTH, y=0, w=12 - GRID_WIDTH, h=n_rows * PANEL_HEIGHT)

# give every dataset's files the fileUids referenced in the shared layer coordination
for d in cfg["datasets"]:
    for f in d["files"]:
        f.setdefault("coordinationValues", {})["fileUid"] = "image" if f["fileType"] == "image.ome-tiff" else "segmentation"

(vdir / "config.json").write_text(json.dumps(cfg, indent=1))
shutil.copy(Path(__file__).resolve().parent.parent / "viewer" / "viewer.html", vdir / "viewer.html")
(vdir / "section_ranking.csv").write_text(args.ranking.read_text())
print("contrast windows:", win)
print(f"Serve {vdir}, then open {base}/viewer.html")
