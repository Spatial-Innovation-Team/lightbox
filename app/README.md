<img src="../docs/logo/lightbox-icon.svg" alt="" width="40" align="left">

# Lightbox

The multi-section QC viewer (WebGL, no Vitessce).

All sections on one canvas, thresholds that redraw near-instantly, charts and sorting from precomputed counts.

![The demo with a threshold on spoqc_mean_hqcr_hqtr_hqpr: excluded cells in red](../docs/app_threshold.png)

Goals: [SPECS.md](../SPECS.md).
Data layout: [DATA_SPECS.md](../DATA_SPECS.md).

## Input: a samplesheet

The viewer's input is a CSV samplesheet, one row per section.
Only two columns are required:

| Column | Meaning |
|---|---|
| `id` | Unique name of the section, used everywhere: tiles, view state, annotations. No `/` or `\`. |
| `path` | The section's SpatialData folder, absolute or relative to the samplesheet's folder. |

Add as many other columns as you like (e.g. donor, batch, condition).
They are kept as per-section metadata; none is hard-coded.
The samplesheet's path is the dataset's reference (view state and annotations name it).

```
id,path,experiment,tissue
Breast,/data/breast/raw_bundle,10x demo,Breast
Skin_A2,/data/skin_a2/raw_bundle,Zenodo 17508360,Skin
```

[`examples/samplesheet.csv`](../examples/samplesheet.csv) is a minimal example.
Only `id` and `path` are needed; any other column (here `tissue`) is optional and shown in the app.

**Several segmentations per object:** one samplesheet row per object.
Every segmentation table becomes its own tile, ranked by the segmentation score.
Each segmentation is named after its table as in RFC 6 (`table_proseg` → proseg; any other table → unknown); the table name shows on hover.
See [DATA_SPECS.md](../DATA_SPECS.md) section 3b.

## Data from a URL (website)

The app also runs as a static website without a server: open it with `?samplesheet=<URL>`. The URL is a CSV
samplesheet (`id`, `path` = the URL of the section's SpatialData, relative to the CSV, plus any metadata columns) or a
`sections.json` from `build_app.py`. The tables of a section come from an optional `tables` column (names separated by
spaces or `;`), otherwise from the consolidated metadata in its root `zarr.json`. The data has to be served with CORS
(GitHub Pages does). The page only fetches from these URLs and sends nothing anywhere; decisions are not saved on a
server there, use **Download**.
Without `?samplesheet=` and without a `sections.json` next to the page (the website), it opens the demo below.

To host a dataset as static files, copy only what the app reads (the 128x128 viewer images and the precomputed tables,
usually a few % of the SpatialData):

```
python scripts/export_viewer_data.py <site_dir>/sdata/<id> [...] <out_dir>
```

(`<site_dir>` from `build_app.py`, which lays the precompute folder over each SpatialData.) It also copies
`viewer_repr.txt` (`print(sdata)` for the (i) panel), which the page then reads from `<path>/viewer_repr.txt`.

Demo: three public skin sections (Zenodo [10.5281/zenodo.17508360](https://doi.org/10.5281/zenodo.17508360),
CC-BY-4.0), two of them with three segmentations, in
[LuisHeinzlmeier/lightbox-demo](https://github.com/LuisHeinzlmeier/lightbox-demo) (served at https://luisheinzlmeier.github.io/lightbox-demo/samplesheet.csv).

## Run

The usual way is the `lightbox` command (main README): `lightbox precompute samplesheet.csv`, then `lightbox launch samplesheet.csv`.
It runs these scripts, which also work on their own:

1. Precompute once per section (into the precompute folder `<samplesheet folder>/lightbox/`; with `--into-sdata --backup-dir <dir>` add-only into the SpatialData instead):

   ```
   python scripts/precompute_viewer.py samplesheet.csv [--dry-run]
   ```

   The bucket edges come from the global min/max over all sections of the samplesheet (or a `--stats` file).
   `--only NAME` writes one section; `--undo NAME` takes the `--into-sdata` additions out again.
2. Install the app next to the data and serve it (`lightbox launch` does both, and precomputes the missing sections in the background):

   ```
   python scripts/build_app.py <site_dir> <samplesheet.csv>
   python scripts/serve_cors.py <site_dir> 8798 --host 0.0.0.0
   ```

   `build_app.py` checks the samplesheet and stops with a clear message for: a missing `id` or `path` column, an empty or duplicate id, or a path that doesn't exist.
   A section without the precomputed viewer data is left out with a message.
   It links `<site_dir>/sdata/<id>` to each section and writes `sections.json` (the samplesheet path, its extra columns, and per section `{id, path, meta}`).
   With `--host 0.0.0.0` (a cluster node) every request needs a token: the server prints the link to open, `http://localhost:8798/index.html#lb-token=<token>` (through an SSH tunnel; see the main README, On a cluster).
   On `127.0.0.1` (the default) no token is needed: open `http://localhost:8798/index.html`.
   `serve_cors.py` also reads and writes the decision table (`decisions.csv` and `filter/*.json` next to the samplesheet, the previous `decisions.csv` backed up in `decisions_backup/` on every write); nothing else is ever written.

