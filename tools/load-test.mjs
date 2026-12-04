// Load test: converts a list of pages one at a time, then 4 at a time, and
// reports how long each page took and the total. The page cache is turned
// off so every request is a real conversion.
//
// Usage: node tools/load-test.mjs [concurrency] [url ...]
import { spawn } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'test-results');
const PORT = 8096;
const args = process.argv.slice(2);
const CONC = /^\d+$/.test(args[0] || '') ? Number(args.shift()) : 4;
const SITES = args.length
  ? args
  : [
      'http://en.wikipedia.org/wiki/Netscape_Navigator',
      'http://news.ycombinator.com/',
      'http://www.bbc.com/news',
      'http://www.craigslist.org/about/sites',
      'http://github.com/',
      'http://www.weather.gov/',
      'http://www.npr.org/',
      'http://www.apple.com/',
      'http://www.theverge.com/',
      'http://arstechnica.com/',
      'http://daringfireball.net/',
    ];

function get(url) {
  const t0 = Date.now();
  return new Promise((resolve) => {
    const r = http.request(
      { host: '127.0.0.1', port: PORT, path: url, headers: { 'accept-encoding': 'gzip', 'user-agent': 'Mozilla/5.0 (Windows; U; Windows NT 5.1; en-US; rv:1.4) Gecko/20030624 Netscape/7.1' }, timeout: 120000 },
      (res) => {
        let n = 0;
        res.on('data', (c) => (n += c.length));
        res.on('end', () => resolve({ url, ms: Date.now() - t0, status: res.statusCode, bytes: n }));
      }
    );
    r.on('error', (e) => resolve({ url, ms: Date.now() - t0, status: 'ERR ' + e.message, bytes: 0 }));
    r.on('timeout', () => r.destroy(new Error('timeout')));
    r.end();
  });
}

async function run(conc) {
  const queue = [...SITES];
  const results = [];
  const t0 = Date.now();
  await Promise.all(
    Array.from({ length: conc }, async () => {
      while (queue.length) results.push(await get(queue.shift()));
    })
  );
  return { total: Date.now() - t0, results };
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
  env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', CACHE_TTL: '0', MAX_RENDERS: String(CONC) },
  stdio: ['ignore', fs.openSync(path.join(OUT, 'load-proxy.log'), 'w'), 'inherit'],
});
try {
  await waitForProxy();
  await get('http://example.com/'); // warm up the browser
  const lines = [];
  for (const conc of [1, CONC]) {
    const { total, results } = await run(conc);
    lines.push(`\n${conc} at a time: ${(total / 1000).toFixed(1)} s total`);
    for (const r of results.sort((a, b) => SITES.indexOf(a.url) - SITES.indexOf(b.url)))
      lines.push(`  ${(r.ms / 1000).toFixed(1).padStart(5)} s  ${String(r.status).padEnd(4)} ${(r.bytes / 1024).toFixed(0).padStart(4)} KB  ${r.url}`);
  }
  const text = lines.join('\n') + '\n';
  fs.writeFileSync(path.join(OUT, 'load.txt'), text);
  console.log(text);
} finally {
  proxy.kill('SIGKILL');
  process.exit(0);
}
