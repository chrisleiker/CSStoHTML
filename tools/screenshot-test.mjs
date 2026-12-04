// Screenshot tester: loads each site twice in Chromium and saves a
// side-by-side comparison.
//
//   left:   the original site, normal Chromium
//   middle: through RetroProxy, JavaScript off (stand-in for Netscape 7)
//   right:  through RetroProxy, JavaScript and CSS off
//
// Every request from the proxied browsers goes to RetroProxy as a plain
// http:// URL, exactly as Netscape 7 would send it. (Chromium's own HTTPS
// upgrades are undone by intercepting requests and forwarding them here.)
//
// Usage: node tools/screenshot-test.mjs [url ...]
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'test-results');
// PROXY_PORT=8080 tests a RetroProxy that is already running there (for
// example the Docker container) instead of starting one from src/.
const PORT = Number(process.env.PROXY_PORT || 8099);
const EXTERNAL = Boolean(process.env.PROXY_PORT);
const W = 1024; // a typical 2003 screen width
const H = 1400; // how much of each page to capture

const SITES = process.argv.slice(2).length
  ? process.argv.slice(2)
  : [
      'https://en.wikipedia.org/wiki/Netscape_Navigator',
      'https://news.ycombinator.com/',
      'https://www.bbc.com/news',
      'https://www.craigslist.org/about/sites',
      'https://github.com/',
      'https://www.weather.gov/',
      'https://html.duckduckgo.com/html/?q=netscape+7',
      'https://www.npr.org/',
      'https://www.apple.com/',
      'https://www.amazon.com/',
      'https://www.theverge.com/',
      'https://arstechnica.com/',
      'https://daringfireball.net/',
    ];

function slug(u) {
  return u.replace(/^https?:\/\//, '').replace(/[^a-z0-9]+/gi, '_').replace(/_+$/, '').slice(0, 60);
}

// Send one browser request to RetroProxy as an absolute http:// URL.
function viaProxy(route) {
  const req = route.request();
  const url = req.url().replace(/^https:/, 'http:');
  if (!url.startsWith('http:')) return route.continue();
  const headers = { ...req.headers() };
  delete headers.host;
  return new Promise((resolve) => {
    const r = http.request(
      { host: '127.0.0.1', port: PORT, method: req.method(), path: url, headers, timeout: 45000 },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const h = {};
          for (const [k, v] of Object.entries(res.headers)) h[k] = Array.isArray(v) ? v.join('\n') : v;
          route.fulfill({ status: res.statusCode, headers: h, body: Buffer.concat(chunks) }).then(resolve, resolve);
        });
      }
    );
    r.on('error', () => route.abort().then(resolve, resolve));
    r.on('timeout', () => r.destroy());
    const body = req.postDataBuffer();
    if (body) r.write(body);
    r.end();
  });
}

async function shot(browser, url, { proxied, noCss }, file) {
  const ctx = await browser.newContext({
    viewport: { width: W, height: H },
    javaScriptEnabled: !proxied,
    userAgent: proxied ? 'Mozilla/5.0 (Windows; U; Windows NT 5.1; en-US; rv:1.4) Gecko/20030624 Netscape/7.1' : undefined,
  });
  if (proxied) await ctx.route('**/*', viaProxy);
  const page = await ctx.newPage();
  let note = '';
  try {
    await page.goto(proxied ? url.replace(/^https:/, 'http:') : url, { waitUntil: 'load', timeout: 60000 });
    await page.waitForTimeout(proxied ? 500 : 2500);
    if (noCss) {
      await page.evaluate(() => {
        document.querySelectorAll('style, link[rel~="stylesheet"]').forEach((e) => e.remove());
        document.querySelectorAll('[style]').forEach((e) => e.removeAttribute('style'));
      });
    }
  } catch (e) {
    note = e.message.split('\n')[0];
  }
  await page.screenshot({ path: file, clip: { x: 0, y: 0, width: W, height: H } }).catch(() => {});
  await ctx.close();
  return note;
}

async function compose(browser, url, files, notes, outFile) {
  const img = (f) => (fs.existsSync(f) ? `data:image/png;base64,${fs.readFileSync(f).toString('base64')}` : '');
  const cols = ['Original (modern Chromium)', 'RetroProxy output, JavaScript off', 'RetroProxy output, JavaScript + CSS off'];
  const html = `<html><body style="margin:0;font:14px Arial;background:#ddd">
  <div style="padding:8px 12px;background:#222;color:#fff;font-size:16px">${url}</div>
  <div style="display:flex;gap:8px;padding:8px">${cols
    .map(
      (c, i) => `<div style="flex:1"><div style="font-weight:bold;padding:4px 0">${c}${
        notes[i] ? ` <span style="color:#b00">(${notes[i]})</span>` : ''
      }</div><img src="${img(files[i])}" style="width:100%;border:1px solid #888;background:#fff"></div>`
    )
    .join('')}</div></body></html>`;
  const page = await browser.newPage({ viewport: { width: 1800, height: 900 } });
  await page.setContent(html);
  await page.screenshot({ path: outFile, fullPage: true });
  await page.close();
}

async function waitForProxy() {
  for (let i = 0; i < 50; i++) {
    const ok = await new Promise((r) => http.get(`http://127.0.0.1:${PORT}/`, () => r(true)).on('error', () => r(false)));
    if (ok) return;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('RetroProxy did not start');
}

fs.mkdirSync(path.join(OUT, 'raw'), { recursive: true });
const proxy = EXTERNAL
  ? null
  : spawn(process.execPath, [path.join(ROOT, 'src/server.js')], {
      env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1' },
      stdio: ['ignore', fs.openSync(path.join(OUT, 'proxy.log'), 'w'), 'inherit'],
    });

try {
  await waitForProxy();
  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  for (const url of SITES) {
    const s = slug(url);
    const files = ['original', 'proxied', 'proxied-nocss'].map((k) => path.join(OUT, 'raw', `${s}.${k}.png`));
    console.log('Testing', url);
    const notes = [
      await shot(browser, url, { proxied: false }, files[0]),
      await shot(browser, url, { proxied: true }, files[1]),
      await shot(browser, url, { proxied: true, noCss: true }, files[2]),
    ];
    await compose(browser, url, files, notes, path.join(OUT, `${s}.png`));
    notes.forEach((n, i) => n && console.log(`  [${i}] ${n}`));
  }
  await Promise.race([browser.close(), new Promise((r) => setTimeout(r, 5000))]);
  console.log('Done. Comparisons are in', OUT);
} finally {
  proxy?.kill('SIGKILL');
  process.exit(0);
}
