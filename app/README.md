<img src="../docs/logo/lightbox-icon.svg" alt="" width="40" align="left">

# Lightbox

The multi-section QC viewer (WebGL, no Vitessce).

All sections on one canvas, thresholds that redraw near-instantly, charts and sorting from precomputed counts.

![44 sections, cells with mean(hqcr, hqtr, hqpr) below 0.56 in red](../docs/app.png)

Goals: [SPECS.md](../SPECS.md). Data layout: [DATA_SPECS.md](../DATA_SPECS.md).

## Input: a samplesheet

The viewer's input is a CSV samplesheet, one row per section. Only two columns are required:

| Column | Meaning |
|---|---|
| `id` | Unique name of the section, used everywhere: tiles, view state, annotations. No `/` or `\`. |
| `path` | The section's SpatialData folder, absolute or relative to the samplesheet's folder. |

Add as many other columns as you like (e.g. donor, batch, condition). They are kept as per-section metadata and shown
under *Selected section*; none is hard-coded. The samplesheet's path is the dataset's reference (view state and
annotations name it).

```
id,path,experiment,tissue
Breast,/data/breast/raw_bundle,10x demo,Breast
Skin_A2,/data/skin_a2/raw_bundle,Zenodo 17508360,Skin
```

[`examples/samplesheet_44.csv`](../examples/samplesheet_44.csv) is the samplesheet of our 44 sections. Its
`experiment` and `tissue` columns are **only an example** of extra columns; only `id` and `path` are needed.

**Several segmentations per object:** one samplesheet row per object. If its SpatialData was precomputed with
`--tables` (e.g. `cell_table nucleus_table`), every table becomes its own tile, ranked by the section score. See
[DATA_SPECS.md](../DATA_SPECS.md) section 3b.

## Run

1. Precompute once per section, on the cluster (add-only; backs up obs/uns first):

   ```
   python scripts/precompute_viewer.py <sdata> [<sdata> ...] --backup-dir <dir> --stats stats.json [--dry-run]
   ```

   The bucket edges come from the global min/max over all given sections, so run it on the whole set (or reuse
   `--stats`). `--only NAME` writes one section; `--undo NAME` takes this script's additions out again.
2. Install the app next to the data and serve it:

   ```
   python scripts/build_app.py <site_dir> <samplesheet.csv>
   python scripts/serve_cors.py <site_dir> 8798 --host 0.0.0.0
   ```

   `build_app.py` checks the samplesheet and stops with a clear message for: a missing `id` or `path` column, an
   empty or duplicate id, or a path that doesn't exist. A section without the precomputed viewer data is left out
   with a message. It links `<site_dir>/sdata/<id>` to each section and writes `sections.json` (the samplesheet
   path, its extra columns, and per section `{id, path, meta}`).
   Open `http://localhost:8798/index.html` (through an SSH tunnel when it runs on a cluster node). `serve_cors.py`
   also reads and writes the decision table (`decisions.csv` and `filter/*.json` next to the samplesheet, the previous
   `decisions.csv` backed up in `decisions_backup/` on every write); nothing else is ever written.

## Use

- **Toolbar** (as in the v0.1.0 viewer): a transparent row of icon-only buttons; hover one for its name and current
  value, click it for a small popover (click outside or Esc closes). **Sort** (key and direction), **Best** (best only
  and the section score; several segmentations per section only), **Layers**, **Group**, **Download** (the decisions
  zip), the **+ | −** pill for tiles per row, **back to top**, and **(i)** to show or hide the selected-section info.

- **Grid:** every section is a square tile of the same size, with its name, its % excluded cells and a scale bar.
  Zoom works like a photos app: **+** makes the tiles bigger (fewer per row), **−** smaller (more per row); keys
  **+**, **−**, **0** (back to the top). The grid only scrolls vertically; there is no horizontal panning.
- **One 128² grid per section for every layer:** DAPI, the excluded-cell colours and the SpoQC maps and masks all
  use the same 128×128 pixels over the same square extent, drawn with nearest-neighbour sampling, so they always line
  up. Bigger tiles draw the same pixels bigger; nothing is reloaded.
- **Cells:** each cell belongs to the one pixel that contains its centroid. A pixel is a light grey tint when all
  its cells are kept and turns red with the share of excluded cells.
- **Layers** (toolbar button, popover): DAPI and Excluded cells on/off; **SpoQC**: one map (mean probability per pixel, purple = low, yellow =
  high) or mask (share of mask pixels, magenta) at a time, loaded only when picked.
- **Filter cells:** each histogram is a rule on one metric, over all sections (sum of the stored per-section counts;
  coloured = kept cells). Click or drag to move the nearer threshold; ←/→ (Shift: 10) move the lower one. Thresholds
  snap to the 1,000 bucket edges. Bars: 10, 100 or 1,000. **+ Add histogram** adds a rule; a cell is excluded if it
  fails any rule. Cells without a value are never excluded.
