"""Install the WebGL viewer (app/) next to a folder of SpatialData, with a sections.json listing them.

usage: build_app.py <out_dir> <sdata> [<sdata> ...]   (e.g. data/sdata/*/)

Each <sdata> is a SpatialData folder (or a link to one) that has the viewer data of scripts/precompute_viewer.py
(uns/qc_viewer); others are left out with a message. <out_dir>/sdata/<name> links to each of them (existing links
are kept), and the app's files are copied into <out_dir>. Serve <out_dir> (scripts/serve_cors.py) and open index.html.
Read-only on the SpatialData.
"""
import json, os, shutil, sys
from pathlib import Path

out, sdatas = Path(sys.argv[1]), [Path(p) for p in sys.argv[2:]]
app = Path(__file__).resolve().parent.parent / "app"
(out / "sdata").mkdir(parents=True, exist_ok=True)
sections = []
for p in sdatas:
    name = p.name
    if not (p / "tables/table/uns/qc_viewer/zarr.json").exists():
        print(f"left out {name}: no uns/qc_viewer (run precompute_viewer.py)")
        continue
    link = out / "sdata" / name
    if not link.exists():
        os.symlink(p.resolve(), link)
    sections.append({"id": name, "name": name, "path": str(p.resolve())})
(out / "sections.json").write_text(json.dumps(sections, indent=1))
for f in ("index.html", "main.js", "worker.js"):
    shutil.copy(app / f, out / f)
print(f"{len(sections)} sections -> {out}/sections.json; serve {out} and open index.html")
