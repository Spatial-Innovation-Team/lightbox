// Lightbox agent bridge (API_SPECS.md section 4). The PAGE connects out to the local helper (scripts/lightbox_bridge.py)
// over a WebSocket on 127.0.0.1; the helper never reaches into the browser. It is off unless the page was opened with
// the bridge parameters (#lb-bridge=<port>.<token>.<tab>, put there by the helper); they are removed from the address
// bar at once and kept in sessionStorage, so a reload reconnects. Every agent call goes through window.qcViewer.
// Access levels are enforced HERE (not only in the helper): read < view < annotate; Read + View by default, Annotate
// only if the user picks it. Shown once on connecting (popover of the plug icon: level, undo, disconnect).
// Without the parameters the plug icon is grey; its "Connect agent" shows a one-time code for the agent's connect_tab
// tool (a tab the agent didn't open), see pairing below.
const KEY = 'lb-bridge';
const LEVELS = ['read', 'view', 'annotate'];
const LEVEL_NAMES = { read: 'Read', view: 'Read + View', annotate: 'Read + View + Annotate' };
const TOOL_LEVEL = {
  ping: 'read', get_state: 'read', list_sections: 'read', get_section: 'read', get_histogram: 'read', screenshot: 'read',
  set_state: 'view', set_threshold: 'view', remove_rule: 'view', sort_by: 'view', select_section: 'view', group_by: 'view',
  set_layer: 'view', add_plot: 'view', set_tiles_per_row: 'view', set_best: 'view', undo: 'view',
  set_decision: 'annotate',
};
const allowed = (level, need) => LEVELS.indexOf(level) >= LEVELS.indexOf(need);
const store = {
  get() { try { return JSON.parse(sessionStorage.getItem(KEY) || 'null'); } catch { return null; } },
  set(v) { try { if (v) sessionStorage.setItem(KEY, JSON.stringify(v)); else sessionStorage.removeItem(KEY); } catch { /* private mode: no reconnect on reload */ } },
};

