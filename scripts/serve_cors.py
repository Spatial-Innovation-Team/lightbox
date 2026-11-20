"""Static file server with CORS + HTTP range support for the viewer and its OME-TIFF tiles.

Usage: python3 scripts/serve_cors.py <dir> [port=8791] [--host 127.0.0.1]

By default only this machine can connect. On a cluster compute node, pass --host 0.0.0.0 so an SSH tunnel
through the login node can reach it (other users on the cluster network can then read the files too).
"""
import argparse, os, re
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer


class Handler(SimpleHTTPRequestHandler):
    def end_headers(self):
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", "Range, Content-Type")
        self.send_header("Access-Control-Expose-Headers", "Content-Range, Content-Length, Accept-Ranges")
        self.send_header("Access-Control-Allow-Private-Network", "true")
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Cache-Control", "no-store")  # always serve the latest config/images
        super().end_headers()

    def do_OPTIONS(self):
        self.send_response(204); self.end_headers()

    def do_GET(self):  # minimal single-range support (OME-TIFF tiles are fetched by byte range)
        m = re.match(r"bytes=(\d+)-(\d*)", self.headers.get("Range", ""))
        path = self.translate_path(self.path)
        if not m or not os.path.isfile(path):
            return super().do_GET()
        size = os.path.getsize(path)
        start = int(m.group(1)); end = min(int(m.group(2)) if m.group(2) else size - 1, size - 1)
        if start >= size:
            self.send_response(416); self.send_header("Content-Range", f"bytes */{size}"); self.end_headers(); return
        self.send_response(206)
        self.send_header("Content-Type", self.guess_type(path))
        self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
        self.send_header("Content-Length", str(end - start + 1))
        self.end_headers()
        with open(path, "rb") as f:
            f.seek(start); self.wfile.write(f.read(end - start + 1))

    def log_message(self, *a):
        pass


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("dir")
    ap.add_argument("port", nargs="?", type=int, default=8791)
    ap.add_argument("--host", default="127.0.0.1", help="address to listen on (0.0.0.0 = all interfaces)")
    args = ap.parse_args()
    print(f"Serving {args.dir} on {args.host}:{args.port}", flush=True)
    ThreadingHTTPServer((args.host, args.port), partial(Handler, directory=args.dir)).serve_forever()
