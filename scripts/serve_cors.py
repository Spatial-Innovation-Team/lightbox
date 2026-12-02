"""Static file server with CORS + HTTP range support for the viewer and its OME-TIFF tiles.

Usage: python3 scripts/serve_cors.py <dir> [port=8791] [--host 127.0.0.1]

By default only this machine can connect. On a cluster compute node, pass --host 0.0.0.0 so an SSH tunnel
through the login node can reach it (other users on the cluster network can then read the files too).

Decisions endpoint, for a site built by scripts/build_app.py (<site>/sections.json names the samplesheet):
  GET  <site>/api/decisions   decisions.csv next to the samplesheet (204 if there is none yet)
  GET  <site>/api/decisions.zip   one zip with decisions.csv and filter/*.json (the viewer's Download button)
  POST <site>/api/decisions   JSON {"csv": "id,decision,rule_set\n...", "filters": {"filter/<datetime>.json": {...}}}
       writes the rule files (never overwrites one: 409) and then decisions.csv next to the samplesheet; the previous
       decisions.csv is first copied to decisions_backup/decisions_<datetime>.csv. Nothing else is ever written.
With --host 0.0.0.0, anyone who can reach the port can also write decisions.
"""
import argparse, datetime, io, json, os, re, shutil, threading, zipfile
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote, urlsplit

API = "api/decisions"
FILTER_NAME = re.compile(r"^filter/[0-9A-Za-z_.-]+\.json$")
WRITE_LOCK = threading.Lock()
MAX_BODY = 20 << 20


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

    # ---- decisions ----
    def _decisions_dir(self):
        """The folder of the samplesheet named in the site's sections.json (the site = the URL path before api/...)."""
        url = unquote(urlsplit(self.path).path)
        site = Path(self.translate_path(url[: url.rindex("/" + API) + 1]))
        doc = json.loads((site / "sections.json").read_text())
        sheet = doc.get("samplesheet") if isinstance(doc, dict) else None
        if not sheet:
            raise FileNotFoundError("sections.json names no samplesheet (rebuild with scripts/build_app.py)")
        return Path(sheet).parent

    def _reply(self, code, body, ctype="application/json"):
        data = body.encode() if isinstance(body, str) else body
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _is_api(self, suffix=""):
        return unquote(urlsplit(self.path).path).endswith("/" + API + suffix)

    def do_POST(self):
        if not self._is_api():
            return self._reply(404, json.dumps({"error": "not found"}))
        try:
            n = int(self.headers.get("Content-Length", 0))
            if n <= 0 or n > MAX_BODY:
                return self._reply(413, json.dumps({"error": "body missing or too large"}))
            body = json.loads(self.rfile.read(n))
            csv_text, filters = body["csv"], body.get("filters", {})
            if not csv_text.startswith("id,decision,rule_set"):
                return self._reply(400, json.dumps({"error": "csv must start with id,decision,rule_set"}))
            bad = [k for k in filters if not FILTER_NAME.match(k)]
            if bad:
                return self._reply(400, json.dumps({"error": f"bad rule file names {bad}"}))
            d = self._decisions_dir()
            with WRITE_LOCK:
                exists = [k for k in filters if (d / k).exists()]
                if exists:
                    return self._reply(409, json.dumps({"error": f"rule file exists: {exists}"}))
                for k, content in filters.items():
                    (d / "filter").mkdir(exist_ok=True)
                    (d / k).write_text(json.dumps(content, indent=1))
                target, backup = d / "decisions.csv", None
                if target.exists():
                    stamp = datetime.datetime.now().strftime("%Y-%m-%dT%H-%M-%S-%f")
                    (d / "decisions_backup").mkdir(exist_ok=True)
                    backup = d / "decisions_backup" / f"decisions_{stamp}.csv"
                    shutil.copy2(target, backup)
                tmp = d / ".decisions.csv.tmp"
                tmp.write_text(csv_text)
                os.replace(tmp, target)
            self._reply(200, json.dumps({"ok": True, "decisions": str(target), "backup": str(backup) if backup else None,
                                         "filters": sorted(filters)}))
        except (KeyError, ValueError) as err:
            self._reply(400, json.dumps({"error": f"bad request: {err}"}))
        except OSError as err:
            self._reply(500, json.dumps({"error": str(err)}))

    def do_GET(self):  # minimal single-range support (OME-TIFF tiles are fetched by byte range)
        if self._is_api(".zip"):  # one zip: decisions.csv + filter/*.json
            try:
                d = self._decisions_dir()
                buf = io.BytesIO()
                with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
                    if (d / "decisions.csv").exists():
                        z.write(d / "decisions.csv", "decisions.csv")
                    for f in sorted((d / "filter").glob("*.json")) if (d / "filter").exists() else []:
                        z.write(f, f"filter/{f.name}")
                return self._reply(200, buf.getvalue(), "application/zip")
            except (OSError, ValueError) as err:
                return self._reply(500, json.dumps({"error": str(err)}))
        if self._is_api():
            try:
                f = self._decisions_dir() / "decisions.csv"
            except (OSError, ValueError) as err:
                return self._reply(500, json.dumps({"error": str(err)}))
            if not f.exists():  # no decisions yet: 204, so the browser logs no error
                self.send_response(204); self.end_headers(); return
            return self._reply(200, f.read_bytes(), "text/csv")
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
