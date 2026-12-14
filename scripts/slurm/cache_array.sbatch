#!/bin/bash
# Rechunked image/label copies for the viewer (scripts/cache_spatialdata.py), one section per array task.
# Run from the repository root:
#
#   mkdir -p logs
#   sbatch -a 0-$(( $(tail -n +2 "$SHEET" | wc -l) - 1 )) -p <partition> \
#     --export=ALL,SHEET=/path/samplesheet.csv,CACHE_DIR=/path/data/cache,IMG=/path/spatialdata.img scripts/slurm/cache_array.sbatch
#
# Required environment variables:
#   SHEET      samplesheet with the columns section and path (the SpatialData zarr)
#   CACHE_DIR  output folder (served as <data_dir>/cache); the SpatialData is only read
#   IMG        singularity image with python, zarr >= 3 and numpy (e.g. the SpoQC container)
# Optional:
#   BIND       folder(s) to mount in the container, e.g. where the data lies (default: /path/to/data)
#SBATCH -J vitessce_cache
#SBATCH -c 4
#SBATCH --mem 16G
#SBATCH -t 02:00:00
#SBATCH -o logs/%x_%A_%a.log
set -euo pipefail
: "${SHEET:?set SHEET}" "${CACHE_DIR:?set CACHE_DIR}" "${IMG:?set IMG}"
mkdir -p "$CACHE_DIR"
singularity exec --no-home -B "${BIND:-/path/to/data}" "$IMG" python scripts/cache_spatialdata.py "$SHEET" "$CACHE_DIR" --row "$SLURM_ARRAY_TASK_ID"
