#!/bin/bash
# Run `lightbox launch` for a samplesheet on a cluster compute node. It shows the precomputed sections at once and
# precomputes the missing ones in this job (they appear in the page when ready; many: precompute first in its own job,
# lightbox precompute). Submit from the folder you want the log in:
#
#   mkdir -p logs
#   sbatch -p <partition> --export=ALL,PORT=8765 /path/to/lightbox/scripts/slurm/launch.sbatch samplesheet.csv
#
# The log (logs/lightbox_<jobid>.log, readable only by you) prints the SSH tunnel command to run on your own computer and
# the link to open, with the token: the server listens on all interfaces, so every request needs it.
# Optional environment variables:
#   PORT            port to serve on (default 8765; if the log says the port is taken, submit again with another)
#   LOGIN_HOST      login node address shown in the tunnel command (default: user@<login node>)
#   LIGHTBOX_TOKEN  the token (at least 16 characters from A-Z a-z 0-9 _ -); default: a new random one per job
#SBATCH -J lightbox
#SBATCH -c 4
#SBATCH --mem 8G
#SBATCH -t 08:00:00
#SBATCH -o logs/%x_%j.log
set -euo pipefail

SHEET="${1:?usage: sbatch launch.sbatch samplesheet.csv}"
PORT="${PORT:-8765}"
# the log holds the token: only you may read it
chmod go-rwx "logs/${SLURM_JOB_NAME:-lightbox}_${SLURM_JOB_ID:-0}.log" 2>/dev/null || true
echo "On your own computer run:"
echo "  ssh -N -L $PORT:$(hostname):$PORT ${LOGIN_HOST:-user@<login node>}"
exec lightbox launch "$SHEET" --host 0.0.0.0 --port "$PORT" --no-browser
