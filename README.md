<p align="center"><img src="docs/logo/lightbox-icon.svg" alt="Lightbox logo" width="80"></p>

<h1 align="center">Lightbox</h1>

Lightbox shows all tissue sections of a spatial omics dataset side by side in one browser tab.
You set per-cell QC thresholds once for all sections, see the excluded cells turn red everywhere, and decide what goes downstream.

[![The demo in Lightbox: three skin sections, two with three segmentations; cells below a QC threshold are red](docs/lightbox_quickstart.png)](https://spatial-innovation-team.github.io/lightbox/)

<p align="center"><sub>👆 Click the screenshot to <a href="https://spatial-innovation-team.github.io/lightbox/"><b>try the demo</b></a>: Explore three real skin sections in your browser, no install needed.</sub></p>

## Quick start

### With an agent

Needs Python 3.11 or newer and [Claude Code](https://claude.com/claude-code).

```bash
pip install git+https://github.com/Spatial-Innovation-Team/lightbox
lightbox install claude-code
```

`lightbox install claude-code` adds Lightbox to Claude Code as an MCP server.
Then make a samplesheet (see [below](#samplesheet)), start Claude Code and ask, for example:

> Open /path/to/samplesheet.csv in Lightbox

The agent opens Lightbox in your browser.
Then it can read and change the view with you, e.g. "add a histogram with the number of cells with a certain cell area" or "exclude cells with fewer than 20 transcripts".
Sections that aren't precomputed yet are precomputed in the background and appear in the page when ready.

Already have Lightbox open?
Click the plug icon at the top right, **Connect agent**, and paste the code (`lightbox:XXX-XXX`) into the agent chat.
The plug icon also sets what the agent may do, and disconnects it.

### In the terminal

```bash
pip install git+https://github.com/Spatial-Innovation-Team/lightbox
lightbox precompute samplesheet.csv
lightbox launch samplesheet.csv
```

- `precompute` prepares each section once so Lightbox opens fast.
  Your SpatialData stays untouched.
  It takes about 20 seconds for a section of 60,000 cells and 1 minute for 800,000 cells (peak memory 3 GB).
  Running it again only redoes sections that changed.
  Options: `lightbox precompute --help`.
- `launch` opens Lightbox in your browser (<http://localhost:8765/index.html>; `--port` for another port).
  It shows the precomputed sections at once, precomputes the missing ones in the background and adds them to the page when they are ready.
- No data at hand?
  `lightbox example` makes synthetic example data and `lightbox-example/samplesheet.csv`.
  Or try the [online demo](https://spatial-innovation-team.github.io/lightbox/): three public skin sections, two with three segmentations ([data and credits](https://github.com/LuisHeinzlmeier/lightbox-demo)).

To share, share the project folder (`samplesheet.csv`, `lightbox/` and `decisions.csv`).
Your colleague runs `lightbox launch samplesheet.csv` there; nothing is recomputed.
The SpatialData paths in the samplesheet must work on their computer too (relative paths move with the folder).

### On a cluster (SLURM)

Install as above (into a Python environment of yours), then launch Lightbox in a job:

```bash
mkdir -p logs
sbatch -p <partition> --export=ALL,PORT=8765 /path/to/lightbox/scripts/slurm/launch.sbatch samplesheet.csv
cat logs/lightbox_<jobid>.log      # the tunnel command and the link to open
```

The job precomputes the missing sections itself.
For many sections, precompute first in a job of its own: `sbatch -p <partition> -c 4 --mem 8G --wrap "lightbox precompute samplesheet.csv"`.

8765 is only an example.
If the log says the port is taken, someone else uses it on the node: submit again with another `PORT` (e.g. between 8700 and 8999).

On your laptop, open the tunnel from the log and leave it running:

```bash
ssh -N -L 8765:<node>:8765 <user>@<login node>
```

Open the link from the log, `http://localhost:8765/index.html#lb-token=...`.
Every request needs this token, so only people you give the link to can see the data and change the decisions.

### Look at public data

Open the [online demo](https://spatial-innovation-team.github.io/lightbox/): three public skin sections, two with three segmentations ([data and credits](https://github.com/LuisHeinzlmeier/lightbox-demo)).

## Support

| Setup | Chrome | Safari | Firefox |
|---|---|---|---|
| On your laptop (the agent opens Lightbox) | 🤖✅ | ⚠️ | ⚠️ |
| On a cluster, through an SSH tunnel | 👤✅ 🤖✅ | 👤✅ | 👤✅ ⚠️ ¹ |
| Public https website | ⚠️ | ❌ | ⚠️ |
| Agent running on the cluster | ❌ | ❌ | ❌ |

👤✅ tested by a human · 🤖✅ tested by an agent (automated) · ⚠️ not tested · ❌ not supported yet

¹ Connecting with the pairing code is tested by a human; the agent opening the page is not tested.

## Samplesheet

A CSV with one row per section.
Only `id` and `path` are needed; other columns (e.g. tissue, batch) are shown in the app and can be used to group sections.

```
id,path,tissue
Breast,/path/to/breast.zarr,Breast
Skin_A2,/path/to/skin_a2.zarr,Skin
```

- `id`: a unique name, without `/`.
- `path`: the section's SpatialData folder (zarr), absolute or relative to the samplesheet folder.
  It follows the SpatialData specification: the [data model](https://github.com/scverse/spatialdata-spec/blob/data-model/data-model.md) (what a SpatialData object holds) and the [storage format](https://github.com/scverse/spatialdata-spec/blob/storage-format/storage-format.md) (how it is stored).
  Data written by the `spatialdata` Python package follows it.
  Works best with data that follows [RFC 6](https://github.com/LuisHeinzlmeier/spatialdata-spec/blob/main/rfcs/0006-segmentation-qc.md).

Example: [examples/samplesheet.csv](examples/samplesheet.csv).

## More

- Using the viewer: [app/README.md](app/README.md)
- Words Lightbox uses: [GLOSSARY.md](GLOSSARY.md)
- For developers: [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) (layout, tests, versions), [SPECS.md](SPECS.md), [DATA_SPECS.md](DATA_SPECS.md), [API_SPECS.md](API_SPECS.md)

## Licence

BSD-3-Clause, see [LICENSE](LICENSE).
To cite Lightbox, see [CITATION.cff](CITATION.cff).
