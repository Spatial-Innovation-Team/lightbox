# Multi-section QC viewer: access API

How humans and agents read and change what the viewer shows, and how annotations are saved.
Goals: [SPECS.md](SPECS.md) (point 6: easy to reach for humans and agents; point 7: easy to annotate; point 8: model and agent agnostic).

## Principles

1. **View state and results:** the **view state** (what is shown right now, temporary) and the results (kept): the **decision table** `decisions.csv` with its rule files, and later the **annotations** (notes, tags).
2. **Only what a person sets is stored.** Computed values (order, % excluded, medians) are returned when reading, never written.
3. **Names, not positions:** sections by ID, metrics by obs column name, thresholds as real values (not bucket numbers).
4. **Versioned** (`version`), so saved views, links and agents keep working when the format changes.
5. **Everything names its dataset** (the samplesheet; `decisions.csv` and its rule files lie next to it), so it always opens on the right data.
6. **One format everywhere:** the page, the URL, the JS API, and later a CLI and an optional MCP all use these same JSON documents.

## 1. View state

```json
{
  "version": 1,
  "dataset": { "samplesheet": "/path/to/samplesheet.csv" },
  "selected": "Skin_A2",
  "view":   { "tiles_per_row": 6, "first_visible": "Breast" },
  "layers": { "dapi": true, "excluded": true, "spoqc": null },
  "rules": [
    { "id": "r1", "metric": "spoqc_mean_hqcr_hqtr_hqpr", "keep": [0.5, null], "sections": "all", "bars": 100, "best": "none" }
  ],
  "sort":   { "by": "median", "metric": "spoqc_mean_hqcr_hqtr_hqpr", "dir": "asc" },
  "score":  { "by": "pct_kept", "metric": null },
  "group":  ["tissue", "decision"],
  "charts": [
    { "id": "c1", "type": "bubble", "x": "pct_excluded",
      "y": { "stat": "median", "metric": "spoqc_mean_hqcr_hqtr_hqpr" }, "size": "cells", "best": "colour" }
  ]
}
```

