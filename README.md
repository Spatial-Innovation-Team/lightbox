<p align="center"><img src="docs/logo/lightbox-icon.svg" alt="Lightbox logo: a round tissue section of teal dots with a few red (excluded) dots" width="96"></p>

<h1 align="center">Lightbox</h1>

<p align="center"><b>See all your spatial omics sections at once, set QC thresholds, decide what goes downstream.</b></p>

## What is Lightbox

Lightbox is a light table for spatial omics QC. It lays out every tissue section of a dataset side by side, in one
browser tab, so you can compare them and pick. You set per-cell QC thresholds (e.g. on the SpoQC quality maps) once
for all sections, and the excluded cells turn red in every section as you drag. You sort sections by any metric,
compare several segmentations of the same section, and decide what goes downstream. The data comes straight from each
section's SpatialData, prepared once by a precompute step, and the input is a simple samplesheet (`id`, `path`).

- **Use it:** [app/README.md](app/README.md) (precompute, build, serve, and how to use the viewer).
- **What sets it apart:** [SPECS.md](SPECS.md). **Data layout:** [DATA_SPECS.md](DATA_SPECS.md). **Access API:**
  [API_SPECS.md](API_SPECS.md).

## Use Lightbox with an agent

`scripts/lightbox_bridge.py` lets an agent (Claude Code, Codex, any MCP client or shell) open Lightbox in your browser
and answer questions about the live view, or change it: thresholds, sorting, which sections are excluded. Add it as an
MCP server ([examples/mcp.json](examples/mcp.json) for a project's `.mcp.json` in Claude Code, or
`claude mcp add lightbox -- python3 /path/to/lightbox/scripts/lightbox_bridge.py mcp`;
[examples/codex_config.toml](examples/codex_config.toml) for Codex), then ask: "open Lightbox with samplesheet.csv".
Already have Lightbox open? Click the plug icon in its top bar, **Connect agent**, and paste the code it shows (`lightbox:XXX-XXX`) into
the agent chat (or paste the page's URL: the agent opens that view in a new connected tab). The plug icon also sets what
the agent may do (Read, + View, + Annotate), undoes its last action or disconnects. New tabs open in the browser that
connected last, unless the agent names one. Details and the CLI: [API_SPECS.md](API_SPECS.md) section 4.

| Setup | Direction | Chrome | Safari | Firefox |
|---|---|---|---|---|
| Cluster server through an SSH tunnel (`http://localhost:8799`) | Agent opens the page | ✅ tested by a human<br>✅ tested by an agent (automated) | ✅ tested by a human | ⚠️ not tested |
|  | Pairing code | ✅ tested by a human<br>✅ tested by an agent (automated) | ✅ tested by a human | ✅ tested by a human |
| Local samplesheet (the helper serves the site on localhost) | Agent opens the page | ✅ tested by an agent (automated) | ⚠️ not tested | ⚠️ not tested |
|  | Pairing code | ✅ tested by an agent (automated) | ⚠️ not tested | ⚠️ not tested |
| Public https website | Agent opens the page | ⚠️ not tested | ❌ not supported yet | ⚠️ not tested |
|  | Pairing code | ⚠️ not tested | ❌ not supported yet | ⚠️ not tested |
| Agent running on the cluster (not on the laptop) | both | ❌ not supported yet | ❌ not supported yet | ❌ not supported yet |

Tests by an agent run in Chromium (Playwright, `scripts/test_bridge.mjs`). Expected for untested cases: Chrome asks for
local-network permission before an https page may connect to the helper; Safari blocks an https page from connecting to
`ws://127.0.0.1` (mixed content), so for https the helper has to serve the app locally (samplesheet mode); an agent on the
cluster would reach the laptop's helper through a reverse SSH tunnel (documented in API_SPECS.md, not built).

## Legacy viewer: Vitessce (v0.1.0)

Everything below describes the earlier viewer (`viewer/viewer.html`, release v0.1.0): an interactive
[Vitessce](https://vitessce.io) view for comparing the segmentation quality of many tissue sections side by side.
It still works and is kept as the legacy viewer; new work goes into Lightbox (`app/`).

![Xenium sections in a scrolling three-column grid, each showing its SpoQC pixel quality map, with the sort panel and layer controller fixed on the right](docs/viewer.png)

*36 Xenium sections sorted worst first, showing the SpoQC pixel quality map. One switch in the layer controller changes every panel to the transcript quality map at once.*

- **One panel per section** in a 3-column grid; hover a section for its rank and sort value
- **Any number of sections**: the grid scrolls, and only the panels on screen are drawn, so browsers don't run out of WebGL contexts
- **Controls always in reach**: a transparent toolbar of icon buttons (**Sort**, **Group**, section size **+ | −**, section info **(i)**) stays at the top; the layers sit in a left sidebar and Filter cells in a right sidebar, both collapsible and resizable
- **Sort**: by one metric, either a per-section value (e.g. the section score, cells kept, a `section_ranking.csv` column) or a per-cell metric aggregated per section (median, mean, min or max), ascending or descending
- **Section score**: an automatic per-section score from the share of cells kept and the per-cell metrics being filtered, updated live with the thresholds
- **Group by**: group sections by one or two sample metadata columns, such as tissue, then treatment, under collapsible headers
- **Layers**: Vitessce's own layer controller, shared by all panels: morphology, cells and the SpoQC quality maps from the build's ready-made OME-TIFFs (fast), or, with `?source=spatialdata`, every image and label element of the sections' SpatialData
- **Cells coloured by a metric**: in the **Cells** card, any per-cell obs metric, combined metrics included, with a colour map, a range and a legend, the same scale in every section
- **Selection**: click a section or its bubble in a chart; it stays outlined in the grid and ringed in every chart
- **Section info (i)**: the selected section's SpatialData path and `print(sdata)`, in a resizable pane
- **Independent pan and zoom**: only the panel under the pointer moves
- **Same contrast everywhere**: channel windows are pooled over all sections, so panels are directly comparable
- **Marker gene layer**: one transcript-density channel per gene, with the same controls as the other channels
- **Cell outlines**: a `Cells` segmentation overlay
- **Filter cells**: per-cell thresholds over all sections at once, read straight from each section's SpatialData table, with the excluded cells highlighted in every image

Channel, contrast and zoom settings are kept when you re-sort or scroll a panel out of view and back.

It was built for [SegTraQ](https://github.com/LazDaria/SegTraQ) QC of 1 mm centre crops from 12 sections of the 10x Xenium FFPE human breast biomarkers dataset. The viewer itself only needs OME-TIFFs and a table of per-section metrics.

## Repository layout

```
├── viewer/viewer.html              the viewer page: Vitessce plus the toolbar, sidebars and Filter cells
├── scripts/
│   ├── export_vitessce.py          SpatialData zarr → image, marker gene and segmentation OME-TIFFs
│   ├── slurm/export_array.sbatch   runs the export for every section on a SLURM cluster
│   ├── slurm/serve.sbatch          serves the viewer from a SLURM compute node
│   ├── build_vitessce.py           OME-TIFFs + ranking CSV → config.json, installs the viewer
│   ├── link_spatialdata.py         links each SpatialData zarr into the data folder, for Filter cells
│   ├── cache_spatialdata.py        rechunked (512 px) read-only copies of the images and labels, for fast loading
│   ├── slurm/cache_array.sbatch    runs the cache step for every section on a SLURM cluster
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

If you ran the export on a cluster, you can either copy the OME-TIFFs to your computer or leave them on the cluster and view them through an SSH tunnel. See [Viewing the data](#viewing-the-data).

### 2. Build the viewer

```bash
uv run scripts/build_vitessce.py data section_ranking.csv --name "My QC grid"
```

This writes `config.json`, `viewer.html` and a copy of the ranking table into `data/`. Run it where the OME-TIFFs are, because it reads them to pool the contrast across sections.

`config.json` stores the full URL of every image, built from `--base-url` (default `http://localhost:8791`). This must be the address *your browser* uses to reach the data. In both setups below that is `http://localhost:<port>`, so the same config works whether the data is on your computer or on a cluster.

### 3. Serve and open

See [Viewing the data](#viewing-the-data) for the two setups. On your own computer it is:

```bash
python3 scripts/serve_cors.py data 8791
```

Keep this running, then open <http://localhost:8791/viewer.html>.

## Viewing the data

Vitessce runs in your browser and reads the OME-TIFFs over HTTP, tile by tile, so the data folder must be served by a web server that allows cross-origin and byte-range requests. `scripts/serve_cors.py` does this with the Python standard library only, so any machine with Python 3 can serve the data.

Pick one port number and use it everywhere: in `--base-url` when building, for the server, and for the tunnel. Choose a port nobody else uses, for example a number between 8700 and 8999. On a shared cluster, check that it is free first with `ss -ltn | grep :<port>`.

### Option A: data on your own computer

Use this when the OME-TIFFs are on the computer you browse from. A few GB is fine.

1. Build with the default base URL, or with `--base-url http://localhost:<port>` for another port.
2. Serve the folder:

   ```bash
   python3 scripts/serve_cors.py data <port>
   ```

3. Open `http://localhost:<port>/viewer.html`.

The server only listens on `127.0.0.1`, so nobody else on the network can reach it.

### Option B: data on a cluster, viewed in your local browser

Use this when the OME-TIFFs are on a remote machine, for example a SLURM cluster where the export ran. Nothing is copied: the server runs on the cluster and an SSH tunnel forwards one port to your computer. Only the tiles you look at are transferred.

**What you need**

- SSH access to the cluster from your computer (a login node you can `ssh` into)
- Python 3 on the cluster for the server. The build step also needs [uv](https://docs.astral.sh/uv/), or a Python environment with `vitessce`, `tifffile`, `numpy` and `pandas`
- A browser on your computer

**1. Build on the cluster**, with `localhost` and your chosen port as the base URL, because the browser reaches the data through the tunnel:

```bash
uv run scripts/build_vitessce.py data section_ranking.csv --base-url http://localhost:<port>
```

**2. Start the server on the cluster.** Either on the login node, if your cluster allows small long-running processes there:

```bash
python3 scripts/serve_cors.py data <port>
```

or on a compute node, which is the usual rule on shared clusters:

```bash
mkdir -p logs
sbatch -p <partition> --export=ALL,DATA_DIR=$PWD/data,PORT=<port> scripts/slurm/serve.sbatch
cat logs/vitessce_serve_<jobid>.log   # shows the node name and the tunnel command
```

On a compute node the server listens on all network interfaces (`--host 0.0.0.0`), so the login node can reach it. Other machines in the cluster network can then reach the port too, so with any `--host` other than `127.0.0.1` the server requires a token for every request: data files, `sections.json` and the decisions (read and write). Without it the answer is `401` and nothing is served; there are no directory listings. The server makes a new random token each time it starts (or takes `--token` / the `LIGHTBOX_TOKEN` environment variable, so links stay valid across restarts) and prints the link to open, for example:

```
Every request needs the token. Open (through the SSH tunnel; with another local port, change it):
  http://localhost:<port>/index.html#lb-token=<token>
```

The job log shows the same link (the script makes the log readable only by you). The token sits after `#`, so it never reaches the server's or the tunnel's logs, nor a `Referer` header; the page keeps it in a cookie for `localhost:<port>`, so a reload, a bookmark without the token and the agent bridge keep working. On `127.0.0.1` (the default, e.g. the login-node route below) nothing changes: no token.

**3. Open a tunnel from your own computer.** Leave it running in a terminal:

```bash
# server on the login node
ssh -N -L <port>:localhost:<port> <user>@<login node>

# server on a compute node (the node name is in the job log)
ssh -N -L <port>:<compute node>:<port> <user>@<login node>
```

If your cluster lets you SSH into compute nodes that run your jobs, you can keep the server on `127.0.0.1` (run `python3 scripts/serve_cors.py data <port>` inside the job without `--host`) and tunnel straight to the node:

```bash
ssh -N -J <user>@<login node> -L <port>:localhost:<port> <user>@<compute node>
```

**4. Open** the link the server printed (the job log on a compute node), e.g. `http://localhost:<port>/viewer.html#lb-token=<token>`, or `http://localhost:<port>/viewer.html` for a server on `127.0.0.1`.

When you're done, stop the tunnel with Ctrl+C and the server with Ctrl+C or `scancel <jobid>`.

The local and remote port numbers in `-L local:host:remote` can differ, for example when the port is already taken on your computer. `--base-url` must use the **local** one, because that is what the browser sees.

**Sharing with others.** Each person runs their own tunnel to the same server and opens the same link, token included. Everyone with the link can see the data and change the decisions; there are no separate view or edit links. Everyone must use the local port in `--base-url`, or you build one copy of the config per port.

| Server with the token (`--host 0.0.0.0`, SSH tunnel) | Chrome | Safari | Firefox |
|---|---|---|---|
| Lightbox: open the link, reload, decisions saved | ✅ tested by an agent (automated) | ⚠️ not tested | ⚠️ not tested |
| Lightbox with the agent bridge (`open` with the link, pairing code) | ✅ tested by an agent (automated) | ⚠️ not tested | ⚠️ not tested |
| Legacy viewer (`viewer.html`) | ⚠️ not tested | ⚠️ not tested | ⚠️ not tested |

Tests by an agent: `scripts/test_serve_token.py` (the server: `401` for every request without the token, `127.0.0.1` unchanged) and Chromium (Playwright) on a test site through an SSH tunnel.

## Layout

The page shows only what is needed; details are one click away (progressive disclosure).

- **Toolbar** (top, transparent, stays in place while scrolling): icon-only buttons centred above the sections; hover
  one for its name and current value. **Sort** and **Group** open small popovers. The **+ | −** pill works like a
  zoom for the grid: **+** makes the sections bigger (one fewer per row), **−** smaller (one more per row), 1–8 per
  row. The panel icons at the left and right edges hide or show the sidebars.
- **Sections are just the images.** No title line and no Vitessce title bar or footer. Hover a section to see its
  name, rank and sort value, `excluded n/N` and any failed chart thresholds, together with Vitessce's pan / lasso /
  recenter tools and the channel legend.
- **Selection.** **Click** a section (without dragging) or its bubble in a bubble chart to select it: the section gets
  a magenta frame and its bubble a magenta ring in every chart, and both stay until you click anything that is neither
  a section nor a bubble (empty chart space, a heading, the toolbar, …). Clicking a bubble also brings its section into
  view. Panning (dragging) a section doesn't change the selection. Clicks inside the Section info pane keep it.
- **Tooltips** (sections, histogram bins, bubbles) are drawn on top of the whole page, so no pane or panel border
  cuts them off, and they flip to the other side near a window edge.
- **Group** popover: one dropdown per level, numbered 1., 2., 3., … to show the hierarchy; **+** adds a level and
  **×** removes one. Group headers in the grid are just a chevron and text (`› study: Zenodo 17622242   12 sections`),
  nested levels indented. The URL keeps the levels (`?group=study&then=tissue,treatment`).
- **Left sidebar: layers**, Vitessce's layer controller (see [Layers](#layers)).
- **Right sidebar: Filter cells** (when SpatialData is linked): the histograms, the section charts and, while **(i)**
  is on, **Section info** (see [Section info](#section-info)). Drag the dividers between them to share the height.
- **Hide / show** a sidebar with the panel icon at the left or right end of the toolbar; the sections then use the
  freed width. **Resize** a sidebar by dragging the thin handle on its inner edge (or focus it and use ←/→), between
  220 and 640 px. Open/closed state and widths are remembered per set of sections in this browser (local storage).
  The section panels stay loaded: they are only re-laid out to their new size (panels pushed out of view are
  unloaded as usual, at most 14 are drawn).
- **Scrolling follows the mouse.** Each area scrolls on its own, and reaching its end doesn't scroll anything else
  (`overscroll-behavior: contain`):
  - over the **section grid**, the wheel or a two-finger trackpad scroll moves through the sections. It no longer
    zooms the image under the mouse: zoom a section with **Ctrl/Cmd + wheel** or a **trackpad pinch**. Dragging still
    pans;
  - over the **left sidebar**, the layer controller's cards scroll;
  - over **Filter cells**, the histograms scroll; over **Control biological signal**, the bubble charts scroll.
- **Right sidebar: two areas**, **Filter cells** (top) and **Control biological signal** (bottom), with a divider
  between them: drag it (or focus it and use ↑/↓) to share the height. The share is remembered in this browser. Every graph's height can be changed with the small handle at its bottom edge (or focus it and use
  ↑/↓); heights are remembered per histogram metric and per chart.
- **Graphs show only the graph** with axis labels. Hover a graph (or focus it with Tab) to show a small gear in its
  top-right corner; it opens the graph's settings: the metric, exclude below/above/both, min/max, **+ / −** to add or
  remove a graph, **Combine metrics…**, and for section charts x, y and colour. Thresholds can still be set directly
  by clicking or dragging in a histogram. Counts such as "excluded by this metric" are in the settings and the
  graph's tooltip.

## Grouping sections

The toolbar above the sections stays at the top while you scroll. It has no bar of its own: only the buttons float over the sections, and clicks between them reach the panels underneath. Hover a button for its current value (for example `Group by: study → tissue`); click it to open a small popover, and click outside or press Esc to close it. **Sort** holds the metric and the order (see [Sorting and the section score](#sorting-and-the-section-score)); **Group** has one dropdown per level plus **Expand all** / **Collapse all**. The Group dropdowns list the sample metadata columns of `section_ranking.csv`. These are text columns, plus numeric columns with at most 12 different values that aren't QC metrics, such as a treatment code.

- **none** (the default) shows one flat grid.
- With a first column, sections appear under a collapsible header for each value, with the number of sections in that group. A second column adds sub-headers inside each group. The second dropdown leaves out the first column, and a second column equal to the first is ignored.
- Groups are ordered by value, numbers in numeric order. Sections with an empty value go into a `(missing)` group at the end.
- Inside each group, sections keep the current sort order. The `#` rank in each title is the rank over all sections, so it doesn't change when you group.
- Click a header to collapse or expand it, or use **Expand all** and **Collapse all**. Collapsed groups don't draw their panels, so they cost no memory or WebGL contexts.
- **Sections per row** (the **+ | −** pill: + = bigger sections, fewer per row; − = smaller, more per row; 1–8, default 3) sets how many sections fit in a row, within each group when grouping is on. Changing it fits every section to its new panel size, so zoom is reset.
- The grouping and sections per row are stored in the page URL, for example `viewer.html?group=tissue&then=treatment&cols=5`, so they survive a reload and you can send someone a link to the same view. Collapsed groups aren't stored.

Panels, zoom, channels and colors are the same with or without grouping.

To group by your own sample attributes, add them as columns to `section_ranking.csv`, for example `date`, `treatment` or `batch`.

## Filter cells

The **Filter cells** panel on the right sets per-cell thresholds, like the panel of the same name in the napari viewer
[spatial_omics_qc_viewer](https://github.com/PMBio/spatial_omics_qc_viewer). **One rule set applies to all sections.**

**Setup.** The panel reads each section's per-cell table straight from its SpatialData zarr (`tables/table/obs`), read
only, with [zarrita](https://github.com/manzt/zarrita.js) (zarr v2 or v3). Link the zarrs into the served folder once:

```bash
python scripts/link_spatialdata.py samplesheet.csv data   # data/sdata/<uid> -> <path>, nothing is copied
```

The samplesheet needs `section` and `path` (the SpatialData zarr). Sections without a link, or whose table has no
integer cell label column, show `no cell table` and are left out. The label id is the obs column `cell_labels` (or
`label`, `labels`, `label_id`, or the table's integer instance key); it must match the ids in `<uid>_seg.ome.tif`.
Without any link the panel is hidden.

**Use.**

- **Histogram**: all cells of all sections together. Click or drag to move the threshold; with the histogram focused,
  **←/→** move it by one bin (**Shift**: ten bins). Bar heights are on a square-root scale so that small bins stay
  visible; a long tail is cut at the 99.5th percentile and collected in the last bin (the label shows the true maximum).
- **exclude below / above / both**: which side is excluded (`value < min`, `value > max`, or either; ties are kept).
  **both** shows a second line and a **max** field; a click moves the nearer line. Type exact values into **min**
  / **max** (Enter). Changing the direction resets that metric to exclude nobody. Default direction: above for
  control/unassigned counts, `elongation`, `eccentricity`, `compactness` and `*_score`; below for everything else.
- **metric**: any numeric obs column except ids, coordinates, `z_level` and constant columns. **Type to search**;
  Enter or a click picks a metric. Each metric is shown in one histogram only: picking one that is already shown
  selects that histogram instead.
- **Tick boxes** instead of a histogram for bool columns, numeric columns that are only 0 and 1 (flags such as
  `spoqc_doublet`) and text columns with 2–20 values (e.g. `segmentation_method`). **Ticked = excluded**; cells without
  a value never are.
- **+ / −** add a histogram below (with the next metric not shown yet) or remove one (at least one stays).
  Thresholds are remembered per metric, but **only the metrics shown in a histogram are applied**.
- **Combine metrics…** (in any histogram's settings, behind the gear) makes a new per-cell metric from several numeric metrics:
  choose the metrics (**+** adds one, the bin removes one, at least two), how to combine them (**mean**, **median**,
  **sum**, **min**, **max**) and a name, or keep the automatic one, such as `mean(hqcr, hqtr, hqpr)` for the three
  `spoqc_*_mean` scores. **Add metric** opens its histogram; afterwards it is in the metric box like any other metric
  (in orange; hover for its definition) and works the same way: histogram over all sections, thresholds, tick
  boxes if it is only 0/1, and the combined exclusion. A cell missing any input (no value, or the column is missing
  in its section) gets no value and is never excluded by the combined metric. Combined metrics are stored in this
  browser (local storage) and come back after a reload; delete them in the same dialog.
- **Default view**: the first histogram is the predefined combined metric `mean(hqcr, hqtr, hqpr)` (mean of
  `spoqc_hqcr_mean`, `spoqc_hqtr_mean` and `spoqc_hqpr_mean`), excluding nobody until you move its threshold. It is
  defined in `config.json` under `qc_viewer` (written by `build_vitessce.py`; the viewer has the same defaults built
  in for configs without it), not in local storage. If no section has these columns, the first histogram is
  `transcript_counts`.
- **Sections without values**: a section that has no values at all for a shown histogram's metric (for example
  SpoQC columns not yet written into its SpatialData) is not tested by that histogram. Its **cells kept**, **% kept**,
  **% excluded** and **section score** are then *no value* rather than "nothing excluded": `excluded –/N (no …)` on
  hover, left out of charts that use them (listed under the chart as **No value, not shown**, click to select), and
  sorted last.
- **Colours**: every histogram has its own colour (a colour-blind friendly palette by default; change it in the
  histogram's settings with the swatches or the colour picker). Its excluded bars are filled with that colour, and
  the cells it excludes are drawn in the same colour in every section. A cell excluded by several histograms takes the
  colour of the active histogram (the one adjusted or clicked last), otherwise of the first one in the list that
  excludes it. The highlight is the **Excluded cells** card in the layer controller, where its eye and opacity
  slider hide or fade it.
- **Counts**: `excluded n/N` when hovering a section, and in the bubble tooltips. Writing the decision to a file
  is not part of this version yet.
- **Sections charts** (under the histograms): bubble charts with one bubble per section. **+ / −** add or remove
  charts; each has its own **x**, **y** and **colour**:
  - x and y: picked from the same two-level list as the sort. **Per section**: the **section score**, **cells**,
    **cells kept**, **% excluded** and the columns of `section_ranking.csv`. **Per cell (aggregate)**: any per-cell
    metric (combined metrics included) with an aggregation over the section's kept cells: **median**, **mean**,
    **min** or **max**. Default first chart: x = **% excluded**, y = median of `mean(hqcr, hqtr, hqpr)` over the kept
    cells (from `config.json` `qc_viewer.charts`); **+** adds x = cells kept (log scale), y = median of the metric of
    the histogram used last. A section with no value on x or y is not drawn; it is listed under the chart.
  - colour: any of the values above as a colour scale (default: the **section score**, scaled over the scores that
    occur), a sample metadata column as categories, or none.
  - Size is always the number of cells: a grey ring with the area of the section's original cell count and a coloured
    bubble inside it with the area of the kept cells (same scale), so sections that lose many cells get a thick ring.
  - Axis and colour ranges are fixed (from the original counts, 0–100 %, the 1st–99th percentile of all cells, or the
    range over sections), so bubbles move only because of the rules, live while you drag.
  - Hover a bubble for the section, its group values, cells kept n/N (x% excluded), its x, y and colour values, the
    section score with R and Q, and how many cells each active rule removes in that section. Click it to scroll to the section's panel (its group is
    opened, and the panel loads and flashes).
  - **Thresholds.** Each chart can have an **x** and a **y threshold**: press on the x axis (below the plot) or the
    y axis (left of it) to place one, drag the dashed line to move it, or switch it on and type the value in the
    chart's settings (**threshold**, then the value). Switching it off keeps the value for next time; changing the
    axis removes it. The value is shown on the line and the bad side is lightly shaded red. Which side is bad:
    - cells, cells kept, % kept, section score: below the line; % excluded: above;
    - `section_ranking.csv` columns with a known direction: the bad end of that metric;
    - per-cell metrics aggregated per section: that metric's histogram (exclude below → below is bad, exclude above
      → above is bad). Without a one-directional histogram, below is bad by default, and a **bad: below ⇅** toggle
      in the settings flips it.
    Sections on the bad side of **any** threshold of any chart get a **red frame** in the grid and a red ring in the
    charts; hovering the section (or its bubble) names the threshold(s) it fails, e.g. `fails chart 1: cells kept <
    20,000`. Frames follow the thresholds and histogram rules live. Sections without a value never fail. Thresholds
    use the per-section values only, so they cost nothing per cell. Dragging a threshold on an axis that follows the
    last histogram fixes that axis to the metric it shows. Thresholds are not saved yet.
  - Bubbles are small and slightly transparent and get smaller with more sections. Counts are redrawn every frame;
    medians and means are shared by all charts and recomputed at most every 150 ms (each section's cells are sorted
    by a metric once, then the median is found by walking that order past the excluded cells).
- By default nobody is excluded.

**How it is fast.** Thresholds are applied to typed arrays in the page, and the histogram and counts update every
frame. The excluded cells reach Vitessce as a cell set per section (`additionalObsSets` of an extra segmentation
channel, set by a hidden plugin view): one set per histogram, in its colour, with every excluded cell in exactly one
set. Vitessce rebuilds a section's colour texture on every change (about 0.4 µs per
cell), so changed sections are sent a slice per frame (about 100k cells), round-robin, and the histogram stays smooth
while the panels catch up. Sections whose panel isn't drawn cost nothing until it is. Vitessce draws cells that belong to no set in grey, so the page patches that one line of the
bitmask shader when it is compiled: in cell-set mode, cells without a set stay transparent. If a Vitessce update
changes that shader, the patch is skipped and kept cells show in grey.

A hidden plugin view per section (`FilterSync`) writes the section's excluded set into its viewer whenever the
viewer holds a different one, so a panel shows the current exclusion as soon as it appears: scrolled into view,
loaded again after it was scrolled away, or remounted after a change of the sections per row. Only panels on screen
are drawn (at most 14, because browsers allow about 16 WebGL contexts per page); the `excluded n/N` counts are kept
for every section, drawn or not. It writes after React has run all effects of the current commit (a microtask), because
Vitessce puts the config into its store in an effect of its grid that runs after the effects of the views inside it.

## Layers

The left sidebar is Vitessce's own layer controller (`layerControllerBeta`). Its settings are shared by all sections,
and changing them only redraws the sections (nothing reloads).

**From the exports (default).** The panels draw the build's three ready-made OME-TIFFs per section, every 4th pixel
at 0.85 µm: `<uid>_img.ome.tif` (card `morphology_focus`, channel 0, contrast pooled over all sections by the build),
`<uid>_seg.ome.tif` (the cells: **Cells** outlines and **Excluded cells**) and `<uid>_qc.ome.tif` (card **SpoQC
quality maps (export)**: Pixel, Transcript and Cell quality as channels). These are the quickest to load (see
[Loading speed](#loading-speed)). The per-cell tables (`obs`) for Filter cells and the metric colouring are always read
from each section's SpatialData.

Visible at start: the morphology and the cells. The SpoQC maps start hidden and are **not loaded** until switched on:
Vitessce loads every layer of a config, visible or not, so hidden layers are left out of the panels' configs. Switch a
map on with the card's eye or by ticking one of its channels (Pixel, Transcript or Cell quality): ticking a channel of
a hidden card switches the card on too. Switching a card on or off reloads the panels once with the new set of layers;
colours, contrast and opacity only redraw.

**From the SpatialData (`?source=spatialdata`).** With `viewer.html?source=spatialdata` every **image** and every
**label** element of the sections' SpatialData objects gets a card, read straight from `data/sdata/<uid>` (the link
made by `scripts/link_spatialdata.py`) with Vitessce's SpatialData loaders (`image.spatialdata.zarr`,
`labels.spatialdata.zarr`), read-only, or from the rechunked cache where it has them. Which elements a section has
comes from its description, `data/sdata/<uid>.repr.json` (written by the same script, see
[Section info](#section-info)); the cards are the union over all sections, and a section without an element just
doesn't draw it. Image cards are titled by the element name (`morphology_focus`, `morphology_mip`, `he_image`,
`spoqc_maps`, …); label cards by obs type (`Cells` for `cell_labels`, otherwise the element name). Only
`morphology_focus` and the cells start visible. The exports stand in where the SpatialData lacks an element.

- **Cells** (`cell_labels`): the outlines. Its colour encoding (Vitessce's channel menu, or the **Colour by** control
  at the end of the card) switches between a static colour and **colouring every cell by a per-cell metric**, like
  plotting the metric in space. Pick the metric (any numeric obs column, combined metrics included), the colour map
  (viridis, plasma, jet, greys) and the range (**from** / **to**, **full** = the metric's range over all cells). Cells
  outside the range take the end colours; cells without a value are not drawn. A legend sits in the card and at the
  bottom left of the grid. The scale is the same in every section, so colours can be compared between sections.
- **Excluded cells**: the cells the Filter cells histograms exclude, in each histogram's colour, on the same label
  image. Hide it to see the metric colours unmixed.
- **SpoQC quality maps (export)**: `<uid>_qc.ome.tif`, probability 0–1 stored as 0–65535, one channel per map.
- **With `?source=spatialdata`**, the SpoQC pipeline's own elements once it writes them into the SpatialData: the image
  `spoqc_maps` (channels `hqpr_<staining>`, `hqtr`, `hqcr`; uint8, 0–254 = probability 0–1, 255 = no data) and the
  masks `spoqc_mask_*` as label cards. Until a section has `spoqc_maps`, its `<uid>_qc.ome.tif` is shown instead.
  No-data pixels (255) of `spoqc_maps` are not drawn (transparent): the image shader skips a pixel whose raw value is
  255 in a channel whose contrast window ends at 254, the default window of these maps (moving the window's upper end
  turns this off).

Coordinates are SpatialData pixels (the `global` coordinate system); the exports are scaled by 4/0.85 onto that grid.
Vitessce's scale bar assumes 1 unit = 1 µm, so with Xenium's 0.2125 µm pixels it reads about 4.7× too long.

### Loading speed

Measured headless (Chromium on a Mac GPU, data on a cluster through an SSH tunnel, 12 sections in view, then one
panel zoomed in with 8 Ctrl-wheel steps):

| | overview: images drawn | overview: cell tables loaded | downloaded (images + labels) | one panel zoomed in |
|---|---|---|---|---|
| `viewer.html` (exports, default) | 5.8 s | 16.6 s | 12.5 MB | 1.6 s, 4.4 MB |
| `viewer.html?source=spatialdata` (with the cache) | 16.5–16.8 s | 34.1–34.5 s | 74.9 MB | 2.1–2.3 s, 3.8 MB |

The cell tables (`obs`, 15.7 MB for 44 sections) come on top in both modes; the panels show a spinner until their
section's table is read. Without the cache, zoomed-in panels in `?source=spatialdata` mode download whole 4096 × 4096
chunks from the SpatialData (about 4.5 s and 73 MB for the same zoom).

**The rechunked cache (only with `?source=spatialdata`).** Xenium SpatialData stores images and labels in 4096 × 4096 chunks (32 MB raw
per chunk for uint16 morphology, 64 MB for uint32 labels), so a panel at medium or close zoom downloads tens of MB for
a small view. `scripts/cache_spatialdata.py` writes, per section, a read-only copy of every image and label element
with chunks larger than 512 in y/x into `data/cache/<uid>.zarr`, with 512 × 512 chunks and otherwise identical (zarr
v3, the same pyramid levels, dtype, codec and metadata), plus `data/cache/<uid>.json` listing the copied elements
(written once each is complete, after a spot check against the source). The viewer reads an element from the cache
when it is listed there, else from the SpatialData; tables (`obs`) are always read from the SpatialData. Elements that
are already chunked at 512 or less (e.g. the SpoQC maps and masks written by spatialaxe) are not copied. Re-run it
after the SpatialData gains new big-chunked elements; elements already listed are skipped (`--force` rewrites them).

```bash
sbatch -a 0-$(( $(tail -n +2 samplesheet.csv | wc -l) - 1 )) -p <partition> \
  --export=ALL,SHEET=$PWD/samplesheet.csv,CACHE_DIR=$PWD/data/cache,IMG=/path/to/spatialdata.img scripts/slurm/cache_array.sbatch
```

The cache takes about as much disk as the copied elements in the SpatialData (zstd, same compression).

How the metric colouring works: the Cells channel uses Vitessce's own colour map mode. Its values come from an in-page
loader that reads them from the obs columns the filter already loaded, so nothing extra is downloaded, and only while
colouring by a metric. Vitessce scales each section's values to that section's own min–max with 8 bits; the loader
therefore stores codes on one scale for all sections (the metric's range over all cells), so the colour range only
changes shader settings and needs no reload. The **Colour by** control is a hidden plugin view of the controller that
draws into the Cells card, so it changes the controller's own state like its other controls.

## Section info

The **(i)** button in the toolbar shows and hides the **Section info** pane below Control biological signal. It shows
the selected section's SpatialData path and its `print(sdata)`. Select a section by clicking it or its bubble; the
pane only closes with **(i)**. Drag the divider above it to change its height; it scrolls on its own.

The description is made once, read-only, when the SpatialData is linked: `scripts/link_spatialdata.py` opens each
SpatialData with `spatialdata.read_zarr` (lazily: no image, label or point data is read; point counts come from the
parquet metadata) and writes `data/sdata/<uid>.repr.json` next to the link, never into the SpatialData. The viewer
also uses it to know each section's images and labels (see [Layers](#layers)). It needs the `spatialdata` package (in
the SpoQC container); without it only the links are made (`--no-describe` skips it). In a container with numba, set a
writable `NUMBA_CACHE_DIR` (e.g. `/tmp/numba`).

## Sorting and the section score

**Sort** (toolbar) has one metric picker and a direction, nothing else. The picker has two levels, the same as in
the bubble charts:

- **Per section**: values that exist once per section and are used as they are: the **section score**, **cells**,
  **cells kept**, **% excluded**, and every numeric column of `section_ranking.csv` (e.g. `qc_score_mean_rank`).
- **Per cell (aggregate)**: any per-cell metric of the cell tables, including combined metrics, reduced to one value
  per section over its kept cells. Picking one shows a second dropdown for the aggregation: **median** (default),
  **mean**, **min** or **max**. *metric used last* follows the histogram you adjusted last.

The direction buttons are **↓ Ascending** and **↑ Descending**. Sections without a value go last. A sort that
depends on the thresholds (cells kept, % excluded, section score, aggregations) re-sorts once you stop adjusting
them (after 0.4 s), so panels don't jump while you drag. The default is `qc_score_mean_rank`, descending.

### Section score

Every section gets a score, always available as a sort key and in the bubble charts, and updated with the thresholds:

```
score = ½ · R + ½ · Q

R = cells kept / all cells of the section                                   (0..1)
Q = mean over the one-directional histograms of
      mean over ALL cells of the section of the normalised value (NaN ignored)
normalised value (over all cells of all sections):
  exclude below → (v − min) / (max − min)     higher is better
  exclude above → (max − v) / (max − min)     lower is better
```

- Only histograms with **exclude below** or **exclude above** count; **both** and tick boxes don't, because they
  don't say which end is better. A metric shown in two histograms counts once.
- Q uses **all** cells of the section, not only the kept ones: R already accounts for the removed cells, and Q then
  doesn't change while a threshold moves, only when a histogram is added, removed or changes direction.
- Without a one-directional histogram (or when a section has no values for them) Q is undefined and **score = R**;
  the tooltip says so.
- min and max are the plain minimum and maximum over all cells, so a few extreme cells squeeze the other values
  together (e.g. `transcript_counts` runs to 7708, so a typical section has Q ≈ 0.1). Compare scores within one set
  of sections and one set of histograms.
- Hover a bubble for R, Q (with each metric's part) and the score.

## Marker gene layer

The export bins each gene's transcripts (quality value of at least 20) onto the image grid and smooths them slightly, one channel per gene, in `<uid>_genes.ome.tif`. They appear as a **Marker genes** card in the layer controller (scaled onto the SpatialData's pixel grid like the other exports).

| Preset channels | Other channels in the file |
|---|---|
| EPCAM (epithelial), KRT5 (basal), CD3E (T cells), CD68 (macrophages), ACTA2 (smooth muscle), PECAM1 (endothelial) | MS4A1 (B cells), ESR1, PGR, ERBB2, MKI67, GATA3 |

Viv draws at most 6 channels per image layer. To see a gene that isn't preset, choose it from a channel's dropdown in the **Marker genes** card (or **ADD CHANNEL**), then adjust that channel's contrast slider. To see the markers clearly in the overview, hide the **Cells** and **morphology_focus** cards. Channel intensities show relative transcript density, and each gene's contrast is shared across sections.

## Input files

### `section_ranking.csv`

One row per section. See [`examples/section_ranking.csv`](examples/section_ranking.csv).

| Column | Required | Meaning |
|---|---|---|
| `section` | yes | Name shown in the panel title |
| `uid` | yes | File prefix of the section's OME-TIFFs |
| `qc_score_mean_rank` | yes | Composite score, where higher is worse. Sets the initial worst-to-best order |
| `pct_cells_flagged` | no | Percentage of failing cells, available as a sort metric |
| any other numeric column | no | Appears in the Sort and chart pickers automatically |
| any text column, e.g. `tissue`, `treatment`, `date` | no | Sample metadata, offered under **Group by** |

Values must not contain commas, because the viewer uses a simple CSV parser.

## Adapting to your data

| To change | Edit |
|---|---|
| Crop size, pixel size, downsampling | `SIZE_UM`, `PX`, `DS` in `export_vitessce.py` |
| SpatialData element names (`he_image`, `morphology_focus`, `cell_labels`, `table`) | `export_vitessce.py` |
| Marker genes in the file | `MARKER_GENES` in `export_vitessce.py` |
| Channels shown by default, and their colors | `PRESET_CHANNELS` and `PRESET_MARKERS` in `build_vitessce.py` |
| Initial framing of each panel | `CAMERA` in `build_vitessce.py` |
| Panels per row | the slider in the viewer; range and default in `MIN_COLUMNS`, `MAX_COLUMNS`, `DEFAULT_COLUMNS` in `viewer/viewer.html` |
| Panels drawn at the same time | `MAX_LIVE` in `viewer/viewer.html` |
| Metric labels, decimals, default good direction | `KNOWN_METRICS` in `viewer/viewer.html` |
| First histograms, predefined combined metrics, first charts | `qc_viewer` in `config.json` (`cfg["qc_viewer"]` in `build_vitessce.py`; built-in fallback `VIEW_DEFAULTS` in `viewer/viewer.html`) |

`export_vitessce.py` assumes Xenium data with an H&E image. View units are micrometres because the OME-TIFFs set their physical pixel size, so a target of 500/500 centres a 1 mm crop. If you change the crop size, update `CAMERA` to match.

After editing the viewer, re-run step 2 to install it into your data folder.

## How it works

**Shared controller.** One `layerControllerBeta` view and all spatial views are linked with meta coordination. `viewer.html` rebuilds the datasets and layers when it loads (from the exports, or with `?source=spatialdata` from the SpatialData descriptions): every file gets `coordinationValues.fileUid` set to its element name (`morphology_focus`, `labels/cell_labels`, …), so one layer definition matches every dataset.

**Independent cameras.** Each panel gets its own coordination scope for `spatialTargetX`, `spatialTargetY` and `spatialZoom`.

**One Vitessce instance per panel.** Browsers allow only about 16 WebGL contexts per page, and each spatial panel needs one, so a single Vitessce grid with more than about 15 sections goes blank. `viewer.html` therefore splits `config.json` when it loads: one small Vitessce instance per section (its dataset, its camera and the shared layer settings) and the layer controller edits the shared layer settings. A panel is mounted only while it is near the visible part of the page, with at most 14 at once (`MAX_LIVE`). When it scrolls away it is unmounted, its WebGL context is released straight away (browsers otherwise keep it until garbage collection), and its camera is remembered. Vitessce doesn't report pan and zoom through `onConfigChange`, so another invisible plugin view (`CameraReport`) reads each panel's camera with `useCoordination`. Layer changes in the layer controller (visibility, colors, contrast, opacity, the metric colouring) are copied into the running panels without reloading them: each panel's config has small invisible plugin views (`LayerSync`) that set the same values in that panel's Vitessce state, so the panel only redraws. A plugin view can be linked to one scope per setting, so there is one `LayerSync` view per scope name. Their grid items are hidden with CSS (`:has(.qc-hidden-view)`), so they don't cover the image or catch the mouse. Changes to the layer structure (adding a channel with **ADD CHANNEL**, or switching a card's eye on or off, which adds or removes that layer) remount the panels. Vitessce's controller adds layers of its own (`init_…` scopes) for its files once their metadata arrives; those are dropped, so they don't remount the panels.

**Sort panel.** vitessce.io can't host custom controls, so `viewer.html` embeds the Vitessce React component and adds the sort panel and grid around it. A re-sort only reorders the panels on the page, so nothing reloads.

**Panel framing.** The build scripts set each camera for a panel about 380 px wide (`PANEL_PX` in `viewer.html`). The viewer rescales the zoom to the actual panel width the first time a panel is shown.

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
| Some panels stay white, with "Too many active WebGL contexts" in the console | More panels are drawn than the browser allows. Lower `MAX_LIVE` in `viewer.html` (default 14) |
| Panels on screen say "Not drawn: browsers show at most 14 panels at once" | More panels fit on the screen than can be drawn. Use fewer sections per row |
| Panels show "Scroll here to load" and never load | The panel isn't within 200 px of the visible area, or `MAX_LIVE` panels are already drawn above it. Scroll it into view |
| Tunnel: `bind: Address already in use` | The local port is taken. Use another local port in `-L` and rebuild with that port in `--base-url` |
| Page says "Open the link with the token that the server printed." | The token is missing or wrong, e.g. the server restarted with a new token. Open the newest link from the server output or job log (set `LIGHTBOX_TOKEN` to keep one token across restarts) |
| The token link opens nothing, but the tunnel is up | The local port differs from the server's: change the port in the link to the local one in `-L` |
| `config.json` on vitessce.io fails with `401` | vitessce.io is another site and can't send the token; open `viewer.html` from the server instead, or serve on `127.0.0.1` |
| Tunnel: `channel 2: open failed: connect failed` | Nothing is listening at the remote end. Check that the server job is running, the node name and port match, and that the server on a compute node uses `--host 0.0.0.0` |
| Viewer page loads but images don't, after moving the data | `config.json` still points at the old `--base-url`. Re-run the build with the URL your browser uses |

The label pyramids are downsampled by striding (nearest neighbour), so cell ids stay intact at every level. Marker gene pyramids are averaged instead, so sparse transcripts don't disappear when zoomed out.

## Checking a render

```bash
uvx playwright install chromium   # first time only
uv run scripts/check_render.py my_check
```

This loads the served viewer headless, zooms a panel, re-sorts, writes `my_check_loaded.png`, `my_check_zoomed.png` and `my_check_sorted.png`, and prints console errors. Software rendering is slow, so allow a few minutes.

## Licence

BSD-3-Clause, see [LICENSE](LICENSE). To cite Lightbox, see [CITATION.cff](CITATION.cff).

## Versions

Vitessce JS 4.1.2, Vitessce Python 3.9.8, config schema 1.0.17, spatialdata 0.8, SegTraQ 0.0.7.
