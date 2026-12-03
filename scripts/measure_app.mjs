// Measures the WebGL viewer: start-up (all sections drawn + charts), metric selection, threshold updates, memory.
// usage (needs `npm i playwright`): node scripts/measure_app.mjs <url> <tag>   (GPU=0 for software GL)
// Screenshots: <tag>_startup.png, _loaded.png, _threshold.png, _zoom.png (after '+' twice).
import { chromium } from 'playwright';
const [url = 'http://localhost:8798/index.html', tag = 'app'] = process.argv.slice(2);
const args = process.env.GPU === '0' ? [] : ['--use-angle=metal', '--enable-gpu', '--ignore-gpu-blocklist', '--enable-precise-memory-info'];
const browser = await chromium.launch({ args });
const ctx = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
const page = await ctx.newPage();
const errs = []; page.on('pageerror', e => errs.push(e.message)); page.on('console', m => { if (m.type() === 'error') errs.push(m.text()); });
let bytes = 0, reqs = 0; page.on('response', async r => { reqs++; try { bytes += (await r.body()).length; } catch {} });
await page.goto(url);
await page.waitForFunction(() => window.qcPerf?.startupMs, null, { timeout: 180000 });
const startup = await page.evaluate(() => window.qcPerf.startupMs);
const startBytes = bytes, startReqs = reqs;
await page.screenshot({ path: `${tag}_startup.png` });
// No plots at start: add a Filter cells histogram (opens the sidebar) and wait for its metric's cell data.
await page.evaluate(() => window.qcView.addPlot('hist'));
await page.waitForFunction(() => window.qcPerf.metric.length >= 1, null, { timeout: 180000 });
const m1 = await page.evaluate(() => window.qcPerf.metric[0]);
await page.waitForTimeout(500);
await page.screenshot({ path: `${tag}_loaded.png` });
// Threshold: drag the first histogram's lower threshold across 0..60 % of the range in 60 steps.
const hb = await page.locator('#plots canvas').first().boundingBox();
const nBefore = await page.evaluate(() => window.qcPerf.threshold.length);
await page.mouse.move(hb.x + 6, hb.y + hb.height / 2); await page.mouse.down();
for (let k = 1; k <= 60; k++) { await page.mouse.move(hb.x + 6 + (hb.width - 12) * 0.6 * k / 60, hb.y + hb.height / 2); await page.waitForTimeout(16); }
await page.mouse.up(); await page.waitForTimeout(500);
const thr = await page.evaluate(n => window.qcPerf.threshold.slice(n), nBefore);
await page.screenshot({ path: `${tag}_threshold.png` });
// A second metric: a second histogram (cold load of its buckets in all sections).
const before = await page.evaluate(() => window.qcPerf.metric.length);
await page.evaluate(() => window.qcView.addPlot('hist', { metric: 'transcript_counts' }));
await page.waitForFunction(n => window.qcPerf.metric.length > n, before, { timeout: 180000 });
const m2 = await page.evaluate(() => window.qcPerf.metric.at(-1));
// '+' twice: bigger tiles (photos-style zoom; the same 128² pixels drawn bigger).
await page.locator('#bigger').click(); await page.locator('#bigger').click(); await page.waitForTimeout(800);
await page.screenshot({ path: `${tag}_zoom.png` });
const report = await page.evaluate(() => window.qcPerf.report());
const q = (xs, p) => { const s = [...xs].sort((a, b) => a - b); return s.length ? +s[Math.min(s.length - 1, Math.floor(p * s.length))].toFixed(2) : null; };
console.log(JSON.stringify({
  tag, startupMs: Math.round(startup), startupMB: +(startBytes / 2 ** 20).toFixed(1), startupRequests: startReqs,
  metricDefault: { ms: Math.round(m1.ms), visibleMs: Math.round(m1.visibleMs), drawnMs: Math.round(m1.drawnMs) },
  metricSecond: { metric: m2.metric, ms: Math.round(m2.ms), visibleMs: Math.round(m2.visibleMs), drawnMs: Math.round(m2.drawnMs) },
  threshold: { steps: thr.length, updateMedianMs: q(thr.map(t => t.update), 0.5), updateP95Ms: q(thr.map(t => t.update), 0.95),
               frameMedianMs: q(thr.map(t => t.frame).filter(Boolean), 0.5), frameP95Ms: q(thr.map(t => t.frame).filter(Boolean), 0.95),
               cellsMedian: q(thr.map(t => t.cells), 0.5), cellsMax: Math.max(...thr.map(t => t.cells)) },
  memory: report.memory, totalMB: +(bytes / 2 ** 20).toFixed(1), sections: report.sections, cells: report.cells,
  errors: errs.slice(0, 5),
}, null, 1));
await browser.close();
