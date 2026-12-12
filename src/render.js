// Step 2: render the page in headless Chromium (with JavaScript on, so
// pages that build themselves with scripts still have content), measure
// where everything ended up, and rebuild it as plain HTML 4 tables.
import { chromium } from 'playwright';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { extractPage } from './extract.js';
import { buildPage, findBands, OWN } from './tables.js';
import { isBlocked } from './blocklist.js';

const VIEWPORT = { width: Number(process.env.PAGE_WIDTH || 1024), height: 768 };
const MAX_RASTERS = Number(process.env.MAX_RASTERS || 200);
const MAX_SCROLL = 12000;
const JPEG_QUALITY = Number(process.env.JPEG_QUALITY || 70);

let browserPromise = null;
export function browser() {
  if (!browserPromise) {
    const opts = process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {};
    browserPromise = chromium.launch(opts).catch((e) => {
      browserPromise = null;
      throw e;
    });
  }
  return browserPromise;
}

// Screenshots of SVG icons, canvas, CSS backgrounds, WebP/AVIF and
// oversized images, served to the browser at /__retroproxy/r/<id>.png|.jpg
// on the page's own site
const rasterCache = new Map();
const RASTER_LIMIT = 3000;
export function getRaster(id) {
  return rasterCache.get(id);
}
// Named by content, so the same icon repeated on a page (or across pages)
// is one URL that Netscape downloads once and then caches.
function putRaster(buf, type) {
  const id = createHash('sha1').update(buf).digest('hex').slice(0, 24);
  if (rasterCache.has(id)) rasterCache.delete(id);
  rasterCache.set(id, { buf, type });
  if (rasterCache.size > RASTER_LIMIT) rasterCache.delete(rasterCache.keys().next().value);
  return id;
}

