<p align="center"><img src="docs/logo/lightbox-icon.svg" alt="Lightbox logo" width="80"></p>

<h1 align="center">Lightbox</h1>

Lightbox shows all tissue sections of a spatial omics dataset side by side in one browser tab. You set per-cell QC
thresholds once for all sections, see the excluded cells turn red everywhere, and decide what goes downstream.

![44 sections in Lightbox; cells below a quality threshold are red](docs/lightbox_quickstart.png)

## Quick start

### Look at public data

Demo: **TODO** (link follows, see #37).

### On your laptop, with your own SpatialData

You need [uv](https://docs.astral.sh/uv/) and Python 3. Make a samplesheet (see [below](#samplesheet)), then:

```bash
git clone https://github.com/Spatial-Innovation-Team/lightbox.git
cd lightbox
# the tested spatialdata version (newer ones don't work yet, see docs/DEVELOPMENT.md)
py() { uv run --python 3.12 --exclude-newer 2026-02-20 --with spatialdata==0.7.2 python "$@"; }

py scripts/precompute_viewer.py /path/to/section1.zarr /path/to/section2.zarr --backup-dir backup
python3 scripts/build_app.py site samplesheet.csv
python3 scripts/serve_cors.py site 8765
```

Open <http://localhost:8765/index.html>.

- `precompute_viewer.py` only adds to each SpatialData (and backs up what it changes). Run it once over all sections.
  Several segmentations per section: add `--tables cell_table nucleus_table` (your table names).
- No data at hand? `py scripts/make_dummy_data.py demo --n-objects 3` makes test data and `demo/samplesheet.csv`.
  Precompute it with `--tables cell_table nucleus_table cellpose_table`.

### On a cluster (SLURM)

On the cluster, clone, precompute and build as on the laptop. Then serve the site from a job:

```bash
mkdir -p logs
sbatch -p <partition> --export=ALL,DATA_DIR=$PWD/site,PORT=8765 scripts/slurm/serve.sbatch
cat logs/vitessce_serve_<jobid>.log      # shows the node name and the tunnel command
```

8765 is only an example. If the log says `Address already in use`, someone else uses that port on the node: submit
again with another `PORT` (e.g. between 8700 and 8999) and use it below.

On your laptop, open a tunnel and leave it running:

```bash
ssh -N -L 8765:<node>:8765 <user>@<login node>     # with your PORT, if you changed it
```

Open <http://localhost:8765/index.html> (with your port). The server can be read by others on the cluster network while the job runs.
A link with a token, so that only you can open it, is coming (#34).

### Connect an agent

Lightbox can be driven by an agent (Claude Code, Codex or any MCP client). Add the bridge as an MCP server:

```bash
claude mcp add lightbox -- python3 /path/to/lightbox/scripts/lightbox_bridge.py mcp
```

Then ask: "open Lightbox with samplesheet.csv". For Codex, see [examples/codex_config.toml](examples/codex_config.toml).

Already have Lightbox open? Click the plug icon at the top right, **Connect agent**, and paste the code
(`lightbox:XXX-XXX`) into the agent chat. The plug icon also sets what the agent may do, and disconnects it.

| Setup | Chrome | Safari | Firefox |
|---|---|---|---|
| On your laptop (the bridge serves the samplesheet) | ✅ tested by an agent (automated) | ⚠️ not tested | ⚠️ not tested |
| On a cluster, through an SSH tunnel | ✅ tested by a human<br>✅ tested by an agent (automated) | ✅ tested by a human | pairing code: ✅ tested by a human<br>agent opens the page: ⚠️ not tested |
| Public https website | ⚠️ not tested | ❌ not supported yet | ⚠️ not tested |
| Agent running on the cluster | ❌ not supported yet | ❌ not supported yet | ❌ not supported yet |

## Samplesheet

A CSV with one row per section. Only `id` and `path` are needed; other columns (e.g. tissue, batch) are shown in the
app and can be used to group sections.

```
id,path,tissue
Breast,/path/to/breast.zarr,Breast
Skin_A2,/path/to/skin_a2.zarr,Skin
```

- `id`: a unique name, without `/`.
- `path`: the section's SpatialData folder, absolute or relative to the samplesheet.

Example: [examples/samplesheet.csv](examples/samplesheet.csv).

## More

- Using the viewer: [app/README.md](app/README.md)
- For developers: [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) (layout, tests, versions), [SPECS.md](SPECS.md),
  [DATA_SPECS.md](DATA_SPECS.md), [API_SPECS.md](API_SPECS.md)
- The earlier Vitessce viewer (v0.1.0): [docs/LEGACY_VITESSCE.md](docs/LEGACY_VITESSCE.md)

## Licence

BSD-3-Clause, see [LICENSE](LICENSE). To cite Lightbox, see [CITATION.cff](CITATION.cff).
