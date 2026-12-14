#!/bin/bash
# Serve a Lightbox site (scripts/build_app.py) or a data folder (scripts/build_vitessce.py) from a cluster compute node.
# Run from the repository root:
#
#   mkdir -p logs
#   sbatch -p <partition> --export=ALL,DATA_DIR=/path/to/site,PORT=8791 scripts/slurm/serve.sbatch
#
# The log (logs/vitessce_serve_<jobid>.log, readable only by you) prints the SSH tunnel command to run on your own
# computer and the link to open, with the token: the server listens on all interfaces, so every request needs it.
# Required environment variables:
#   DATA_DIR    folder to serve (a site from build_app.py, or a folder of sites, or a build_vitessce.py data folder)
#   PORT        port to serve on (for build_vitessce.py: the port from --base-url)
# Optional:
#   LOGIN_HOST      login node address shown in the tunnel command (default: user@<login node>)
#   LIGHTBOX_TOKEN  the token (at least 16 characters from A-Z a-z 0-9 _ -); default: a new random one per job
#SBATCH -J vitessce_serve
#SBATCH -c 2
#SBATCH --mem 4G
#SBATCH -t 08:00:00
#SBATCH -o logs/%x_%j.log
set -euo pipefail

: "${DATA_DIR:?set DATA_DIR}" "${PORT:?set PORT}"
# the log holds the token: only you may read it
chmod go-rwx "logs/${SLURM_JOB_NAME:-vitessce_serve}_${SLURM_JOB_ID:-0}.log" 2>/dev/null || true
echo "Serving $DATA_DIR on $(hostname):$PORT"
echo "On your own computer run:"
echo "  ssh -N -L $PORT:$(hostname):$PORT ${LOGIN_HOST:-user@<login node>}"
# Listen on all interfaces so the tunnel from the login node can reach this node; serve_cors.py then requires the
# token for every request and prints the link to open.
exec python3 scripts/serve_cors.py "$DATA_DIR" "$PORT" --host 0.0.0.0
