"""Test of the token in scripts/serve_cors.py, on a temporary site only (standard library; no browser).

    python3 scripts/test_serve_token.py

Starts the server twice on free ports: on 127.0.0.1 (no token, as before) and on 0.0.0.0 (token for every request:
data files, sections.json, GET / POST api/decisions, api/decisions.zip, no directory listings). The decisions are
written into the temporary folder only.
"""
import json, os, socket, subprocess, sys, tempfile, time, urllib.error, urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
TOKEN = "test-token-0123456789abcdef"
failures = []


def check(name, ok, detail=""):
    print(("ok   " if ok else "FAIL ") + name + (f"  ({detail})" if detail and not ok else ""))
    if not ok:
        failures.append(name)


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def req(port, path, data=None, headers=None, method=None):
    r = urllib.request.Request(f"http://127.0.0.1:{port}{path}", data=data, headers=headers or {}, method=method)
    try:
        with urllib.request.urlopen(r, timeout=5) as resp:
            return resp.status, resp.read(), dict(resp.headers)
    except urllib.error.HTTPError as err:
        return err.code, err.read(), dict(err.headers)


def start(site, port, *extra, env=None):
    proc = subprocess.Popen([sys.executable, str(HERE / "serve_cors.py"), str(site), str(port), *extra],
                            stdout=subprocess.PIPE, text=True, env={**os.environ, **(env or {})})
    for _ in range(100):
        try:
            socket.create_connection(("127.0.0.1", port), timeout=0.2).close()
            break
        except OSError:
            time.sleep(0.05)
    time.sleep(0.2)
    return proc


def output(proc):
    proc.terminate()
    out, _ = proc.communicate(timeout=5)
    return out


with tempfile.TemporaryDirectory() as tmp:
    tmp = Path(tmp)
    sheet = tmp / "sheet" / "samplesheet.csv"
    sheet.parent.mkdir()
    sheet.write_text("id,path\na,/nowhere\n")
    root = tmp / "site"
    site = root / "test-site"
    (site / "sdata" / "a").mkdir(parents=True)
    (site / "index.html").write_text("<!DOCTYPE html><title>Lightbox</title>")
    (site / "sections.json").write_text(json.dumps({"samplesheet": str(sheet), "sections": []}))
    (site / "sdata" / "a" / "zarr.json").write_text("{}")
    (site / "sdata" / "a" / "chunk").write_bytes(bytes(range(256)))
    body = json.dumps({"csv": "id,decision,rule_set\na,keep,\n", "filters": {}}).encode()
    jtype = {"Content-Type": "application/json"}

    # --- 127.0.0.1: as before, no token ---
    port = free_port()
    proc = start(root, port)
    check("local: index.html", req(port, "/test-site/index.html")[0] == 200)
    check("local: directory listing", req(port, "/")[0] == 200)
    check("local: zarr chunk by range", req(port, "/test-site/sdata/a/chunk", headers={"Range": "bytes=0-9"})[:2]
          == (206, bytes(range(10))))
    check("local: GET decisions (none yet)", req(port, "/test-site/api/decisions")[0] == 204)
    check("local: POST decisions", req(port, "/test-site/api/decisions", body, jtype)[0] == 200)
    check("local: GET decisions", req(port, "/test-site/api/decisions")[1].startswith(b"id,decision,rule_set"))
    out = output(proc)
    check("local: prints no token", "lb-token" not in out, out)

    # --- 0.0.0.0: every request needs the token ---
    port = free_port()
    proc = start(root, port, "--host", "0.0.0.0", env={"LIGHTBOX_TOKEN": TOKEN})
    paths = ["/test-site/index.html", "/test-site/", "/test-site/sections.json", "/test-site/sdata/a/zarr.json",
             "/test-site/sdata/a/chunk", "/test-site/api/decisions", "/test-site/api/decisions.zip", "/", "/test-site/sdata/"]
    for p in paths:
        code, data, _ = req(port, p)
        check(f"token: GET {p} without token is 401, no data", code == 401 and b"Lightbox" in data and bytes(range(256)) not in data
              and b"id,decision" not in data and b"samplesheet" not in data, f"{code}")
        code, _, _ = req(port, p, headers={"Cookie": "lb_token_1=wrong-token-0123456789"})
        check(f"token: GET {p} with a wrong token is 401", code == 401, f"{code}")
    check("token: HEAD without token is 401", req(port, "/test-site/sections.json", method="HEAD")[0] == 401)
    check("token: POST decisions without token is 401", req(port, "/test-site/api/decisions", body, jtype)[0] == 401)
    check("token: POST with a wrong token is 401",
          req(port, "/test-site/api/decisions", body, {**jtype, "X-Lightbox-Token": "x" * 24})[0] == 401)
    good = {"Cookie": f"other=1; lb_token_{port}={TOKEN}"}
    check("token: index.html with the cookie", req(port, "/test-site/index.html", headers=good)[0] == 200)
    check("token: sections.json with the cookie", json.loads(req(port, "/test-site/sections.json", headers=good)[1])
          ["samplesheet"] == str(sheet))
    check("token: zarr chunk by range with the cookie",
          req(port, "/test-site/sdata/a/chunk", headers={**good, "Range": "bytes=10-19"})[:2] == (206, bytes(range(10, 20))))
    check("token: GET decisions with the cookie", req(port, "/test-site/api/decisions", headers=good)[1]
          .startswith(b"id,decision,rule_set\na,keep"))
    check("token: decisions.zip with the cookie", req(port, "/test-site/api/decisions.zip", headers=good)[1][:2] == b"PK")
    check("token: POST decisions with the header",
          req(port, "/test-site/api/decisions", body, {**jtype, "X-Lightbox-Token": TOKEN})[0] == 200)
    check("token: POST with the cookie but text/plain is refused (no preflight-free cross-site write)",
          req(port, "/test-site/api/decisions", body, {**good, "Content-Type": "text/plain"})[0] == 415)
    check("token: no directory listing", req(port, "/test-site/sdata/", headers=good)[0] == 404)
    check("token: no root listing", req(port, "/", headers=good)[0] == 404)
    check("token: Referrer-Policy no-referrer",
          req(port, "/test-site/index.html", headers=good)[2].get("Referrer-Policy") == "no-referrer")
    out = output(proc)
    check("token: prints the link with the token", f"http://localhost:{port}/test-site/index.html#lb-token={TOKEN}" in out, out)
    check("token: backup of the previous decisions.csv", len(list((sheet.parent / "decisions_backup").glob("*.csv"))) == 1)

    # --- a random token when none is given; a too short one is refused ---
    port = free_port()
    proc = start(site, port, "--host", "0.0.0.0", env={"LIGHTBOX_TOKEN": ""})
    out = output(proc)
    check("token: random token, link to the site's index.html", f"http://localhost:{port}/index.html#lb-token=" in out, out)
    bad = subprocess.run([sys.executable, str(HERE / "serve_cors.py"), str(site), str(free_port()), "--host", "0.0.0.0",
                          "--token", "short"], capture_output=True, text=True, timeout=10)
    check("token: a short token is refused", bad.returncode != 0)

print(f"\n{'all passed' if not failures else f'{len(failures)} FAILED'}")
sys.exit(1 if failures else 0)
