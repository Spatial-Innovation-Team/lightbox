#!/usr/bin/env python3
"""Lightbox agent bridge: lets an agent open Lightbox in the user's browser and read / change the live viewer.

One small program (Python 3.9+, standard library only) with the SAME tools twice: as an MCP server (stdio) and as a CLI.

    lightbox_bridge.py open <samplesheet.csv | http://...lightbox url>   open Lightbox in the default browser
    lightbox_bridge.py connect K7F-3QX       connect a tab the user has open (the code from "Connect agent" in its plug menu)
    lightbox_bridge.py state | sections | section <id> | histogram <metric> | screenshot --out x.jpg
    lightbox_bridge.py threshold <metric> --min 0.5 | sort score --dir desc | select <id> | group decision | ...
    lightbox_bridge.py tools                 every tool with its parameters (the same list the MCP offers)
    lightbox_bridge.py mcp                   run as an MCP server on stdin/stdout (for Claude Code, Codex, ...)
    lightbox_bridge.py status | stop         the background helper: is it running / stop it (and the servers it started)

How it works (API_SPECS.md, "Agent access"):
  - A background helper (started on the first call, `serve` runs it in the foreground with a log) listens on
    127.0.0.1 only. The Lightbox PAGE connects out to it over a WebSocket; the helper never reaches into the browser.
    The CLI and the MCP server are thin clients of the helper (a control port with a token).
  - `open` adds #lb-bridge=<port>.<token>.<tab> to the Lightbox URL; the page reads it, removes it from the address bar
    and keeps it in sessionStorage. Several tabs are told apart by their tab id.
  - The page enforces the access levels (Read / Read + View / Read + View + Annotate; Read + View by default); the user
    changes the level, undoes the agent's last action or disconnects with the plug icon in the top bar.
  - With a samplesheet of local paths, `open` runs scripts/launch.py (as lightbox launch) on a free 127.0.0.1 port: the
    precomputed sections at once, the missing ones precomputed in the background and added to the page when ready
    (site and precompute in the cache folder next to the samplesheet; decisions.csv next to the samplesheet, as always).
  - State: ~/.lightbox/bridge.json (port, pid, control and page tokens; mode 0600), and the launch logs in the temporary
    folder (lightbox-launch-*.log). LIGHTBOX_HOME=<dir> moves the state file (tests).
  - Staying connected: fixed port 47823 (LIGHTBOX_BRIDGE_PORT), tokens kept across helper restarts (only `stop` forgets
    them), heartbeats both ways, and the page reconnects on its own.
"""
import argparse, base64, collections, hashlib, json, os, secrets, signal, socket, struct, subprocess, sys, tempfile, threading, time
import urllib.error, urllib.parse, urllib.request, webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

VERSION = "0.1.0"
HOME = Path(os.environ.get("LIGHTBOX_HOME") or Path.home() / ".lightbox")
STATE = HOME / "bridge.json"
SCRIPTS = Path(__file__).resolve().parent
LOOPBACK = {"127.0.0.1", "localhost", "[::1]", "::1"}
DEFAULT_PORT = int(os.environ.get("LIGHTBOX_BRIDGE_PORT") or 47823)  # fixed, so pages find a restarted helper again
HEARTBEAT = float(os.environ.get("LIGHTBOX_BRIDGE_HEARTBEAT") or 15)  # s between heartbeats to each page (message + WebSocket ping)
SILENT_DROP = 5 * HEARTBEAT   # a page that sent nothing (not even a pong) for this long is dropped

