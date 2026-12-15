# Lightbox: data structures

How the viewer data is precomputed, stored in each SpatialData, and used in the browser.
Goal: all sections at once, near-instant thresholds, ready for ~1M cells per section (see [SPECS.md](SPECS.md)).

## 0. Required input

What a SpatialData must already contain before `scripts/precompute_viewer.py` works.
The checks below follow the script itself:

| Part | Required | Notes |
|---|---|---|
| Format | zarr v3 (`zarr.json`; zarr v2 `.zattrs` isn't read) | Tested with spatialdata 0.7.2 (zarr 3.1.5, anndata 0.12.10), 0.8.0 and 0.9.0 (zarr 3.4.2). Image levels are found through the multiscales metadata, so both level names work: `0`, `1`, … (spatialdata ≤ 0.7) and `s0`, `s1`, … (0.8 and newer). |
| Image | `images/morphology_focus` (else `morphology_mip`) | **Channel 0 is used as DAPI**. Multiscale; the coarsest level still finer than half a 128² pixel is read. Without either name the alphabetically first image element is taken, which can be a non-DAPI image. |
| Transforms | to a coordinate system named `global`, built only from `identity`, `scale`, `translation` and `sequence` | `affine`, rotation or shear aren't supported. Without a `global` transform, identity is assumed. "Image pixel space" = level 0 of the image. |
| Table | `tables/table`, annotating a **shapes** element (`region` attribute, e.g. `cell_circles`) | `region_key` and `instance_key` columns are skipped as metrics. |
| Centroids | `obsm["spatial"]`: one (x, y) per cell, **in µm**, in the coordinate space of that shapes element | Mapped to image pixels via shapes → `global` → inverse image transform. `um_per_px` = 1 / √\|det\| of that mapping, so it is only right if `obsm["spatial"]` is in µm (true for Xenium). |
| QC metrics | numeric obs columns, encoding `array`, dtype int or float | Left out: categorical, nullable and string columns; `cell_id`, `cell_labels`, `z_level`, `x/y_centroid`, `region`; names ending in `_id(s)`, `_idx(s)`, `_index`, `_label(s)`; 0/1 flags; columns constant over all sections. |
| Combined score | `spoqc_hqcr_mean`, `spoqc_hqtr_mean`, `spoqc_hqpr_mean` | `spoqc_mean_hqcr_hqtr_hqpr` is written only where all three exist; NaN where any input is NaN. |
| SpoQC maps (optional) | `images/spoqc_maps`, uint8, channels in the order hqpr, hqtr, hqcr | 0–254 = probability, 255 = no data. |
| SpoQC masks (optional) | `labels/spoqc_mask*` | Value > 0 = inside the mask. |

- **Samplesheet:** the dataset is a CSV with the required columns `id` (unique section name, used everywhere) and `path` (the SpatialData folder), plus any optional metadata columns.
  `scripts/build_app.py` reads it, and its path is the dataset's reference.
  See [app/README.md](app/README.md#input-a-samplesheet).
- **All sections in one run:** the bucket edges come from the global min/max over all given sections, so run the script on the whole set (or reuse its `--stats` file).
- **Once per section:** a section that already has the viewer parts is refused.
  `--undo` moves them into the backup again.

## 1. Cells and pixels

- **Each cell belongs to exactly one pixel: the pixel that contains its centroid** (from `obsm["spatial"]`).
  No cell is split over several pixels (#19).
- The pixel is stored as a Z-curve (Morton) key on a 1024×1024 grid over the section extent.
  Coarser grids come from the same key: 512² = `key >> 2`, 128² = `key >> 6`.
- **One 128×128 grid per section for ALL layers**: DAPI, the threshold colours (`key >> 6`) and the SpoQC maps and masks.
  Every layer is built with the same rule as the cell keys (a source pixel belongs to the 128² pixel that contains its centre) over exactly the same square extent, so the layers can never misalign.
  There are no finer levels.
- Every section is drawn as a square tile of the same size, with a scale bar.
  **Zoom works like a photos app:** **+** makes the tiles bigger (fewer per row), **−** smaller (more per row).
  The same 128² pixels are drawn bigger or smaller, with nearest-neighbour sampling; nothing is reloaded.
  The grid only scrolls vertically (no horizontal panning).
- Pixel colour = share of excluded cells in that pixel (grey = all kept, red = all excluded).
  Pixels without cells are empty.

## 2. Metric buckets

- Each QC metric is split into **1,000 fixed buckets**.
  The edges are the same in every section: global min/max over all sections.
- **Scale:** linear for bounded metrics (all values within [0, 1], or `pct_*` within [0, 100]) and for metrics with negative values; log1p for open-ended metrics (counts, areas, …).
- Values outside the range go into the first or last bucket.
  Missing values (NaN) get bucket 65535 and are never thresholded.
- Only the finest level is stored.
  Coarser levels (10 or 100 buckets) are sums.
- Thresholds snap to bucket edges.
  An exact threshold can be added later by checking raw values in the one boundary bucket only.
- The combined score `spoqc_mean_hqcr_hqtr_hqpr` is precomputed as a normal metric.

## 3. What is precomputed in the SpatialData

Written once on the cluster, add-only, with obs and uns backed up first.
Raw QC values stay unchanged.

```
Images (all (c, 128, 128) uint8 over exactly the grid extent; same rule as the cell keys)
  viewer_preview                       DAPI: mean per pixel, contrast 0.5–99.5 %, 0–255
  viewer_spoqc_maps                    spoqc_maps channels hqpr, hqtr, hqcr: mean of the valid values (0–254 =
                                       probability × 254), 255 = no data
  viewer_spoqc_masks                   one channel per spoqc_mask* label: share of mask pixels (value > 0) × 254,
                                       255 = outside the mask image
Tables
  'table'
    obs:  viewer_cell_key              uint32   pixel of each cell (centroid, 1024² Z-curve)
          <metric>__bucket             uint16   bucket of each cell, per metric
    uns:  qc_viewer = {
            version, n_buckets: 1000, missing: 65535,
            grid:    {size: 1024, extent: [x0, y0, x1, y1]},     # in image pixel space
            metric_names: [<metric>, ...],                       # zarr v3 groups can't be listed over HTTP
            metrics: {<metric>: {scale, min, max,
                                 edges:  float32[1001],
                                 counts: uint32[1000],           # histogram of this section
                                 n_missing}}                     # cells without a value (bucket 65535)
          }
          attribute "summary" on uns/qc_viewer (JSON, one request per section at start-up):
            {version, n_buckets, missing, n_cells, grid, image,
             um_per_px,                                          # µm per image pixel, for the scale bar
             preview: {path, size: 128, extent},                 # extent = the grid extent
             layers: {<element>: {path, size: 128, channels, source, values}},  # the three images above
             metrics: {<metric>: {scale, min, max, n_missing}}}  # no edges or counts
```

- Per-cell data goes in `obs`, because each obs column is its own zarr array and loads lazily.
  Not `obsm`: a cells × metrics matrix is chunked by rows.
- SpatialData without these parts: see #18.
- Start-up reads only `viewer_preview` (16 KB raw per section) and the cell keys; nothing else until a plot or a colour layer is picked.
- `viewer_spoqc_maps` / `viewer_spoqc_masks` are still written by the precompute but no longer shown by the app (its Layers offer a colour layer from any obs column or gene instead).

## 3b. Several segmentations of one object (prototype)

- One table per segmentation, each annotating its own shapes or labels element, named as in [RFC 6](https://github.com/LuisHeinzlmeier/spatialdata-spec/blob/main/rfcs/0006-segmentation-qc.md): `table_<method>` annotates `cell_boundaries_<method>` (e.g. `table_vendor`, `table_proseg`).
  Precompute finds them by itself (`--tables` picks some).
  Any table annotating a shapes or labels element is taken; tables of `nucleus_boundaries_<method>` are not (nuclei are not a segmentation).
- Every table gets its own `viewer_cell_key`, `<metric>__bucket` columns and `uns/qc_viewer`, as in section 3.
  The summary also has `table`, `region` and, if the table has `uns["segmentation"] = {name, synthetic, description}`, that.
- **Shared:** the bucket edges, over all tables of all sections (histograms are comparable); per object, one grid extent over the centroids of all its tables, and one set of 128² layers (`viewer_preview`, `viewer_spoqc_*`).
- The same metric name means the same thing in every table (e.g. `cell_area` = area of the segmented object), so one threshold applies to all segmentations.
  A metric that a table lacks doesn't filter that table.
- `build_app.py <site> <samplesheet.csv>` (one row per object) gives one `sections.json` entry per (object, table): `{id: "<id>:<table>", sdata: <id>, table, object: <id>, segmentation, label, meta}`.
  The row's extra columns are the metadata of all its tiles.
- **App:** one tile per entry, labelled with the segmentation's name as a pill in the tile's header, one colour per segmentation: `table_<method>` → `<method>` (`table_vendor` → vendor); any other table → `unknown`, and `unknown 2`, `unknown 3`, … for several in one section (in table-name order).
  The table name shows on hover.
  `sections.json` entries have this name as `label`; the precompute's state file `<id>.json` has `labels`.
  All tiles share one grid, filled left to right (tiles per row from +/−); the segmentations of an object needn't stay together.
  Tiles are sorted by the **segmentation score**, picked in the toolbar: % kept cells (default), number of kept cells, or the median of a metric over the kept cells (`score()` in `app/main.js`; view state `"score": {"by": "pct_kept" | "kept" | "median", "metric"}`).
  The score, the order and "best segmentation only" update live while a threshold is dragged.
  All panels have the same plain frame, and "best segmentation only" hides all but the best of each object.
- **A section may have only some of the `--tables`** (e.g. cellpose in only some objects).

## 4. Built in the browser (not stored)

| Built when | What | Size per 1M cells |
|---|---|---|
| section loads | `pixel[i]` from `viewer_cell_key`; cells grouped by pixel; `n_cells` per pixel | 4 MB |
| metric selected | `bucket[i]`, then counting sort → `starts[1001]` + `order[n]` | 2 + 4 MB |
| thresholds | `fail[i]`: number of rules a cell fails; `n_excl` per pixel | 1 MB |
| flag / category picked in Filter cells | the obs column per cell → value codes, counting sort by value (as for buckets) | 2 + 4 MB |
| colour layer picked | an obs column (`obs/<column>`, or `codes` + `categories`) or a gene (`X` + `var/_index`) per cell → mean (or most frequent category) per 128² pixel | 4 MB while loading, then 64 KB |

- Charts (histograms, medians, % excluded, section sorting) are drawn from the stored `counts`, before any cell data is loaded.
- Cell data loads per section, visible sections first, and can be dropped again (least recently used).

## 5. Thresholds

- A threshold is a rule: `{metric, range, sections: "all" | [list]}`.
  The UI offers only "all" for now; all data stays per section so subsets need no rebuild.
- Moving a threshold only visits cells in the crossed buckets: update `fail[i]`; if a cell becomes excluded or kept, update `n_excl[pixel[i]]`; recolour and upload only the changed pixels.
- Adding a section to a rule applies the rule to that section once; removing it undoes it there.
- Histogram of a subset of sections = sum of their `counts`.
