# Development notes

For people working on Lightbox itself.
Setup for users: the [main README](../README.md).

- **Goals:** [SPECS.md](../SPECS.md).
  **Data layout** (what the precompute writes, into the precompute folder or the SpatialData): [DATA_SPECS.md](../DATA_SPECS.md).
  **View state, decisions and the agent bridge:** [API_SPECS.md](../API_SPECS.md).
- **Using the viewer** (toolbar, plots, Best, decisions): [app/README.md](../app/README.md).
- **The earlier Vitessce viewer** (v0.1.0, `viewer/`): [LEGACY_VITESSCE.md](LEGACY_VITESSCE.md).

## Repository layout

```
├── pyproject.toml              the `lightbox` package: lightbox/ + scripts/ (as lightbox.scripts) + app/ (lightbox.app)
├── lightbox/cli.py             the `lightbox` command: precompute, launch, demo, bridge (wraps the scripts)
├── app/                        Lightbox: index.html, main.js, worker.js, bridge.js (no build step)
├── scripts/
│   ├── precompute_viewer.py    computes what the app needs: into the precompute folder (default) or the SpatialData
│   ├── build_app.py            samplesheet -> a site folder (app files, sections.json, the precompute folder laid over the data)
│   ├── serve_cors.py           file server (CORS, byte ranges) + the decisions endpoint
│   ├── lightbox_bridge.py      agent bridge: helper, CLI and MCP server
│   ├── make_dummy_data.py      dummy SpatialData objects (2-3 segmentations each) for tests
│   ├── test_bridge.mjs         end-to-end test of the agent bridge (Playwright)
│   ├── test_alignment.mjs      checks that all layers line up on the 128² grid (Playwright)
│   ├── measure_app.mjs         start-up, threshold and memory timings (Playwright)
│   ├── slurm/                  SLURM jobs: launch.sbatch (lightbox launch), serve.sbatch (any site), legacy viewer
│   └── …                       legacy viewer scripts (export_vitessce.py, build_vitessce.py, …), logo scripts
├── examples/                   samplesheet, MCP / Codex config examples, legacy config
├── viewer/viewer.html          the legacy Vitessce viewer
└── docs/                       screenshots, logo, these notes
```

## Python environment

Install for development (editable: the `lightbox` command runs the scripts in this checkout):

```bash
pip install -e .
```

`precompute_viewer.py` and `make_dummy_data.py` need spatialdata.
Tested with spatialdata 0.9.0 and 0.8.0 (zarr 3.4.2) and 0.7.2 (zarr 3.1.5, anndata 0.12.10; Python 3.12). spatialdata 0.8 and newer name an image's pyramid levels `s0`, `s1`, … instead of `0`, `1`, …; the app and the precompute read the level names from the image's multiscales metadata, so data written by either works.
`build_app.py`, `serve_cors.py` and `lightbox_bridge.py` need only the Python standard library; `lightbox launch` too, unless it has sections to precompute.

## Precompute folder

`lightbox precompute` (`precompute_viewer.py`) writes into `<samplesheet folder>/lightbox/` by default:

```
lightbox/
├── <id>/          only what the precompute adds (viewer_* images, viewer columns, uns/qc_viewer), laid out like the
│                  SpatialData, plus copies of the metadata files it changes; no links, no absolute paths;
│                  viewer_repr.txt = print(sdata) for the (i) panel (Zarr store as its folder name only)
├── <id>.json      state: fingerprint of the inputs, the tables and image used, version
├── stats.json     the metric ranges (bucket edges) of the last run; lightbox launch reuses them for the sections it adds
└── .site/         the site `lightbox launch` builds (rebuilt each launch and when a section is added)
```

- **Up to date** = same fingerprint (a hash of the contents of the inputs: each segmentation table's metadata, obs, obsm/spatial and uns/segmentation, the metadata of its region, image and SpoQC elements), same metric ranges over all sections (the bucket edges are shared, so adding a section with a wider range redoes all), same version.
  File times and paths aren't part of it, so a copied or moved project folder stays up to date.
- `build_app.py` lays `<id>/` over the SpatialData (from the samplesheet path) in `<site>/sdata/<id>`: folders for the groups both have, links to the precompute folder's files where it has them, links into the SpatialData for the rest.
  Without the SpatialData, the tiles still show (only the colour layers of other obs columns and genes need it).
- `lightbox launch` (`scripts/launch.py`) serves the precomputed sections at once and runs `precompute_viewer.py --only <the missing ids> --stats lightbox/stats.json` in the background.
  Each section that is written is added to `.site/sections.json` (`pending` lists those still missing, `precomputing` is true while it runs).
  The page polls `sections.json` while `precomputing` is true; when sections were added it reloads and restores its view state (`getState` / `setState`, kept in sessionStorage) and scroll position, and the agent bridge reconnects.
  It waits with the reload while the user drags, types, has a menu open or an agent call is changing the view.
  Sections that are precomputed but out of date are shown as they are; `lightbox precompute` redoes them.
- An up-to-date entry without `viewer_repr.txt` (precomputed before it existed) gets it on the next `lightbox precompute`, without redoing the rest.
- `--into-sdata --backup-dir DIR` keeps the old behaviour: add-only into the SpatialData, with a backup first; `--undo` takes it out again.
  `build_app.py` uses such data when the precompute folder has no entry for it.
- Overrides: `--tables`, `--metrics`, `--image`, `--precompute-dir`, `--force`, `--only`.

## Tests

The Playwright scripts need `npm i playwright` (and `npx playwright install chromium`).
Run them on test sites only, never on pages people use: some write decisions.

```bash
node scripts/test_bridge.mjs <samplesheet.csv | Lightbox URL> [--metric M] [--min 0.5] [--annotate]
node scripts/test_alignment.mjs <app dir> <tag>
node scripts/measure_app.mjs <url> <tag>
```

`test_bridge.mjs` starts its own helper with a temporary home folder (`~/.lightbox` isn't touched).
`--annotate` also writes decisions.

## Agent bridge: setups and browsers

The short support table is in the README.
Notes on the cases that aren't tested or supported yet:

- **Chrome** asks for local-network permission before an https page may connect to the helper on the laptop.
- **Safari** blocks an https page from connecting to `ws://127.0.0.1` (mixed content).
  For https, the helper has to serve the app locally (samplesheet mode).
- **Agent on the cluster:** it would reach the laptop's helper through a reverse SSH tunnel.
  This is described in API_SPECS.md section 4 but not built.

Tests by an agent run in headless Chromium (Playwright, `scripts/test_bridge.mjs`).
