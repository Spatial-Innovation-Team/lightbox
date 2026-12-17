# Lightbox: access API

How humans and agents read and change what the viewer shows, and how annotations are saved.
Goals: [SPECS.md](SPECS.md) (point 6: easy to reach for humans and agents; point 7: easy to annotate; point 8: model and agent agnostic).

## Principles

1. **View state and results:** the **view state** (what is shown right now, temporary) and the results (kept): the **decision table** `decisions.csv` with its rule files, and later the **annotations** (notes, tags).
2. **Only what a person sets is stored.**
   Computed values (order, % excluded, medians) are returned when reading, never written.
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
  "view":   { "tiles_per_row": 6, "first_visible": "Breast", "sidebar": false, "info": false, "best_only": false },
  "layers": { "dapi": true, "excluded": true, "colour": { "kind": "obs", "name": "transcript_counts" } },
  "rules": [
    { "id": "r1", "metric": "spoqc_mean_hqcr_hqtr_hqpr", "dir": "below", "keep": [0.5, null], "sections": "all",
      "bars": 100, "color": "#E69F00", "best": "none" },
    { "id": "r2", "metric": "doublet", "exclude": ["1"], "sections": "all", "color": "#56B4E9" }
  ],
  "sort":   { "by": "median", "metric": "spoqc_mean_hqcr_hqtr_hqpr", "dir": "asc" },
  "score":  { "by": "pct_kept", "metric": null, "update": "delayed" },
  "group":  ["tissue", "decision"],
  "charts": [
    { "id": "c1", "type": "bubble", "x": "pct_excluded", "y": "median:spoqc_mean_hqcr_hqtr_hqpr", "color": "group",
      "size": "cells", "best": "colour", "thresholds": { "x": { "value": 30, "bad": "high" }, "y": null } }
  ]
}
```

| Field | Meaning |
|---|---|
| `selected` | one section ID, or `null` |
| `view` | zoom as tiles per row; scroll as the section at the top (works on any screen size); `sidebar`: the sidebar with the plots is open (closed at start); `info`: the selected-section info is shown ((i) in the toolbar); `best_only` (several segmentations per section): only the best tile of each section is shown |
| `layers.colour` | `null` or one colour layer: `{"kind": "obs", "name": <obs column>}` or `{"kind": "gene", "name": <gene>}`, per 128² pixel (numbers: mean over the pixel's cells; categories: the most frequent one), the same scale in every section |
| `rules` | one rule per "Filter cells" histogram, in the sidebar's order. A precomputed metric: `dir` = `"below"` / `"above"` / `"both"` (which side is excluded), `keep` = the kept range, `null` = open end. A flag or categorical obs column: `exclude` = the ticked values. A cell is excluded if it fails any rule. `sections`: `"all"` now, a list of section IDs later. `color`: the histogram's colour. `best` (several segmentations per section): which segmentations the histogram counts: `"none"` (default, all) or `"remove"` (only the best segmentation of each section, recomputed live from the segmentation score). The rule itself always applies to every segmentation's cells; `best` only changes what the histogram shows. The toolbar switch "best only" only changes which tiles are shown |
| `sort.by` | `name`, `cells`, `pct_excluded`, `score` (several segmentations) or `median` (with `metric`); `dir`: `asc` / `desc`. **Default: `name`, `asc`** when no sort is given. In the URL as `?sort=score&dir=desc` (`sort=median:<metric>` for a median); the default isn't written |
| `score` | segmentation score for ranking and "best segmentation only" (several segmentations per object): `by` = `pct_kept` (default), `kept` or `median` (with `metric`, over the kept cells); higher = better. `update` (Best menu "Update"): when best changes during a threshold-handle drag: `"delayed"` (default; best and the header dot order stay as they were until release, the dots sized by score ÷ 1st score) or `"instant"` (best, the shown tile and the dot order follow while dragging). In the URL as `?best_update=instant`; the default isn't written |
| `group` | grouping levels, outermost first: `"decision"` (section level: `done` / `discard` / `resegment` / `NaN`), `"segmentation"` (one group per segmentation, e.g. vendor / proseg / cellpose), `"id"` (one group per section, all its segmentations together) or samplesheet column names; `[]` = no grouping |
| `charts` | the "Overview" bubble charts, in the sidebar's order. `x`, `y`: `pct_excluded`, `pct_kept`, `cells`, `kept`, `score`, `<stat>:<metric>` (`median` / `mean` / `min` / `max` over the kept cells) or `meta:<column>` (numeric samplesheet column). `color`: the same keys, or `none`, `group` (the first Group level) or `meta:<column>` (categories). `thresholds`: per axis `null` or `{value, bad}` (`bad` = `"high"` / `"low"`); tiles on the bad side are flagged (a red frame in the grid). `best` (several segmentations per section): `"colour"` (default; best highlighted, the others muted), `"remove"` (only the best one's bubble) or `"none"` (all alike) |

**In the URL:** `?group=tissue,decision&cols=6&sort=score&dir=desc&side=1&info=1&layer=obs:transcript_counts&best_update=instant` (or `layer=gene:EPCAM`).
Plots aren't in the URL yet.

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

One table per dataset, `decisions.csv` next to the samplesheet, loaded with the dataset.
One row per decision:

```
id,decision,rule_set
section_01,cellpose,filter/2026-12-02T14-05-12.json
section_01,segger,filter/2026-12-02T13-40-00.json
section_02,segger,filter/2026-12-02T14-05-12.json
section_03,resegment,
section_04,discard,
section_06,,
```

| Column | Meaning |
|---|---|
| `id` | the samplesheet id. Every samplesheet section has at least one row |
| `decision` | a segmentation name as in [RFC 6](https://github.com/LuisHeinzlmeier/spatialdata-spec/blob/main/rfcs/0006-segmentation-qc.md): `table_<method>` → `<method>` (`table_vendor` → `vendor`, `table_cellpose` → `cellpose`), any other table → `unknown` (`unknown 2`, … for several in one section; also for sections with one segmentation), or `discard`, or `resegment`, or empty = undecided (NaN in pandas); older files wrote `exclude` for `discard`, which is still read |
| `rule_set` | for a segmentation: its rule file, `filter/<datetime>.json` next to `decisions.csv`; empty otherwise |

- **Several rows per section** only for different segmentations that go downstream (e.g. cellpose and segger), each with its own rule set.
- **Annotate ▸ Apply current rule** (viewer: select tiles = section + segmentation, right-click) adds one row per selected tile, for the segmentation shown in it.
  All of them share one new rule file.
  A row of the same section and segmentation is replaced, and so is a `discard` / `resegment` row.
- **Annotate ▸ Discard / Resegment** replace all of the section's rows with one row.
- **Reset annotations** sets the selected segmentations back to undecided: their rows and the section's `discard` / `resegment` row go; a section left without rows gets one empty row.
- **On section level** (e.g. grouping by `decision`): `done` (at least one segmentation goes downstream), `discard`, `resegment` or `NaN`.
- The viewer asks before it replaces or removes a non-empty decision.
  Empty (NaN) rows are replaced silently.
- **Rule file** (one per Apply, shared by all sections of that action):

  ```json
  { "version": 1, "saved": "2026-12-02T14:05:12Z", "dataset": { "samplesheet": "/path/to/samplesheet.csv" },
    "rules": [ { "id": "r1", "metric": "spoqc_mean_hqcr_hqtr_hqpr", "keep": [0.5, null], "sections": "all", "bars": 100 } ],
    "pct_kept": 85.4,
    "sections": { "section_01": { "cellpose": 87.7 } } }
  ```

  `rules` is in the view-state format.
  `pct_kept` is the % of kept cells over all sections at that time, and `sections` gives it per applied section and segmentation.
- **Saving:** after every action through the data server (`scripts/serve_cors.py`: `GET` / `POST <site>/api/decisions`).
  The previous `decisions.csv` is first copied to `decisions_backup/`.
  **Download** gives one zip with `decisions.csv` and `filter/*.json` (`GET <site>/api/decisions.zip`, or built in the page if saving failed).

## 3. Annotations (later)

One file per dataset (e.g. `annotations.json` next to the samplesheet), loaded automatically with the dataset.
It holds only notes and tags; the verdict and decision part is replaced by `decisions.csv` (section 2).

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

- **Saving:** as for `decisions.csv`, with older versions kept as backups.
  Export / import works with any data source.

## 4. Access

| Layer | For | Status |
|---|---|---|
| URL | sharing a view: the view state in the link | done |
| JS API in the page: `window.qcViewer` | browser automation, and the base for everything below | done |
| Local helper with a CLI (`scripts/lightbox_bridge.py`), connected to the open page | any agent with a shell | done |
| MCP server on the same helper (`lightbox_bridge.py mcp`) | agents without a shell, tool discovery | done |
| Headless CLI over the precomputed data | questions about the data without a browser (pipelines, overnight agents) | later |

- The page is the single source of truth for the view; the helper only passes messages, so it works for every data source.
- The API returns summaries, never per-cell data.
  Sections by ID, metrics by name, thresholds as real values.

### JS API (`window.qcViewer`)

| Call | Returns / does |
|---|---|
| `ready()` | a promise, resolved once every section is loaded |
| `getState({computed = true})` | the view state (section 1) with its `computed` part |
| `setState(patch)` | sets the given parts (each replaces the current one; e.g. `rules` is the full list of rules); async (loads what it needs); returns the new state. Errors name the valid choices |
| `options()` | what can be set: metric names, category / colour / group columns, sort and score keys, chart keys |
| `sections()`, `section(id)`, `histogram(metric, {bins, sections})` | summaries (per section; one section with all its segmentations; binned counts of all and kept cells with quantiles) |
| `screenshot({maxWidth})` | the grid as a JPEG (base64) |
| `decide({sections, action, segmentation})` | decisions (section 2): `apply_rule`, `discard`, `resegment`, `reset`; asks the user before replacing a non-empty decision. `sections: ["flagged"]` = the flagged tiles (on the bad side of an Overview threshold; only shown tiles) |
| `getDecisions()` | the rows of `decisions.csv`, the CSV text and the saving status |
| `getAnnotations()`, `setAnnotation(section, patch)` | annotations (section 3) come later: an empty document / "not available yet" |

### Agent access (helper, CLI and MCP)

`scripts/lightbox_bridge.py` (Python 3.9+, standard library only; with a samplesheet it runs `lightbox launch`, which needs spatialdata only to precompute missing sections) offers the same tools as an MCP server (stdio) and as a CLI.
It works in Chrome, Safari and Firefox without extensions or browser settings.
With the package installed it is `lightbox bridge`; `lightbox install claude-code` registers `lightbox bridge mcp` (with the absolute path of the `lightbox` executable) in Claude Code, after showing the change and asking.

- **The page connects out** to the helper over a WebSocket (`ws://127.0.0.1:<port>/page`); the helper never reaches into the browser.
  Every tool call is answered by the page through `window.qcViewer`.
- **Opening:** `open_lightbox` with a samplesheet of local paths runs `scripts/launch.py` (as `lightbox launch`) on a free `127.0.0.1` port: the site is built in the precompute folder next to the samplesheet and served by `serve_cors.py`, which also saves the decisions.
  Sections that aren't precomputed yet are precomputed in the background and appear in the page when ready; the result lists them under `pending`.
  With the URL of a running Lightbox (e.g. the cluster server through an SSH tunnel; for a server that needs the token, its link with `#lb-token=`) it opens that URL.
  It adds `#lb-bridge=<port>.<token>.<tab>` (after `&` if the URL has a `#` part already); the page reads it, removes it from the address bar at once and keeps it in sessionStorage (a reload reconnects).
  `open_lightbox` takes an optional **initial view** (`view`: the same JSON as `set_state`, e.g. rules, plots, sort, tiles per row), applied as soon as the page connects, before the user starts; it is the agent's first undo step.
- **Staying connected:** the helper listens on a fixed port, **47823** (`LIGHTBOX_BRIDGE_PORT`; another free port only if that one is busy).
  Its tokens are kept in `bridge.json`, so a helper that restarts (crash, logout, a second start) accepts the open tabs again; only `stop` forgets them.
  Heartbeat: the helper sends a message and a WebSocket ping to every page every 15 s and drops a page that sent nothing (not even a pong) for 75 s; the page sends one every 15 s and replaces a connection that received nothing for 50 s.
  The page reconnects on its own (1 s .. 10 s backoff, for as long as the tab has the token, at once when the tab becomes visible again or the network comes back).
  A helper that has just started waits up to 15 s for tabs to reconnect before a call fails with "no tab".
  `status` shows the connected tabs and the recent connection events.
- **Off by default:** the page connects only when it was opened with these parameters, or when the user connects it (next point).
- **Connecting a tab the agent didn't open:** the plug icon is always in the top bar (grey = not connected).
  Its **Connect agent** shows a one-time code, `lightbox:XXX-XXX` (e.g. `lightbox:K7F-3QX`, 6 characters after the prefix; Copy copies it).
  The prefix lets a fresh agent session with only the MCP installed see at once what it is (the MCP server's `instructions` and `connect_tab`'s description name the format).
  The user pastes it into the agent chat; the agent calls `connect_tab <code>` and the tab is connected without a reload (Read + View; the token then goes to sessionStorage as above).
  Mechanism: the page makes the code itself and offers it to the helper on its fixed port (`{type: 'pair', code}`), retrying every 2 s for 10 minutes, so the helper may start only when the agent uses the code (`connect_tab` waits up to 20 s for the page).
  The helper accepts that connection only when the agent presents the same code; a code works once; 10 wrong codes in 10 minutes block `connect_tab` for a while.
  Any http(s) page may offer a code, but nothing happens unless the user gives that code to the agent; a connected page's origin is remembered (in `bridge.json`) so it can reconnect after a reload.
  If the user pastes a Lightbox **URL** instead, the agent calls `open_lightbox` with it: the same view (sort, group, tiles per row, … from the URL) opens in a new connected tab.
- **Security:** the helper listens on `127.0.0.1` only.
  The page needs the token from the link, and the WebSocket must come from a loopback page or from a URL the helper opened.
  The CLI and the MCP server talk to the helper through a control port with a second token, kept in `~/.lightbox/bridge.json` (mode 0600; port, pid, both tokens, the origins of connected non-local pages, the browser the user last connected from: `open_lightbox` opens new tabs there unless `browser` is given).
  Several tabs are told apart by their tab id.
  `lightbox_bridge.py stop` stops the helper and the servers it started; `status` shows it.
- **Access levels, enforced in the page:** shown once when the page connects (the plug icon in the top bar).
  The user can change the level, undo the agent's last action or disconnect there at any time.

  | Level | Tools |
  |---|---|
  | Read | `get_state`, `list_sections`, `get_section`, `get_histogram`, `screenshot` |
  | View (default, with Read) | `set_threshold`, `remove_rule`, `sort_by`, `select_section`, `group_by`, `set_layer`, `add_plot`, `set_tiles_per_row`, `set_best` (best segmentation only, segmentation score), `set_state`, `undo` |
  | Annotate (only if the user picks it) | `set_decision` (`apply_rule`, `discard`, `resegment`, `reset`), with the usual confirmation before a non-empty decision is replaced |

  The helper's own tools: `open_lightbox`, `connect_tab`, `list_tabs`.
  Every agent change is live and is one undo step (the view as it was, or the decision rows as they were, saved again with a backup).
- **Where the helper runs:** on the computer with the browser.
  An agent on a cluster node can use it through a reverse tunnel to the laptop's helper port (e.g. `ssh -R 8765:127.0.0.1:<helper port> <node>`), with the control token from `bridge.json`; not built in yet.
- **https pages:** a page served over https (e.g. a future public site) that connects to `ws://127.0.0.1` works in Chrome (after its local-network-access prompt) and in Firefox, but Safari blocks it as mixed content.
  So for a public site, the package's helper serves the page itself on `http://127.0.0.1` (as `open_lightbox` does for a samplesheet).

CLI examples (`lightbox_bridge.py tools` lists every tool with its parameters):

```
python3 scripts/lightbox_bridge.py open samplesheet.csv              # or a Lightbox URL; --browser Safari / none
python3 scripts/lightbox_bridge.py threshold spoqc_hqcr_mean --min 0.5
python3 scripts/lightbox_bridge.py sections                          # summaries in display order
python3 scripts/lightbox_bridge.py sort score --dir desc
python3 scripts/lightbox_bridge.py open samplesheet.csv --view '{"rules": [{"metric": "spoqc_hqcr_mean", "keep": [0.5, null]}], "view": {"tiles_per_row": 3}}'
python3 scripts/lightbox_bridge.py connect lightbox:K7F-3QX                  # the code from "Connect agent" in a Lightbox tab
python3 scripts/lightbox_bridge.py status                            # tabs and recent connection events
python3 scripts/lightbox_bridge.py stop
```
