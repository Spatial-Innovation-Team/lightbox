// End-to-end test of the agent bridge: the helper + its MCP server (scripts/lightbox_bridge.py mcp) + a Lightbox page in
// headless Chromium (Playwright). Starts its own helper with LIGHTBOX_HOME = a temporary folder (~/.lightbox is not touched).
//
//   node scripts/test_bridge.mjs <lightbox index.html URL or samplesheet.csv> [--metric M] [--min 0.5] [--annotate] [--shots dir]
//   (a server that needs the token: give its link, http://localhost:<port>/<site>/index.html#lb-token=<token>)
//
// --annotate also writes decisions (apply_rule, then undo): ONLY on a test site, never on pages people use.
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const argv = process.argv.slice(2), opt = k => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : null; };
const target = argv[0], annotate = argv.includes('--annotate'), shots = opt('--shots');
if (!target) { console.error('usage: node scripts/test_bridge.mjs <url | samplesheet> [--metric M] [--min v] [--annotate] [--shots dir]'); process.exit(2); }
const here = dirname(fileURLToPath(import.meta.url));
const home = mkdtempSync(join(tmpdir(), 'lbtest-'));
// its own port (not the default one a real helper uses) and a fast heartbeat
const env = { LIGHTBOX_BRIDGE_PORT: '47899', LIGHTBOX_BRIDGE_HEARTBEAT: '2', ...process.env, LIGHTBOX_HOME: home };
const python = process.env.PYTHON || 'python3';
const bridge = process.env.LIGHTBOX_BRIDGE || join(here, 'lightbox_bridge.py'); // when this file is copied next to node_modules
if (shots) mkdirSync(shots, { recursive: true });

// --- a tiny MCP client (newline-delimited JSON-RPC over the server's stdio) ---
function mcpSession() {
  const proc = spawn(python, [bridge, 'mcp'], { env, stdio: ['pipe', 'pipe', 'inherit'] });
  let buf = '', nextId = 1; const waiting = new Map();
  proc.stdout.on('data', d => { buf += d; let k; while ((k = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, k); buf = buf.slice(k + 1); if (!line.trim()) continue; const m = JSON.parse(line); waiting.get(m.id)?.(m); waiting.delete(m.id); } });
  const rpc = (method, params) => new Promise(res => { const id = nextId++; waiting.set(id, res); proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); });
  return { proc, rpc };
}
const { proc: mcp, rpc } = mcpSession();
const log = [];
async function tool(name, args = {}, { expectError = false } = {}) {
  const t0 = Date.now(), m = await rpc('tools/call', { name, arguments: args });
  const r = m.result, text = r.content.find(c => c.type === 'text')?.text, ms = Date.now() - t0;
  log.push({ tool: name, args, ms, error: r.isError ? text : undefined });
  if (!!r.isError !== expectError) throw new Error(`${name}(${JSON.stringify(args)}) ${r.isError ? 'failed' : 'should have failed'}: ${text?.slice(0, 400)}`);
  if (r.isError) return text;
  const img = r.content.find(c => c.type === 'image');
  return img ? { image: img, text } : JSON.parse(text);
}
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) process.exitCode = 1; };
const poll = async (fn, ms = 60000) => { const t = Date.now(); while (Date.now() - t < ms) { const v = await fn(); if (v) return v; await new Promise(r => setTimeout(r, 300)); } return null; };

