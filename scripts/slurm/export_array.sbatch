#!/bin/bash
# Export every section to OME-TIFF as a SLURM array. Run from the repository root:
#
#   mkdir -p logs
#   sbatch -a 0-$(( $(ls -d "$DATA_DIR"/*.zarr | wc -l) - 1 )) -p <partition> scripts/slurm/export_array.sbatch
#
# Required environment variables (exported before calling sbatch):
#   DATA_DIR    folder with one <uid>.zarr SpatialData store per section
#   CELLS_DIR   folder with <uid>/cells.parquet for every section
#   OUT_DIR     output folder for the OME-TIFFs
#   CONDA_ENV   conda environment with spatialdata, tifffile, numpy, pandas
#SBATCH -J vitessce_export
#SBATCH -c 4
#SBATCH --mem 48G
#SBATCH -t 00:30:00
#SBATCH -o logs/%x_%a.log
set -euo pipefail

eval "$(conda shell.bash hook)"
conda activate "$CONDA_ENV"

ZARR=$(ls -d "$DATA_DIR"/*.zarr | sed -n "$((SLURM_ARRAY_TASK_ID + 1))p")
UID_NAME=$(basename "$ZARR" .zarr)
mkdir -p "$OUT_DIR"
python scripts/export_vitessce.py "$ZARR" "$CELLS_DIR/$UID_NAME/cells.parquet" "$OUT_DIR/$UID_NAME"
