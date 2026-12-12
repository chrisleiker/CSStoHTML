// RetroProxy: an HTTP proxy for Netscape 7 on a trusted LAN.
// Netscape talks plain HTTP to this proxy. The proxy fetches the real page
// over modern HTTPS, cleans it up, and hands it back.
//
// WARNING: traffic between the old browser and this proxy is unencrypted.
// Only run it on a network you trust.
import http from 'node:http';
import net from 'node:net';
import { Readable } from 'node:stream';
import zlib from 'node:zlib';
import { rewriteHtml, rewriteHtmlRaw } from './rewrite-html.js';
import { rewriteCssUrls, toClientUrl } from './urls.js';
import { isBlocked } from './blocklist.js';
import { renderToTables, getRaster } from './render.js';
import { makeSiteLayout } from './sites.js';
import { convertibleKind, worthChecking, inspectImage, conversionReason, convertImage, IMAGE_TYPES } from './images.js';
import { serveImageTest, isImageTestPath } from './image-test.js';

// Two ports, one per kind of browser:
//  - PORT (8080) for Netscape 7 and other old browsers. LAYOUT=tables
//    (default) rebuilds pages as HTML 4 tables via headless Chromium; clean
//    only cleans up the original HTML; raw only points links back at the
//    proxy and keeps scripts. WebP/AVIF/SVG files are re-encoded.
//  - MODERN_PORT (8081) for modern browsers on old machines (PowerFox,
//    TenFourFox...). Pages are passed through in raw mode with trackers
//    blocked, and images are left alone. MODERN_PORT=0 turns it off.
// SITE_LAYOUT / MODERN_SITE_LAYOUT pick a different mode per site,
// e.g. "wikipedia.org=clean".
const off = (v) => /^(0|off|false|no)$/i.test(v || '');
const PROFILES = [
  {
    name: 'old browsers',
    port: Number(process.env.PORT || 8080),
    layout: makeSiteLayout(process.env.LAYOUT || 'tables', process.env.SITE_LAYOUT),
    convertImages: !off(process.env.CONVERT_IMAGES || 'on'),
    tunnel: false,
    envPrefix: '',
  },
  {
    name: 'modern browsers',
    port: Number(process.env.MODERN_PORT ?? 8081),
    layout: makeSiteLayout(process.env.MODERN_LAYOUT || 'raw', process.env.MODERN_SITE_LAYOUT),
    convertImages: !off(process.env.MODERN_CONVERT_IMAGES || 'off'),
    tunnel: true,
    envPrefix: 'MODERN_',
  },
].filter((p) => p.port > 0);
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

// The proxy's own files (spacer GIF and rendered image crops) live under the
// made-up host "retroproxy". Some browsers don't ask for that name as is:
// Mozilla's URL fixup turns a one-word host into www.<name>.com when a load
// fails, and a browser that skips the proxy for one-word hosts may reach us
// directly, with only a path. All of those still mean our own files.
const INTERNAL_HOSTS = new Set(['retroproxy', 'www.retroproxy', 'retroproxy.com', 'www.retroproxy.com']);
const INTERNAL_PATH = /^\/(s\.gif|r\/[\w-]+\.(png|jpg))$/;
export function isInternalPath(path) {
  return INTERNAL_PATH.test(path) || isImageTestPath(path);
}
// The same files under any site, e.g. http://www.bbc.com/__retroproxy/r/<id>.png
export const OWN_PREFIX = '/__retroproxy/';
function ownPath(path) {
  if (path.startsWith(OWN_PREFIX)) path = path.slice(OWN_PREFIX.length - 1);
  return isInternalPath(path) ? path : null;
}
export function isInternalUrl(clientUrl) {
  let u;
  try {
    u = new URL(clientUrl);
  } catch {
    return false;
  }
  if (u.protocol !== 'http:') return false;
  const host = u.hostname.toLowerCase().replace(/\.$/, '');
  // Bare "retroproxy" is never a real site, so everything there is ours.
  // retroproxy.com is a real domain: only take our own paths from it.
  if (host === 'retroproxy') return true;
  return INTERNAL_HOSTS.has(host) && isInternalPath(u.pathname);
}

