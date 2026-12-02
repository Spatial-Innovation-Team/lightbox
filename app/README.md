# Multi-section QC viewer (WebGL, no Vitessce)

All sections on one canvas, thresholds that redraw near-instantly, charts and sorting from precomputed counts.

![44 sections, cells with mean(hqcr, hqtr, hqpr) below 0.56 in red](../docs/app.png)

Goals: [SPECS.md](../SPECS.md). Data layout: [DATA_SPECS.md](../DATA_SPECS.md).

## Run

1. Precompute once per section, on the cluster (add-only; backs up obs/uns first):

   ```
   python scripts/precompute_viewer.py <sdata> [<sdata> ...] --backup-dir <dir> --stats stats.json [--dry-run]
   ```

   The bucket edges come from the global min/max over all given sections, so run it on the whole set (or reuse
   `--stats`). `--only NAME` writes one section; `--undo NAME` takes this script's additions out again.
2. Install the app next to the data and serve it:

   ```
   python scripts/build_app.py <site_dir> <sdata> [<sdata> ...]
   python scripts/serve_cors.py <site_dir> 8798 --host 0.0.0.0
   ```

   Open `http://localhost:8798/index.html` (through an SSH tunnel when it runs on a cluster node).

## Use

- **Grid:** every section is a square tile of the same size, with its name, its % excluded cells and a scale bar.
  Zoom works like a photos app: **+** makes the tiles bigger (fewer per row), **−** smaller (more per row); keys
  **+**, **−**, **0** (back to the top). The grid only scrolls vertically; there is no horizontal panning.
- **One 128² grid per section for every layer:** DAPI, the excluded-cell colours and the SpoQC maps and masks all
  use the same 128×128 pixels over the same square extent, drawn with nearest-neighbour sampling, so they always line
  up. Bigger tiles draw the same pixels bigger; nothing is reloaded.
- **Cells:** each cell belongs to the one pixel that contains its centroid. A pixel is a light grey tint when all
  its cells are kept and turns red with the share of excluded cells.
- **Layers:** DAPI and Excluded cells on/off; **SpoQC**: one map (mean probability per pixel, purple = low, yellow =
  high) or mask (share of mask pixels, magenta) at a time, loaded only when picked.
- **Filter cells:** each histogram is a rule on one metric, over all sections (sum of the stored per-section counts;
  coloured = kept cells). Click or drag to move the nearer threshold; ←/→ (Shift: 10) move the lower one. Thresholds
  snap to the 1,000 bucket edges. Bars: 10, 100 or 1,000. **+ Add histogram** adds a rule; a cell is excluded if it
  fails any rule. Cells without a value are never excluded.
- **Sort:** name, cells, % excluded, or the median of a histogram's metric over the kept cells; ↓/↑ for the direction.
  Sorting by a value that thresholds change re-sorts 0.3 s after the last change.
- **Sections chart:** one bubble per section: x = % excluded, y = median of the first histogram's metric over the kept
  cells, size = cells. Hollow while a section's cell data is still loading (the value is then a lower bound from the
  counts). Click a bubble or a tile to select the section.
- **Selected section:** cells, excluded cells, µm per pixel, the SpatialData path, and a command to open it in napari.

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