// Taking one screenshot of the page and cropping every image out of it in
// the browser is about 10x faster than one screenshot per element.
const MAX_SHOT_HEIGHT = 16000;
async function captureRasters(ctx, page, rasters, bands = []) {
  const out = new Map();
  out.flat = [];
  if (!rasters.length) return out;
  const width = VIEWPORT.width;
  const inShot = rasters.filter((r) => r.y + r.h <= MAX_SHOT_HEIGHT && r.x >= 0 && r.x + r.w <= width);
  const rest = rasters.filter((r) => !inShot.includes(r)).slice(0, 20);
  if (inShot.length) {
    // Make the window as tall as the part of the page we need and measure
    // every element again: some pages (sticky headers, responsive heights)
    // move things when the window is resized, which a full-page screenshot
    // does, and the crops would then cut off the top of a logo.
    let bottom = Math.ceil(Math.max(...inShot.map((r) => r.y + r.h)));
    const tall = Math.min(bottom + 50, MAX_SHOT_HEIGHT);
    await page.setViewportSize({ width, height: tall });
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.waitForTimeout(120);
    const fresh = await page.evaluate((ids) =>
      ids.map((id) => {
        const el = document.querySelector(`[data-rp="${id}"]`);
        if (!el) return null;
        const b = el.getBoundingClientRect();
        return { x: b.left + scrollX, y: b.top + scrollY, w: b.width, h: b.height };
      }), inShot.map((r) => r.id));
    inShot.forEach((r, i) => {
      const f = fresh[i];
      // Use the new position only if the element still looks the same size.
      const ok = f && Math.abs(f.w - r.w) < 4 && Math.abs(f.h - r.h) < 4 && f.x >= 0 && f.x + f.w <= width + 1;
      r.src = ok ? f : { x: r.x, y: r.y, w: r.w, h: r.h };
    });
    bottom = Math.min(tall, Math.ceil(Math.max(...inShot.map((r) => r.src.y + r.src.h))));
    // Not fullPage: that would resize the window again.
    const shot = await page.screenshot({ clip: { x: 0, y: 0, width, height: bottom }, animations: 'disabled' });
    await page.setViewportSize(VIEWPORT).catch(() => {});
    const cropper = await ctx.newPage();
    try {
      // Bands to test, moved by however much their picture moved.
      const byId = new Map(inShot.map((r) => [r.id, r]));
      const tests = bands.filter((b) => byId.has(b.rid)).map((b) => {
        const r = byId.get(b.rid);
        const dx = r.src.x - r.x, dy = r.src.y - r.y;
        const mv = (q) => ({ x: Math.round(q.x + dx), y: Math.round(q.y + dy), w: Math.round(q.w), h: Math.round(q.h) });
        return { ...b, test: mv(b.test), holes: b.holes.map(mv) };
      });
      const { crops, flat } = await cropper.evaluate(
        async ({ b64, rects, quality, tests }) => {
          const blob = await (await fetch('data:image/png;base64,' + b64)).blob();
          const bmp = await createImageBitmap(blob);
          // Is the strip (leaving out the text on it) one flat colour?
          const flat = [];
          for (const t of tests) {
            const { x, y, w, h } = t.test;
            if (w < 4 || h < 4) continue;
            const c = new OffscreenCanvas(w, h);
            const g = c.getContext('2d');
            g.drawImage(bmp, x, y, w, h, 0, 0, w, h);
            const px = g.getImageData(0, 0, w, h).data;
            const samples = [];
            for (let yy = 0; yy < h; yy += 3)
              for (let xx = 0; xx < w; xx += 3) {
                const X = x + xx, Y = y + yy;
                if (t.holes.some((o) => X >= o.x && X < o.x + o.w && Y >= o.y && Y < o.y + o.h)) continue;
                const k = (yy * w + xx) * 4;
                samples.push([px[k], px[k + 1], px[k + 2]]);
              }
            if (samples.length < 50) continue;
            const mean = [0, 1, 2].map((ch) => samples.reduce((a, s) => a + s[ch], 0) / samples.length);
            const near = samples.filter((s) => s.every((v, ch) => Math.abs(v - mean[ch]) < 20)).length;
            if (near / samples.length > 0.95) flat.push(t);
          }
          // Leave confirmed strips out of their pictures.
          for (const t of flat) {
            const r = rects.find((q) => q.id === t.rid);
            const d = t.side === 'top' ? t.cut - t.imgY : t.imgY + t.imgH - t.cut;
            if (!r || d <= 0 || d >= r.h) continue;
            if (t.side === 'top') r.src = { ...r.src, y: r.src.y + d };
            r.src = { ...r.src, h: r.src.h - d };
            r.h -= d;
          }
          const res = [];
          for (const r of rects) {
            const c = new OffscreenCanvas(r.w, r.h);
            c.getContext('2d').drawImage(bmp, r.src.x, r.src.y, r.src.w, r.src.h, 0, 0, r.w, r.h);
            const o = await c.convertToBlob(r.jpeg ? { type: 'image/jpeg', quality } : { type: 'image/png' });
            const buf = new Uint8Array(await o.arrayBuffer());
            let s = '';
            for (let j = 0; j < buf.length; j += 0x8000) s += String.fromCharCode.apply(null, buf.subarray(j, j + 0x8000));
            res.push(btoa(s));
          }
          return { crops: res, flat: flat.map((t) => ({ rid: t.rid, side: t.side, cut: t.cut, imgY: t.imgY, imgH: t.imgH })) };
        },
        { b64: shot.toString('base64'), rects: inShot, quality: JPEG_QUALITY / 100, tests }
      );
      out.flat = flat;
      inShot.forEach((r, i) => {
        const ext = r.jpeg ? 'jpg' : 'png';
        out.set(r.id, putRaster(Buffer.from(crops[i], 'base64'), ext) + '.' + ext);
      });
    } finally {
      await cropper.close().catch(() => {});
    }
  }
  // Anything far down a very long page: one clip each.
  for (const r of rest) {
    try {
      const opts = { clip: { x: r.x, y: r.y, width: r.w, height: r.h }, fullPage: true, timeout: 1500 };
      const buf = await page.screenshot(r.jpeg ? { ...opts, type: 'jpeg', quality: JPEG_QUALITY } : opts);
      const ext = r.jpeg ? 'jpg' : 'png';
      out.set(r.id, putRaster(buf, ext) + '.' + ext);
    } catch {}
  }
  return out;
}

