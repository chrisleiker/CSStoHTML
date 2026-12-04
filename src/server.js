// RetroProxy: an HTTP proxy for Netscape 7 on a trusted LAN.
// Netscape talks plain HTTP to this proxy. The proxy fetches the real page
// over modern HTTPS, cleans it up, and hands it back.
//
// WARNING: traffic between the old browser and this proxy is unencrypted.
// Only run it on a network you trust.
import http from 'node:http';
import { Readable } from 'node:stream';
import zlib from 'node:zlib';
import { rewriteHtml, rewriteHtmlRaw } from './rewrite-html.js';
import { rewriteCssUrls, toClientUrl } from './urls.js';
import { isBlocked } from './blocklist.js';
import { renderToTables, getRaster } from './render.js';
import { makeSiteLayout } from './sites.js';
import { convertibleKind, mightBeMislabelled, sniffKind, convertImage } from './images.js';

// LAYOUT=tables (default): rebuild pages as HTML 4 tables via headless Chromium.
// LAYOUT=clean: only clean up the original HTML (step 1 behaviour).
// LAYOUT=raw: only point links back at the proxy; scripts are kept.
// SITE_LAYOUT picks a different mode per site, e.g. "wikipedia.org=clean".
const siteLayout = makeSiteLayout(process.env.LAYOUT || 'tables', process.env.SITE_LAYOUT);
const MAX_RENDERS = Number(process.env.MAX_RENDERS || 4);

// Converted pages are kept for a short while, so Back, Reload and several
// clients asking for the same page don't pay for a second conversion.
// Requests for a page that is already being converted wait for that result.
const CACHE_TTL_MS = Number(process.env.CACHE_TTL || 120) * 1000;
const pageCache = new Map();
const inFlight = new Map();
function cacheGet(key) {
  const hit = pageCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > CACHE_TTL_MS) {
    pageCache.delete(key);
    return null;
  }
  return hit;
}
function cachePut(key, value) {
  pageCache.set(key, { ...value, at: Date.now() });
  if (pageCache.size > 200) pageCache.delete(pageCache.keys().next().value);
}
let activeRenders = 0;
const renderQueue = [];
async function withRenderSlot(fn) {
  if (activeRenders >= MAX_RENDERS) await new Promise((r) => renderQueue.push(r));
  activeRenders++;
  try {
    return await fn();
  } finally {
    activeRenders--;
    renderQueue.shift()?.();
  }
}

// 1x1 transparent GIF, the classic table-layout spacer.
const SPACER_GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');

function serveInternal(req, res) {
  const path = new URL(req.url).pathname;
  if (path === '/s.gif') {
    res.writeHead(200, { 'Content-Type': 'image/gif', 'Content-Length': SPACER_GIF.length, 'Cache-Control': 'max-age=31536000' });
    return res.end(SPACER_GIF);
  }
  const m = /^\/r\/([\w-]+)\.(png|jpg)$/.exec(path);
  const hit = m && getRaster(m[1]);
  if (hit) {
    const type = hit.type === 'jpg' ? 'image/jpeg' : 'image/png';
    res.writeHead(200, { 'Content-Type': type, 'Content-Length': hit.buf.length, 'Cache-Control': 'max-age=86400' });
    return res.end(hit.buf);
  }
  res.writeHead(404);
  res.end();
}

const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || '0.0.0.0';
const TIMEOUT_MS = Number(process.env.TIMEOUT_MS || 30000);
const UPSTREAM_UA =
  process.env.UPSTREAM_UA ||
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

// Hosts that failed over HTTPS and answered over plain HTTP.
const httpOnlyHosts = new Set();

