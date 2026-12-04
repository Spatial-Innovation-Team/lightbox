"""Install the WebGL viewer (app/) next to the sections of a samplesheet, with a sections.json generated from it.

usage: build_app.py <out_dir> <samplesheet.csv>

The samplesheet is a CSV with two required columns:
  id    unique name of the section; used everywhere (tiles, view state, annotations) and as the link name
  path  the section's SpatialData folder (absolute, or relative to the samplesheet's folder)
Any other columns are optional metadata of the section, kept as they are (strings) and shown in the app.

Each section must have the viewer data of scripts/precompute_viewer.py (uns/qc_viewer); sections without it are left
out with a message. <out_dir>/sdata/<id> links to each section's folder, the app's files are copied into <out_dir>,
and <out_dir>/sections.json = {samplesheet, columns, ids, sections: [{id, name, path, meta: {column: value}}]}.

Several segmentations per object: a SpatialData precomputed with --tables (tables other than "table", e.g.
cell_table, nucleus_table) gives one entry per (object, table), with id "<id>:<table>", sdata = <id> (the link),
table, object = <id>, segmentation = <table>, and the row's metadata. The app then shows one tile per segmentation.
Serve <out_dir> (scripts/serve_cors.py) and open index.html. Read-only on the SpatialData.
"""
import csv, json, os, re, shutil, sys
from pathlib import Path

REQUIRED = ("id", "path")


def fail(msg):
    sys.exit(f"samplesheet error: {msg}")


def read_samplesheet(sheet: Path):
    if not sheet.is_file():
        fail(f"{sheet} not found")
    with open(sheet, newline="", encoding="utf-8-sig") as f:
        reader = csv.DictReader(f)
        columns = [c.strip() for c in (reader.fieldnames or [])]
        rows = [{(k or "").strip(): (v or "").strip() for k, v in r.items()} for r in reader]
    missing = [c for c in REQUIRED if c not in columns]
    if missing:
        fail(f"{sheet}: missing required column(s) {', '.join(missing)} (found: {', '.join(columns) or 'none'})")
    if len(set(columns)) != len(columns):
        fail(f"{sheet}: duplicate column names {sorted({c for c in columns if columns.count(c) > 1})}")
    errors, seen = [], {}
    for line, r in enumerate(rows, start=2):  # line 1 = header
        sid, path = r["id"], r["path"]
        if not sid:
            errors.append(f"line {line}: empty id")
        elif sid in (".", "..") or re.search(r"[/\\]", sid):
            errors.append(f"line {line}: id {sid!r} can't contain / or \\ (it is also a folder name)")
        elif sid in seen:
            errors.append(f"line {line}: duplicate id {sid!r} (first on line {seen[sid]})")
        else:
            seen[sid] = line
        p = Path(path) if Path(path).is_absolute() else sheet.parent / path
        if not path:
            errors.append(f"line {line}: empty path")
        elif not p.is_dir():
            errors.append(f"line {line}: path of {sid!r} doesn't exist or isn't a folder: {path}")
        r["_dir"] = p
    if not rows:
        errors.append("no sections")
    if errors:
        fail(f"{sheet}:\n  " + "\n  ".join(errors))
    return columns, rows


def main():
    if len(sys.argv) != 3:
        sys.exit(__doc__)
    out, sheet = Path(sys.argv[1]), Path(sys.argv[2]).resolve()
    columns, rows = read_samplesheet(sheet)
    extra = [c for c in columns if c not in REQUIRED]
    app = Path(__file__).resolve().parent.parent / "app"
    (out / "sdata").mkdir(parents=True, exist_ok=True)
    sections, left_out = [], []
    for r in rows:
        sid, p = r["id"], r["_dir"]
        tables = sorted(z.parents[2].name for z in (p / "tables").glob("*/uns/qc_viewer/zarr.json"))
        if not tables:
            left_out.append(sid)
            print(f"left out {sid}: no uns/qc_viewer in {p} (run scripts/precompute_viewer.py)")
            continue
        link = out / "sdata" / sid
        if link.is_symlink() or link.exists():
            if link.resolve() != p.resolve():
                fail(f"{link} already links to {link.resolve()}, not to {p.resolve()}; remove the link or rename the id")
        else:
            os.symlink(p.resolve(), link)
        meta = {c: r.get(c, "") for c in extra}
        if tables == ["table"]:
            sections.append({"id": sid, "name": sid, "path": str(p.resolve()), "meta": meta})
            continue
        for t in tables:  # one entry per segmentation table
            sections.append({"id": f"{sid}:{t}", "name": f"{sid} · {t}", "path": str(p.resolve()), "meta": meta,
                             "sdata": sid, "table": t, "object": sid, "segmentation": t})
    # ids: every samplesheet id in order (also those left out), so decisions.csv can give each one a row
    doc = {"samplesheet": str(sheet), "columns": extra, "ids": [r["id"] for r in rows], "sections": sections}
    (out / "sections.json").write_text(json.dumps(doc, indent=1))
    for f in ("index.html", "main.js", "worker.js", "bridge.js"):
        shutil.copy(app / f, out / f)
    print(f"{len(sections)} tiles ({len(left_out)} sections left out) from {sheet} -> {out}/sections.json; "
          f"metadata columns: {', '.join(extra) or 'none'}; serve {out} and open index.html")


if __name__ == "__main__":
    main()
