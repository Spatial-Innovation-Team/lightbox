"""lightbox: precompute the viewer data of a samplesheet's sections, then launch the viewer.

  lightbox precompute SAMPLESHEET   compute what the viewer needs, into <samplesheet folder>/lightbox/ (the cache);
                                    sections that are up to date are skipped. Never writes into the SpatialData
                                    (unless --into-sdata). All options: lightbox precompute --help
  lightbox launch SAMPLESHEET       build the site in the cache folder and serve it on this computer (127.0.0.1),
                                    open the browser. Never computes: sections not precomputed are left out.
  lightbox demo OUT_DIR [--n-objects 3]   make test data with a samplesheet (OUT_DIR/samplesheet.csv)
  lightbox bridge ...               the agent bridge (MCP server / CLI): lightbox bridge --help

The project folder (samplesheet.csv, lightbox/, decisions.csv) can be moved or shared as a whole: lightbox launch
works there without recomputing anything.
"""
import argparse, json, sys, threading, webbrowser
from pathlib import Path

# The scripts: lightbox/scripts in an installed package, <repo>/scripts in a checkout (editable install, python -m).
_here = Path(__file__).resolve().parent
SCRIPTS = _here / "scripts" if (_here / "scripts" / "build_app.py").exists() else _here.parent / "scripts"
sys.path.insert(0, str(SCRIPTS))


def launch(argv):
    ap = argparse.ArgumentParser(prog="lightbox launch", description="Build the site for a samplesheet (in its cache "
                                 "folder) and serve it. Never computes: run lightbox precompute first.")
    ap.add_argument("samplesheet", type=Path)
    ap.add_argument("--port", type=int, default=8765, help="default 8765")
    ap.add_argument("--host", default="127.0.0.1",
                    help="default 127.0.0.1 (only this computer). Any other, e.g. 0.0.0.0 on a cluster node: every "
                         "request needs a token, and the link with it is printed")
    ap.add_argument("--cache-dir", type=Path, help="default: <samplesheet folder>/lightbox")
    ap.add_argument("--no-browser", action="store_true", help="don't open the browser")
    a = ap.parse_args(argv)
    import build_app, serve_cors
    sheet = a.samplesheet.resolve()
    cache = (a.cache_dir or sheet.parent / "lightbox").resolve()
    site = cache / ".site"
    build_app.main([str(site), str(sheet), "--cache-dir", str(cache)])
    n = len(json.loads((site / "sections.json").read_text())["sections"])
    if not n:
        sys.exit(f"nothing to show: no section is precomputed. Run: lightbox precompute {a.samplesheet}")
    local = a.host in serve_cors.LOCAL_HOSTS
    def ready(url):
        if not local:
            return  # the server printed the link with the token; open it through the SSH tunnel
        print(f"Lightbox: {url}  (Ctrl+C stops it)", flush=True)
        if not a.no_browser:
            threading.Timer(0.5, webbrowser.open, (url,)).start()
    serve_cors.main([str(site), str(a.port), "--host", a.host], ready=ready)


def main(argv=None):
    argv = list(sys.argv[1:] if argv is None else argv)
    if not argv or argv[0] in ("-h", "--help", "help"):
        print(__doc__)
        return
    if argv[0] == "--version":
        from lightbox import __version__
        print(__version__)
        return
    cmd, rest = argv[0], argv[1:]
    if cmd == "precompute":
        import precompute_viewer
        sys.argv[0] = "lightbox precompute"
        precompute_viewer.main(rest)
    elif cmd == "launch":
        launch(rest)
    elif cmd == "demo":
        import make_dummy_data
        make_dummy_data.main(rest)
    elif cmd == "bridge":
        import lightbox_bridge
        lightbox_bridge.main(rest)
    else:
        sys.exit(f"unknown command {cmd!r}\n{__doc__}")


if __name__ == "__main__":
    main()
