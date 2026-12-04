// usage (needs `npm i playwright`): node scripts/test_alignment.mjs <app dir> <tag> [route=1|0]
// route=1 serves <app dir>'s files in place of the server's (to test a local change against the served data).
// Alignment test: at several tile sizes, with only DAPI, only the excluded-cell colours or only a colour layer, every colour edge
// inside a tile must lie on a line of the tile's 128² grid (within 1 px). Both layers on the same grid -> aligned.
import { chromium } from 'playwright'; import fs from 'fs';
const [appDir, tag = 'align', route = '1'] = process.argv.slice(2);
const browser = await chromium.launch({ args: ['--use-angle=metal', '--enable-gpu', '--ignore-gpu-blocklist'] });
const ctx = await browser.newContext({ viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 1 });
if (route === '1') for (const f of ['index.html', 'main.js', 'worker.js'])
  await ctx.route(`http://localhost:8798/${f}`, r => r.fulfill({ body: fs.readFileSync(`${appDir}/${f}`), contentType: f.endsWith('.html') ? 'text/html' : 'text/javascript' }));
const page = await ctx.newPage();
await page.goto('http://localhost:8798/index.html');
await page.waitForFunction(() => window.qcPerf?.startupMs, null, { timeout: 180000 });
await page.evaluate(() => window.qcView.addPlot('hist'));                       // no plots at start: add a Filter cells histogram
await page.waitForFunction(() => window.qcPerf?.metric.length >= 1, null, { timeout: 180000 });
await page.locator('#plots canvas').first().focus(); for (let k = 0; k < 56; k++) await page.keyboard.press('Shift+ArrowRight');
const results = [];
for (const cols of [4, 3, 2, 1]) {
  await page.evaluate(n => window.qcView.cols(n), cols); await page.waitForTimeout(500);
  for (const [layer, dapi, cells, pick] of [['dapi', true, false, null], ['cells', false, true, null],
                                            ['obs transcript_counts', false, false, 'transcript_counts'], ['obs spoqc_hqcr_mean', false, false, 'spoqc_hqcr_mean']]) {
    await page.evaluate(([a, b]) => window.qcView.show(a, b), [dapi, cells]);
    await page.evaluate(name => window.qcView.colour(name ? { kind: 'obs', name } : null), pick);   // colour layer (per-pixel mean)
    if (pick) await page.waitForFunction(name => window.qcPerf.colour?.key === `obs:${name}`, pick, { timeout: 180000 });
    await page.waitForTimeout(400);
    await page.evaluate(() => { document.getElementById('overlay').style.visibility = 'hidden'; });  // names, scale bars
    const png = await page.screenshot({ path: `${tag}_c${cols}_${layer.replace(' ', '_')}.png` });
    await page.evaluate(() => { document.getElementById('overlay').style.visibility = ''; });
    const tiles = await page.evaluate(() => window.qcView.tiles());
    const r = await page.evaluate(async ({ src, tiles }) => {
      const img = new Image(); img.src = src; await img.decode();
      const c = document.createElement('canvas'); c.width = img.width; c.height = img.height;
      const g = c.getContext('2d'); g.drawImage(img, 0, 0); const d = g.getImageData(0, 0, c.width, c.height).data;
      const px = (x, y) => { const i = (y * c.width + x) * 4; return d[i] + d[i + 1] + d[i + 2]; };
      let on = 0, off = 0;
      for (const t of tiles) {
        const step = t.size / 128;
        const yTop = Math.max(t.y, 50), yBot = Math.min(t.y + t.size, c.height - 30);       // visible part, below the toolbar
        if (t.x < 0 || t.x + t.size > 1235 || yBot - yTop < 40) continue;
        const near = (v, o) => { const k = Math.round((v - o) / step); return Math.abs(o + k * step - v) <= 1.0; };
        for (let j = 0; j < 128; j += 3) {                    // rows through texel centres
          const y = Math.floor(t.y + (j + 0.5) * step); if (y < yTop || y >= yBot) continue;
          for (let x = Math.ceil(t.x) + 2; x < t.x + t.size - 2; x++) if (Math.abs(px(x, y) - px(x - 1, y)) > 6) (near(x, t.x) ? on++ : off++);
        }
        for (let i = 0; i < 128; i += 3) {                    // columns through texel centres
          const x = Math.floor(t.x + (i + 0.5) * step);
          for (let y = Math.ceil(yTop) + 2; y < yBot - 2; y++) if (Math.abs(px(x, y) - px(x, y - 1)) > 6) (near(y, t.y) ? on++ : off++);
        }
      }
      return { on, off };
    }, { src: 'data:image/png;base64,' + png.toString('base64'), tiles });
    results.push({ cols, layer, tilePx: Math.round(tiles[0]?.size), edges: r.on + r.off, onGrid: r.on + r.off ? +(100 * r.on / (r.on + r.off)).toFixed(2) : null });
  }
}
console.table(results);
fs.writeFileSync(`${tag}.json`, JSON.stringify(results));
await browser.close();
