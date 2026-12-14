<p align="center"><img src="docs/logo/lightbox-icon.svg" alt="Lightbox logo" width="80"></p>

<h1 align="center">Lightbox</h1>

Lightbox shows all tissue sections of a spatial omics dataset side by side in one browser tab. You set per-cell QC
thresholds once for all sections, see the excluded cells turn red everywhere, and decide what goes downstream.

![44 sections in Lightbox; cells below a quality threshold are red](docs/lightbox_quickstart.png)

## Quick start

### Look at public data

Demo: **TODO** (link follows, see #37).

### On your laptop, with your own SpatialData

Needs Python 3.11 or newer. Make a samplesheet (see [below](#samplesheet)), then:

```bash
pip install git+https://github.com/Spatial-Innovation-Team/lightbox
lightbox precompute samplesheet.csv
lightbox launch samplesheet.csv
```

`launch` opens Lightbox in your browser (<http://localhost:8765/index.html>; `--port` for another port).

- `precompute` finds the segmentations (tables of shapes or labels), the QC metrics (numeric columns), the DAPI image
  and SpoQC maps by itself, and writes into a `lightbox/` folder next to the samplesheet, never into your SpatialData.
  It takes about 20 seconds per section of 60,000 cells and 1 minute for 800,000 cells (peak memory 3 GB).
  Running it again only redoes sections that changed. Options: `lightbox precompute --help`.
- `launch` never computes. Sections that aren't precomputed yet are left out, with a message.
- No data at hand? `lightbox demo demo --n-objects 3 --max-cells 50000` makes test data and
  `demo/samplesheet.csv`.

**To share, share the project folder** (`samplesheet.csv`, `lightbox/` and `decisions.csv`). Your colleague runs
`lightbox launch samplesheet.csv` there; nothing is recomputed. The SpatialData paths in the samplesheet must work on
their computer too (relative paths move with the folder).

### On a cluster (SLURM)

Install as on the laptop (into a Python environment of yours), precompute in a job, then launch in a job:

```bash
sbatch -p <partition> -c 4 --mem 8G --wrap "lightbox precompute samplesheet.csv"
mkdir -p logs
sbatch -p <partition> --export=ALL,PORT=8765 /path/to/lightbox/scripts/slurm/launch.sbatch samplesheet.csv
cat logs/lightbox_<jobid>.log      # the tunnel command and the link to open
```

8765 is only an example. If the log says the port is taken, someone else uses it on the node: submit again with
another `PORT` (e.g. between 8700 and 8999).

On your laptop, open the tunnel from the log and leave it running:

```bash
ssh -N -L 8765:<node>:8765 <user>@<login node>
```

Open the link from the log, `http://localhost:8765/index.html#lb-token=...`. Every request needs this token, so only
people you give the link to can see the data and change the decisions.

### Connect an agent

Lightbox can be driven by an agent (Claude Code, Codex or any MCP client). Add the bridge as an MCP server:

```bash
claude mcp add lightbox -- lightbox bridge mcp
```

Then ask: "open Lightbox with samplesheet.csv" (precompute it first). For Codex, see [examples/codex_config.toml](examples/codex_config.toml).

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
- `path`: the section's SpatialData folder (zarr), absolute or relative to the samplesheet folder.

Example: [examples/samplesheet.csv](examples/samplesheet.csv).

## More

- Using the viewer: [app/README.md](app/README.md)
- For developers: [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) (layout, tests, versions), [SPECS.md](SPECS.md),
  [DATA_SPECS.md](DATA_SPECS.md), [API_SPECS.md](API_SPECS.md)
- The earlier Vitessce viewer (v0.1.0): [docs/LEGACY_VITESSCE.md](docs/LEGACY_VITESSCE.md)

## Licence

BSD-3-Clause, see [LICENSE](LICENSE). To cite Lightbox, see [CITATION.cff](CITATION.cff).
