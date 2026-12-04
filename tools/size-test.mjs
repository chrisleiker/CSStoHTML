// Size test: how many bytes and requests each page costs before and after
// RetroProxy. "Original" is the live site in modern Chromium (bytes as sent
// over the network, so usually gzip/brotli-compressed). "RetroProxy" is what
// the old browser receives from the proxy (gzip-compressed HTML/CSS, as
// Netscape 7 asks for).
//
// Usage: node tools/size-test.mjs [url ...]
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import http from 'node:http';
import zlib from 'node:zlib';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'test-results');
const PORT = 8098;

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

const kb = (n) => (n / 1024).toFixed(0) + ' KB';
const mb = (n) => (n >= 1024 * 1024 ? (n / 1024 / 1024).toFixed(1) + ' MB' : kb(n));

async function measureOriginal(browser, url) {
  const ctx = await browser.newContext({ viewport: { width: 1024, height: 768 } });
  const page = await ctx.newPage();
  let total = 0;
  let requests = 0;
  const byType = {};
  const pending = [];
  page.on('requestfinished', (req) =>
    pending.push(
      req.sizes().then((s) => {
        const n = s.responseBodySize + s.responseHeadersSize;
        total += n;
        requests++;
        const t = req.resourceType();
        byType[t] = (byType[t] || 0) + n;
      }, () => {})
    )
  );
  let html = 0;
  try {
    const res = await page.goto(url, { waitUntil: 'load', timeout: 60000 });
    html = res ? (await res.body()).length : 0;
    await page.waitForTimeout(4000);
  } catch {}
  await Promise.all(pending);
  await ctx.close();
  return { total, requests, html, scripts: byType.script || 0, css: byType.stylesheet || 0 };
}

async function measureProxied(browser, url) {
  const ctx = await browser.newContext({ viewport: { width: 1024, height: 768 }, javaScriptEnabled: false });
  let total = 0;
  let requests = 0;
  let html = 0;
  const target = url.replace(/^https:/, 'http:');
  await ctx.route('**/*', (route) => {
    const req = route.request();
    const u = req.url().replace(/^https:/, 'http:');
    const headers = { ...req.headers(), 'accept-encoding': 'gzip, deflate' }; // what Netscape 7 sends
    delete headers.host;
    return new Promise((resolve) => {
      const r = http.request({ host: '127.0.0.1', port: PORT, method: req.method(), path: u, headers, timeout: 60000 }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const body = Buffer.concat(chunks);
          const hdrBytes = Object.entries(res.headers).reduce((a, [k, v]) => a + k.length + String(v).length + 4, 20);
          total += body.length + hdrBytes;
          requests++;
          if (req.isNavigationRequest() && !html) html = body.length;
          const h = {};
          for (const [k, v] of Object.entries(res.headers)) h[k] = Array.isArray(v) ? v.join('\n') : v;
          let plain = body;
          if (h['content-encoding'] === 'gzip') {
            plain = zlib.gunzipSync(body);
            delete h['content-encoding'];
            h['content-length'] = String(plain.length);
          }
          route.fulfill({ status: res.statusCode, headers: h, body: plain }).then(resolve, resolve);
        });
      });
      r.on('error', () => route.abort().then(resolve, resolve));
      r.on('timeout', () => r.destroy());
      const b = req.postDataBuffer();
      if (b) r.write(b);
      r.end();
    });
  });
  const page = await ctx.newPage();
  try {
    await page.goto(target, { waitUntil: 'load', timeout: 90000 });
  } catch {}
  await ctx.close();
  return { total, requests, html };
}

async function waitForProxy() {
  for (let i = 0; i < 50; i++) {
    const ok = await new Promise((r) => http.get(`http://127.0.0.1:${PORT}/`, () => r(true)).on('error', () => r(false)));
    if (ok) return;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('RetroProxy did not start');
}

fs.mkdirSync(OUT, { recursive: true });
const proxy = spawn(process.execPath, [path.join(ROOT, 'src/server.js')], {
  env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1' },
  stdio: ['ignore', fs.openSync(path.join(OUT, 'size-proxy.log'), 'w'), 'inherit'],
});

const rows = [];
try {
  await waitForProxy();
  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  for (const url of SITES) {
    console.log('Measuring', url);
    const o = await measureOriginal(browser, url);
    const p = await measureProxied(browser, url);
    rows.push({ url, o, p });
  }
  await Promise.race([browser.close(), new Promise((r) => setTimeout(r, 5000))]);
} finally {
  proxy.kill('SIGKILL');
}

const lines = [
  '| Site | Original total | Requests | of which JS | Original HTML | RetroProxy total | Requests | RetroProxy HTML | Total change |',
  '|---|---|---|---|---|---|---|---|---|',
];
for (const { url, o, p } of rows) {
  const change = o.total ? (((p.total - o.total) / o.total) * 100).toFixed(0) + '%' : 'n/a';
  lines.push(
    `| ${url.replace(/^https:\/\//, '')} | ${mb(o.total)} | ${o.requests} | ${mb(o.scripts)} | ${kb(o.html)} | ${mb(p.total)} | ${p.requests} | ${kb(p.html)} | ${change} |`
  );
}
const md = lines.join('\n') + '\n';
fs.writeFileSync(path.join(OUT, 'sizes.md'), md);
console.log('\n' + md);
process.exit(0);