## Use

- **Start:** only the sections grid and the toolbar.
  The sidebar is closed and has no plots; no status or summary text.
- **Toolbar:** a transparent row of icon-only buttons; hover one for its name and current value, click it for a small popover (click outside or Esc closes).
  **Sort** (key and direction), **Best** (best segmentation only, the segmentation score and Update instant / delayed; several segmentations per section only), **Layers**, **Group**, **Download** (the decisions zip), the **+ | −** pill for tiles per row, **(i)** to show or hide the selected-section info (in the sidebar), and at the right end the **sidebar** button.
- **Sidebar:** only a **+** at first.
  Drag its inner edge to change its width (240 px to 60 % of the window; the grid and the plots follow), double-click the edge for the default (360 px); the width is remembered in this browser.
  **+** adds a plot: **Filter cells** (a histogram) or **Overview** (a bubble chart).
  Every plot shows only its graph; ONE settings button (gear, on hover) opens all its settings.

- **Grid:** every section is a square tile of the same size, with its name and a scale bar.
  Zoom works like a photos app: **+** makes the tiles bigger (fewer per row), **−** smaller (more per row); keys **+**, **−**, **0** (back to the top).
  The grid only scrolls vertically; there is no horizontal panning.

  ![The demo grid: one tile per segmentation, with the section, the segmentation and the % kept cells in its header](../docs/app_grid.png)

- **One 128² grid per section for every layer:** DAPI, the excluded-cell colours and the colour layer all use the same 128×128 pixels over the same square extent, drawn with nearest-neighbour sampling, so they always line up.
  Bigger tiles draw the same pixels bigger; nothing is reloaded.
- **Cells:** each cell belongs to the one pixel that contains its centroid.
  A pixel is a light grey tint when all its cells are kept and turns red with the share of excluded cells.
- **Layers** (toolbar button, popover): DAPI and Excluded cells on/off, and one **colour layer**: any obs column or any gene (search lists), coloured per 128² pixel on the tissue.
  Numbers: the mean over the pixel's cells; the scale is the 1st–99th percentile of the pixel means over all sections (log when they span more than 50×), the same in every section, with a legend.
  Categories: the most frequent category per pixel.
  Loaded only when picked, visible sections first.
  Genes come from the table's `X` (CSR: the whole `indptr` / `indices` / `data` of a section is read to pick one gene, about 12 bytes per stored value; CSC: only that gene's slice; dense: that column) and `var/_index` for the names.
- **Filter cells** (histogram): a rule on one metric over all sections (sum of the stored per-section counts; coloured = kept cells).
  Click or drag to move the threshold; ←/→ (Shift: 10).
  Thresholds snap to the 1,000 bucket edges.
  Settings: the **metric** (search), **exclude below / above / both** with **min / max** values, **bars** (10, 100 or 1,000), **colour** (swatches or any colour), **Best** (several segmentations) and **remove**.
  A **flag or categorical** obs column (e.g. `doublet`, `region`) is loaded per cell when picked and shows one bar per value; the settings have **tick boxes** (ticked = excluded; a click on a bar also toggles it).
  A cell is excluded if it fails any rule.
  Cells without a value are never excluded.