function serveInternal(req, res, path) {
  if (isImageTestPath(path)) return serveImageTest(req, res, path);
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

const MODE_TEXT = {
  tables: '<b>rebuilt as tables</b>',
  clean: '<b>cleaned</b> (scripts and trackers removed)',
  raw: '<b>passed through as the site sent them</b>, with trackers blocked',
};

function helpPage(req, res, profile) {
  const { layout: siteLayout } = profile;
  const u = new URL(req.url, 'http://x');
  const go = u.searchParams.get('url');
  if (go) {
    const target = toClientUrl(/^[a-z]+:\/\//i.test(go) ? go : 'http://' + go);
    res.writeHead(302, { Location: target });
    return res.end();
  }
  const host = escapeHtml((req.headers.host || 'this-computer').split(':')[0]);
  const port = profile.port;
  const others = PROFILES.filter((p) => p !== profile)
    .map((p) => `<p>Port <tt>${p.port}</tt> on this computer is for ${p.name}.</p>`)
    .join('');
  const setup = profile.tunnel
    ? `<p>This port is for <b>modern browsers on old machines</b> (PowerFox, TenFourFox and the like).
In the browser's network settings choose <b>Manual proxy configuration</b> and set the <b>HTTP Proxy</b>
to <tt>${host}</tt> port <tt>${port}</tt>. You can also set the <b>SSL/HTTPS proxy</b> to the same
address and port: secure sites then go through untouched. Known tracker sites are still refused,
but the pages themselves aren't cleaned, because they are encrypted.</p>
<p>Pages typed as <tt>http://</tt> are fetched over HTTPS for you, with trackers blocked and images left as they are.</p>`
    : `<p>To browse through it, open <b>Edit &gt; Preferences &gt; Advanced &gt; Proxies</b> in Netscape 7,
choose <b>Manual proxy configuration</b>, and set <b>HTTP Proxy</b> to <tt>${host}</tt>
port <tt>${port}</tt>. Leave the SSL proxy empty.</p>
<p>Then type addresses starting with <tt>http://</tt> (for example <tt>http://en.wikipedia.org/</tt>).
The proxy fetches the secure version for you.</p>`;
  sendPage(
    res,
    200,
    'RetroProxy is running',
    `${setup}
<form method="get" action="/"><input name="url" size="50"> <input type="submit" value="Go"></form>
<p>Pictures missing? Open the <a href="/test">image test page</a> to see which kinds of picture this browser can show.</p>
<p>Pages are ${MODE_TEXT[siteLayout.fallback]}${
      siteLayout.rules.length
        ? ', except:</p><ul>' +
          siteLayout.rules.map((r) => `<li><tt>${escapeHtml(r.domain)}</tt>: ${MODE_TEXT[r.mode]}</li>`).join('') +
          '</ul>'
        : '.</p>'
    }${others}`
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

// Old browsers ask for images with "*/*" in their Accept header, and some
// image CDNs answer that (or our Chrome user agent) with WebP or AVIF. Ask
// for the formats they can draw instead, so most images need no converting.
const OLD_IMAGE_ACCEPT = 'image/jpeg,image/png,image/gif;q=0.9,*/*;q=0.5';
function looksLikeImageRequest(req, url) {
  const accept = req.headers.accept || '';
  if (/text\/html|text\/css|javascript/i.test(accept)) return false;
  return /image\//i.test(accept) || /\.(jpe?g|png|gif|webp|avif)(?:$|[?#])/i.test(new URL(url).pathname);
}

async function fetchUpstream(clientUrl, req, body, profile) {
  const u = new URL(clientUrl);
  const headers = { 'user-agent': UPSTREAM_UA };
  for (const h of FORWARD_REQ_HEADERS) if (req.headers[h]) headers[h] = req.headers[h];
  if (profile.convertImages && looksLikeImageRequest(req, clientUrl)) headers.accept = OLD_IMAGE_ACCEPT;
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

async function handle(req, res, profile) {
  const siteLayout = profile.layout;
  // Direct request to the proxy itself (not via proxy settings).
  // A browser that skips the proxy for "retroproxy" may still reach us
  // directly for an image, with only a path.
  if (!/^https?:\/\//i.test(req.url)) {
    const path = ownPath(new URL(req.url, 'http://retroproxy').pathname);
    if (path) return serveInternal(req, res, path);
    return helpPage(req, res, profile);
  }

  const clientUrl = req.url;
  if (isInternalUrl(clientUrl)) return serveInternal(req, res, new URL(clientUrl).pathname);
  // Rebuilt pages load the proxy's own files from their own site, under
  // /__retroproxy/, so the browser asks for them exactly the way it asked
  // for the page (see render.js).
  const sitePath = new URL(clientUrl).pathname;
  if (sitePath.startsWith(OWN_PREFIX)) {
    const path = ownPath(sitePath);
    if (path) return serveInternal(req, res, path);
  }
  if (isBlocked(clientUrl.replace(/^http:/, 'https:'))) {
    res.writeHead(204);
    return res.end();
  }

  // Each port converts pages differently, so each has its own cache entries.
  const cacheKey = req.method === 'GET' ? profile.port + '\n' + clientUrl + '\n' + (req.headers.cookie || '') : null;
  const cached = cacheKey && CACHE_TTL_MS > 0 && cacheGet(cacheKey);
  if (cached) {
    log('cache', clientUrl.slice(0, 100));
    return sendText(req, res, cached.status, { ...cached.headers }, cached.html);
  }

  const body = await readBody(req);
  const { res: up, url: upstreamUrl } = await fetchUpstream(clientUrl, req, body, profile);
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

  // Images on their own (not inside a rebuilt page): read the first bytes
  // to see what they really are, and re-encode the ones old browsers can't
  // draw (WebP, AVIF, SVG, CMYK JPEG, huge pictures) as JPEG or PNG.
  const length = Number(up.headers.get('content-length'));
  if (up.status === 200 && profile.convertImages && (convertibleKind(type, upstreamUrl) || worthChecking(type, length))) {
    const bytes = new Uint8Array(await up.arrayBuffer());
    const info = inspectImage(bytes);
    const reason = conversionReason(info);
    let out = null;
    if (reason) {
      try {
        const t0 = Date.now();
        const etag = up.headers.get('etag') || '';
        out = await convertImage(bytes, info.format, etag ? upstreamUrl + '\n' + etag : null);
        log('image', reason, `${info.format}${info.w ? ` ${info.w}x${info.h}` : ""} -> ${out.type.slice(6)} ${out.w}x${out.h}`, out.cached ? 'cache' : `${Date.now() - t0}ms`, clientUrl.slice(0, 100));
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
    // Label it with what it really is: old browsers trust the label more
    // than modern ones do.
    if (info.format && IMAGE_TYPES[info.format]) headers['content-type'] = IMAGE_TYPES[info.format];
    headers['content-length'] = bytes.length;
    res.writeHead(up.status, headers);
    return res.end(bytes);
  }

  res.writeHead(up.status, headers);
  Readable.fromWeb(up.body).on('error', () => res.destroy()).pipe(res);
}

function startServer(profile) {
  const server = http.createServer((req, res) => {
    handle(req, res, profile).catch((err) => {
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

  server.on('connect', (req, socket, head) => {
    // Netscape asks for CONNECT when you type https://. It can't speak
    // modern TLS, so tell the user to use http:// instead.
    if (!profile.tunnel) {
      log('CONNECT refused (use http:// on this port)', req.url);
      socket.end('HTTP/1.1 405 Use http:// addresses with RetroProxy\r\nConnection: close\r\n\r\n');
      return;
    }
    // Modern browsers can: pass HTTPS through untouched, to port 443 only,
    // and never to blocked tracker hosts.
    const m = /^([a-z0-9.-]+):(\d+)$/i.exec(req.url || '');
    if (!m || m[2] !== '443' || isBlocked(`https://${m[1]}/`)) {
      log('CONNECT refused', req.url);
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    const upstream = net.connect(443, m[1], () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head?.length) upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    upstream.setTimeout(TIMEOUT_MS * 10, () => upstream.destroy());
    upstream.on('error', () => socket.destroy());
    socket.on('error', () => upstream.destroy());
    log('CONNECT', m[1]);
  });

  server.listen(profile.port, HOST, () => {
    const l = profile.layout;
    log(`RetroProxy for ${profile.name} listening on http://${HOST}:${profile.port}, layout ${l.fallback}, images ${profile.convertImages ? 'converted' : 'unchanged'}`);
    for (const r of l.rules) log(`  ${r.domain}: ${r.mode}`);
    if (l.errors.length) log(`${profile.envPrefix}SITE_LAYOUT entries not understood (use domain=tables|clean|raw):`, l.errors.join(' '));
  });
}

PROFILES.forEach(startServer);
