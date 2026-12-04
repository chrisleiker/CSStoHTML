// Images that Netscape 7 can't decode (WebP, AVIF, SVG), when they are
// fetched on their own: opened directly, linked to, or used by a page in
// clean/raw mode. Headless Chromium decodes them and re-encodes them as
// JPEG (opaque photos) or PNG (transparency, SVG). Images inside pages
// rebuilt as tables are already handled by render.js.
import { createHash } from 'node:crypto';
import { browser } from './render.js';

const ENABLED = !/^(0|off|false|no)$/i.test(process.env.CONVERT_IMAGES || 'on');
const MAX_DIM = Number(process.env.MAX_IMAGE_DIM || 1600);
const JPEG_QUALITY = Number(process.env.JPEG_QUALITY || 70);
const MAX_INPUT = 15 * 1024 * 1024;
const MAX_AT_ONCE = 4;
const CACHE_BYTES = 64 * 1024 * 1024;

// What kind of image is this, from its Content-Type or, when a server
// labels it vaguely (application/octet-stream), from its first bytes.
export function convertibleKind(contentType, url = '') {
  if (!ENABLED) return null;
  const t = (contentType || '').split(';')[0].trim().toLowerCase();
  if (t === 'image/webp') return 'webp';
  if (t === 'image/avif') return 'avif';
  if (t === 'image/svg+xml') return 'svg';
  if (!t || t === 'application/octet-stream' || t === 'binary/octet-stream') {
    const ext = /\.(webp|avif|svg)(?:$|[?#])/i.exec(url);
    if (ext) return ext[1].toLowerCase();
  }
  return null;
}

// Some servers send WebP or AVIF labelled as JPEG or PNG; those are
// checked by their first bytes.
export function mightBeMislabelled(contentType, length) {
  return ENABLED && /^image\//i.test(contentType || '') && !(length > MAX_INPUT);
}

export function sniffKind(bytes) {
  const head = Buffer.from(bytes.subarray(0, 512));
  if (head.toString('latin1', 0, 4) === 'RIFF' && head.toString('latin1', 8, 12) === 'WEBP') return 'webp';
  if (head.toString('latin1', 4, 8) === 'ftyp' && /^avi[fs]/.test(head.toString('latin1', 8, 12))) return 'avif';
  if (/<svg[\s>]/i.test(head.toString('utf-8'))) return 'svg';
  return null;
}

// Converted images, newest last, capped by total size.
const cache = new Map();
let cacheSize = 0;
function cacheGet(key) {
  const hit = cache.get(key);
  if (hit) {
    cache.delete(key);
    cache.set(key, hit);
  }
  return hit;
}
function cachePut(key, value) {
  if (value.buf.length > CACHE_BYTES / 8) return;
  cache.set(key, value);
  cacheSize += value.buf.length;
  for (const [k, v] of cache) {
    if (cacheSize <= CACHE_BYTES) break;
    cache.delete(k);
    cacheSize -= v.buf.length;
  }
}

let active = 0;
const queue = [];
async function withSlot(fn) {
  if (active >= MAX_AT_ONCE) await new Promise((r) => queue.push(r));
  active++;
  try {
    return await fn();
  } finally {
    active--;
    queue.shift()?.();
  }
}

// One browser context, reused: each conversion gets its own blank page.
let ctxPromise = null;
function context() {
  if (!ctxPromise) {
    ctxPromise = browser()
      .then((b) => b.newContext({ javaScriptEnabled: true, serviceWorkers: 'block' }))
      .catch((e) => {
        ctxPromise = null;
        throw e;
      });
  }
  return ctxPromise;
}

// SVGs often have only a viewBox; give them a size the browser can draw at.
function svgSize(text) {
  const num = (name) => {
    const m = new RegExp(`<svg[^>]*\\s${name}=["']?([\\d.]+)(px)?["'\\s>]`, 'i').exec(text);
    return m ? Number(m[1]) : 0;
  };
  let w = num('width');
  let h = num('height');
  const vb = /<svg[^>]*\sviewBox=["']\s*[-\d.]+[\s,]+[-\d.]+[\s,]+([\d.]+)[\s,]+([\d.]+)/i.exec(text);
  if (vb && (!w || !h)) {
    const vw = Number(vb[1]);
    const vh = Number(vb[2]);
    if (w && vw) h = (w * vh) / vw;
    else if (h && vh) w = (h * vw) / vh;
    else [w, h] = [vw, vh];
  }
  // Without its own width and height, Chromium would draw it 300px wide;
  // use the viewBox size instead (icons are usually 16-48px).
  const force = !num('width') && !num('height') && !!vb;
  return { w: Math.round(w) || 300, h: Math.round(h) || 150, force };
}

// Runs inside Chromium: decode, scale down to fit, and re-encode.
async function convertInPage({ b64, mime, fallback, maxDim, quality, forcePng }) {
  const bin = atob(b64);
  const arr = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
  const url = URL.createObjectURL(new Blob([arr], { type: mime }));
  const img = new Image();
  img.src = url;
  await img.decode();
  let w = (!fallback.force && img.naturalWidth) || fallback.w;
  let h = (!fallback.force && img.naturalHeight) || fallback.h;
  const scale = Math.min(1, maxDim / Math.max(w, h));
  w = Math.max(1, Math.round(w * scale));
  h = Math.max(1, Math.round(h * scale));
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const g = canvas.getContext('2d');
  g.drawImage(img, 0, 0, w, h);
  URL.revokeObjectURL(url);
  let opaque = !forcePng;
  if (opaque) {
    const px = g.getImageData(0, 0, w, h).data;
    for (let i = 3; i < px.length; i += 4) {
      if (px[i] < 250) {
        opaque = false;
        break;
      }
    }
  }
  const type = opaque ? 'image/jpeg' : 'image/png';
  const out = canvas.toDataURL(type, quality / 100);
  return { type, b64: out.slice(out.indexOf(',') + 1), w, h };
}

const MIME = { webp: 'image/webp', avif: 'image/avif', svg: 'image/svg+xml' };

// Returns { buf, type } or null when the image can't be converted (the
// caller then sends the original).
export async function convertImage(bytes, kind, cacheKey) {
  if (bytes.length > MAX_INPUT) return null;
  const key = cacheKey || createHash('sha1').update(bytes).digest('hex');
  const hit = cacheGet(key);
  if (hit) return { ...hit, cached: true };
  const isSvg = kind === 'svg';
  const fallback = isSvg ? svgSize(Buffer.from(bytes).toString('utf-8')) : { w: 0, h: 0 };
  const result = await withSlot(async () => {
    const ctx = await context();
    const page = await ctx.newPage();
    try {
      return await page.evaluate(convertInPage, {
        b64: Buffer.from(bytes).toString('base64'),
        mime: MIME[kind],
        fallback,
        maxDim: MAX_DIM,
        quality: JPEG_QUALITY,
        forcePng: isSvg,
      });
    } finally {
      await page.close().catch(() => {});
    }
  });
  const out = { buf: Buffer.from(result.b64, 'base64'), type: result.type, w: result.w, h: result.h };
  cachePut(key, out);
  return out;
}
