"""Serve Lightbox for a samplesheet (lightbox launch): the precomputed sections at once, the missing ones as they are ready.

usage: launch.py SAMPLESHEET [--port 8765] [--host 127.0.0.1] [--precompute-dir DIR] [--no-browser]

1. Builds the site in <precompute folder>/.site (scripts/build_app.py) with every section that is precomputed (in the precompute folder,
   default <samplesheet folder>/lightbox, or inside the SpatialData) and serves it (scripts/serve_cors.py).
2. Sections that aren't precomputed yet are precomputed in the background (scripts/precompute_viewer.py --only ...,
   with the metric ranges of the precompute folder, <precompute folder>/stats.json, so they fit the sections already shown). Each one that is
   ready is added to sections.json; the open page sees that and adds it (app/main.js).
Sections that are precomputed but out of date (changed SpatialData) are shown as they are: lightbox precompute redoes them.
"""
import argparse, signal, subprocess, sys, threading, webbrowser
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import build_app, serve_cors  # noqa: E402


RUNNING = []  # the precompute subprocesses, stopped with the server (stop())


def stop():
    for proc in RUNNING:
        if proc.poll() is None:
            proc.terminate()


def say(msg):
    print(msg, flush=True)


def precompute_missing(sheet: Path, cache: Path, site: Path, ids, out=say):
    """Precomputes the sections ids (a subprocess), rebuilding the site each time one is written."""
    cmd = [sys.executable, str(HERE / "precompute_viewer.py"), str(sheet), "--cache-dir", str(cache), "--only", *ids]
    if (cache / "stats.json").is_file():
        cmd += ["--stats", str(cache / "stats.json")]
    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, bufsize=1)
    RUNNING.append(proc)
    try:
        for line in proc.stdout:
            out(f"precompute: {line.rstrip()}")
            if ": written to " in line:
                build_app.build(site, sheet, cache, precomputing=True, quiet=True)
        proc.wait()
    finally:
        if proc.poll() is None:
            proc.terminate()
    _, left = build_app.build(site, sheet, cache, precomputing=False, quiet=True)
    out("precompute: all sections are ready" if not left else
        f"precompute: not ready (see the messages above): {', '.join(left)}")
    return proc.returncode


def prepare(sheet: Path, cache: Path = None, out=say):
    """Builds the site; returns (site, a function that starts precomputing the missing sections in a thread, or None).
    Start that once the server listens."""
    sheet = Path(sheet).resolve()
    cache = Path(cache).resolve() if cache else sheet.parent / "lightbox"
    site = cache / ".site"
    _, rows = build_app.read_samplesheet(sheet, cache)
    missing = [r["id"] for r in rows if not build_app.in_cache(cache, r["id"]) and not build_app.precomputed(r["_dir"])]
    sections, _ = build_app.build(site, sheet, cache, precomputing=bool(missing), quiet=True)
    out(f"{len({s.get('object', s['id']) for s in sections})} of {len(rows)} sections precomputed"
        + (f"; precomputing the other {len(missing)} now (they appear in the page when ready)" if missing else ""))
    if not missing:
        return site, None
    def go():
        t = threading.Thread(target=precompute_missing, args=(sheet, cache, site, missing, out), daemon=True)
        t.start()
        return t
    return site, go


def main(argv=None):
    ap = argparse.ArgumentParser(prog="lightbox launch", description="Serve Lightbox for a samplesheet: the precomputed "
                                 "sections at once; the missing ones are precomputed in the background and appear in "
                                 "the page when ready.")
    ap.add_argument("samplesheet", type=Path)
    ap.add_argument("--port", type=int, default=8765, help="default 8765")
    ap.add_argument("--host", default="127.0.0.1",
                    help="default 127.0.0.1 (only this computer). Any other, e.g. 0.0.0.0 on a cluster node: every "
                         "request needs a token, and the link with it is printed")
    ap.add_argument("--precompute-dir", "--cache-dir", dest="cache_dir", type=Path, metavar="DIR", help="default: <samplesheet folder>/lightbox")
    ap.add_argument("--no-browser", action="store_true", help="don't open the browser")
    a = ap.parse_args(argv)
    site, background = prepare(a.samplesheet, a.cache_dir)
    local = a.host in serve_cors.LOCAL_HOSTS

    def ready(url):
        if background:
            background()
        if not local:
            return  # the server printed the link with the token; open it through the SSH tunnel
        print(f"Lightbox: {url}  (Ctrl+C stops it)", flush=True)
        if not a.no_browser:
            threading.Timer(0.5, webbrowser.open, (url,)).start()
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))  # stopped (e.g. by the agent bridge): stop the precompute too
    try:
        serve_cors.main([str(site), str(a.port), "--host", a.host], ready=ready)
    finally:
        stop()


if __name__ == "__main__":
    main()