const FORWARD_REQ_HEADERS = [
  'accept', 'accept-language', 'cookie', 'content-type', 'authorization',
  'if-none-match', 'if-modified-since', 'range',
];
const DROP_RES_HEADERS = new Set([
  'content-encoding', 'content-length', 'transfer-encoding', 'connection', 'keep-alive',
  'strict-transport-security', 'content-security-policy', 'content-security-policy-report-only',
  'alt-svc', 'report-to', 'reporting-endpoints', 'nel', 'permissions-policy', 'feature-policy',
  'cross-origin-opener-policy', 'cross-origin-embedder-policy', 'cross-origin-resource-policy',
  'origin-agent-cluster', 'x-frame-options', 'expect-ct', 'set-cookie', 'location', 'link',
  'accept-ch', 'critical-ch', 'server-timing', 'timing-allow-origin', 'clear-site-data',
]);

// Netscape 7 understands gzip: compress HTML and CSS when it asks for it.
function sendText(req, res, status, headers, text) {
  let out = Buffer.from(text, 'utf-8');
  if (/\bgzip\b/i.test(req.headers['accept-encoding'] || '') && out.length > 512) {
    out = zlib.gzipSync(out, { level: 6 });
    headers['content-encoding'] = 'gzip';
    headers.vary = 'Accept-Encoding';
  }
  headers['content-length'] = out.length;
  res.writeHead(status, headers);
  res.end(out);
}

function log(...args) {
  console.log(new Date().toISOString().slice(11, 19), ...args);
}

function sendPage(res, status, title, body) {
  const html = `<!DOCTYPE HTML PUBLIC "-//W3C//DTD HTML 4.01 Transitional//EN">
<html><head><meta http-equiv="Content-Type" content="text/html; charset=utf-8"><title>${title}</title></head>
<body bgcolor="#ffffff"><font face="Arial, Helvetica, sans-serif">
<h2>${title}</h2>${body}
<hr><small>RetroProxy</small></font></body></html>`;
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': Buffer.byteLength(html) });
  res.end(html);
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
}

