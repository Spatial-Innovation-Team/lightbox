// Renders docs/logo/*.svg to PNG (1x and 2x) with headless Chromium. usage (needs `npm i playwright`):
//   node scripts/render_logo_png.mjs [docs/logo]
import { chromium } from 'playwright';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const dir = process.argv[2] || 'docs/logo';
const browser = await chromium.launch();
for (const f of readdirSync(dir).filter(n => n.endsWith('.svg'))) {
  const svg = readFileSync(join(dir, f), 'utf8');
  const [, w, h] = svg.match(/viewBox="0 0 ([\d.]+) ([\d.]+)"/).map(Number);
  for (const scale of [1, 2]) {
    const page = await browser.newPage({ viewport: { width: Math.ceil(w), height: Math.ceil(h) }, deviceScaleFactor: scale });
    await page.setContent(`<html><body style="margin:0;background:transparent">${svg}</body></html>`);
    const out = join(dir, f.replace(/\.svg$/, scale === 1 ? '.png' : '@2x.png'));
    await page.locator('svg').screenshot({ path: out, omitBackground: true });
    await page.close();
  }
}
await browser.close();
console.log('rendered', dir);