// 1. the parameters: read and remove from the address bar before anything else writes the URL
let cfg = store.get(), fresh = false;
{
  const m = location.hash.match(/(?:^#|&)lb-bridge=([0-9]+)\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)/);
  if (m) {
    cfg = { port: Number(m[1]), token: m[2], tab: m[3], level: 'view' };
    store.set(cfg); fresh = true;
    const rest = location.hash.slice(1).split('&').filter(x => !x.startsWith('lb-bridge=')).join('&');
    history.replaceState(history.state, '', location.pathname + location.search + (rest ? `#${rest}` : ''));
  }
}

{
  // the helper's fixed port (lightbox_bridge.py; LIGHTBOX_BRIDGE_PORT there); localStorage 'lb-bridge-port' overrides it
  // for a helper on another port (tests)
  const DEFAULT_PORT = (() => { try { return Number(localStorage.getItem('lb-bridge-port')) || 47823; } catch { return 47823; } })();
  const PLUG = '<svg class="line-icon" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 22v-5"/><path d="M9 8V2"/><path d="M15 8V2"/><path d="M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z"/></svg>';
  const css = document.createElement('style');
  css.textContent = `#agentBtn[data-state="on"] .line-icon { color: #5fd0c0; } #agentBtn[data-state="wait"] .line-icon, #agentBtn[data-state="pair"] .line-icon { color: #f5a524; }
    #agentBtn[data-state="off"] .line-icon, #agentBtn[data-state="idle"] .line-icon { color: #8a8a8a; } .tb-end { gap: 8px; }
    #agentPop label { display: flex; gap: 6px; align-items: center; margin: 3px 0; color: #ddd; } #agentPop .pop-row button:disabled { opacity: .4; }
    #agentPop .pair-code { font: 600 19px ui-monospace, SFMono-Regular, Menlo, monospace; letter-spacing: 1px; color: #fff; margin: 6px 0 2px; user-select: all; }
    #agentPop .muted { color: #9a9a9a; font-size: 12px; max-width: 230px; }`;
  document.head.append(css);
  const btn = Object.assign(document.createElement('button'), { className: 'pill', id: 'agentBtn', innerHTML: PLUG });
  btn.setAttribute('aria-haspopup', 'dialog'); btn.setAttribute('aria-expanded', 'false'); btn.setAttribute('aria-label', 'Agent');
  document.querySelector('#toolbar .tb-end').prepend(btn);
  const pop = Object.assign(document.createElement('div'), { id: 'agentPop', className: 'pop' });
  pop.setAttribute('role', 'dialog'); pop.setAttribute('aria-label', 'Agent');
  document.body.append(pop);

  // state: idle (no agent), pair (showing a code, waiting for the agent), wait (connecting), on, off (token refused)
  let ws = null, state = 'idle', closedByUser = false, retry = 0, timer = null, pairing = null;
  const undoStack = []; // [{tool, view} | {tool, rows}], one step per agent action

  const TITLES = { idle: 'Agent: not connected', pair: 'Agent: waiting for the agent to use the code', wait: 'Agent: connecting…', off: 'Agent: not connected (the helper was stopped or the link is old)' };
  const setStateIcon = s => {
    state = s; btn.dataset.state = s;
    btn.title = s === 'on' ? `Agent: connected (${LEVEL_NAMES[cfg.level]})` : TITLES[s];
    if (pop.style.display === 'block') render();
  };
  function openPop() {
    render(); pop.style.display = 'block'; btn.setAttribute('aria-expanded', 'true');
    const r = btn.getBoundingClientRect();
    pop.style.left = `${Math.max(8, Math.min(r.right - pop.offsetWidth, innerWidth - pop.offsetWidth - 8))}px`; pop.style.top = `${r.bottom + 6}px`;
  }
  const closePop = () => { pop.style.display = 'none'; btn.setAttribute('aria-expanded', 'false'); };
  btn.onclick = () => (pop.style.display === 'block' ? closePop() : openPop());
  window.addEventListener('pointerdown', ev => { if (!ev.target.closest('#agentPop, #agentBtn')) closePop(); });
  window.addEventListener('keydown', ev => { if (ev.key === 'Escape') closePop(); });
  const el = (tag, props = {}) => Object.assign(document.createElement(tag), props);
  function render() {
    pop.textContent = '';
    if (state === 'idle' || state === 'off' || state === 'pair') return renderPair();
    pop.append(el('span', { className: 'pop-label', textContent: 'Agent access' }));
    for (const lv of LEVELS) {
      const r = el('input', { type: 'radio', name: 'agentLevel', value: lv, checked: cfg.level === lv });
      r.onchange = () => setLevel(lv);
      const l = document.createElement('label'); l.append(r, ` ${LEVEL_NAMES[lv]}`); pop.append(l);
    }
    const row = el('div', { className: 'pop-row' });
    const last = undoStack.at(-1);
    const undo = el('button', { textContent: 'Undo', disabled: !last, title: last ? `Undo the agent's last action (${last.tool})` : 'Nothing to undo' });
    undo.onclick = async () => { try { await undoLast(); } catch (err) { console.warn(err); } render(); };
    const disc = el('button', { textContent: 'Disconnect' });
    disc.onclick = () => { disconnect(); closePop(); };
    row.append(undo, disc); pop.append(row);
  }
  // not connected: "Connect agent" shows a code to paste into the agent chat (the agent's connect_tab tool)
  function renderPair() {
    if (!pairing) {
      const go = el('button', { textContent: 'Connect agent', title: 'Show a code (lightbox:XXX-XXX) to give to your agent (Claude Code, Codex, … with the Lightbox tools)' });
      go.onclick = () => { startPair(); render(); };
      const row = el('div', { className: 'pop-row' }); row.append(go); pop.append(row);
      return;
    }
    const text = `lightbox:${pairing.code}`; // the prefix tells any agent with the Lightbox tools what it is (connect_tab)
    pop.append(el('span', { className: 'pop-label', textContent: 'Give your agent this code' }), el('div', { className: 'pair-code', textContent: text }));
    pop.append(el('div', { className: 'muted', textContent: 'Paste it into your agent chat.' }));
    const row = el('div', { className: 'pop-row' });
    const copy = el('button', { textContent: 'Copy' });
    copy.onclick = async () => { try { await navigator.clipboard.writeText(text); copy.textContent = 'Copied'; } catch { copy.textContent = 'Select the code to copy'; } };
    const cancel = el('button', { textContent: 'Cancel' });
    cancel.onclick = () => { stopPair(); render(); };
    row.append(copy, cancel); pop.append(row);
  }
  function setLevel(lv) {
    cfg.level = lv; store.set(cfg); setStateIcon(state);
    if (ws?.readyState === 1) ws.send(JSON.stringify({ type: 'level', level: lv }));
  }
  function disconnect() { // back to "not connected" (the icon stays, to connect again)
    closedByUser = true; clearTimeout(timer); clearInterval(hbTimer);
    const old = ws; ws = null;
    try { old?.close(1000, 'disconnected by the user'); } catch { /* closed */ }
    cfg = null; store.set(null); undoStack.length = 0; setStateIcon('idle');
  }

  // Pairing (a tab the agent doesn't know): the page makes a one-time code (6 characters, shown to the user, never sent
  // anywhere else) and offers it to the helper on its fixed port, retrying every 2 s for 10 minutes (the helper may
  // only start when the agent uses the code). The helper accepts the connection only when the agent presents the same
  // code (connect_tab); it then sends the tab id and token over this socket, which becomes the tab's connection.
  const ALPHA = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  function startPair() {
    stopPair();
    const r = crypto.getRandomValues(new Uint8Array(6)), c = [...r].map(x => ALPHA[x % 32]).join('');
    pairing = { code: `${c.slice(0, 3)}-${c.slice(3)}`, until: Date.now() + 600000, sock: null, timer: null, helper: false };
    closedByUser = false; setStateIcon('pair'); pairTry();
  }
  function stopPair() {
    if (!pairing) return;
    clearTimeout(pairing.timer); const s = pairing.sock; pairing = null;
    if (s && s !== ws) try { s.close(); } catch { /* closed */ }
    if (state === 'pair') setStateIcon(cfg ? 'off' : 'idle');
  }
  function pairTry() {
    const P = pairing; if (!P) return;
    if (Date.now() > P.until) { stopPair(); return; }
    let sock;
    try { sock = new WebSocket(`ws://127.0.0.1:${DEFAULT_PORT}/page`); } catch { P.timer = setTimeout(pairTry, 2000); return; }
    P.sock = sock;
    sock.onopen = () => sock.send(JSON.stringify({ type: 'pair', code: P.code, level: 'view', url: location.href, title: document.title, ua: navigator.userAgent }));
    sock.onmessage = ev => {
      let msg; try { msg = JSON.parse(ev.data); } catch { return; }
      if (pairing !== P) return;
      if (msg.type === 'pairing') { P.helper = true; render(); return; }
      if (msg.type === 'welcome' && msg.token) { // the agent used the code: this socket is now the tab's connection
        clearTimeout(P.timer); pairing = null;
        cfg = { port: msg.port || DEFAULT_PORT, token: msg.token, tab: msg.tab, level: 'view' }; store.set(cfg);
        closedByUser = false; attach(sock); onWelcome(msg); fresh = false; openPop();
      }
    };
    sock.onclose = () => { if (pairing === P) { P.sock = null; P.helper = false; P.timer = setTimeout(pairTry, 2000); } };
  }

  // Connection: reconnects on its own (backoff 1 s .. 10 s, for as long as this tab has the token) and at once when the
  // tab becomes visible again or the network comes back. Heartbeat: the helper sends {type: 'hb'} every 15 s and the
  // page every 15 s; if nothing arrives for 50 s the connection is taken as dead and replaced (a sleeping laptop, a
  // frozen background tab, a helper that restarted).
  const HB = 15000, DEAD = 50000;
  let lastSeen = 0, hbTimer = null;
  function connect() {
    if (closedByUser || ws || !cfg) return;
    clearTimeout(timer);
    setStateIcon('wait');
    let sock;
    try { sock = new WebSocket(`ws://127.0.0.1:${cfg.port}/page`); } catch { return later(); }
    attach(sock);
    setTimeout(() => { if (ws === sock && sock.readyState === 0) { ws = null; try { sock.close(); } catch { /* */ } later(); } }, 10000);
    sock.onopen = () => { lastSeen = Date.now(); sock.send(JSON.stringify({ type: 'hello', token: cfg.token, tab: cfg.tab, level: cfg.level, url: location.href, title: document.title, ua: navigator.userAgent })); };
  }
  function onWelcome(msg) {
    retry = 0; if (msg.tab && msg.tab !== cfg.tab) { cfg.tab = msg.tab; store.set(cfg); }
    setStateIcon('on');
    clearInterval(hbTimer); hbTimer = setInterval(beat, HB);
    if (fresh) { fresh = false; openPop(); } // shown once when connecting
  }
  function attach(sock) {
    ws = sock; lastSeen = Date.now();
    if (sock.readyState === 1) { clearInterval(hbTimer); hbTimer = setInterval(beat, HB); }
    sock.onmessage = async ev => {
      lastSeen = Date.now();
      let msg; try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.type === 'hb') return;
      if (msg.type === 'welcome') return onWelcome(msg);
      if (msg.type === 'call') { const res = await run(msg.tool, msg.args || {}); if (ws === sock && sock.readyState === 1) sock.send(JSON.stringify({ type: 'result', id: msg.id, ...res })); }
    };
    sock.onclose = ev => {
      if (ws !== sock) return; // an old connection that was already replaced
      ws = null; clearInterval(hbTimer);
      if (closedByUser) return;
      if (ev.code === 4001) { setStateIcon('off'); return; }
      setStateIcon('wait'); later();
    };
  }
  function beat() {
    if (!ws || ws.readyState !== 1) return;
    if (Date.now() - lastSeen > DEAD) { drop(); return; }
    try { ws.send('{"type":"hb"}'); } catch { drop(); }
  }
  function drop() { // the connection is dead without a close event: forget it and reconnect now
    const old = ws; ws = null; clearInterval(hbTimer);
    try { old?.close(); } catch { /* closed */ }
    if (!closedByUser) { setStateIcon('wait'); retry = 0; connect(); }
  }
  const later = () => { clearTimeout(timer); timer = setTimeout(connect, Math.min(10000, 1000 * 2 ** retry++)); };
  const wake = () => { // back from the background / sleep / offline: check at once
    if (closedByUser || !cfg || state === 'off') return;
    if (!ws) { retry = 0; connect(); } else if (ws.readyState === 1 && Date.now() - lastSeen > DEAD) drop();
  };
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') wake(); });
  window.addEventListener('online', wake);
  window.addEventListener('pageshow', ev => { if (ev.persisted) wake(); });

  // 2. the tools: level check, then window.qcViewer; mutating calls get an undo step
  const V = () => window.qcViewer;
  const brief = st => ({ rules: st.rules, sort: st.sort, group: st.group, ...(st.view.best_only != null ? { best_only: st.view.best_only, score: st.score } : {}), totals: st.computed.totals });
  async function viewChange(tool, patch, pick = brief) {
    const before = V().getState({ computed: false });
    const after = await V().setState(patch);
    undoStack.push({ tool, view: before }); if (undoStack.length > 50) undoStack.shift();
    return pick(after);
  }
  async function undoLast(levelOfCaller = 'annotate') {
    const step = undoStack.at(-1);
    if (!step) throw new Error('nothing to undo');
    if (step.rows && !allowed(levelOfCaller, 'annotate')) throw new Error('the last agent action changed decisions; undoing it needs Annotate access');
    undoStack.pop();
    if (step.rows) { const ok = await V().restoreDecisions(step.rows); return { undone: step.tool, saved: ok }; }
    const { dataset, ...view } = step.view;
    const st = await V().setState(view);
    return { undone: step.tool, state: brief(st) };
  }
  const HANDLERS = {
    ping: async () => ({ ok: true, level: cfg.level, title: document.title }),
    get_state: async () => { await V().ready(); return { ...V().getState(), available: V().options(), access: cfg.level }; },
    list_sections: async () => V().sections(),
    get_section: async a => V().section(a.id),
    get_histogram: async a => V().histogram(a.metric, { bins: a.bins ?? 20, sections: a.sections ?? null }),
    screenshot: async a => V().screenshot({ maxWidth: a.max_width ?? 1280 }),
    set_state: async a => viewChange('set_state', a.state || {}, st => st),
    set_threshold: async a => {
      await V().ready();
      const opts = V().options(), rules = V().getState({ computed: false }).rules.filter(r => r.metric !== a.metric);
      const old = V().getState({ computed: false }).rules.find(r => r.metric === a.metric);
      let rule;
      if (opts.category_columns.includes(a.metric)) rule = { metric: a.metric, exclude: a.exclude || [] };
      else {
        if (a.exclude) throw new Error(`${a.metric} is a number: give min and/or max`);
        const keep = [a.min ?? null, a.max ?? null];
        rule = { metric: a.metric, keep, dir: keep[0] != null && keep[1] != null ? 'both' : keep[1] != null ? 'above' : 'below' };
      }
      const idx = V().getState({ computed: false }).rules.findIndex(r => r.metric === a.metric);
      if (old) rules.splice(idx, 0, { ...old, ...rule }); else rules.push(rule);
      return viewChange('set_threshold', { rules }, st => ({ rule: st.rules.find(r => r.metric === a.metric), ...brief(st) }));
    },
    remove_rule: async a => {
      const rules = V().getState({ computed: false }).rules;
      if (!rules.some(r => r.metric === a.metric)) throw new Error(`no rule for ${a.metric}`);
      return viewChange('remove_rule', { rules: rules.filter(r => r.metric !== a.metric) });
    },
    sort_by: async a => viewChange('sort_by', { sort: { by: a.by, metric: a.metric, dir: a.dir } }, st => ({ sort: st.sort, order: st.computed.order.slice(0, 50) })),
    select_section: async a => viewChange('select_section', { selected: a.id ?? null, ...(a.info ? { view: { info: true } } : {}) }, st => ({ selected: st.selected })),
    group_by: async a => viewChange('group_by', { group: a.levels || [] }, st => ({ group: st.group })),
    set_layer: async a => {
      const layers = {};
      if (a.dapi != null) layers.dapi = a.dapi;
      if (a.excluded != null) layers.excluded = a.excluded;
      if (a.colour !== undefined) layers.colour = a.colour && a.colour !== 'none' ? (typeof a.colour === 'string' ? { kind: a.colour.split(':')[0], name: a.colour.slice(a.colour.indexOf(':') + 1) } : a.colour) : null;
      return viewChange('set_layer', { layers }, st => ({ layers: st.layers }));
    },
    add_plot: async a => {
      const st = V().getState({ computed: false });
      if (a.type === 'filter') {
        if (!a.metric) throw new Error('add_plot filter: give a metric');
        if (st.rules.some(r => r.metric === a.metric)) return { note: `a Filter cells plot for ${a.metric} exists`, rules: st.rules };
        return viewChange('add_plot', { rules: [...st.rules, { metric: a.metric, keep: [null, null] }] });
      }
      if (a.type === 'overview') {
        return viewChange('add_plot', { charts: [...st.charts.map(({ id: _i, ...c }) => c), { x: a.x, y: a.y, color: a.color, best: a.best, thresholds: a.thresholds }] }, s => ({ charts: s.charts }));
      }
      throw new Error('add_plot type: filter or overview');
    },
    set_tiles_per_row: async a => viewChange('set_tiles_per_row', { view: { tiles_per_row: a.n } }, st => ({ view: st.view })),
    set_best: async a => {
      const patch = {};
      if (a.best_only != null) patch.view = { best_only: a.best_only };
      if (a.score_by) patch.score = { by: a.score_by, metric: a.score_metric ?? null };
      return viewChange('set_best', patch, st => ({ best_only: st.view.best_only, score: st.score, best: st.computed.best, totals: st.computed.totals }));
    },
    undo: async () => undoLast(cfg.level),
    set_decision: async a => {
      const before = V().getDecisions().rows;
      const r = await V().decide({ sections: a.sections, action: a.action, segmentation: a.segmentation ?? null });
      if (r.done) { undoStack.push({ tool: 'set_decision', rows: before }); if (undoStack.length > 50) undoStack.shift(); }
      return r;
    },
  };
  // calls can arrive before main.js has started (e.g. open_lightbox's initial view): wait for window.qcViewer
  async function viewerReady() {
    for (let i = 0; !window.qcViewer && i < 600; i++) await new Promise(r => setTimeout(r, 100));
    if (!window.qcViewer) throw new Error('Lightbox has not finished loading');
    await window.qcViewer.ready();
  }
  async function run(tool, args) {
    const need = TOOL_LEVEL[tool];
    if (!need || !HANDLERS[tool]) return { ok: false, error: `unknown tool ${tool}` };
    if (!allowed(cfg.level, need)) return { ok: false, error: `${tool} needs ${LEVEL_NAMES[need]} access; the user gave ${LEVEL_NAMES[cfg.level]} (they can change it with the plug icon in Lightbox's top bar)` };
    try { await viewerReady(); const result = await HANDLERS[tool](args); if (pop.style.display === 'block') render(); return { ok: true, result }; }
    catch (err) { return { ok: false, error: String(err?.message || err) }; }
  }

  if (cfg) { setStateIcon('wait'); connect(); } else setStateIcon('idle');
}
