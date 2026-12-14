# Development notes

For people working on Lightbox itself. Setup for users: the [main README](../README.md).

- **Goals:** [SPECS.md](../SPECS.md). **Data layout** (what the precompute writes into the SpatialData):
  [DATA_SPECS.md](../DATA_SPECS.md). **View state, decisions and the agent bridge:** [API_SPECS.md](../API_SPECS.md).
- **Using the viewer** (toolbar, plots, Best, decisions): [app/README.md](../app/README.md).
- **The earlier Vitessce viewer** (v0.1.0, `viewer/`): [LEGACY_VITESSCE.md](LEGACY_VITESSCE.md).

## Repository layout

```
├── app/                        Lightbox: index.html, main.js, worker.js, bridge.js (no build step)
├── scripts/
│   ├── precompute_viewer.py    writes what the app needs into each SpatialData (add-only, with backups)
│   ├── build_app.py            samplesheet -> a site folder (app files, sections.json, links to the data)
│   ├── serve_cors.py           file server (CORS, byte ranges) + the decisions endpoint
│   ├── lightbox_bridge.py      agent bridge: helper, CLI and MCP server
│   ├── make_dummy_data.py      dummy SpatialData objects (2-3 segmentations each) for tests
│   ├── test_bridge.mjs         end-to-end test of the agent bridge (Playwright)
│   ├── test_alignment.mjs      checks that all layers line up on the 128² grid (Playwright)
│   ├── measure_app.mjs         start-up, threshold and memory timings (Playwright)
│   ├── slurm/                  SLURM jobs: serve.sbatch (any site), export/cache (legacy viewer)
│   └── …                       legacy viewer scripts (export_vitessce.py, build_vitessce.py, …), logo scripts
├── examples/                   samplesheet, MCP / Codex config examples, legacy config
├── viewer/viewer.html          the legacy Vitessce viewer
└── docs/                       screenshots, logo, these notes
```

## Python environment

The scripts that read or write SpatialData (`precompute_viewer.py`, `make_dummy_data.py`) were tested with
**spatialdata 0.7.2, zarr 3.1.5 and anndata 0.12.10** on Python 3.12. The README uses uv to get exactly that set:

```bash
uv run --python 3.12 --exclude-newer 2026-02-20 --with spatialdata==0.7.2 python scripts/precompute_viewer.py …
```

Newer spatialdata releases (0.8, 0.9) name an image's pyramid levels `s0`, `s1`, …, instead of `0`, `1`, …. The app
reads level `0` of `images/viewer_preview`, so with those versions no tile loads. Until the app reads the level name
from the image's metadata, keep to the versions above. `build_app.py`, `serve_cors.py` and `lightbox_bridge.py` need
only the Python standard library.

## Tests

The Playwright scripts need `npm i playwright` (and `npx playwright install chromium`). Run them on test sites only,
never on pages people use: some write decisions.

```bash
node scripts/test_bridge.mjs <samplesheet.csv | Lightbox URL> [--metric M] [--min 0.5] [--annotate]
node scripts/test_alignment.mjs <app dir> <tag>
node scripts/measure_app.mjs <url> <tag>
```

`test_bridge.mjs` starts its own helper with a temporary home folder (`~/.lightbox` isn't touched). `--annotate`
also writes decisions.

## Agent bridge: setups and browsers

The short support table is in the README. Notes on the cases that aren't tested or supported yet:

- **Chrome** asks for local-network permission before an https page may connect to the helper on the laptop.
- **Safari** blocks an https page from connecting to `ws://127.0.0.1` (mixed content). For https, the helper has to
  serve the app locally (samplesheet mode).
- **Agent on the cluster:** it would reach the laptop's helper through a reverse SSH tunnel. This is described in
  API_SPECS.md section 4 but not built.

Tests by an agent run in headless Chromium (Playwright, `scripts/test_bridge.mjs`).
