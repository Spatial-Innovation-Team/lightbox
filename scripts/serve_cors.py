"""Static file server with CORS + HTTP range support for the viewer and its OME-TIFF tiles.

Usage: python3 scripts/serve_cors.py <dir> [port=8791] [--host 127.0.0.1] [--token T]

By default only this machine can connect (127.0.0.1), and no token is needed. With any other --host (e.g. 0.0.0.0 on a
cluster compute node, so an SSH tunnel through the login node can reach it), every request needs the token: data
files and the decisions API alike; without it the answer is 401 and nothing is served, and there are no directory
listings. The token is --token, else $LIGHTBOX_TOKEN, else a new random one; the server prints the link to open,
http://localhost:<port>/<page>#lb-token=<token>. The part after '#' never reaches a server (nor its logs, nor a
Referer header): on the first visit a small page stores it in a cookie for this host and port (lb_token_<port>,
SameSite=Strict) and reloads, so the browser sends it with every request, including zarr chunks and reloads.
Scripts can send the header X-Lightbox-Token instead.

Decisions endpoint, for a site built by scripts/build_app.py (<site>/sections.json names the samplesheet):
  GET  <site>/api/decisions   decisions.csv next to the samplesheet (204 if there is none yet)
  GET  <site>/api/decisions.zip   one zip with decisions.csv and filter/*.json (the viewer's Download button)
  POST <site>/api/decisions   JSON {"csv": "id,decision,rule_set\n...", "filters": {"filter/<datetime>.json": {...}}}
       writes the rule files (never overwrites one: 409) and then decisions.csv next to the samplesheet; the previous
       decisions.csv is first copied to decisions_backup/decisions_<datetime>.csv. Nothing else is ever written.
In token mode a POST must be Content-Type: application/json (so another site can't send one without a CORS preflight).
"""
import argparse, datetime, hmac, io, json, os, re, secrets, shutil, threading, zipfile
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote, urlsplit

API = "api/decisions"
FILTER_NAME = re.compile(r"^filter/[0-9A-Za-z_.-]+\.json$")
WRITE_LOCK = threading.Lock()
MAX_BODY = 20 << 20
LOCAL_HOSTS = {"127.0.0.1", "localhost", "::1"}
TOKEN_RE = re.compile(r"^[A-Za-z0-9_-]{16,}$")
# the answer to a request without the token: no data, only a script that moves #lb-token=... into a cookie and reloads
# (once per token, so a wrong token doesn't loop)
LOCKED = b"""<!DOCTYPE html><meta charset="utf-8"><meta name="referrer" content="no-referrer"><title>Lightbox</title>
<p id="m" style="font:14px system-ui;margin:2em">Open the link with the token that the server printed.</p>
<script>
const m = location.hash.match(/(?:^#|&)lb-token=([A-Za-z0-9_-]+)/);
if (m && sessionStorage.getItem('lb-token-tried') !== m[1]) {
  sessionStorage.setItem('lb-token-tried', m[1]);
  document.cookie = `lb_token_${location.port || 80}=${m[1]}; path=/; max-age=2592000; samesite=strict`;
  location.reload();
}
</script>
"""


class Handler(SimpleHTTPRequestHandler):
    token = None  # set when the server is open to other machines: every request must carry it

    def _authorized(self):
        if not self.token:
            return True
        given = [self.headers.get("X-Lightbox-Token", "")]
        for part in self.headers.get("Cookie", "").split(";"):
            k, _, v = part.strip().partition("=")
            if k.startswith("lb_token"):
                given.append(v)
        return any(v and hmac.compare_digest(v.encode(), self.token.encode()) for v in given)

    def _locked(self, head=False):
        self.send_response(401)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(LOCKED)))
        self.end_headers()
        if not head:
            self.wfile.write(LOCKED)

    def list_directory(self, path):  # no listings when others can reach the server
        if self.token:
            self.send_error(404)
            return None
        return super().list_directory(path)

    def end_headers(self):
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", "Range, Content-Type")
        self.send_header("Access-Control-Expose-Headers", "Content-Range, Content-Length, Accept-Ranges")
        self.send_header("Access-Control-Allow-Private-Network", "true")
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Cache-Control", "no-store")  # always serve the latest config/images
        if self.token:
            self.send_header("Referrer-Policy", "no-referrer")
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

    def do_HEAD(self):
        if not self._authorized():
            return self._locked(head=True)
        return super().do_HEAD()

    def do_POST(self):
        if not self._authorized():
            return self._reply(401, json.dumps({"error": "token missing or wrong"}))
        if self.token and self.headers.get("Content-Type", "").split(";")[0].strip() != "application/json":
            return self._reply(415, json.dumps({"error": "Content-Type must be application/json"}))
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
        if not self._authorized():
            return self._locked()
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


def main(argv=None, ready=None):
    """ready(url): called once the server listens (lightbox launch opens the browser there)."""
    ap = argparse.ArgumentParser()
    ap.add_argument("dir")
    ap.add_argument("port", nargs="?", type=int, default=8791)
    ap.add_argument("--host", default="127.0.0.1",
                    help="address to listen on (0.0.0.0 = all interfaces; any address but 127.0.0.1/localhost needs the token)")
    ap.add_argument("--token", help="the token for --host other than 127.0.0.1 (default: $LIGHTBOX_TOKEN, else a random one); "
                    "on a shared machine prefer LIGHTBOX_TOKEN: other users can see a process's arguments")
    args = ap.parse_args(argv)
    if args.host not in LOCAL_HOSTS:
        Handler.token = args.token or os.environ.get("LIGHTBOX_TOKEN") or secrets.token_urlsafe(24)
        if not TOKEN_RE.match(Handler.token):
            raise SystemExit("the token must be at least 16 characters from A-Z a-z 0-9 _ -")
    try:
        server = ThreadingHTTPServer((args.host, args.port), partial(Handler, directory=args.dir))
    except OSError as err:
        raise SystemExit(f"can't listen on {args.host}:{args.port} ({err.strerror}); pick another port (--port)")
    print(f"Serving {args.dir} on {args.host}:{args.port}", flush=True)
    if Handler.token:
        root, names = Path(args.dir), ("index.html", "viewer.html")
        pages = [p for p in names if (root / p).is_file()][:1] or sorted(   # the page here, else each site one level down
            f"{d.name}/{p}" for d in root.iterdir() if d.is_dir() for p in names[:1] if (d / p).is_file())[:20] or [""]
        print("Every request needs the token. Open (through the SSH tunnel; with another local port, change it):", flush=True)
        for page in pages:
            print(f"  http://localhost:{args.port}/{page}#lb-token={Handler.token}", flush=True)
    if ready:
        ready(f"http://localhost:{args.port}/index.html")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("stopped", flush=True)


if __name__ == "__main__":
    main()
