#!/bin/bash
# Serve a built viewer folder from a cluster compute node. Run from the repository root:
#
#   mkdir -p logs
#   sbatch -p <partition> --export=ALL,DATA_DIR=/path/to/data,PORT=8791 scripts/slurm/serve.sbatch
#
# The log (logs/vitessce_serve_<jobid>.log) prints the node and the SSH tunnel command to run on your own computer.
# Required environment variables:
#   DATA_DIR    site folder written by build_app.py (Lightbox), or by build_vitessce.py (legacy viewer)
#   PORT        port to serve on (legacy viewer: the port from --base-url in build_vitessce.py)
# Optional:
#   LOGIN_HOST  login node address shown in the tunnel command (default: user@<login node>)
#SBATCH -J vitessce_serve
#SBATCH -c 2
#SBATCH --mem 4G
#SBATCH -t 08:00:00
#SBATCH -o logs/%x_%j.log
set -euo pipefail

: "${DATA_DIR:?set DATA_DIR}" "${PORT:?set PORT}"
echo "Serving $DATA_DIR on $(hostname):$PORT"
echo "On your own computer run:"
echo "  ssh -N -L $PORT:$(hostname):$PORT ${LOGIN_HOST:-user@<login node>}"
echo "then open http://localhost:$PORT/index.html (legacy viewer: viewer.html)"
# Listen on all interfaces so the tunnel from the login node can reach this node.
exec python3 scripts/serve_cors.py "$DATA_DIR" "$PORT" --host 0.0.0.0