function helpPage(req, res) {
  const u = new URL(req.url, 'http://x');
  const go = u.searchParams.get('url');
  if (go) {
    const target = toClientUrl(/^[a-z]+:\/\//i.test(go) ? go : 'http://' + go);
    res.writeHead(302, { Location: target });
    return res.end();
  }
  const host = req.headers.host || `this-computer:${PORT}`;
  sendPage(
    res,
    200,
    'RetroProxy is running',
    `<p>To browse through it, open <b>Edit &gt; Preferences &gt; Advanced &gt; Proxies</b> in Netscape 7,
choose <b>Manual proxy configuration</b>, and set <b>HTTP Proxy</b> to <tt>${escapeHtml(host.split(':')[0])}</tt>
port <tt>${PORT}</tt>. Leave the SSL proxy empty.</p>
<p>Then type addresses starting with <tt>http://</tt> (for example <tt>http://en.wikipedia.org/</tt>).
The proxy fetches the secure version for you.</p>
<form method="get" action="/"><input name="url" size="50"> <input type="submit" value="Go"></form>
<p>Pages are converted as <b>${siteLayout.fallback}</b>${
      siteLayout.rules.length
        ? ', except:</p><ul>' +
          siteLayout.rules.map((r) => `<li><tt>${escapeHtml(r.domain)}</tt>: ${r.mode}</li>`).join('') +
          '</ul>'
        : '.</p>'
    }`
  );
}

function rewriteSetCookie(c) {
  return c
    .split(';')
    .map((p) => p.trim())
    .filter((p) => !/^(secure|partitioned|samesite=.*|priority=.*)$/i.test(p))
    .join('; ');
}

function detectCharset(contentType, bytes) {
  const m = /charset=["']?([\w-]+)/i.exec(contentType || '');
  if (m) return m[1];
  const head = Buffer.from(bytes.subarray(0, 4096)).toString('latin1');
  const meta = /<meta[^>]+charset=["']?([\w-]+)/i.exec(head);
  return meta ? meta[1] : 'utf-8';
}

function decode(bytes, charset) {
  try {
    return new TextDecoder(charset).decode(bytes);
  } catch {
    return new TextDecoder('utf-8').decode(bytes);
  }
}

async function readBody(req) {
  if (req.method === 'GET' || req.method === 'HEAD') return undefined;
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return Buffer.concat(chunks);
}

async function fetchUpstream(clientUrl, req, body) {
  const u = new URL(clientUrl);
  const headers = { 'user-agent': UPSTREAM_UA };
  for (const h of FORWARD_REQ_HEADERS) if (req.headers[h]) headers[h] = req.headers[h];
  if (req.headers.referer) headers.referer = req.headers.referer.replace(/^http:/, 'https:');
  if (req.method === 'POST') headers.origin = `https://${u.host}`;

  const attempt = (url) =>
    fetch(url, { method: req.method, headers, body, redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS) });

  // Prefer HTTPS unless this host is known to be HTTP-only, or an explicit port is given.
  if (u.protocol === 'http:' && !u.port && !httpOnlyHosts.has(u.host)) {
    const secure = new URL(clientUrl);
    secure.protocol = 'https:';
    try {
      return { res: await attempt(secure.href), url: secure.href };
    } catch (err) {
      const code = err.cause?.code || '';
      if (err.name === 'TimeoutError' || code === 'ENOTFOUND' || code === 'EAI_AGAIN') throw err;
      log('https failed, trying http:', u.host, err.cause?.code || err.message);
      httpOnlyHosts.add(u.host);
    }
  }
  return { res: await attempt(u.href), url: u.href };
}

async function handle(req, res) {
  // Direct request to the proxy itself (not via proxy settings).
  if (!/^https?:\/\//i.test(req.url)) return helpPage(req, res);

  const clientUrl = req.url;
  if (/^http:\/\/retroproxy(:\d+)?\//i.test(clientUrl)) return serveInternal(req, res);
  if (isBlocked(clientUrl.replace(/^http:/, 'https:'))) {
    res.writeHead(204);
    return res.end();
  }

  const cacheKey = req.method === 'GET' ? clientUrl + '\n' + (req.headers.cookie || '') : null;
  const cached = cacheKey && CACHE_TTL_MS > 0 && cacheGet(cacheKey);
  if (cached) {
    log('cache', clientUrl.slice(0, 100));
    return sendText(req, res, cached.status, { ...cached.headers }, cached.html);
  }

  const body = await readBody(req);
  const { res: up, url: upstreamUrl } = await fetchUpstream(clientUrl, req, body);
  const type = (up.headers.get('content-type') || '').toLowerCase();
  log(req.method, up.status, clientUrl.slice(0, 120));

  const headers = {};
  up.headers.forEach((v, k) => {
    if (!DROP_RES_HEADERS.has(k)) headers[k] = v;
  });
  const loc = up.headers.get('location');
  if (loc) headers.location = toClientUrl(loc, upstreamUrl);
  const cookies = up.headers.getSetCookie();
  if (cookies.length) headers['set-cookie'] = cookies.map(rewriteSetCookie);

  if (req.method === 'HEAD' || up.status === 204 || up.status === 304 || !up.body) {
    res.writeHead(up.status, headers);
    return res.end();
  }

  if (type.includes('text/html') || type.includes('application/xhtml')) {
    const bytes = new Uint8Array(await up.arrayBuffer());
    const mode = siteLayout.modeFor(upstreamUrl);
    let html = null;
    if (mode === 'tables' && up.status === 200) {
      try {
        const t0 = Date.now();
        const job = (cacheKey && inFlight.get(cacheKey)) ||
          withRenderSlot(() =>
            renderToTables({
              url: upstreamUrl,
              body: Buffer.from(bytes),
              contentType: type,
              cookieHeader: req.headers.cookie,
              userAgent: UPSTREAM_UA,
            })
          );
        if (cacheKey) inFlight.set(cacheKey, job);
        try {
          html = await job;
        } finally {
          if (cacheKey) inFlight.delete(cacheKey);
        }
        log('tables', `${Date.now() - t0}ms`, clientUrl.slice(0, 100));
      } catch (err) {
        log('render failed, using cleaned HTML:', err.message.split('\n')[0]);
      }
    }
    if (!html) {
      const text = decode(bytes, detectCharset(type, bytes));
      html = mode === 'raw' ? rewriteHtmlRaw(text, upstreamUrl) : rewriteHtml(text, upstreamUrl);
    }
    headers['content-type'] = 'text/html; charset=utf-8';
    delete headers.etag;
    if (cacheKey && up.status === 200) {
      const { 'set-cookie': _drop, ...keep } = headers;
      cachePut(cacheKey, { status: up.status, headers: keep, html });
    }
    return sendText(req, res, up.status, headers, html);
  }

  if (type.includes('text/css')) {
    const bytes = new Uint8Array(await up.arrayBuffer());
    const css = rewriteCssUrls(decode(bytes, detectCharset(type, bytes)), upstreamUrl);
    headers['content-type'] = 'text/css; charset=utf-8';
    return sendText(req, res, up.status, headers, css);
  }

  // Scripts are never run, so don't bother sending them, unless the page
  // asking for them is on a site in raw mode.
  const referer = req.headers.referer || '';
  const rawPage = referer && siteLayout.modeFor(referer) === 'raw';
  if ((type.includes('javascript') || type.includes('ecmascript')) && !rawPage) {
    await up.body.cancel();
    res.writeHead(204);
    return res.end();
  }

  // WebP, AVIF and SVG on their own (not inside a rebuilt page): Netscape
  // can't show them, so re-encode them as JPEG or PNG.
  let kind = up.status === 200 ? convertibleKind(type, upstreamUrl) : null;
  if (!kind && up.status === 200 && mightBeMislabelled(type, Number(up.headers.get('content-length')))) {
    kind = 'sniff';
  }
  if (kind) {
    const bytes = new Uint8Array(await up.arrayBuffer());
    if (kind === 'sniff') kind = sniffKind(bytes);
    let out = null;
    if (kind) {
      try {
        const t0 = Date.now();
        const etag = up.headers.get('etag') || '';
        out = await convertImage(bytes, kind, etag ? upstreamUrl + '\n' + etag : null);
        log('image', kind, `-> ${out.type.slice(6)} ${out.w}x${out.h}`, out.cached ? 'cache' : `${Date.now() - t0}ms`, clientUrl.slice(0, 100));
      } catch (err) {
        log('image conversion failed, sending original:', err.message.split('\n')[0]);
      }
    }
    if (out) {
      for (const h of ['etag', 'last-modified', 'content-disposition', 'vary']) delete headers[h];
      headers['content-type'] = out.type;
      headers['content-length'] = out.buf.length;
      res.writeHead(200, headers);
      return res.end(out.buf);
    }
    headers['content-length'] = bytes.length;
    res.writeHead(up.status, headers);
    return res.end(bytes);
  }

  res.writeHead(up.status, headers);
  Readable.fromWeb(up.body).on('error', () => res.destroy()).pipe(res);
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((err) => {
    log('ERROR', req.url, err.cause?.code || err.message);
    if (res.headersSent) return res.destroy();
    sendPage(
      res,
      502,
      'Could not load this page',
      `<p><tt>${escapeHtml(req.url)}</tt></p><p>${escapeHtml(err.cause?.code || err.message)}</p>`
    );
  });
});

// Netscape asks for CONNECT when you type https://. It can't speak modern TLS,
// so tell the user to use http:// instead.
server.on('connect', (req, socket) => {
  socket.end('HTTP/1.1 405 Use http:// addresses with RetroProxy\r\nConnection: close\r\n\r\n');
});

server.listen(PORT, HOST, () => {
  log(`RetroProxy listening on http://${HOST}:${PORT}, layout ${siteLayout.fallback}`);
  for (const r of siteLayout.rules) log(`  ${r.domain}: ${r.mode}`);
  if (siteLayout.errors.length) log('SITE_LAYOUT entries not understood (use domain=tables|clean|raw):', siteLayout.errors.join(' '));
});
