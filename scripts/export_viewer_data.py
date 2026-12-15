"""Copy only the files Lightbox reads from a precomputed SpatialData, e.g. to host a dataset as static files.

usage: export_viewer_data.py <sdata> [<sdata> ...] <out_dir>

<sdata> is a section folder with the viewer data: a site's sdata/<id> from build_app.py (the cache laid over the
SpatialData; symlinks are followed), or a SpatialData that has the viewer parts itself. <out_dir>/<folder name>/ gets:
  zarr.json                     the root group, with consolidated metadata of the copied nodes only
  images/viewer_*               the 128x128 layers (preview, SpoQC maps and masks)
  tables/<t>/                   every table with uns/qc_viewer, whole (obs, X and var for the gene colour layer, uns)
  viewer_repr.txt               print(sdata) for the (i) panel, if the precompute wrote it
Images, labels, points and shapes are never read by the app and are left out (usually >95 % of the size).
The sources are only read. An existing <out_dir>/<name> is refused.
Serve <out_dir> with CORS (GitHub Pages does) and open the app with ?samplesheet=<URL of a CSV with id,path>.
"""
import json
import shutil
import sys
from pathlib import Path


def nodes(root):
    """All zarr.json files below root (root's own excluded), as {relative group/array path: metadata}."""
    out = {}
    for z in sorted(root.rglob("zarr.json")):
        rel = z.parent.relative_to(root).as_posix()
        if rel != ".":
            out[rel] = json.loads(z.read_text())
    return out


def export(src, dest):
    tables = sorted(z.parents[2].name for z in (src / "tables").glob("*/uns/qc_viewer/zarr.json"))
    if not tables:
        sys.exit(f"{src}: no table with uns/qc_viewer (run scripts/precompute_viewer.py first)")
    if dest.exists():
        sys.exit(f"{dest} exists; not overwritten")
    dest.mkdir(parents=True)
    for group in ("images", "tables"):
        if (src / group / "zarr.json").exists():
            (dest / group).mkdir()
            shutil.copy(src / group / "zarr.json", dest / group / "zarr.json")
    for img in sorted((src / "images").glob("viewer_*")):
        shutil.copytree(img, dest / "images" / img.name)
    for t in tables:
        shutil.copytree(src / "tables" / t, dest / "tables" / t)
    if (src / "viewer_repr.txt").is_file():
        shutil.copy(src / "viewer_repr.txt", dest / "viewer_repr.txt")
    root = json.loads((src / "zarr.json").read_text())
    root["consolidated_metadata"] = {"kind": "inline", "must_understand": False, "metadata": nodes(dest)}
    (dest / "zarr.json").write_text(json.dumps(root, indent=1))
    size = sum(f.stat().st_size for f in dest.rglob("*") if f.is_file())
    n = sum(1 for f in dest.rglob("*") if f.is_file())
    print(f"{src.name}: tables {', '.join(tables)} -> {dest} ({size / 1e6:.1f} MB, {n} files)")


def main():
    if len(sys.argv) < 3:
        sys.exit(__doc__)
    *srcs, out = [Path(a) for a in sys.argv[1:]]
    srcs = [s.absolute() for s in srcs]  # not resolved: sdata/<id> may be a symlink or an overlay of symlinks
    names = [s.name for s in srcs]
    if len(set(names)) != len(names):
        sys.exit("two sections have the same folder name")
    for s in srcs:
        export(s, out / s.name)


if __name__ == "__main__":
    main()
