"""lightbox: precompute the viewer data of a samplesheet's sections, then launch the viewer.

  lightbox precompute SAMPLESHEET   compute what the viewer needs, into <samplesheet folder>/lightbox/ (the precompute folder);
                                    sections that are up to date are skipped. Never writes into the SpatialData
                                    (unless --into-sdata). All options: lightbox precompute --help
  lightbox launch SAMPLESHEET       serve Lightbox on this computer (127.0.0.1) and open the browser: the precomputed
                                    sections at once; the missing ones are precomputed in the background and appear
                                    in the page when ready. All options: lightbox launch --help
  lightbox example [OUT_DIR]        make synthetic example data with a samplesheet (default ./lightbox-example;
                                    OUT_DIR/samplesheet.csv). All options: lightbox example --help
  lightbox install claude-code      connect Claude Code to Lightbox (registers the MCP server; asks first)
  lightbox bridge ...               the agent bridge (MCP server / CLI): lightbox bridge --help

The project folder (samplesheet.csv, lightbox/, decisions.csv) can be moved or shared as a whole: lightbox launch
shows everything there without recomputing.
"""
import sys
from pathlib import Path

# The scripts: lightbox/scripts in an installed package, <repo>/scripts in a checkout (editable install, python -m).
_here = Path(__file__).resolve().parent
SCRIPTS = _here / "scripts" if (_here / "scripts" / "build_app.py").exists() else _here.parent / "scripts"
sys.path.insert(0, str(SCRIPTS))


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
        import launch
        launch.main(rest)
    elif cmd == "example":
        import make_dummy_data
        make_dummy_data.main(rest, example=True)
    elif cmd == "install":
        from lightbox import install
        install.main(rest)
    elif cmd == "bridge":
        import lightbox_bridge
        lightbox_bridge.main(rest)
    else:
        sys.exit(f"unknown command {cmd!r}\n{__doc__}")


if __name__ == "__main__":
    main()