# ---- the tools (one list for the MCP and the CLI) ---------------------------------------------------------------------
# level: what the page requires ("bridge" = handled by the helper itself). cli: the CLI name; pos: positional parameter.
S, N, I, B = {"type": "string"}, {"type": "number"}, {"type": "integer"}, {"type": "boolean"}
ARR = {"type": "array", "items": {"type": "string"}}
TAB = {"tab": dict(S, description="tab id from list_tabs; default: the most recently connected tab")}
TOOLS = [
    dict(name="open_lightbox", cli="open", level="bridge", pos="target",
         description="Open Lightbox in the user's browser and connect to it. target = a samplesheet CSV (local paths; the "
                     "site is served on localhost: the precomputed sections at once, the missing ones are precomputed in "
                     "the background and appear in the page when ready, see 'pending' in the result) or the URL of a running Lightbox (e.g. a cluster server through "
                     "an SSH tunnel; a URL the user pasted opens that view, with its sort / group / tiles per row, in a new "
                     "tab). Waits until the page has connected (the page asks nothing; the user can change the "
                     "access level with the plug icon). Returns the tab id.",
         params={"target": dict(S, description="samplesheet.csv path or http(s) URL of a Lightbox index.html"),
                 "browser": dict(S, description="'default' (default: the browser the user last connected from, else the "
                                                "system's default browser), an app name on macOS (e.g. 'Safari', 'Google "
                                                "Chrome', 'Firefox'), or 'none' to only return the URL (for browser automation)"),
                 "wait": dict(N, description="seconds to wait for the page to connect (default 60)"),
                 "view": {"type": "object", "description": "optional initial view state, applied as soon as the page has "
                          "connected, before the user starts working (same JSON as set_state / API_SPECS.md section 1, "
                          "e.g. {\"rules\": [{\"metric\": \"spoqc_hqcr_mean\", \"keep\": [0.5, null]}], \"sort\": "
                          "{\"by\": \"score\", \"dir\": \"desc\"}, \"view\": {\"tiles_per_row\": 3}}); counts as the "
                          "agent's first action (the user can undo it)"}},
         required=["target"]),
    dict(name="connect_tab", cli="connect", level="bridge", pos="code",
         description="Connect a Lightbox tab the user already has open (one the agent didn't open). When the user pastes a "
                     "code like lightbox:K7F-3QX (format lightbox:XXX-XXX, from 'Connect agent' in the plug menu of "
                     "Lightbox's top bar), call this with it, as pasted; the tab connects without a reload (access Read + "
                     "View; the user can change it). If the user pastes a Lightbox URL instead, call open_lightbox with that URL: it opens the "
                     "same view in a new, connected tab. Returns the tab id.",
         params={"code": dict(S, description="the code shown in the tab, e.g. lightbox:K7F-3QX (the prefix, case and spaces don't matter)"),
                 "wait": dict(N, description="seconds to wait for the tab to offer the code (default 20)")},
         required=["code"]),
    dict(name="list_tabs", cli="tabs", level="bridge", description="The connected Lightbox tabs: id, URL, title, browser, access level.", params={}),
    dict(name="get_state", cli="state", level="read",
         description="The view state (API_SPECS.md: rules with real threshold values, sort, group, layers, charts, view) "
                     "plus computed numbers (display order, per-section cells / excluded / % excluded / score / best, "
                     "totals) and 'available' (metric names, columns, keys that can be set).", params=dict(TAB)),
    dict(name="list_sections", cli="sections", level="read",
         description="All sections (tiles) in display order: id, cells, excluded, % excluded, median of the rule metrics "
                     "over the kept cells, and with several segmentations: object, segmentation, score, best; decision; "
                     "samplesheet metadata.", params=dict(TAB)),
    dict(name="get_section", cli="section", level="read", pos="id",
         description="One section: its tiles (one per segmentation) with counts, score, medians of every loaded metric over "
                     "the kept cells, metadata, path, decision rows.", params=dict(TAB, id=dict(S, description="section id (samplesheet id or tile id)")),
         required=["id"]),
    dict(name="get_histogram", cli="histogram", level="read", pos="metric",
         description="Summary histogram of a metric (or a category / flag column) over all or some sections: binned counts "
                     "of all and of kept cells, quantiles, the current rule. Never per-cell data.",
         params=dict(TAB, metric=S, bins=dict(I, description="number of bins, 1-100 (default 20)"), sections=dict(ARR, description="section ids (default all)")),
         required=["metric"]),
    dict(name="screenshot", cli="screenshot", level="read",
         description="A JPEG of the grid as the user sees it.", params=dict(TAB, max_width=dict(I, description="default 1280"))),
    dict(name="set_threshold", cli="threshold", level="view", pos="metric",
         description="Set the Filter cells rule of a metric (adds the histogram if needed): keep cells with min <= value "
                     "<= max (leave one out for an open end; both out = keep all). For a category / flag column, give "
                     "exclude = the values to exclude. Applies live to every section; values snap to the metric's 1,000 "
                     "buckets and the applied rule is returned.",
         params=dict(TAB, metric=S, min=N, max=N, exclude=dict(ARR, description="values to exclude (category / flag columns)")),
         required=["metric"]),
    dict(name="remove_rule", cli="remove-rule", level="view", pos="metric",
         description="Remove the Filter cells rule (and its histogram) of a metric.", params=dict(TAB, metric=S), required=["metric"]),
    dict(name="sort_by", cli="sort", level="view", pos="by",
         description="Sort the tiles. by: name, cells, pct_excluded, score (several segmentations) or median (with metric).",
         params=dict(TAB, by=S, metric=S, dir=dict(S, enum=["asc", "desc"])), required=["by"]),
    dict(name="select_section", cli="select", level="view", pos="id",
         description="Select a section (tile id, or samplesheet id = all its tiles) and scroll it into view; no id clears.",
         params=dict(TAB, id=S, info=dict(B, description="also show the info panel"))),
    dict(name="group_by", cli="group", level="view", pos="levels",
         description="Group the grid: decision, segmentation, id, or samplesheet columns (outermost first); [] = none.",
         params=dict(TAB, levels=ARR), required=["levels"]),
    dict(name="set_layer", cli="layer", level="view",
         description="Layers: DAPI on/off, excluded cells on/off, colour layer 'obs:<column>', 'gene:<name>' or 'none'.",
         params=dict(TAB, dapi=B, excluded=B, colour=S)),
    dict(name="add_plot", cli="add-plot", level="view", pos="type",
         description="Add a plot to the sidebar: type 'filter' (a Filter cells histogram of metric, no threshold yet) or "
                     "'overview' (a bubble chart: x, y, color keys as in get_state.available.chart_keys).",
         params=dict(TAB, type=dict(S, enum=["filter", "overview"]), metric=S, x=S, y=S, color=S), required=["type"]),
    dict(name="set_tiles_per_row", cli="tiles", level="view", pos="n",
         description="Zoom: tiles per row (1-16).", params=dict(TAB, n=I), required=["n"]),
    dict(name="set_best", cli="best", level="view",
         description="Several segmentations per section: show only the best segmentation of each section (best_only; 'best segmentation only' in the page) and/or set "
                     "the segmentation score (score_by: pct_kept, kept, median with score_metric).",
         params=dict(TAB, best_only=B, score_by=S, score_metric=S)),
    dict(name="set_state", cli="set-state", level="view", pos="state",
         description="Set any part of the view state at once (JSON as in API_SPECS.md section 1; the given parts replace "
                     "the current ones, e.g. {\"rules\": [...], \"sort\": {...}}).",
         params=dict(TAB, state={"type": "object"}), required=["state"]),
    dict(name="undo", cli="undo", level="view", description="Undo the agent's last action in this tab (one step per action).", params=dict(TAB)),
    dict(name="set_decision", cli="decide", level="annotate", pos="action",
         description="Write decisions.csv (needs Annotate access, which only the user can give). action: apply_rule (the "
                     "current rules go downstream with this segmentation; give segmentation or tile ids when a section has "
                     "several), discard, resegment, or reset. sections [\"flagged\"]: the flagged tiles (on the bad side of an Overview "
                     "threshold). The page asks the user before it replaces a non-empty decision.",
         params=dict(TAB, action=dict(S, enum=["apply_rule", "discard", "resegment", "reset"]), sections=ARR, segmentation=S),
         required=["action", "sections"]),
]
TOOL = {t["name"]: t for t in TOOLS}
CALL_TIMEOUT = {"set_decision": 600, "set_layer": 300, "set_state": 300}  # seconds; a confirmation or a gene layer can take long