| Field | Meaning |
|---|---|
| `selected` | one section ID, or `null` |
| `view` | zoom as tiles per row; scroll as the section at the top (works on any screen size) |
| `layers.spoqc` | `null`, `"map:<channel>"` or `"mask:<label>"` (one at a time) |
| `rules` | one rule per histogram. `keep` = the kept range, `null` = open end. A cell is excluded if it fails any rule. `sections`: `"all"` now, a list of section IDs later. `best` (several segmentations per section): which segmentations the histogram counts: `"none"` (default, all) or `"remove"` (only the best segmentation of each section, recomputed live from the section score). The rule itself always applies to every segmentation's cells; `best` only changes what the histogram shows. The toolbar switch "best only" only changes which tiles are shown |
| `sort.by` | `name`, `cells`, `pct_excluded` or `median` (with `metric`); `dir`: `asc` / `desc` |
| `score` | section score for ranking and "best only" (several segmentations per object): `by` = `pct_kept` (default), `kept` or `median` (with `metric`, over the kept cells); higher = better |
| `group` | grouping levels, outermost first: `"decision"` (section level: `done` / `exclude` / `resegment` / `NaN`), `"segmentation"` (one group per segmentation, e.g. cell / nucleus / cellpose), `"id"` (one group per section, all its segmentations together) or samplesheet column names; `[]` = no grouping. In the URL as `?group=segmentation,decision` |
| `charts` | the bubble chart for now; more types later. `best` (several segmentations per section): how the best segmentation of each section is shown: `"colour"` (default; best in a highlight colour, the others muted), `"remove"` (only the best one's bubble) or `"none"` (all alike). In the URL as `chart_best=` |

When read, the state also contains a read-only `computed` part:

```json
"computed": {
  "order": ["P45_POST", "Skin_C1", "..."],
  "sections": { "Skin_A2": { "cells": 60634, "excluded": 16612, "pct_excluded": 27.4,
                             "median": { "spoqc_mean_hqcr_hqtr_hqpr": 0.61 } } },
  "totals": { "cells": 5722177, "excluded": 117508 }
}
```

## 2. Decisions: `decisions.csv`

One table per dataset, `decisions.csv` next to the samplesheet, loaded with the dataset. One row per decision:

```
id,decision,rule_set
section_01,cellpose,filter/2026-12-02T14-05-12.json
section_01,segger,filter/2026-12-02T13-40-00.json
section_02,segger,filter/2026-12-02T14-05-12.json
section_03,resegment,
section_04,exclude,
section_06,,
```

| Column | Meaning |
|---|---|
| `id` | the samplesheet id. Every samplesheet section has at least one row |
| `decision` | a segmentation name = its shapes element without the suffix (`cell_boundaries` → `cell`, `cellpose_boundaries` → `cellpose`; also for sections with one segmentation), or `exclude`, or `resegment`, or empty = undecided (NaN in pandas) |
| `rule_set` | for a segmentation: its rule file, `filter/<datetime>.json` next to `decisions.csv`; empty otherwise |

- **Several rows per section** only for different segmentations that go downstream (e.g. cellpose and segger), each with its own rule set.
- **Annotate ▸ Apply current rule** (viewer: select tiles = section + segmentation, right-click) adds one row per selected tile, for the segmentation shown in it. All of them share one new rule file. A row of the same section and segmentation is replaced, and so is an `exclude` / `resegment` row.
- **Annotate ▸ Exclude / Resegment** replace all of the section's rows with one row.
- **Reset annotations** sets the selected segmentations back to undecided: their rows and the section's `exclude` / `resegment` row go; a section left without rows gets one empty row.
- **On section level** (e.g. grouping by `decision`): `done` (at least one segmentation goes downstream), `exclude`, `resegment` or `NaN`.
- The viewer asks before it replaces or removes a non-empty decision. Empty (NaN) rows are replaced silently.
- **Rule file** (one per Apply, shared by all sections of that action):

  ```json
  { "version": 1, "saved": "2026-12-02T14:05:12Z", "dataset": { "samplesheet": "/path/to/samplesheet.csv" },
    "rules": [ { "id": "r1", "metric": "spoqc_mean_hqcr_hqtr_hqpr", "keep": [0.5, null], "sections": "all", "bars": 100 } ],
    "pct_kept": 85.4,
    "sections": { "section_01": { "cellpose": 87.7 } } }
  ```

  `rules` is in the view-state format. `pct_kept` is the % of kept cells over all sections at that time, and `sections` gives it per applied section and segmentation.
- **Saving:** after every action through the data server (`scripts/serve_cors.py`: `GET` / `POST <site>/api/decisions`). The previous `decisions.csv` is first copied to `decisions_backup/`. **Download** gives one zip with `decisions.csv` and `filter/*.json` (`GET <site>/api/decisions.zip`, or built in the page if saving failed).

## 3. Annotations (later)

One file per dataset (e.g. `annotations.json` next to the samplesheet), loaded automatically with the dataset. It holds only notes and tags; the verdict and decision part is replaced by `decisions.csv` (section 2).

```json
{
  "version": 1,
  "dataset": { "samplesheet": "/path/to/samplesheet.csv", "sections": 44 },
  "tags": ["batch2", "tumour", "rerun"],
  "sections": {
    "Skin_A2":  { "note": "big fold top left", "tags": ["batch2"], "changed": "2026-12-02T11:05:12", "by": "<user>" }
  }
}
```

| Field | Meaning |
|---|---|
| `tags` | the tags in use (offered as choices in the viewer) |
| `sections` | only annotated sections appear; per section a free-text note and tags; `changed` / `by` optional |

- **Saving:** as for `decisions.csv`, with older versions kept as backups. Export / import works with any data source.

## 4. Access

| Layer | For | Status |
|---|---|---|
| URL | sharing a view: the view state in the link | first |
| JS API in the page: `window.qcViewer.getState()`, `setState(patch)`, `getDecisions()`, `getAnnotations()`, `setAnnotation(section, patch)` | browser automation, and the base for everything below | first |
| Small local helper with a CLI (`qcview state`, `qcview select Skin_A2`, …), connected to the open page | any agent with a shell | next |
| MCP interface on the same helper | agents without a shell, tool discovery | optional |
| Headless CLI over the precomputed data | questions about the data without a browser (pipelines, overnight agents) | later |

- The page is the single source of truth for the view; the helper only passes messages, so it works for every data source.
- The helper listens on localhost only, with a token; several tabs are told apart by an ID.
- The API returns summaries, never per-cell data.
