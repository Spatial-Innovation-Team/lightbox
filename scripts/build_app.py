"""Install the WebGL viewer (app/) next to the sections of a samplesheet, with a sections.json generated from it.

usage: build_app.py <out_dir> <samplesheet.csv> [--precompute-dir DIR]

The samplesheet is a CSV with two required columns:
  id    unique name of the section; used everywhere (tiles, view state, decisions) and as the link name
  path  the section's SpatialData folder (absolute, or relative to the samplesheet's folder)
Any other columns are optional metadata of the section, kept as they are (strings) and shown in the app.

Each section must have the viewer data of scripts/precompute_viewer.py (uns/qc_viewer): in the precompute folder
(<precompute folder>/<id>, default <samplesheet folder>/lightbox, precompute_viewer.py's default output) or, if not there,
in the SpatialData itself (precompute_viewer.py --into-sdata). Sections without it are left out with a message.
<out_dir>/sdata/<id> links to each section's precompute folder (or SpatialData), the app's files are copied into <out_dir>,
and <out_dir>/sections.json = {samplesheet, columns, ids, sections: [{id, name, path, meta: {column: value}}], pending,
precomputing, stamps} (pending: the ids left out; precomputing: lightbox launch is precomputing them).

Several segmentations per object (tables other than "table", e.g. table_vendor, table_proseg) give one entry per
(object, table), with id "<id>:<table>", sdata = <id> (the link), table, object = <id>, segmentation = <table>,
label (the segmentation's name, segmentation_labels() below) and the row's metadata. The app then shows one tile per
segmentation, named by its label (the table name on hover).
Serve <out_dir> (scripts/serve_cors.py) and open index.html. Read-only on the SpatialData.
"""
import csv, json, os, re, shutil, sys
from pathlib import Path

REQUIRED = ("id", "path")


def segmentation_labels(tables):
    """The names of a section's segmentations, following RFC 6 (spatialdata-spec): table_<method> -> <method> (vendor,
    proseg, cellpose, ...); any other table -> "unknown", then "unknown 2", "unknown 3", ... in the order given.
    Same rule as segmentationLabels() in app/main.js."""
    out = {t: t[len("table_"):] for t in tables if t.startswith("table_") and len(t) > len("table_")}
    used, n = set(out.values()), 0
    for t in tables:
        if t not in out:
            while True:
                n += 1
                label = "unknown" if n == 1 else f"unknown {n}"
                if label not in used:
                    break
            out[t] = label
            used.add(label)
    return {t: out[t] for t in tables}


def fail(msg):
    sys.exit(f"samplesheet error: {msg}")


def read_samplesheet(sheet: Path, cache: Path = None):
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
        elif not p.is_dir() and not (cache and sid and in_cache(cache, sid)):
            errors.append(f"line {line}: path of {sid!r} doesn't exist or isn't a folder: {path}")
        r["_dir"] = p
    if not rows:
        errors.append("no sections")
    if errors:
        fail(f"{sheet}:\n  " + "\n  ".join(errors))
    return columns, rows


def precomputed(p: Path):
    return sorted(z.parents[2].name for z in (p / "tables").glob("*/uns/qc_viewer/zarr.json"))


def in_cache(cache: Path, sid):
    """The segmentation tables of a complete cache entry (<cache>/<sid> and its state file <sid>.json), else []."""
    return precomputed(cache / sid) if (cache / f"{sid}.json").is_file() else []


def overlay(cached: Path, src: Path, dst: Path):
    """dst = the cache entry laid over the SpatialData: a folder per group both have, a symlink to the cache's file or
    folder where the cache has one, else a symlink into the SpatialData."""
    dst.mkdir(parents=True)
    names = {c.name for c in cached.iterdir()} | ({c.name for c in src.iterdir()} if src.is_dir() else set())
    for n in sorted(names):
        c, s = cached / n, src / n
        if c.is_dir() and s.is_dir() and not c.is_symlink():
            overlay(c, s, dst / n)
        elif c.exists():
            os.symlink(c.resolve(), dst / n)
        else:
            os.symlink(s.resolve(), dst / n)


def remove_link(link: Path, out: Path):
    """Removes sdata/<id> of an earlier build: a symlink, or an overlay folder (of folders and symlinks only)."""
    if link.is_symlink():
        link.unlink()
    elif link.is_dir():
        for root, dirs, files in os.walk(link):
            if any(not (Path(root) / f).is_symlink() for f in files):
                fail(f"{link} has files that aren't links; not removed")
        shutil.rmtree(link)