- **Sort:** name, cells, % excluded, the segmentation score (several segmentations), or the median of a histogram's metric over the kept cells; ↓/↑ for the direction.
  **Default: by name, ascending** (also with several segmentations); a sort in the URL (`?sort=score&dir=desc`) wins.
  Sorting by a value that thresholds change re-sorts live while a threshold is dragged.
- **Overview** (bubble chart): one bubble per tile, size = cells, hollow while a section's cell data is still loading.
  Settings: **x** and **y** (% excluded, % kept, cells, kept cells, segmentation score, the median / mean / min / max of any metric over the kept cells, or a numeric samplesheet column), each with an optional **threshold** (value and bad side; or press in the axis margin and drag).
  A tile on the bad side of a threshold (x or y; one is enough) is **flagged** and gets a **red frame** in the grid.
  Once a threshold is set, the tile menu (**right-click** a tile; on a Mac also **Ctrl**-click) shows **N flagged tiles**: **Select flagged** selects them in the grid, **Annotate flagged ▸ Apply current rule / Discard / Resegment** writes the same decisions as **Annotate**.
  With best segmentation only, only the shown (best) tiles count.
  With 0 flagged tiles these items are off, and the menu says why.
  A right-click in the chart opens no menu.
  **Colour**: none, the first Group level, a samplesheet column, or any of the x/y keys (viridis), with a legend.
  **Best** (several segmentations): **colour** (best highlighted, the others muted), **best only** or **none**.
  Hover a bubble for its values; click it to show its section.
  Several Overview charts can be added.
- **Best** (several segmentations per section): the best segmentation of a section is the one with the highest segmentation score.
  It is recomputed whenever the thresholds change.
  The Best menu's **Update** sets when, during a threshold-handle drag: **delayed** (default) = best stays as it was during the drag and switches to the new best on release; **instant** = best follows the thresholds while dragging.
  Three separate settings use it:
  - the toolbar switch **best segmentation only** decides which tiles are **shown** (only the best one per section);
  - each histogram's **Best** option decides what it **counts**: **none** (all segmentations, default) or **best segmentation only** (only the best one per section; a change of best swaps that section's stored per-section counts, no cell-level work);
  - the bubble chart's **Best** option: **colour** / **best only** / **none** (below).

  Thresholds → scores → best → what is shown and counted; the charts never change the thresholds.

  ![Best segmentation only: one tile per section, one dot per segmentation in the header; the Best menu](../docs/app_best.png)

- **Tile header** (several segmentations): the samplesheet id left (shortened with … on narrow tiles), segmentation score right, the segmentation in the middle.
  With all segmentations shown it is the segmentation's name in black on its colour.
  With **best segmentation only** it is one small dot per segmentation, overlapping, in its colour, best first (on top), all the same size.
  Rest the mouse on a dot for ~0.3 s to show its name (passing over it or scrolling opens nothing; leaving closes it); a click works too (touchscreens).
  The name opens to the right from its dot, in its place in the stack: better dots stay on top of its left end, worse dots lie under it.
  Update **delayed**: while a threshold is dragged the dots keep their order, the first dot is the reference and the others are sized by score ÷ 1st score (capped to fit the header), so a segmentation that becomes better grows bigger than the first dot; on release the dots move to the new order and back to the same size, and the tile shows the new best.
  Update **instant**: the order and the tile change while dragging; the dots stay the same size.
- **Selection:** click = select one tile, **Shift**-click = a range (in display order), **⌘**-click (**Ctrl**-click on Windows and Linux) = add or remove one, **Esc** = none.
- **Menu:** right-click a tile; on a Mac trackpad also **Ctrl**-click or a two-finger click.
  Only selected tiles are marked (no hover frame).
