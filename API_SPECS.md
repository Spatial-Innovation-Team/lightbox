# Multi-section QC viewer: access API

How humans and agents read and change what the viewer shows, and how annotations are saved.
Goals: [SPECS.md](SPECS.md) (point 6: easy to reach for humans and agents; point 7: easy to annotate; point 8: model and agent agnostic).

## Principles

1. **Two documents:** the **view state** (what is shown right now, temporary) and the **annotations** (results, kept).
2. **Only what a person sets is stored.** Computed values (order, % excluded, medians) are returned when reading, never written.
3. **Names, not positions:** sections by ID, metrics by obs column name, thresholds as real values (not bucket numbers).
4. **Versioned** (`version`), so saved views, links and agents keep working when the format changes.
5. **Both documents name their dataset**, so they always open on the right data.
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
    { "id": "r1", "metric": "spoqc_mean_hqcr_hqtr_hqpr", "keep": [0.5, null], "sections": "all", "bars": 100 }
  ],
  "sort":   { "by": "median", "metric": "spoqc_mean_hqcr_hqtr_hqpr", "dir": "asc" },
  "score":  { "by": "pct_kept", "metric": null },
  "charts": [
    { "id": "c1", "type": "bubble", "x": "pct_excluded",
      "y": { "stat": "median", "metric": "spoqc_mean_hqcr_hqtr_hqpr" }, "size": "cells" }
  ]
}
```

| Field | Meaning |
|---|---|
| `selected` | one section ID, or `null` |
| `view` | zoom as tiles per row; scroll as the section at the top (works on any screen size) |
| `layers.spoqc` | `null`, `"map:<channel>"` or `"mask:<label>"` (one at a time) |
| `rules` | one rule per histogram. `keep` = the kept range, `null` = open end. A cell is excluded if it fails any rule. `sections`: `"all"` now, a list of section IDs later |
| `sort.by` | `name`, `cells`, `pct_excluded` or `median` (with `metric`); `dir`: `asc` / `desc` |
| `score` | section score for ranking and "best only" (several segmentations per object): `by` = `pct_kept` (default), `kept` or `median` (with `metric`, over the kept cells); higher = better |
| `charts` | the bubble chart for now; more types later |

When read, the state also contains a read-only `computed` part:

```json
"computed": {
  "order": ["P45_POST", "Skin_C1", "..."],
  "sections": { "Skin_A2": { "cells": 60634, "excluded": 16612, "pct_excluded": 27.4,
                             "median": { "spoqc_mean_hqcr_hqtr_hqpr": 0.61 } } },
  "totals": { "cells": 5722177, "excluded": 117508 }
}
```

## 2. Annotations

One file per dataset (e.g. `annotations.json` next to the samplesheet), loaded automatically with the dataset.

```json
{
  "version": 1,
  "dataset": { "samplesheet": "/path/to/samplesheet.csv", "sections": 44 },
  "verdicts": ["pass", "fail", "check"],
  "tags": ["batch2", "tumour", "rerun"],
  "sections": {
    "Skin_A2":  { "verdict": "fail", "note": "big fold top left", "tags": ["batch2"],
                  "changed": "2026-12-02T11:05:12", "by": "<user>" },
    "P45_POST": { "verdict": "pass" }
  },
  "decision": {
    "rules": [ { "metric": "spoqc_mean_hqcr_hqtr_hqpr", "keep": [0.5, null], "sections": "all" } ],
    "excluded_cells": 2216122,
    "saved": "2026-12-02T11:10:03", "by": "<user>"
  }
}
```

| Field | Meaning |
|---|---|
| `verdicts`, `tags` | the allowed verdicts and the tags in use (offered as choices in the viewer) |
| `sections` | only annotated sections appear; per section a verdict, a free-text note and tags; `changed` / `by` optional |
| `decision` | the thresholds saved as final ("Save decision"), with the excluded-cell count at that time as a check |

- **Saving:** autosave through the data server, with older versions kept as backups. Export / import (download / upload the file) works with any data source.
- Only the last state is kept for now (no change log); one decision per dataset for now.
- Later: write the decision into each SpatialData (e.g. an obs column `excluded`) for analysis.

## 3. Access

| Layer | For | Status |
|---|---|---|
| URL | sharing a view: the view state in the link | first |
| JS API in the page: `window.qcViewer.getState()`, `setState(patch)`, `getAnnotations()`, `setAnnotation(section, patch)` | browser automation, and the base for everything below | first |
| Small local helper with a CLI (`qcview state`, `qcview select Skin_A2`, …), connected to the open page | any agent with a shell | next |
| MCP interface on the same helper | agents without a shell, tool discovery | optional |
| Headless CLI over the precomputed data | questions about the data without a browser (pipelines, overnight agents) | later |

- The page is the single source of truth for the view; the helper only passes messages, so it works for every data source.
- The helper listens on localhost only, with a token; several tabs are told apart by an ID.
- The API returns summaries, never per-cell data.