const browser = await chromium.launch();
try {
  const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test_bridge', version: '1' } });
  mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  check(init.result?.serverInfo?.name === 'lightbox', `MCP initialize (${init.result?.protocolVersion})`);
  check(/lightbox:[A-Z]{3}-[0-9]{3}/.test(init.result?.instructions) && /connect_tab/.test(init.result.instructions) && /open_lightbox/.test(init.result.instructions),
        'initialize: instructions say what to do with a pasted lightbox:XXX-XXX code (connect_tab) and a URL (open_lightbox)');
  const tools = (await rpc('tools/list', {})).result.tools;
  check(tools.length >= 19, `tools/list: ${tools.length} tools`);

  const opened = await tool('open_lightbox', { target, browser: 'none', wait: 0 });
  check(/[#&]lb-bridge=\d+\.[\w-]+\.\w+$/.test(opened.open_this), 'open_lightbox gives the URL with the bridge parameters');
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  const errors = []; page.on('pageerror', e => errors.push(String(e))); page.on('dialog', d => d.accept());
  await page.goto(opened.open_this);
  const tab = await poll(async () => (await tool('list_tabs')).find(t => t.tab === opened.tab));
  check(!!tab, `the page connected (${tab?.browser}, access ${tab?.access})`);
  check(!page.url().includes('lb-bridge'), `bridge parameters removed from the address bar (${page.url().split('#')[0]})`);
  check(await page.evaluate(() => !!sessionStorage.getItem('lb-bridge')), 'kept in sessionStorage');
  check(await page.locator('#agentPop').isVisible(), 'access popover shown once on connecting');
  if (shots) await page.screenshot({ path: join(shots, 'agent_connected.png') });
  await page.keyboard.press('Escape');

  // --- Read ---
  const st = await tool('get_state');
  check(st.access === 'view' && st.version === 1, `get_state: version ${st.version}, access ${st.access}, ${st.computed.totals.sections} tiles, ${st.computed.totals.cells} cells`);
  const metric = opt('--metric') || st.available.metrics.find(m => /hqcr/.test(m)) || st.available.metrics[0];
  const hist = await tool('get_histogram', { metric, bins: 10 });
  check(hist.bins.length === 10 && hist.cells > 0, `get_histogram ${metric}: median ${hist.quantiles.all.p50}, range ${hist.range}`);
  const shot = await tool('screenshot', { max_width: 800 });
  check(shot.image?.mimeType === 'image/jpeg' && shot.image.data.length > 1000, `screenshot ${shot.text}`);

  // --- View ---
  const min = Number(opt('--min') || hist.quantiles.all.p25);
  const thr = await tool('set_threshold', { metric, min });
  check(Math.abs(thr.rule.keep[0] - min) <= (hist.range[1] - hist.range[0]) / 999 && thr.rule.keep[1] == null && thr.totals.excluded > 0,
        `set_threshold ${metric} >= ${min}: applied keep ${JSON.stringify(thr.rule.keep)}, ${thr.totals.pct_excluded} % excluded`);
  const pageRule = await page.evaluate(m => window.qcViewer.getState({ computed: false }).rules.find(r => r.metric === m), metric);
  check(pageRule?.keep[0] === thr.rule.keep[0], 'the page shows the same rule');
  const secs = await tool('list_sections');
  check(secs.length === st.computed.totals.sections && secs.every(s => s.median_kept?.[metric] == null || s.median_kept[metric] >= thr.rule.keep[0]),
        `list_sections: ${secs.length} tiles, medians over kept cells >= threshold`);
  const seg = st.available.several_segmentations;
  const sorted = await tool('sort_by', seg ? { by: 'score', dir: 'desc' } : { by: 'pct_excluded', dir: 'desc' });
  check(sorted.sort.by === (seg ? 'score' : 'pct_excluded'), `sort_by: first ${sorted.order.slice(0, 3).join(', ')}`);
  check((await page.evaluate(() => location.search)).includes('sort='), 'the sort is in the page URL');
  const one = await tool('get_section', { id: secs[0].object || secs[0].id });
  check(one.length >= 1 && one[0].cells > 0, `get_section ${secs[0].object || secs[0].id}: ${one.length} tile(s)`);
  await tool('select_section', { id: secs[0].id, info: true });
  check(await page.evaluate(() => window.qcViewer.getState({ computed: false }).selected) === secs[0].id, 'select_section');
  const g = await tool('group_by', { levels: [seg ? 'segmentation' : st.available.group_columns.at(-1)] });
  check(g.group.length === 1, `group_by ${g.group}`);
  await tool('set_layer', { dapi: false });
  check(await page.evaluate(() => !document.getElementById('showDapi').checked), 'set_layer: DAPI off (checkbox follows)');
  await tool('set_tiles_per_row', { n: 3 });
  const ov = await tool('add_plot', { type: 'overview', x: 'pct_excluded', y: `median:${metric}` });
  check(ov.charts.length === 1, 'add_plot overview');
  if (seg) {
    const b = await tool('set_best', { best_only: true });
    check(b.best_only === true && b.best.length === new Set(secs.map(s => s.object)).size, `set_best: best only, best = ${b.best.join(', ')}`);
    const u = await tool('undo');
    check(u.undone === 'set_best' && u.state.best_only === false, 'undo: best only back off');
  }
  // --- thresholds are stable: value -> bucket -> value round-trips (get_state rounds to 6 digits) ---
  const keepOf = s => s.rules.find(r => r.metric === metric)?.keep;
  const keep0 = keepOf(await tool('get_state'));
  const other2 = st.available.metrics.find(m => m !== metric);
  if (other2) {
    await tool('add_plot', { type: 'filter', metric: other2 });
    const oh = await tool('get_histogram', { metric: other2, bins: 4 });
    await tool('set_threshold', { metric: other2, min: oh.quantiles.all.p25 });
  }
  const rulesOf = s => JSON.stringify(s.rules.map(r => [r.metric, r.keep]));
  const before5 = rulesOf(await tool('get_state'));
  for (let i = 0; i < 5; i++) { const s = await tool('get_state'); await tool('set_state', { state: { rules: s.rules } }); }
  const after5 = rulesOf(await tool('get_state'));
  check(after5 === before5 && keepOf(await tool('get_state'))[0] === keep0[0], `rules re-applied 5x after add_plot + a threshold on ${other2}: unchanged ${after5}`);
  let drift = 0, n = 0; const moved = [];
  for (const m of st.available.metrics.slice(0, 5)) {
    const hm = await tool('get_histogram', { metric: m, bins: 2 });
    if (!hm.range || hm.range[1] <= hm.range[0]) continue;
    for (let i = 0; i < 15; i++) {
      const v = hm.range[0] + (hm.range[1] - hm.range[0]) * (i + 0.37) / 15;
      const a = (await tool('set_threshold', { metric: m, min: v })).rule.keep[0];
      if (a == null) continue;
      const b = (await tool('set_threshold', { metric: m, min: a })).rule.keep[0];
      n++; if (b !== a) { drift++; if (moved.length < 3) moved.push(`${m} ${a} -> ${b}`); }
    }
    if (m !== metric) await tool('remove_rule', { metric: m });
  }
  check(n > 20 && drift === 0, `set_threshold with its own returned value is idempotent (${n} values over ${Math.min(5, st.available.metrics.length)} metrics, ${drift} moved ${moved.join('; ')})`);
  await tool('set_threshold', { metric, min: keep0[0] });

  const bad = await tool('set_threshold', { metric: 'no_such_metric', min: 1 }, { expectError: true });
  check(/unknown metric/.test(bad), 'unknown metric: a clear error');
  if (shots) { await page.waitForTimeout(800); await page.screenshot({ path: join(shots, 'agent_view.png') }); }

  // --- access levels, enforced in the page ---
  await page.click('#agentBtn'); await page.check('#agentPop input[value="read"]');
  const denied = await tool('set_tiles_per_row', { n: 4 }, { expectError: true });
  check(/needs Read \+ View/.test(denied), 'Read: a View tool is refused by the page');
  check((await tool('list_tabs')).find(t => t.tab === opened.tab)?.access === 'read', 'the helper sees the level change');
  await page.check('#agentPop input[value="view"]'); await page.keyboard.press('Escape');
  const noAnn = await tool('set_decision', { action: 'exclude', sections: [secs[0].object || secs[0].id] }, { expectError: true });
  check(/needs Read \+ View \+ Annotate/.test(noAnn), 'Read + View: set_decision is refused');

  if (annotate) {
    await page.click('#agentBtn'); await page.check('#agentPop input[value="annotate"]'); await page.keyboard.press('Escape');
    const before = await page.evaluate(() => window.qcViewer.getDecisions().rows);
    const id = secs[0].object || secs[0].id;
    const d = await tool('set_decision', { action: 'apply_rule', sections: [id], ...(seg ? { segmentation: secs[0].segmentation } : {}) });
    check(d.done && d.saved && d.rows.some(r => r.rule_set.startsWith('filter/')), `set_decision apply_rule ${id}: ${JSON.stringify(d.rows)}`);
    const u = await tool('undo');
    const after = await page.evaluate(() => window.qcViewer.getDecisions().rows);
    check(u.undone === 'set_decision' && JSON.stringify(after) === JSON.stringify(before), 'undo: decisions back as before (saved)');
  }

  // --- open_lightbox with an initial view (second tab): applied as soon as the page connects ---
  {
    const view = { rules: [{ metric, keep: [keep0[0], null] }], view: { tiles_per_row: 2 } };
    const p2 = await ctx.newPage(); p2.on('pageerror', e => errors.push(String(e)));
    const o2 = await tool('open_lightbox', { target, browser: 'none', wait: 0, view });
    await p2.goto(o2.open_this);
    const s2 = await poll(async () => { try { const s = await tool('get_state', { tab: o2.tab }); return s.view.tiles_per_row === 2 && keepOf(s) ? s : null; } catch { return null; } });
    check(!!s2 && keepOf(s2)[0] === keep0[0], `open_lightbox view: applied when the page connected (${JSON.stringify(s2 && keepOf(s2))}, ${s2?.view.tiles_per_row} per row)`);
    // the view shows while set_state is still finishing; its undo step exists once set_state has returned
    const u2 = await poll(async () => { try { return await tool('undo', { tab: o2.tab }); } catch { return null; } }, 30000) || {};
    check(u2.undone === 'set_state', 'the initial view is one undo step');
    await p2.close();
  }

  // --- heartbeat and reconnect: a frozen tab stays connected; a killed helper comes back and the tab reconnects ---
  const cdp = await ctx.newCDPSession(page);
  await cdp.send('Page.setWebLifecycleState', { state: 'frozen' }); await page.waitForTimeout(15000);
  await cdp.send('Page.setWebLifecycleState', { state: 'active' });
  check(!!await poll(async () => { try { return (await tool('get_state', { tab: opened.tab })).version === 1; } catch { return false; } }, 30000), 'frozen for 15 s (heartbeat every 2 s): connected again / still');
  const pid = JSON.parse(readFileSync(join(home, 'bridge.json'), 'utf8')).pid;
  process.kill(pid, 'SIGKILL');
  await new Promise(r => setTimeout(r, 1000));
  const back = await poll(async () => (await tool('list_tabs')).find(t => t.tab === opened.tab), 60000); // list_tabs restarts the helper
  const pid2 = JSON.parse(readFileSync(join(home, 'bridge.json'), 'utf8')).pid;
  check(!!back && pid2 !== pid, `helper killed (pid ${pid}) and restarted (pid ${pid2}): the tab reconnected by itself (same id ${back?.tab})`);
  check((await tool('get_state', { tab: opened.tab })).version === 1, 'calls work again after the restart');

  // --- reload reconnects; a wrong token is refused; disconnect ---
  await page.reload();
  check(!!await poll(async () => (await tool('list_tabs')).some(t => t.tab.startsWith(opened.tab))), 'a reload reconnects (sessionStorage)');
  const port = opened.open_this.match(/lb-bridge=(\d+)/)[1];
  const code = await page.evaluate(p => new Promise(res => { const w = new WebSocket(`ws://127.0.0.1:${p}/page`); w.onopen = () => w.send(JSON.stringify({ type: 'hello', token: 'wrong', tab: 'x' })); w.onclose = e => res(e.code); }), port);
  check(code === 4001, `a wrong token is refused (close code ${code})`);
  const other = await ctx.newPage();
  const refused = await other.evaluate(p => new Promise(res => { const w = new WebSocket(`ws://127.0.0.1:${p}/page`); w.onopen = () => res('open'); w.onerror = () => res('refused'); }), port).catch(() => 'n/a');
  check(refused === 'refused', `a page from another origin (about:blank) can't connect: ${refused}`);
  await other.close();
  await page.click('#agentBtn'); await page.click('#agentPop button:has-text("Disconnect")');
  check(!!await poll(async () => !(await tool('list_tabs')).some(t => t.tab.startsWith(opened.tab)), 5000), 'Disconnect: the tab is gone from the helper');
  check(await page.getAttribute('#agentBtn', 'data-state') === 'idle' && await page.evaluate(() => !sessionStorage.getItem('lb-bridge')), 'Disconnect: back to "not connected" (grey plug), sessionStorage cleared');

  // --- a tab the agent didn't open: "Connect agent" shows a code, connect_tab(code) connects it (no reload) ---
  const plain = opened.url; // the Lightbox URL without the bridge parameters
  const pairPage = async () => {
    const p = await ctx.newPage(); p.on('pageerror', e => errors.push(String(e)));
    await p.addInitScript(port => localStorage.setItem('lb-bridge-port', port), env.LIGHTBOX_BRIDGE_PORT);
    await p.goto(plain); await p.waitForSelector('#agentBtn'); if (shots) await p.waitForTimeout(5000);
    return p;
  };
  const showCode = async p => {
    await p.click('#agentBtn'); await p.click('#agentPop button:has-text("Connect agent")');
    return (await p.textContent('#agentPop .pair-code')).trim();
  };
  const p3 = await pairPage();
  check(await p3.getAttribute('#agentBtn', 'data-state') === 'idle', 'a Lightbox tab without the bridge parameters: grey plug icon');
  const pcode = await showCode(p3);
  check(/^lightbox:[A-Z2-9]{3}-[A-Z2-9]{3}$/.test(pcode), `Connect agent shows a code (${pcode})`);
  if (shots) await p3.screenshot({ path: join(shots, 'agent_pair_code.png') });
  const wrong = await tool('connect_tab', { code: pcode === 'lightbox:AAA-AAA' ? 'lightbox:BBB-BBB' : 'lightbox:AAA-AAA', wait: 1 }, { expectError: true });
  check(/no Lightbox tab is showing the code/.test(wrong), 'a wrong code is refused');
  await p3.waitForTimeout(2500); // the page offers its code to the helper (every 2 s until it is there)
  const nav0 = await p3.evaluate(() => performance.getEntriesByType('navigation').length + ':' + performance.timeOrigin);
  const ct = await tool('connect_tab', { code: ` LightBox: ${pcode.slice(9, 12).toLowerCase()} ${pcode.slice(13)} ` }); // prefix, case and spaces tolerated
  check(!!ct.tab && ct.access === 'view', `connect_tab: tab ${ct.tab} connected (${ct.url})`);
  check(!!await poll(async () => (await p3.getAttribute('#agentBtn', 'data-state')) === 'on', 10000), 'the page shows "connected" (no reload)');
  check(await p3.evaluate(() => performance.getEntriesByType('navigation').length + ':' + performance.timeOrigin) === nav0, 'no reload happened');
  await tool('set_tiles_per_row', { tab: ct.tab, n: 2 });
  check(await p3.evaluate(() => window.qcViewer.getState({ computed: false }).view.tiles_per_row) === 2, 'the agent changes the paired tab');
  check(/needs Read \+ View \+ Annotate/.test(await tool('set_decision', { tab: ct.tab, action: 'exclude', sections: ['x'] }, { expectError: true })), 'paired tab: Read + View by default (Annotate refused)');
  const again = await tool('connect_tab', { code: pcode, wait: 1 }, { expectError: true });
  check(/no Lightbox tab is showing/.test(again), 'a code works once');
  await p3.reload();
  check(!!await poll(async () => (await tool('list_tabs')).some(t => t.tab === ct.tab)), 'the paired tab reconnects after a reload');
  if (shots) { await p3.waitForTimeout(5000); await p3.click('#agentBtn'); await p3.screenshot({ path: join(shots, 'agent_paired.png') }); await p3.keyboard.press('Escape'); }
  // the helper is not running yet when the user presses Connect agent: it starts when the agent uses the code
  process.kill(JSON.parse(readFileSync(join(home, 'bridge.json'), 'utf8')).pid, 'SIGKILL');
  const p4 = await pairPage();
  const code4 = await showCode(p4);
  await p4.waitForTimeout(3000);
  // a FRESH MCP session (no context) gets only the pasted text: its instructions and tool list point to connect_tab
  const fresh = mcpSession();
  const init2 = await fresh.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fresh', version: '1' } });
  const tools2 = (await fresh.rpc('tools/list', {})).result.tools;
  const pasted = await p4.evaluate(() => document.querySelector('#agentPop .pair-code').textContent); // what Copy copies
  const prefix = pasted.split(':')[0];
  const naming = tools2.filter(t => t.description.includes(`${prefix}:XXX-XXX`) || t.description.includes(`${prefix}:K7F-3QX`)).map(t => t.name);
  check(init2.result.instructions.includes('connect_tab') && JSON.stringify(naming) === '["connect_tab"]', `fresh session, pasted "${pasted}": instructions + the only tool describing that format = ${naming}`);
  const r4 = (await fresh.rpc('tools/call', { name: 'connect_tab', arguments: { code: pasted } })).result;
  const ct4 = JSON.parse(r4.content[0].text);
  check(!r4.isError && !!ct4.tab && !!await poll(async () => (await p4.getAttribute('#agentBtn', 'data-state')) === 'on', 10000), `no helper running at "Connect agent": the fresh session's connect_tab starts it and connects (${ct4.tab})`);
  fresh.proc.stdin.end();
  // the CLI takes the code without the prefix, any case
  const p5 = await pairPage(); const code5 = await showCode(p5); await p5.waitForTimeout(2500);
  const cli = await new Promise(res => { const c = spawn(python, [bridge, 'connect', code5.slice(9).toLowerCase()], { env }); let o = ''; c.stdout.on('data', d => { o += d; }); c.on('exit', k => res({ k, o })); });
  check(cli.k === 0 && /"tab"/.test(cli.o) && !!await poll(async () => (await p5.getAttribute('#agentBtn', 'data-state')) === 'on', 10000), `CLI: connect ${code5.slice(9).toLowerCase()} (no prefix, lower case) connects`);
  await p5.close();
  // a pasted Lightbox URL: open_lightbox opens that view in a new connected tab
  const viewUrl = await p3.evaluate(() => location.href);
  const o5 = await tool('open_lightbox', { target: viewUrl, browser: 'none', wait: 0 });
  check(o5.open_this.startsWith(viewUrl + (viewUrl.includes('#') ? '&' : '#') + 'lb-bridge='), `a pasted Lightbox URL opens that view (${viewUrl.split('?')[1] || 'no query'}) in a new tab`);
  await p3.close(); await p4.close();
  check(!errors.length, `no page errors ${errors.join(' | ')}`);
} catch (err) { console.error(err); process.exitCode = 1; }
finally {
  if (shots) writeFileSync(join(shots, 'bridge_calls.json'), JSON.stringify(log, null, 1));
  await browser.close();
  mcp.stdin.end();
  await new Promise(r => { const p = spawn(python, [bridge, 'stop'], { env, stdio: 'inherit' }); p.on('exit', r); });
  rmSync(home, { recursive: true, force: true });
}
