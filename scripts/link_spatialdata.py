"""Link each section's SpatialData zarr into the served data folder, for the viewer's "Filter cells" panel.

Usage: python link_spatialdata.py <samplesheet.csv> <data_dir>

The samplesheet needs the columns `section` (the uid is the section name with every character other than letters,
digits, _ and - replaced by _, as in the export) and `path` (the SpatialData zarr). For every row this creates the
symlink <data_dir>/sdata/<uid> -> <path>. The viewer then reads each section's per-cell table from
sdata/<uid>/tables/table/obs over HTTP. Nothing is copied and nothing is written into the SpatialData.
An existing link is replaced; anything else at that place is left alone.
"""
import csv
import re
import sys
from pathlib import Path

sheet, data_dir = Path(sys.argv[1]), Path(sys.argv[2])
links = data_dir / "sdata"
links.mkdir(parents=True, exist_ok=True)
with open(sheet, newline="") as f:
    rows = [{k.strip(): (v or "").strip() for k, v in row.items()} for row in csv.DictReader(f)]
for row in rows:
    uid = re.sub(r"[^A-Za-z0-9_-]", "_", row["section"])
    target = Path(row["path"])
    link = links / uid
    if not (target / "tables" / "table").is_dir():
        print(f"skip {uid}: no tables/table in {target}")
        continue
    if link.is_symlink():
        link.unlink()
    elif link.exists():
        print(f"skip {uid}: {link} exists and is not a link")
        continue
    link.symlink_to(target.resolve(), target_is_directory=True)
    print(f"{link} -> {target}")