def stamp(cache: Path, sid, src: Path):
    """What a section's link depends on: its state file in the precompute folder and where the entry and the
    SpatialData are now (a moved or copied project folder gets new links), or, precomputed inside the SpatialData,
    its path."""
    f = cache / f"{sid}.json" if cache else None
    if f and f.is_file():
        return f"{f.read_text()}\nat:{(cache / sid).resolve()}\nsdata:{src.resolve()}"
    return f"sdata:{src.resolve()}"


def links_ok(link: Path):
    """True if sdata/<id> exists and every link in it points to something that exists."""
    if link.is_symlink():
        return link.exists()
    if not link.is_dir():
        return False
    for root, dirs, files in os.walk(link):
        for n in dirs + files:
            q = Path(root) / n
            if q.is_symlink() and not q.exists():
                return False
    return True


def build(out: Path, sheet: Path, cache: Path = None, precomputing=False, quiet=False):
    """Writes the site to out (see the module doc); returns (tile entries, ids left out). A rebuild keeps the links of
    sections that haven't changed, so a page that is open keeps working while the site is rebuilt."""
    say = (lambda *a: None) if quiet else print
    sheet = Path(sheet).resolve()
    cache = Path(cache).resolve() if cache else sheet.parent / "lightbox"
    columns, rows = read_samplesheet(sheet, cache)
    extra = [c for c in columns if c not in REQUIRED]
    app = Path(__file__).resolve().parent.parent / "app"
    (out / "sdata").mkdir(parents=True, exist_ok=True)
    try:
        before = json.loads((out / "sections.json").read_text()).get("stamps", {})
    except (OSError, ValueError):
        before = {}
    sections, left_out, stamps = [], [], {}
    for r in rows:
        sid, src = r["id"], r["_dir"]
        cached = in_cache(cache, sid)
        tables = cached or precomputed(src)  # the cache first, else data precomputed inside the SpatialData
        if not tables:
            left_out.append(sid)
            if not precomputing:
                say(f"{sid} not precomputed yet: run lightbox precompute (scripts/precompute_viewer.py)")
            continue
        link = out / "sdata" / sid
        stamps[sid] = stamp(cache if cached else None, sid, src)
        if before.get(sid) != stamps[sid] or not links_ok(link):
            remove_link(link, out)
            if cached:
                if not src.is_dir():
                    say(f"{sid}: SpatialData not found ({src}); only the precomputed views (no obs colours, genes)")
                overlay(cache / sid, src, link)
            else:
                os.symlink(src.resolve(), link)
        meta = {c: r.get(c, "") for c in extra}
        # print(sdata), for the (i) panel: in the cache entry (precompute_viewer.py), loaded only when the panel opens
        rep = {"repr": "viewer_repr.txt"} if cached and (cache / sid / "viewer_repr.txt").is_file() else {}
        if tables == ["table"]:
            sections.append({"id": sid, "name": sid, "path": str(src.resolve()), "meta": meta, **rep})
            continue
        labels = segmentation_labels(tables)
        for t in tables:  # one entry per segmentation table
            sections.append({"id": f"{sid}:{t}", "name": f"{sid} · {labels[t]}", "path": str(src.resolve()),
                             "meta": meta, "sdata": sid, "table": t, "object": sid, "segmentation": t,
                             "label": labels[t], **rep})
    for f in ("index.html", "main.js", "worker.js", "bridge.js"):
        shutil.copy(app / f, out / f)
    # ids: every samplesheet id in order (also those left out), so decisions.csv can give each one a row.
    # pending: the ids not shown yet; precomputing: lightbox launch is precomputing them (the page then adds them).
    doc = {"samplesheet": str(sheet), "columns": extra, "ids": [r["id"] for r in rows], "sections": sections,
           "pending": left_out, "precomputing": bool(precomputing and left_out), "stamps": stamps}
    tmp = out / "sections.json.tmp"
    tmp.write_text(json.dumps(doc, indent=1))
    tmp.replace(out / "sections.json")  # atomic: the page never reads half a file
    say(f"{len(sections)} tiles ({len(left_out)} sections left out) from {sheet} -> {out}/sections.json; "
        f"metadata columns: {', '.join(extra) or 'none'}; serve {out} and open index.html")
    return sections, left_out


def main(argv=None):
    argv = list(sys.argv[1:] if argv is None else argv)
    cache = None
    flag = next((f for f in ("--precompute-dir", "--cache-dir") if f in argv), None)  # --cache-dir: the older name
    if flag:
        i = argv.index(flag)
        if i + 1 >= len(argv):
            sys.exit(__doc__)
        cache = Path(argv[i + 1]).resolve()
        del argv[i:i + 2]
    if len(argv) != 2:
        sys.exit(__doc__)
    build(Path(argv[0]), Path(argv[1]), cache)


if __name__ == "__main__":
    main()