- **Decisions** (right-click on the selection; a selection is a set of displayed tiles = section + segmentation): **Annotate ▸ Apply current rule** writes one row per selected tile to `decisions.csv`: the segmentation shown in the tile goes downstream with the current rules, saved as `filter/<datetime>.json` (one file per action).
  **Annotate ▸ Discard / Resegment** replace all of a section's rows with one row.
  **Reset annotations** sets the selected segmentations back to undecided (their rows and the section's discard / resegment row).
  The menu shows the number selected, the current rule (`metric ≥ x`) and % kept cells.
  The viewer asks before it replaces or removes a decision; undecided rows are replaced silently.
  Saved after every action and loaded at start-up.
  **Download** (toolbar) gives one zip with `decisions.csv` and the `filter/*.json` rule files.
  Format: [API_SPECS.md](../API_SPECS.md) section 2.

  ![Right-click on a selected tile: Annotate ▸ Apply current rule / Discard / Resegment, with the current rule](../docs/app_decision_menu.png)

- **Group:** one dropdown per level (1., 2., …; **+** adds a level, **×** removes one; **Expand all** / **Collapse all**).
  Columns: `decision`, `segmentation` (one group per segmentation type), `id` (one group per section, its segmentations together) and the samplesheet's extra columns (text, and numeric with at most 12 values that aren't QC metrics).
  Headers show the value and the count (`› Skin   12 sections`), nested levels indented; groups ordered by value (numbers numerically), empty values in `(missing)` at the end.
  `decision` groups on section level: **done** (at least one segmentation goes downstream), **discard**, **resegment**, **NaN**.
  Inside a group the sort order is kept and tiles per row applies per group; click a header to collapse it.
  The grouping, tiles per row, sidebar, info and colour layer are in the URL (`?group=tissue,decision&cols=6&side=1&info=1&layer=gene:EPCAM`).
- **Selected section** (with **(i)**): only `print(sdata)` of the selected section's SpatialData, with the Zarr store as its folder name.
  `lightbox precompute` writes it into the precompute folder (`lightbox/<id>/viewer_repr.txt`); the page loads it when the panel opens.
  A section without it shows a hint to re-run `lightbox precompute` (into the precompute folder; `--into-sdata` data has none).
  Every selected tile is ringed in the bubble chart; with "best segmentation only", only the displayed segmentations can be selected.

## With an agent

`python3 scripts/lightbox_bridge.py open <samplesheet.csv | Lightbox URL>` (or the MCP tool `open_lightbox`) opens the page with the agent bridge; the plug icon at the right of the toolbar shows the connection and the agent's access (Read / Read + View / Read + View + Annotate; Read + View by default), undoes the agent's last action and disconnects.
Without an agent the plug is grey; **Connect agent** shows a one-time code (`lightbox:XXX-XXX`) to paste into the agent chat (its `connect_tab` tool connects this tab, no reload).

![Connect agent: the one-time code to paste into the agent chat](../docs/agent_connect.png)

`bridge.js` is the page side; see [API_SPECS.md](../API_SPECS.md) section 4.

## How it works

- **Start-up** reads per section only `uns/qc_viewer`'s summary attribute, the obs column list, `viewer_cell_key`, the 128² preview and the stored counts of the first histogram's metric.
  The charts are drawn from the counts.
- **Choosing a metric** loads `obs/<metric>__bucket` per section (visible sections first) in web workers, which sort the cells by bucket (counting sort: `starts[1001]` + `order[n]`).
- **A threshold move** visits only the cells in the crossed buckets: it updates the cell's fail counter, the pixel's excluded count and the kept-cell histograms, marks the pixel, and uploads only the changed part of the texture.
- One WebGL2 canvas draws all tiles in one instanced draw call from two texture atlases (previews, cell layer).

## Known gaps (first version)

- Cell data of a metric is dropped only when its histogram goes away (no least-recently-used limit yet).
- Thresholds snap to bucket edges; exact thresholds (raw values in the boundary bucket) come later.
- Rules apply to all sections (the data model keeps them per section; no subset UI yet).
- No info pane with `print(sdata)`, colour-by, groups, combined-metric dialog or layer controller yet (follow-ups).
- SpatialData without the precomputed parts are left out (#18).