def input_schema(t):
    return {"type": "object", "properties": t["params"], "required": t.get("required", []), "additionalProperties": False}


# ---- state file ------------------------------------------------------------------------------------------------------
def read_state():
    try:
        return json.loads(STATE.read_text())
    except (OSError, ValueError):
        return None


def write_state(doc):
    HOME.mkdir(mode=0o700, parents=True, exist_ok=True)
    tmp = STATE.with_suffix(".tmp")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f:
        json.dump(doc, f, indent=1)
    os.chmod(tmp, 0o600)
    os.replace(tmp, STATE)


def alive(pid):
    try:
        os.kill(pid, 0)
        return True
    except (OSError, TypeError):
        return False


# ---- WebSocket (RFC 6455, server side, just what the page needs) ------------------------------------------------------
GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
MAX_MSG = 64 << 20


class WebSocket:
    def __init__(self, sock):
        self.sock, self.lock, self.closed = sock, threading.Lock(), False
        self.seen = time.time()   # last time anything arrived (a message, a pong, ...)

    def _read(self, n):
        buf = b""
        while len(buf) < n:
            chunk = self.sock.recv(n - len(buf))
            if not chunk:
                raise ConnectionError("closed")
            self.seen = time.time()
            buf += chunk
        return buf

    def recv(self):
        """The next text message, or None when the connection closes."""
        parts, opcode0 = [], None
        while True:
            b0, b1 = self._read(2)
            fin, op, masked, n = b0 & 0x80, b0 & 0x0F, b1 & 0x80, b1 & 0x7F
            if n == 126:
                n = struct.unpack("!H", self._read(2))[0]
            elif n == 127:
                n = struct.unpack("!Q", self._read(8))[0]
            if n > MAX_MSG or not masked:
                self.close(1009 if masked else 1002)
                return None
            mask = self._read(4)
            raw = self._read(n)
            data = (int.from_bytes(raw, "big") ^ int.from_bytes((mask * (n // 4 + 1))[:n], "big")).to_bytes(n, "big") if n else b""
            if op == 8:
                self.close()
                return None
            if op == 9:
                self._send(data, 10)
                continue
            if op == 10:
                continue
            if op in (1, 2):
                opcode0, parts = op, [data]
            elif op == 0:
                parts.append(data)
            if fin and opcode0 is not None:
                return b"".join(parts).decode("utf-8", "replace")

    def _send(self, payload, op):
        n = len(payload)
        head = bytes([0x80 | op]) + (bytes([n]) if n < 126 else bytes([126]) + struct.pack("!H", n) if n < 65536 else bytes([127]) + struct.pack("!Q", n))
        with self.lock:
            self.sock.sendall(head + payload)

    def send(self, text):
        self._send(text.encode(), 1)

    def ping(self):
        self._send(b"", 9)

    def close(self, code=1000):
        if self.closed:
            return
        self.closed = True
        try:
            self._send(struct.pack("!H", code), 8)
        except OSError:
            pass

    def abort(self):
        """Drop a dead connection: the reader thread gets an error at once."""
        self.closed = True
        try:
            self.sock.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass


# ---- the helper (daemon) ----------------------------------------------------------------------------------------------
class Tab:
    def __init__(self, tid, ws, hello):
        self.id, self.ws = tid, ws
        self.level, self.url, self.title, self.ua = hello.get("level"), hello.get("url"), hello.get("title"), hello.get("ua", "")
        self.since = time.time()
        self.pending, self.lock = {}, threading.Lock()

    def browser(self):
        ua = self.ua
        for name, key in (("Edge", "Edg/"), ("Firefox", "Firefox/"), ("Chrome", "Chrome/"), ("Safari", "Safari/")):
            if key in ua:
                return "Chrome (headless)" if name == "Chrome" and "Headless" in ua else name
        return ua[:40]

    def info(self):
        return {"tab": self.id, "url": self.url, "title": self.title, "browser": self.browser(), "access": self.level,
                "connected_s": round(time.time() - self.since)}


class Helper:
    def __init__(self, log, old=None):
        self.events = collections.deque(maxlen=200)   # recent events, shown by `status`
        self._log = log
        # tokens survive a helper restart (crash, reboot, a second start): open tabs reconnect with what they have.
        # `stop` deletes the state file, so after a stop old links no longer work.
        old = old or {}
        self.control_token = old.get("token") or secrets.token_urlsafe(24)
        self.page_token = old.get("page_token") or secrets.token_urlsafe(18).replace("-", "_")
        self.tabs, self.lock, self.changed = {}, threading.Lock(), threading.Condition()
        self.last_browser = old.get("last_browser")   # macOS app name of the browser the user last connected from
        self.origins = set(old.get("origins") or [])   # origins of Lightbox URLs opened or connected (besides loopback)
        self.servers = {}             # samplesheet -> {port, proc, pid, site, url}
        for v in old.get("servers") or []:  # servers of a helper that died: taken over (reused, and stopped by stop)
            if v.get("samplesheet") and alive(v.get("pid")):
                self.servers[v["samplesheet"]] = {"port": v["port"], "proc": None, "pid": v["pid"], "site": v.get("site"),
                                                  "url": f"http://127.0.0.1:{v['port']}/index.html"}
        self.call_id = 0
        self.port = None
        self.stopped = False
        self.started = time.time()
        self.pairs = {}               # code -> {ws, hello, origin, tab, since}: tabs showing a code (pairing)
        self.failed = []              # times of wrong codes (connect_tab), for a simple rate limit
        self.views = {}               # tab id -> initial view of open_lightbox, applied when the tab connects
        self.view_done = {}           # tab id -> {"event", "result"}

    def log(self, msg):
        self.events.append(f"{time.strftime('%H:%M:%S')} {msg}")
        self._log(msg)

    def heartbeat(self):
        """Every HEARTBEAT s: a message and a WebSocket ping to each page; drop pages that went silent."""
        while True:
            time.sleep(HEARTBEAT)
            with self.lock:
                tabs = list(self.tabs.values())
            for tab in tabs:
                quiet = time.time() - tab.ws.seen
                if quiet > SILENT_DROP:
                    self.log(f"tab {tab.id}: nothing for {quiet:.0f} s, dropping the connection (the page reconnects)")
                    tab.ws.abort()
                    continue
                try:
                    tab.ws.send(json.dumps({"type": "hb"}))
                    tab.ws.ping()
                except OSError:
                    tab.ws.abort()

    # page connections
    def origin_ok(self, origin):
        if not origin:
            return False
        u = urllib.parse.urlsplit(origin)
        return u.hostname in LOOPBACK or (u.hostname == "::1") or origin in self.origins

    def page(self, ws, origin):
        try:
            hello = json.loads(ws.recv() or "{}")
        except (ValueError, ConnectionError, OSError):
            return
        if hello.get("type") == "pair":
            return self.pair(ws, origin, hello)
        if hello.get("type") == "hello" and not self.origin_ok(origin):
            self.log(f"rejected a page from {origin}: not a Lightbox the helper opened or connected")
            ws.close(4003)
            return
        if hello.get("type") != "hello" or not secrets.compare_digest(str(hello.get("token", "")), self.page_token):
            self.log(f"rejected a page from {origin}: wrong or old token")
            ws.close(4001)
            return
        with self.lock:
            tid = str(hello.get("tab") or secrets.token_hex(4))
            old = self.tabs.get(tid)
        if old is not None and not self.answers(old):
            # the same page reconnecting while its old connection is still listed (it died without a close): replace it
            self.log(f"tab {tid}: replacing its old connection, which no longer answers")
            old.ws.abort()
            with self.lock:
                if self.tabs.get(tid) is old:
                    del self.tabs[tid]
        with self.lock:
            base, k = tid, 2
            while tid in self.tabs:   # a duplicated browser tab keeps the same sessionStorage: give it its own id
                tid, k = f"{base}_{k}", k + 1
            tab = Tab(tid, ws, hello)
            self.tabs[tid] = tab
        ws.send(json.dumps({"type": "welcome", "tab": tid, "helper": VERSION}))
        self.log(f"tab {tid} connected: {tab.browser()} {tab.url} (access {tab.level})")
        self.remember_browser(tab)
        with self.lock:
            view = self.views.pop(tid, None)
        if view is not None:   # the initial view of open_lightbox (in a thread: this one reads the page's answers)
            threading.Thread(target=self.apply_view, args=(tid, view), daemon=True).start()
        with self.changed:
            self.changed.notify_all()
        self.serve_tab(tab)

    def serve_tab(self, tab, first=None):
        """Read a connected tab's messages (answers, level changes, heartbeats) until it disconnects."""
        ws, tid = tab.ws, tab.id
        try:
            while True:
                text = first if first is not None else ws.recv()
                first = None
                if text is None:
                    break
                try:
                    msg = json.loads(text)
                except ValueError:
                    continue
                if msg.get("type") == "hb":
                    ws.send(json.dumps({"type": "hb"}))
                elif msg.get("type") == "level" and msg.get("level") in ("read", "view", "annotate"):
                    tab.level = msg["level"]
                    self.log(f"tab {tab.id}: the user set access {tab.level}")
                elif msg.get("type") == "result":
                    with tab.lock:
                        slot = tab.pending.get(msg.get("id"))
                    if slot:
                        slot["msg"] = msg
                        slot["event"].set()
        except (ConnectionError, OSError):
            pass
        finally:
            with self.lock:
                if self.tabs.get(tab.id) is tab:
                    del self.tabs[tab.id]
            with tab.lock:
                for slot in tab.pending.values():
                    slot["msg"] = {"ok": False, "error": "the Lightbox tab disconnected (closed, reloaded or disconnected by the user)"}
                    slot["event"].set()
            self.log(f"tab {tab.id} disconnected")

    # pairing: a Lightbox tab the agent didn't open shows a one-time code; connect_tab(code) accepts it
    def pair(self, ws, origin, hello):
        code = norm_code(hello.get("code"))
        if not code or not str(origin).startswith(("http://", "https://")):
            ws.close(4002)
            return
        with self.lock:
            if len(self.pairs) >= 20 or code in self.pairs:
                ws.close(4002)
                return
            entry = {"ws": ws, "hello": hello, "origin": origin, "tab": None, "since": time.time()}
            self.pairs[code] = entry
        with self.changed:
            self.changed.notify_all()
        try:
            ws.send(json.dumps({"type": "pairing"}))
            while True:   # until the agent uses the code (connect_tab makes entry["tab"]) or the page gives up
                text = ws.recv()
                if text is None:
                    return
                if entry["tab"] is not None:
                    return self.serve_tab(entry["tab"], first=text)
                try:
                    if json.loads(text).get("type") == "hb":
                        ws.send(json.dumps({"type": "hb"}))
                except ValueError:
                    pass
        except (ConnectionError, OSError):
            pass
        finally:
            with self.lock:
                if self.pairs.get(code) is entry:
                    del self.pairs[code]

    def connect_tab(self, code, wait=20):
        code = norm_code(code)
        if not code:
            raise ValueError("a Lightbox code looks like lightbox:K7F-3QX (6 letters or digits)")
        now = time.time()
        self.failed = [t for t in self.failed if now - t < 600]
        if len(self.failed) >= 10:
            raise ValueError("too many wrong codes; try again in a few minutes")
        end = now + float(wait)   # the page retries every 2 s: a helper that has just started has to wait for it
        with self.changed:
            while code not in self.pairs and time.time() < end:
                self.changed.wait(timeout=0.5)
        with self.lock:
            entry = self.pairs.pop(code, None) if code in self.pairs and time.time() - self.pairs[code]["since"] < 900 else None
        if entry is None:
            self.failed.append(time.time())
            raise LookupError(f"no Lightbox tab is showing the code lightbox:{code[:3]}-{code[3:]} (it is shown in the tab after "
                              "'Connect agent' in the plug menu, for 10 minutes; check the code or press Connect agent again)")
        hello, ws, origin = entry["hello"], entry["ws"], entry["origin"]
        u = urllib.parse.urlsplit(origin)
        if u.hostname not in LOOPBACK and origin not in self.origins:
            self.origins.add(origin)   # so this tab can reconnect (reload) with its token
            self.save()
        with self.lock:
            tid = secrets.token_hex(4)
            tab = Tab(tid, ws, dict(hello, level=hello.get("level") or "view"))
            self.tabs[tid] = tab
            entry["tab"] = tab
        ws.send(json.dumps({"type": "welcome", "tab": tid, "port": self.port, "token": self.page_token, "helper": VERSION}))
        self.log(f"tab {tid} connected with a code: {tab.browser()} {tab.url} (access {tab.level})")
        self.remember_browser(tab)
        with self.changed:
            self.changed.notify_all()
        res = tab.info()
        res["note"] = "connected; the user can change the access level or disconnect with the plug icon"
        return res

    APPS = {"Safari": "Safari", "Chrome": "Google Chrome", "Firefox": "Firefox", "Edge": "Microsoft Edge"}

    def remember_browser(self, tab):
        """open_lightbox opens new tabs in the browser the user last connected from (kept in bridge.json)."""
        app = self.APPS.get(tab.browser())   # not headless browsers (tests)
        if app and app != self.last_browser:
            self.last_browser = app
            self.save()

    def apply_view(self, tid, view):
        try:
            res = self.forward("set_state", {"state": view}, tid)
        except LookupError as err:
            res = {"ok": False, "error": str(err)}
        self.log(f"tab {tid}: initial view {'applied' if res.get('ok') else 'failed: ' + str(res.get('error'))}")
        done = self.view_done.setdefault(tid, {"event": threading.Event()})
        done["result"] = res
        done["event"].set()

    @staticmethod
    def answers(tab, wait=2.0):
        """Does an open connection still answer? (a WebSocket ping; browsers answer it even in background tabs)"""
        t0 = tab.ws.seen
        try:
            tab.ws.ping()
        except OSError:
            return False
        end = time.time() + wait
        while time.time() < end:
            if tab.ws.seen > t0:
                return True
            time.sleep(0.05)
        return False

    def pick_tab(self, tid):
        # a helper that has just (re)started: give open tabs time to reconnect (they retry at least every 10 s)
        end = self.started + 15
        with self.changed:
            while time.time() < end and (not self.tabs if not tid else tid not in self.tabs):
                self.changed.wait(timeout=min(0.5, max(0.01, end - time.time())))
        with self.lock:
            if tid:
                if tid not in self.tabs:
                    raise LookupError(f"no connected tab {tid} (connected: {', '.join(self.tabs) or 'none'})")
                return self.tabs[tid]
            if not self.tabs:
                raise LookupError("no Lightbox tab is connected; open one with open_lightbox")
            return max(self.tabs.values(), key=lambda t: t.since)

    def forward(self, tool, args, tid=None):
        tab = self.pick_tab(tid)
        with self.lock:
            self.call_id += 1
            cid = self.call_id
        slot = {"event": threading.Event(), "msg": None}
        with tab.lock:
            tab.pending[cid] = slot
        try:
            tab.ws.send(json.dumps({"type": "call", "id": cid, "tool": tool, "args": args}))
            if not slot["event"].wait(CALL_TIMEOUT.get(tool, 180)):
                return {"ok": False, "error": f"{tool}: no answer from the page in time"}
            return slot["msg"]
        finally:
            with tab.lock:
                tab.pending.pop(cid, None)

    # tools handled by the helper itself
    def call(self, tool, args):
        if tool not in TOOL:
            return {"ok": False, "error": f"unknown tool {tool}"}
        args = dict(args or {})
        tid = args.pop("tab", None)
        try:
            if tool == "list_tabs":
                with self.lock:
                    return {"ok": True, "result": [t.info() for t in sorted(self.tabs.values(), key=lambda t: t.since)]}
            if tool == "open_lightbox":
                return {"ok": True, "result": self.open(**args)}
            if tool == "connect_tab":
                return {"ok": True, "result": self.connect_tab(**args)}
            return self.forward(tool, args, tid)
        except (LookupError, ValueError, OSError, subprocess.SubprocessError) as err:
            return {"ok": False, "error": str(err)}

    def serve_samplesheet(self, sheet):
        sheet = Path(sheet).expanduser().resolve()
        if not sheet.is_file():
            raise ValueError(f"{sheet} is not a file")
        key = str(sheet)
        srv = self.servers.get(key)
        if srv and (srv["proc"].poll() is None if srv["proc"] else alive(srv["pid"])):
            return srv["url"]
        port = free_port()
        log = Path(tempfile.gettempdir()) / f"lightbox-launch-{hashlib.sha1(key.encode()).hexdigest()[:12]}.log"
        with open(log, "w") as f:
            proc = subprocess.Popen([sys.executable, str(SCRIPTS / "launch.py"), key, "--port", str(port), "--no-browser"],
                                    stdout=f, stderr=subprocess.STDOUT, start_new_session=True)
        site = sheet.parent / "lightbox" / ".site"
        url = f"http://127.0.0.1:{port}/index.html"
        for _ in range(300):
            if proc.poll() is not None:
                raise ValueError(f"lightbox launch failed: {log.read_text().strip()[-800:]}")
            try:
                urllib.request.urlopen(f"http://127.0.0.1:{port}/sections.json", timeout=1).read()
                break
            except OSError:
                time.sleep(0.1)
        self.servers[key] = {"port": port, "proc": proc, "pid": proc.pid, "site": str(site), "url": url}
        self.log(f"serving {sheet} from {site} on 127.0.0.1:{port} (log {log})")
        self.save()
        return url

    def open(self, target, browser="default", wait=60, view=None):
        if view is not None and not isinstance(view, dict):
            raise ValueError("view must be a JSON object (a view state)")
        if str(target).startswith(("http://", "https://")):
            url = target
            u = urllib.parse.urlsplit(url)
            if f"{u.scheme}://{u.netloc}" not in self.origins:
                self.origins.add(f"{u.scheme}://{u.netloc}")
                self.save()
            if u.scheme == "https" and u.hostname not in LOOPBACK:
                self.log("note: an https page connecting to ws://127.0.0.1 works in Chrome (after a local-network prompt) "
                         "and Firefox, but Safari blocks it (API_SPECS.md)")
        else:
            url = self.serve_samplesheet(target)
            try:
                doc = json.loads(urllib.request.urlopen(url.replace("index.html", "sections.json"), timeout=5).read())
                pending = doc.get("pending") or []
            except (OSError, ValueError):
                pending = []
        tid = secrets.token_hex(4)
        if view is not None:
            with self.lock:
                self.views[tid] = view
                self.view_done[tid] = {"event": threading.Event()}
        sep = "&" if "#" in url else "#"
        full = f"{url}{sep}lb-bridge={self.port}.{self.page_token}.{tid}"
        if browser in (None, "", "default") and self.last_browser and sys.platform == "darwin":
            browser = self.last_browser   # the browser the user last connected from (macOS app name)
        if browser in (None, "", "default"):
            webbrowser.open(full)
        elif browser != "none":
            if sys.platform == "darwin":
                subprocess.run(["open", "-a", browser, full], check=True)
            else:
                webbrowser.get(browser).open(full)
        res = {"tab": tid, "url": url, "browser": browser or "default"}
        if not str(target).startswith(("http://", "https://")) and pending:
            res["pending"] = {"sections": pending, "note": "not precomputed yet: being precomputed now; they appear in "
                              "the page when ready (about 20 s to 1 min each)"}
        if browser == "none":
            res["open_this"] = full   # for browser automation: the URL with the bridge parameters
            if not wait:
                return res
        deadline = time.time() + float(wait if wait is not None else 60)
        with self.changed:
            while tid not in self.tabs and time.time() < deadline:
                self.changed.wait(timeout=0.5)
        if tid in self.tabs:
            res.update(connected=True, access=self.tabs[tid].level, title=self.tabs[tid].title)
            if view is not None:
                done = self.view_done[tid]
                done["event"].wait(CALL_TIMEOUT["set_state"])
                r = done.get("result") or {"ok": False, "error": "the initial view is still being applied"}
                res["view"] = r.get("result") if r.get("ok") else {"error": r.get("error")}
                self.view_done.pop(tid, None)
        else:
            res.update(connected=False, note="the page hasn't connected yet; check that the browser opened it (list_tabs shows connected tabs)"
                       + ("; the initial view is applied when it connects" if view is not None else ""))
        return res

    def save(self):
        write_state({"pid": os.getpid(), "port": self.port, "token": self.control_token, "page_token": self.page_token, "origins": sorted(self.origins), "last_browser": self.last_browser, "version": VERSION,
                     "started": time.strftime("%Y-%m-%dT%H:%M:%S"),
                     "servers": [{"samplesheet": k, "port": v["port"], "pid": v["pid"], "site": v["site"]} for k, v in self.servers.items()]})

    def shutdown(self):
        for v in self.servers.values():
            if v["proc"] is None:
                if alive(v["pid"]):
                    try:
                        os.kill(v["pid"], signal.SIGTERM)
                    except OSError:
                        pass
            elif v["proc"].poll() is None:
                v["proc"].terminate()
        with self.lock:
            for t in self.tabs.values():
                t.ws.close(1001)


CODE_ALPHA = set("ABCDEFGHJKLMNPQRSTUVWXYZ23456789")


def norm_code(code):
    """'lightbox:NZ9-K9T', 'NZ9-K9T', ' Lightbox: nz9 k9t ' -> 'NZ9K9T' (None if it isn't a code)"""
    s = "".join(str(code or "").upper().split())          # case-insensitive, spaces anywhere
    for prefix in ("LIGHTBOX:", "LIGHTBOXCODE", "LIGHTBOX"):
        if s.startswith(prefix):
            s = s[len(prefix):].lstrip(":")
            break
    s = s.replace("-", "")
    return s if len(s) == 6 and set(s) <= CODE_ALPHA else None


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def make_handler(helper):
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, *a):
            pass

        def _json(self, code, doc):
            data = json.dumps(doc).encode()
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def _authorized(self):
            got = self.headers.get("Authorization", "")
            return secrets.compare_digest(got, f"Bearer {helper.control_token}")

        def do_GET(self):
            if self.path == "/health":
                return self._json(200, {"ok": True, "lightbox_bridge": VERSION})
            if self.path.split("?")[0] == "/page" and self.headers.get("Upgrade", "").lower() == "websocket":
                origin = self.headers.get("Origin")
                if not (helper.origin_ok(origin) or str(origin).startswith(("http://", "https://"))):
                    helper.log(f"refused a WebSocket from origin {origin}")
                    return self._json(403, {"error": "origin not allowed"})
                key = self.headers.get("Sec-WebSocket-Key", "")
                accept = base64.b64encode(hashlib.sha1((key + GUID).encode()).digest()).decode()
                self.send_response(101)
                self.send_header("Upgrade", "websocket")
                self.send_header("Connection", "Upgrade")
                self.send_header("Sec-WebSocket-Accept", accept)
                self.end_headers()
                self.wfile.flush()
                self.request.settimeout(None)
                helper.page(WebSocket(self.request), origin)
                self.close_connection = True
                return
            self._json(404, {"error": "not found"})

        def do_POST(self):
            if not self._authorized():
                return self._json(401, {"error": "token required"})
            n = int(self.headers.get("Content-Length", 0) or 0)
            try:
                body = json.loads(self.rfile.read(n) or b"{}")
            except ValueError:
                return self._json(400, {"error": "bad JSON"})
            if self.path == "/call":
                return self._json(200, helper.call(body.get("tool"), body.get("args") or {}))
            if self.path == "/events":
                return self._json(200, {"ok": True, "events": list(helper.events)})
            if self.path == "/stop":
                helper.stopped = True
                self._json(200, {"ok": True})
                threading.Thread(target=self.server.shutdown, daemon=True).start()
                return
            self._json(404, {"error": "not found"})

    return Handler


def serve(port=None, quiet=False):
    st = read_state()
    if st and alive(st.get("pid")) and ping(st):
        print(f"the helper is already running (pid {st['pid']}, port {st['port']})")
        return
    log = (lambda m: None) if quiet else (lambda m: print(time.strftime("%H:%M:%S"), m, flush=True))
    helper = Helper(log, st)   # a state file left by a helper that died: keep its tokens (and port)
    httpd = None
    for p in ([port] if port is not None else [DEFAULT_PORT, (st or {}).get("port"), 0]):
        if p is None:
            continue
        try:
            httpd = ThreadingHTTPServer(("127.0.0.1", p), make_handler(helper))
            break
        except OSError as err:
            if port is not None or p == 0:
                raise
            log(f"port {p} is busy ({err.strerror}); trying another")
    threading.Thread(target=helper.heartbeat, daemon=True).start()
    httpd.daemon_threads = True
    helper.port = httpd.server_address[1]
    helper.save()
    log(f"Lightbox bridge {VERSION} on 127.0.0.1:{helper.port} (state {STATE}); stop with: lightbox_bridge.py stop")
    signal.signal(signal.SIGTERM, lambda *a: threading.Thread(target=httpd.shutdown, daemon=True).start())
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        helper.shutdown()
        st = read_state()
        # `stop` forgets the tokens (old links stop working); any other end (SIGTERM, logout) keeps them for the next start
        if helper.stopped and st and st.get("pid") == os.getpid():
            STATE.unlink(missing_ok=True)
        log("stopped")


# ---- clients (CLI and MCP) --------------------------------------------------------------------------------------------
def ping(st):
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{st['port']}/health", timeout=2) as r:
            return json.load(r).get("ok")
    except (OSError, ValueError, KeyError):
        return False


def ensure_helper():
    st = read_state()
    if st and alive(st.get("pid")) and ping(st):
        return st
    subprocess.Popen([sys.executable, str(Path(__file__).resolve()), "serve", "--quiet"], stdin=subprocess.DEVNULL,
                     stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
    for _ in range(100):
        time.sleep(0.1)
        st = read_state()
        if st and alive(st.get("pid")) and ping(st):
            return st
    raise RuntimeError(f"could not start the helper (state file {STATE})")


def post(st, path, doc, timeout):
    req = urllib.request.Request(f"http://127.0.0.1:{st['port']}{path}", data=json.dumps(doc).encode(), method="POST",
                                 headers={"Content-Type": "application/json", "Authorization": f"Bearer {st['token']}"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.load(r)


def call_tool(name, args):
    st = ensure_helper()
    timeout = CALL_TIMEOUT.get(name, 180) + (float(args.get("wait") or 60) + (CALL_TIMEOUT["set_state"] if args.get("view") else 0)
                                             if name == "open_lightbox" else 0) + 15
    return post(st, "/call", {"tool": name, "args": args}, timeout)


def stop():
    st = read_state()
    if not st or not alive(st.get("pid")):
        print("the helper is not running")
        STATE.unlink(missing_ok=True)
        return
    try:
        post(st, "/stop", {}, 5)
    except OSError:
        os.kill(st["pid"], signal.SIGTERM)
    for _ in range(50):
        if not alive(st["pid"]):
            break
        time.sleep(0.1)
    for s in st.get("servers", []):   # the servers it started (if it couldn't stop them itself)
        if alive(s.get("pid")):
            try:
                os.kill(s["pid"], signal.SIGTERM)
            except OSError:
                pass
    STATE.unlink(missing_ok=True)
    print(f"stopped the helper (pid {st['pid']})")


def mcp():
    """MCP server over stdio: newline-delimited JSON-RPC 2.0 (initialize, tools/list, tools/call, ping)."""
    out = sys.stdout

    def send(doc):
        out.write(json.dumps(doc) + "\n")
        out.flush()

    supported = ["2025-06-18", "2025-03-26", "2024-11-05"]
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            msg = json.loads(line)
        except ValueError:
            send({"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": "parse error"}})
            continue
        mid, method, params = msg.get("id"), msg.get("method"), msg.get("params") or {}
        if mid is None:          # notifications (initialized, cancelled): nothing to answer
            continue
        if method == "initialize":
            v = params.get("protocolVersion")
            send({"jsonrpc": "2.0", "id": mid, "result": {
                "protocolVersion": v if v in supported else supported[0], "capabilities": {"tools": {}},
                "serverInfo": {"name": "lightbox", "version": VERSION},
                "instructions": "Lightbox shows many spatial-omics sections side by side. When the user pastes a code like "
                                "lightbox:ABC-123 (format lightbox:XXX-XXX), call connect_tab with it: it connects the Lightbox "
                                "tab they have open. When they paste a Lightbox URL, call open_lightbox with it. Otherwise "
                                "start with open_lightbox (a samplesheet or a Lightbox URL), then get_state. Thresholds are real metric values; "
                                "decisions need Annotate access, which only the user can give in the page."}})
        elif method == "ping":
            send({"jsonrpc": "2.0", "id": mid, "result": {}})
        elif method == "tools/list":
            send({"jsonrpc": "2.0", "id": mid, "result": {"tools": [
                {"name": t["name"], "description": f"{t['description']} [access: {t['level']}]", "inputSchema": input_schema(t)} for t in TOOLS]}})
        elif method == "tools/call":
            name, args = params.get("name"), params.get("arguments") or {}
            try:
                r = call_tool(name, args) if name in TOOL else {"ok": False, "error": f"unknown tool {name}"}
            except (OSError, RuntimeError, ValueError) as err:
                r = {"ok": False, "error": str(err)}
            if not r.get("ok"):
                send({"jsonrpc": "2.0", "id": mid, "result": {"content": [{"type": "text", "text": r.get("error", "failed")}], "isError": True}})
            elif name == "screenshot":
                img = r["result"]
                send({"jsonrpc": "2.0", "id": mid, "result": {"content": [
                    {"type": "image", "data": img["data"], "mimeType": img["mime"]},
                    {"type": "text", "text": f"{img['width']}x{img['height']} px"}]}})
            else:
                send({"jsonrpc": "2.0", "id": mid, "result": {"content": [{"type": "text", "text": json.dumps(r["result"], indent=1)}]}})
        else:
            send({"jsonrpc": "2.0", "id": mid, "error": {"code": -32601, "message": f"method {method} not found"}})


def cli_value(schema, text):
    if text == "null":
        return None
    t = schema.get("type")
    if t == "number":
        return float(text)
    if t == "integer":
        return int(text)
    if t == "object":
        return json.loads(text)
    return text


def main(argv=None):
    ap = argparse.ArgumentParser(prog="lightbox_bridge.py", description=__doc__.split("\n")[0],
                                 formatter_class=argparse.RawDescriptionHelpFormatter, epilog=__doc__.split("\n", 2)[2])
    sub = ap.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("serve", help="run the helper in the foreground (with a log)")
    p.add_argument("--port", type=int, default=None, help=f"default {DEFAULT_PORT} (LIGHTBOX_BRIDGE_PORT); 0 = any free port")
    p.add_argument("--quiet", action="store_true")
    sub.add_parser("stop", help="stop the helper and the servers it started")
    sub.add_parser("status", help="is the helper running; connected tabs")
    sub.add_parser("mcp", help="MCP server on stdio")
    sub.add_parser("tools", help="list the tools (as JSON)")
    for t in TOOLS:
        p = sub.add_parser(t["cli"], help=t["description"].split(". ")[0].replace("%", "%%"),
                           description=f"{t['description']} [access: {t['level']}]".replace("%", "%%"))
        for k, sch in t["params"].items():
            req = k in t.get("required", [])
            h = sch.get("description", "").replace("%", "%%") or None
            if k == t.get("pos"):
                if sch.get("type") == "array":
                    p.add_argument(k, nargs="*" if not req else "+", help=h)
                else:
                    p.add_argument(k, nargs=None if req else "?", help=h)
            elif sch.get("type") == "boolean":
                p.add_argument(f"--{k.replace('_', '-')}", dest=k, action=argparse.BooleanOptionalAction, default=None, help=h)
            elif sch.get("type") == "array":
                p.add_argument(f"--{k.replace('_', '-')}", dest=k, nargs="+", help=h)
            else:
                p.add_argument(f"--{k.replace('_', '-')}", dest=k, help=h, choices=sch.get("enum"))
        if t["name"] == "screenshot":
            p.add_argument("--out", help="write the image to this file")
    a = ap.parse_args(argv)
    if a.cmd == "serve":
        return serve(a.port, a.quiet)
    if a.cmd == "stop":
        return stop()
    if a.cmd == "mcp":
        return mcp()
    if a.cmd == "tools":
        print(json.dumps([{"name": t["name"], "cli": t["cli"], "access": t["level"], "description": t["description"],
                           "input": input_schema(t)} for t in TOOLS], indent=1))
        return
    if a.cmd == "status":
        st = read_state()
        if not st or not alive(st.get("pid")) or not ping(st):
            print("the helper is not running")
            return
        tabs = post(st, "/call", {"tool": "list_tabs", "args": {}}, 10)
        events = post(st, "/events", {}, 10).get("events", [])
        print(json.dumps({"pid": st["pid"], "port": st["port"], "state_file": str(STATE), "servers": st.get("servers", []),
                          "tabs": tabs.get("result"), "recent_events": events[-30:]}, indent=1))
        return
    t = next(x for x in TOOLS if x["cli"] == a.cmd)
    args = {}
    for k, sch in t["params"].items():
        v = getattr(a, k, None)
        if v is None:
            continue
        if sch.get("type") == "array":
            args[k] = [] if v == ["[]"] else v
        elif sch.get("type") == "boolean":
            args[k] = v
        else:
            args[k] = cli_value(sch, v)
    r = call_tool(t["name"], args)
    if not r.get("ok"):
        print(f"error: {r.get('error')}", file=sys.stderr)
        sys.exit(1)
    res = r["result"]
    if t["name"] == "screenshot" and getattr(a, "out", None):
        Path(a.out).write_bytes(base64.b64decode(res["data"]))
        print(f"{a.out} ({res['width']}x{res['height']})")
        return
    print(json.dumps(res, indent=1))


if __name__ == "__main__":
    main()
