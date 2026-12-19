#!/usr/bin/env node
// Frames UI test screenshots as the cards the README tour shows: bands of a screenshot stacked,
// scaled to the width the picture already has (720 px for a new one, 1600 for a new wide one), 24 px corners, a soft shadow and 40 px
// of transparent margin.
//
//   npm run build && npm run test:ui     # fresh screenshots in test-results/ui/
//   node scripts/frame-pictures.mjs      # every picture in docs/images/readme/sources.json
//   node scripts/frame-pictures.mjs steps welcome
//   node scripts/frame-pictures.mjs --features          # the feature gallery (docs/images/features)
//   node scripts/frame-pictures.mjs --features --out=/tmp/check   # write elsewhere, to compare
//
// sources.json maps a picture to its screenshot and the bands of it to keep, top to bottom, in
// CSS pixels (the screenshots are taken at 2x): { "steps": { "screenshot": "76-steps-folded",
// "keep": [[0, 32], [232, 820]] } }. Leaving out "keep" keeps the whole screenshot. Two bands
// make a shorter window out of a taller one: keep the header, drop the band under it, keep the
// rest, which is what a shorter window shows when the chat is scrolled to the bottom.
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import puppeteer from 'puppeteer-core';

const root = path.resolve(import.meta.dirname, '..');
const shots = path.join(root, 'test-results', 'ui');
// --features frames the feature gallery (docs/images/features) instead; its sources.json gives a
// slice of the screenshot's height as fractions: { "screenshot": "…", "from": 0.3, "to": 1 }.
const args = process.argv.slice(2);
const set = args.includes('--features') ? 'features' : 'readme';
const outArg = args.find((a) => a.startsWith('--out='));
const dir = path.join(root, 'docs', 'images', set);
const out = outArg ? path.resolve(outArg.slice(6)) : dir;
const sources = JSON.parse(readFileSync(path.join(dir, 'sources.json'), 'utf8'));
const wanted = args.filter((a) => !a.startsWith('--'));
for (const name of wanted) if (!sources[name]) throw new Error(`${name} is not in docs/images/${set}/sources.json`);

const chrome = [process.env.CHROME_BIN, '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'].find((p) => p && existsSync(p));
if (!chrome) throw new Error('Chrome not found. Set CHROME_BIN.');
const browser = await puppeteer.launch({ executablePath: chrome, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
const page = await browser.newPage();
await page.setViewport({ width: 2000, height: 2000, deviceScaleFactor: 1 });

const scale = 2; // the UI tests take their screenshots at device scale 2
const margin = 40;
for (const [name, src] of Object.entries(sources)) {
  if (wanted.length && !wanted.includes(name)) continue;
  const file = path.join(shots, `${src.screenshot}.png`);
  if (!existsSync(file)) throw new Error(`${src.screenshot}.png is missing: run npm run build && npm run test:ui first`);
  const data = `data:image/png;base64,${readFileSync(file).toString('base64')}`;
  // A picture keeps the width it has (a wide one is 1400 or 1600 px); a new one is 720 px wide,
  // or 1600 when its screenshot is wider than 600 CSS pixels (an editor tab, the wide agent map).
  const existing = path.join(dir, `${name}.png`);
  const cssWidth = readFileSync(file).readUInt32BE(16) / scale;
  const width = src.width ?? (existsSync(existing) ? readFileSync(existing).readUInt32BE(16) - 2 * margin : cssWidth > 600 ? 1600 : 720);
  const size = await page.evaluate(
    async ({ data, keep, from, to, width, margin, scale }) => {
      const img = new Image();
      img.src = data;
      await img.decode();
      const full = img.naturalHeight / scale;
      const bands = keep ?? (from !== undefined ? [[from * full, to * full]] : [[0, full]]);
      const factor = width / img.naturalWidth;
      const parts = bands
        .map(([from, to]) => {
          const h = (to - from) * scale * factor;
          return `<div style="height:${h}px;background:url(${data}) 0 ${-from * scale * factor}px / ${width}px auto no-repeat"></div>`;
        })
        .join('');
      document.body.style.margin = '0';
      document.body.style.background = 'transparent';
      document.body.innerHTML = `<div id="frame" style="display:inline-block;padding:${margin}px"><div style="width:${width}px;border-radius:24px;overflow:hidden;box-shadow:0 6px 28px rgba(0,0,0,.32)">${parts}</div></div>`;
      const r = document.getElementById('frame').getBoundingClientRect();
      return { width: Math.round(r.width), height: Math.round(r.height) };
    },
    { data, keep: src.keep, from: src.from, to: src.to, width, margin, scale },
  );
  if (size.height > 2000) await page.setViewport({ width: 2000, height: size.height, deviceScaleFactor: 1 });
  await page.screenshot({ path: path.join(out, `${name}.png`), clip: { x: 0, y: 0, ...size }, omitBackground: true });
  console.log(`${name}.png  ${size.width} × ${size.height}  from ${src.screenshot}`);
}
await browser.close();
