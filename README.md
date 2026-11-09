# Spatial omics QC viewer for multiple sections

An interactive [Vitessce](https://vitessce.io) view for comparing the segmentation quality of many tissue sections side by side.

![Twelve Xenium sections in a three-column grid showing marker gene channels, with the sort panel and layer controller on the right](docs/viewer.png)

- **One panel per section** in a 3-column grid, titled with its rank and metric value
- **Sort panel**: choose any QC metric and ascending or descending order, and the sections rearrange
- **Custom QC score**: combine several metrics with your own weights, preview the ranking, then apply it to the grid
- **Saved score versions**: name scores, switch between them, and compare two rankings side by side with arrows
- **One shared layer controller** for channels, contrast and segmentation overlays across all panels
- **Independent pan and zoom**: only the panel under the pointer moves
- **Same contrast everywhere**: channel windows are pooled over all sections, so panels are directly comparable
- **Marker gene layer**: one transcript-density channel per gene, with the same controls as the other channels
- **Cell outlines**: a `Cells` segmentation overlay

Channel, contrast and zoom settings are kept when you re-sort.

It was built for [SegTraQ](https://github.com/LazDaria/SegTraQ) QC of 1 mm centre crops from 12 sections of the 10x Xenium FFPE human breast biomarkers dataset. The viewer itself only needs OME-TIFFs and a table of per-section metrics.

## Repository layout

```
├── viewer/viewer.html              the viewer page: Vitessce plus the sort panel
├── scripts/
│   ├── export_vitessce.py          SpatialData zarr → image, marker gene and segmentation OME-TIFFs
│   ├── slurm/export_array.sbatch   runs the export for every section on a SLURM cluster
│   ├── build_vitessce.py           OME-TIFFs + ranking CSV → config.json, installs the viewer
│   ├── serve_cors.py               local file server with CORS and byte ranges
│   └── check_render.py             optional headless render check
├── examples/
│   ├── section_ranking.csv         ranking table from the original 12-section analysis
│   └── config.json                 the Vitessce config built from it
└── docs/viewer.png
```

The exported images are not in this repository (about 50 MB per section), so `examples/` shows the file formats but can't be opened on its own.

## Requirements

- [uv](https://docs.astral.sh/uv/) to run the build script, which then installs its own dependencies
- Python 3.10 or newer
- A Chromium-based browser such as Chrome or Edge, with internet access (Vitessce is loaded from a CDN)
- For the export only: a Python environment with `spatialdata`, `tifffile`, `numpy`, `pandas` and `scipy`

## Usage

### 1. Export each section to OME-TIFF

```bash
python scripts/export_vitessce.py <section.zarr> data/<uid>
```

This writes `data/<uid>_img.ome.tif`, `data/<uid>_genes.ome.tif` and `data/<uid>_seg.ome.tif`. To run all sections on a SLURM cluster:

```bash
export DATA_DIR=/path/to/zarrs OUT_DIR=/path/to/output CONDA_ENV=/path/to/env
mkdir -p logs
sbatch -a 0-$(( $(ls -d "$DATA_DIR"/*.zarr | wc -l) - 1 )) -p <partition> scripts/slurm/export_array.sbatch
```

If you ran the export on a cluster, copy the OME-TIFFs to a local `data/` folder.

### 2. Build the viewer

```bash
uv run scripts/build_vitessce.py data section_ranking.csv --name "My QC grid"
```

This writes `config.json`, `viewer.html` and a copy of the ranking table into `data/`.

### 3. Serve and open

```bash
python3 scripts/serve_cors.py data 8791
```

Keep this running, then open <http://localhost:8791/viewer.html>.

To serve on a different port, pass the matching `--base-url http://localhost:<port>` in step 2.

## Custom QC score

Press **Custom score…** in the sort panel. It starts with one metric:

1. Choose the metric from the dropdown.
2. Enter a weight. Weights can be any numbers of 0 or more. Each metric's share of the total is shown next to its weight, so weights of 1 and 1 give 50% and 50%.
3. Choose whether **High** or **Low** is good. Known metrics start with the usual direction, which you can change. Others, such as cell count or your own columns, must be set by hand.
4. Press **+** under the last metric to add another, or the bin icon to remove one. Each metric can be used once.

Each metric is min-max normalized across sections, so the best section gets 1 and the worst gets 0:

```
high is good:  scaled = (value - min) / (max - min)
low is good:   scaled = (max - value) / (max - min)

share = weight / sum of all weights
score = sum over selected metrics of (share × scaled)
```

The score runs from 0 to 1 and **higher is better**, which is the opposite of `qc_score_mean_rank`. A metric with the same value in every section contributes 0. A section missing a selected metric gets `n/a` and is ranked last.

The ranking list updates as you edit, and the grid doesn't change until you press **Apply order to panels**. The score is then available as `Custom QC score` in the metric dropdown until the page is reloaded.

Because the scaling is relative to the sections in the table, a score is only comparable within one set of sections.

### Saving and comparing scores

Next to the **+** are two more buttons:

- **Save** asks for a name and stores the score in your browser, so it's still there after a reload. Saved scores belong to this browser and this set of sections, and aren't shared with other people. Saving a changed score under a new name keeps the original as a separate version.
- **Compare** lets you pick two scores: any saved score, or the current one, which doesn't have to be saved. The two rankings appear side by side, with an arrow from each section on the left to its place on the right. The arrows are green for sections that move up, red for down, and grey for no change. If you compare the current score, the rankings and arrows update as you edit it.

`< name >` next to the heading switches between versions. A `.` after the name, as in `< name . >`, means the version has changes that aren't saved. Each version keeps its unsaved changes while you switch.

## Marker gene layer

The export bins each gene's transcripts (quality value of at least 20) onto the image grid and smooths them slightly, one channel per gene, in `<uid>_genes.ome.tif`. They appear as a separate **Marker genes** layer in the layer controller.

| Preset channels | Other channels in the file |
|---|---|
| EPCAM (epithelial), KRT5 (basal), CD3E (T cells), CD68 (macrophages), ACTA2 (smooth muscle), PECAM1 (endothelial) | MS4A1 (B cells), ESR1, PGR, ERBB2, MKI67, GATA3 |

Viv draws at most 6 channels per image layer. To see a gene that isn't preset, choose it from a channel's dropdown in the **Marker genes** layer, then lower that channel's upper contrast slider, because Vitessce resets it to the full range. To see the markers clearly in the overview, hide the **Cells** and **Morphology and H&E** layers with their eye icons. Channel intensities show relative transcript density, and each gene's contrast is shared across sections.

## Input files

### `section_ranking.csv`

One row per section. See [`examples/section_ranking.csv`](examples/section_ranking.csv).

| Column | Required | Meaning |
|---|---|---|
| `section` | yes | Name shown in the panel title |
| `uid` | yes | File prefix of the section's OME-TIFFs |
| `qc_score_mean_rank` | yes | Composite score, where higher is worse. Sets the initial worst-to-best order |
| `pct_cells_flagged` | no | Percentage of failing cells, available as a sort metric |
| any other numeric column | no | Appears in the sort panel automatically |

Values must not contain commas, because the viewer uses a simple CSV parser.

## Adapting to your data

| To change | Edit |
|---|---|
| Crop size, pixel size, downsampling | `SIZE_UM`, `PX`, `DS` in `export_vitessce.py` |
| SpatialData element names (`he_image`, `morphology_focus`, `cell_labels`, `table`) | `export_vitessce.py` |
| Marker genes in the file | `MARKER_GENES` in `export_vitessce.py` |
| Channels shown by default, and their colors | `PRESET_CHANNELS` and `PRESET_MARKERS` in `build_vitessce.py` |
| Initial framing of each panel | `CAMERA` in `build_vitessce.py` |
| Panels per row | `COLUMNS` in `build_vitessce.py` |
| Metric labels, decimals, default good direction | `KNOWN_METRICS` in `viewer/viewer.html` |

`export_vitessce.py` assumes Xenium data with an H&E image. View units are micrometres because the OME-TIFFs set their physical pixel size, so a target of 500/500 centres a 1 mm crop. If you change the crop size, update `CAMERA` to match.

After editing the viewer, re-run step 2 to install it into your data folder.

## How it works

**Shared controller.** One `layerControllerBeta` view and all spatial views are linked with meta coordination. Each dataset's files get `coordinationValues.fileUid` set to `image` or `segmentation`, so one layer definition matches every dataset.

**Independent cameras.** Each panel gets its own coordination scope for `spatialTargetX`, `spatialTargetY` and `spatialZoom`.

**Sort panel.** vitessce.io can't host custom controls, so `viewer.html` embeds the Vitessce React component and registers the panel as a plugin view. A re-sort takes the live config, moves the panels to their new grid slots, rewrites the titles and sets a new `config.uid`. Vitessce then remounts, so the images reload after each sort.

**Using the config without the sort panel.** `config.json` is a plain Vitessce config, so it also opens at `https://vitessce.io/?url=http://localhost:8791/config.json`.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| Panels go blank on hover or redraw, with "only 6 are allowed" in the console | Viv renders at most 6 channels per image layer. Keep `PRESET_CHANNELS` and `PRESET_MARKERS` at 6 or fewer each |
| Old config keeps loading | Browser cache. The server sends `Cache-Control: no-store`, so a hard reload should clear it |
| `Could not load the viewer: ...` | `config.json` or `section_ranking.csv` is missing from the served folder. Re-run step 2 |
| Blank panels or network errors for the images | The file server isn't running, or its port differs from `--base-url` |
| Blank panels on vitessce.io only | The browser is blocking public site → localhost requests. Allow local network access when prompted |
| "OME-TIFF offsets JSON file is missing" in the console | Harmless; it only slows loading a little |
| "Too many active WebGL contexts" after several re-sorts | Expected: the browser drops contexts from the panels replaced by the re-sort |

The label pyramids are downsampled by striding (nearest neighbour), so cell ids stay intact at every level. Marker gene pyramids are averaged instead, so sparse transcripts don't disappear when zoomed out.

## Checking a render

```bash
uvx playwright install chromium   # first time only
uv run scripts/check_render.py my_check
```

This loads the served viewer headless, zooms a panel, re-sorts, writes `my_check_loaded.png`, `my_check_zoomed.png` and `my_check_sorted.png`, and prints console errors. Software rendering is slow, so allow a few minutes.

## Versions

Vitessce JS 4.1.2, Vitessce Python 3.9.8, config schema 1.0.17, spatialdata 0.8, SegTraQ 0.0.7.
