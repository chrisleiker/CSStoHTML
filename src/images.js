// Images that Netscape 7 and Mozilla 1.x can't decode (WebP, AVIF, SVG,
// CMYK JPEG, very large pictures; see conversionReason), when they are
// fetched on their own: opened directly, linked to, or used by a page in
// clean/raw mode. Headless Chromium decodes them and re-encodes them as
// JPEG (opaque photos) or PNG (transparency, SVG). Images inside pages
// rebuilt as tables are already handled by render.js.
import { createHash } from 'node:crypto';
import { browser } from './render.js';

const MAX_DIM = Number(process.env.MAX_IMAGE_DIM || 1600);
const BASELINE_JPEG = /^(1|on|true|yes)$/i.test(process.env.BASELINE_JPEG || '');
const JPEG_QUALITY = Number(process.env.JPEG_QUALITY || 70);
const MAX_INPUT = 15 * 1024 * 1024;
const MAX_AT_ONCE = 4;
const CACHE_BYTES = 64 * 1024 * 1024;

// What kind of image is this, from its Content-Type or, when a server
// labels it vaguely (application/octet-stream), from its first bytes.
export function convertibleKind(contentType, url = '') {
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

// Should this response be read and checked? Anything labelled as an
// image, or labelled vaguely, that isn't too big to hold in memory.
export function worthChecking(contentType, length) {
  const t = (contentType || '').split(';')[0].trim().toLowerCase();
  const vague = !t || t === 'application/octet-stream' || t === 'binary/octet-stream';
  return (vague || t.startsWith('image/')) && !(length > MAX_INPUT);
}

// Reads an image's format and size from its first bytes. Servers often
// send WebP or AVIF labelled as JPEG or PNG (or the other way round), so the
// label isn't trusted.
export function inspectImage(bytes) {
  const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const info = { format: null, w: 0, h: 0, cmyk: false, progressive: false };
  if (b.length < 12) return info;
  const ascii = (a, z) => b.toString('latin1', a, z);
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') info.format = 'webp';
  else if (ascii(4, 8) === 'ftyp' && /^(avi[fs]|mif1|msf1)/.test(ascii(8, 12))) info.format = 'avif';
  else if (b[0] === 0x89 && ascii(1, 4) === 'PNG' && b.length >= 26) {
    Object.assign(info, { format: 'png', w: b.readUInt32BE(16), h: b.readUInt32BE(20), depth: b[24], colorType: b[25] });
  } else if (ascii(0, 4) === 'GIF8') {
    Object.assign(info, { format: 'gif', w: b.readUInt16LE(6), h: b.readUInt16LE(8) });
  } else if (b[0] === 0xff && b[1] === 0xd8) {
    info.format = 'jpeg';
    // Walk the markers to the frame header (SOFn).
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) {
        i++;
        continue;
      }
      const m = b[i + 1];
      if (m === 0xff || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) {
        i += m === 0xff ? 1 : 2;
        continue;
      }
      const len = b.readUInt16BE(i + 2);
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
        info.h = b.readUInt16BE(i + 5);
        info.w = b.readUInt16BE(i + 7);
        info.cmyk = b[i + 9] === 4;
        info.progressive = m === 0xc2 || m === 0xc6 || m === 0xca || m === 0xce;
        // Arithmetic coding (SOF9-15) and 12-bit samples: old decoders can't.
        info.unusual = m >= 0xc9 || b[i + 4] !== 8;
        break;
      }
      i += 2 + len;
    }
  } else {
    const head = b.toString('utf-8', 0, Math.min(b.length, 1024));
    if (/<svg[\s>]/i.test(head)) info.format = 'svg';
  }
  return info;
}

export const IMAGE_TYPES = { jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif', svg: 'image/svg+xml' };

// Why an image has to be re-encoded for a 2003-era browser, or null when it
// can be sent as it is:
//  - WebP, AVIF and SVG: Netscape 7 and Mozilla 1.x can't decode them.
//  - CMYK JPEG (common in print-sourced photos): Gecko before 1.9 can't.
//  - Arithmetic-coded or 12-bit JPEG: libjpeg 6 of that era can't.
//  - JPEG or PNG wider or taller than MAX_IMAGE_DIM: a 4000x3000 photo is
//    48 MB once decoded, more than Mozilla on Mac OS 9 usually has.
//  - Progressive JPEG, only with BASELINE_JPEG=on.
// GIFs are left alone so animations keep working.
export function conversionReason(info) {
  if (!info.format) return null;
  if (['webp', 'avif', 'svg'].includes(info.format)) return info.format;
  if (info.format === 'jpeg' && info.cmyk) return 'cmyk';
  if (info.format === 'jpeg' && info.unusual) return 'unusual jpeg';
  if ((info.format === 'jpeg' || info.format === 'png') && Math.max(info.w, info.h) > MAX_DIM) return 'too big';
  if (info.format === 'jpeg' && info.progressive && BASELINE_JPEG) return 'progressive';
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
        mime: IMAGE_TYPES[kind],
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
