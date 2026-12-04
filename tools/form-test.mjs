// Form test: fills in and submits real forms through RetroProxy with
// JavaScript off (like Netscape 7), and saves a screenshot of each result.
//
// Usage: node tools/form-test.mjs
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import http from 'node:http';
import zlib from 'node:zlib';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'test-results', 'forms');
const PORT = 8097;

const TESTS = [
  {
    name: 'wikipedia-search (GET)',
    url: 'http://en.wikipedia.org/wiki/Main_Page',
    fill: { 'input[name="search"]': 'Netscape Navigator' },
    expect: /Netscape/i,
  },
  {
    name: 'httpbin-post (POST)',
    url: 'http://httpbin.org/forms/post',
    fill: { 'input[name="custname"]': 'Retro Tester', 'input[name="custtel"]': '555-0100', 'textarea[name="comments"]': 'Sent from RetroProxy' },
    check: ['input[value="medium"]', 'input[value="cheese"]'],
    expect: /Retro Tester/,
  },
  {
    name: 'hacker-news-search (GET)',
    url: 'http://news.ycombinator.com/',
    fill: { 'input[name="q"]': 'netscape' },
    expect: /netscape/i,
  },
];

function viaProxy(route) {
  const req = route.request();
  const url = req.url().replace(/^https:/, 'http:');
  if (!url.startsWith('http:')) return route.continue();
  const headers = { ...req.headers(), 'accept-encoding': 'gzip, deflate' };
  delete headers.host;
  return new Promise((resolve) => {
    const r = http.request({ host: '127.0.0.1', port: PORT, method: req.method(), path: url, headers, timeout: 60000 }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        let body = Buffer.concat(chunks);
        const h = {};
        for (const [k, v] of Object.entries(res.headers)) h[k] = Array.isArray(v) ? v.join('\n') : v;
        if (h['content-encoding'] === 'gzip') {
          body = zlib.gunzipSync(body);
          delete h['content-encoding'];
          h['content-length'] = String(body.length);
        }
        route.fulfill({ status: res.statusCode, headers: h, body }).then(resolve, resolve);
      });
    });
    r.on('error', () => route.abort().then(resolve, resolve));
    r.on('timeout', () => r.destroy());
    const b = req.postDataBuffer();
    if (b) r.write(b);
    r.end();
  });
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
  stdio: ['ignore', fs.openSync(path.join(OUT, 'proxy.log'), 'w'), 'inherit'],
});

try {
  await waitForProxy();
  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  for (const t of TESTS) {
    const ctx = await browser.newContext({ viewport: { width: 1024, height: 900 }, javaScriptEnabled: false });
    await ctx.route('**/*', viaProxy);
    const page = await ctx.newPage();
    let result = 'FAIL';
    let detail = '';
    try {
      await page.goto(t.url, { waitUntil: 'load', timeout: 90000 });
      let last;
      for (const [sel, val] of Object.entries(t.fill)) {
        last = page.locator(sel).first();
        await last.fill(val, { timeout: 5000 });
      }
      for (const sel of t.check || []) await page.locator(sel).first().check({ timeout: 5000 });
      // Submit the way a user would: the form's own submit button, or Enter.
      const form = last.locator('xpath=ancestor::form[1]');
      const button = form.locator('input[type=submit], button').first();
      await Promise.all([
        page.waitForNavigation({ timeout: 90000 }),
        (await button.count()) ? button.click() : last.press('Enter'),
      ]);
      const text = await page.locator('body').innerText();
      detail = page.url();
      if (t.expect.test(text)) result = 'PASS';
    } catch (e) {
      detail = e.message.split('\n')[0];
    }
    const file = path.join(OUT, t.name.replace(/\W+/g, '-') + '.png');
    await page.screenshot({ path: file }).catch(() => {});
    console.log(`${result}  ${t.name}  ${detail}`);
    await ctx.close();
  }
  await Promise.race([browser.close(), new Promise((r) => setTimeout(r, 5000))]);
} finally {
  proxy.kill('SIGKILL');
  process.exit(0);
}