function parseCookies(header, url) {
  if (!header) return [];
  const u = new URL(url);
  return header
    .split(';')
    .map((p) => p.trim())
    .filter((p) => p.includes('='))
    .map((p) => {
      const i = p.indexOf('=');
      return { name: p.slice(0, i), value: p.slice(i + 1), domain: u.hostname, path: '/', secure: u.protocol === 'https:' };
    });
}

function toHttpAttrs(html) {
  return html
    .replace(/(href|src|action)="https:\/\//g, '$1="http://')
    .replace(/href="(javascript|vbscript):[^"]*"/gi, 'href="#"');
}

export async function renderToTables({ url, body, contentType, cookieHeader, userAgent }) {
  const b = await browser();
  const ctx = await b.newContext({ viewport: VIEWPORT, userAgent, deviceScaleFactor: 1, serviceWorkers: 'block' });
  try {
    const cookies = parseCookies(cookieHeader, url);
    if (cookies.length) await ctx.addCookies(cookies).catch(() => {});
    let served = false;
    await ctx.route('**/*', (route) => {
      const r = route.request();
      if (!served && r.isNavigationRequest() && r.url() === url) {
        served = true;
        return route.fulfill({ status: 200, contentType, body });
      }
      if (isBlocked(r.url())) return route.abort();
      const t = r.resourceType();
      // Netscape uses its own fonts and can't play video, so don't wait for them.
      if (t === 'media' || t === 'font' || t === 'websocket' || t === 'eventsource' || t === 'manifest') return route.abort();
      return route.continue();
    });
    const page = await ctx.newPage();
    await page.goto(url, { waitUntil: 'load', timeout: 20000 }).catch(() => {});
    await page.waitForLoadState('networkidle', { timeout: 1500 }).catch(() => {});

    // Scroll through the page so lazy-loaded images and sections appear.
    await page
      .evaluate(async (max) => {
        const step = window.innerHeight * 1.5;
        for (let y = 0; y < Math.min(document.documentElement.scrollHeight, max); y += step) {
          window.scrollTo(0, y);
          await new Promise((r) => setTimeout(r, 60));
        }
        window.scrollTo(0, 0);
      }, MAX_SCROLL)
      .catch(() => {});
    await page.waitForLoadState('networkidle', { timeout: 1200 }).catch(() => {});
    await page.waitForTimeout(150);

    const data = await page.evaluate(extractPage, { maxRasters: MAX_RASTERS });
    // RP_DEBUG=<folder> saves what was measured on each page, for tuning.
    if (process.env.RP_DEBUG) {
      const slug = url.replace(/^https?:\/\//, '').replace(/[^a-z0-9]+/gi, '_').slice(0, 60);
      fs.mkdirSync(process.env.RP_DEBUG, { recursive: true });
      fs.writeFileSync(path.join(process.env.RP_DEBUG, slug + '.json'), JSON.stringify(data));
    }

    // Screenshot each element Netscape can't draw.
    const bands = findBands(data);
    const ids = await captureRasters(ctx, page, data.rasters, bands);
    // Pictures borrowed only to test for a plain strip go back to normal.
    const flatIds = new Set(ids.flat.map((b) => b.rid));
    for (const it of data.items) {
      const m = it.origHtml && /RP-RASTER:(b\d+)/.exec(it.html);
      if (m && !flatIds.has(m[1])) it.html = it.origHtml;
    }
    let html = buildPage(data, ids.flat);
    html = html.replace(/<img ([^>]*?)src="RP-RASTER:([rb]\d+)"([^>]*)>/g, (m, pre, rid, rest) =>
      ids.has(rid) ? `<img ${pre}src="${OWN}r/${ids.get(rid)}"${rest}>` : ''
    );
    return toHttpAttrs(html);
  } finally {
    await ctx.close().catch(() => {});
  }
}

export async function closeBrowser() {
  if (browserPromise) (await browserPromise).close().catch(() => {});
}