- **Sort:** name, cells, % excluded, or the median of a histogram's metric over the kept cells; ↓/↑ for the direction.
  Sorting by a value that thresholds change re-sorts live while a threshold is dragged.
- **Sections chart:** one bubble per section: x = % excluded, y = median of the first histogram's metric over the kept
  cells, size = cells. Hollow while a section's cell data is still loading (the value is then a lower bound from the
  counts). Click a bubble or a tile to select the section. With grouping, bubbles are coloured by the first group level.
  With several segmentations per section, the chart's **Best** option sets how the best segmentation of each section
  is shown: **colour** (default; best highlighted, the others muted), **remove others** (only the best one's bubble) or
  **none** (all alike). Each histogram has its own Best option; the **best only** switch only affects which tiles are shown.
- **Best** (several segmentations per section): the best segmentation of a section is the one with the highest
  section score, recomputed live, also while a threshold is dragged. Three separate settings use it:
  - the toolbar switch **best only** decides which tiles are **shown** (only the best one per section);
  - each histogram's **Best** option decides what it **counts**: **none** (all segmentations, default) or **remove
    others** (only the best one per section; a change of best swaps that section's stored per-section counts, no
    cell-level work);
  - the bubble chart's **Best** option: **colour** / **remove others** / **none** (below).

  Thresholds → scores → best → what is shown and counted; the charts never change the thresholds. The totals at the
  top always count every segmentation.
- **Selection:** click = select one tile, **Shift**-click = a range (in display order), **⌘/Ctrl**-click = add or
  remove one, **Esc** = none. The toolbar shows how many tiles are selected. Only selected tiles are marked (no hover
  frame).
- **Decisions** (right-click on the selection; a selection is a set of displayed tiles = section + segmentation):
  **Annotate ▸ Apply current rule** writes one row per selected tile to `decisions.csv`: the segmentation shown in the
  tile goes downstream with the current rules, saved as `filter/<datetime>.json` (one file per action). **Annotate ▸
  Exclude / Resegment** replace all of a section's rows with one row. **Reset annotations** sets the selected
  segmentations back to undecided (their rows and the section's exclude / resegment row). The menu shows the number
  selected, the current rule (`metric ≥ x`) and % kept cells. The viewer asks before it replaces or removes a decision;
  undecided rows are replaced silently. Saved after every action and loaded at start-up. **Download** (toolbar) gives
  one zip with `decisions.csv` and the `filter/*.json` rule files. Format: [API_SPECS.md](../API_SPECS.md) section 2.
- **Group:** one dropdown per level (1., 2., …; **+** adds a level, **×** removes one; **Expand all** / **Collapse
  all**). Columns: `decision`, `segmentation` (one group per segmentation type), `id` (one group per section, its
  segmentations together) and the samplesheet's extra columns (text, and numeric with at most 12 values that aren't
  QC metrics). Headers show the value and the count (`› Skin   12 sections`), nested levels indented; groups ordered
  by value (numbers numerically), empty values in `(missing)` at the end. `decision` groups on section level: **done**
  (at least one segmentation goes downstream), **exclude**, **resegment**, **NaN**. Inside a group the sort order is
  kept and tiles per row applies per group; click a header to collapse it.
  The grouping and tiles per row are in the URL (`?group=tissue,decision&cols=6`).
- **Selected section:** cells, excluded cells, µm per pixel, the SpatialData path, the samplesheet's extra columns
  (in the samplesheet's order), its rows in `decisions.csv` (segmentation and rule file), and a command to open it in
  napari. Every selected tile is ringed in the bubble chart; with "best only", only the displayed segmentations can be
  selected.

## How it works

- **Start-up** reads per section only `uns/qc_viewer`'s summary attribute, the obs column list, `viewer_cell_key`,
  the 128² preview and the stored counts of the first histogram's metric. The charts are drawn from the counts.
- **Choosing a metric** loads `obs/<metric>__bucket` per section (visible sections first) in web workers, which
  sort the cells by bucket (counting sort: `starts[1001]` + `order[n]`).
- **A threshold move** visits only the cells in the crossed buckets: it updates the cell's fail counter, the pixel's
  excluded count and the kept-cell histograms, marks the pixel, and uploads only the changed part of the texture.
- One WebGL2 canvas draws all tiles in one instanced draw call from two texture atlases (previews, cell layer).

## Known gaps (first version)

- Cell data of a metric is dropped only when its histogram goes away (no least-recently-used limit yet).
- Thresholds snap to bucket edges; exact thresholds (raw values in the boundary bucket) come later.
- Rules apply to all sections (the data model keeps them per section; no subset UI yet).
- No info pane with `print(sdata)`, colour-by, groups, combined-metric dialog or layer controller yet (follow-ups).
- SpatialData without the precomputed parts are left out (#18).
