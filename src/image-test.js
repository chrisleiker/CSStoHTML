// Image test page: one small sample of each image format and variant, so
// you can see at a glance which ones an old browser can draw. Open
// http://retroproxy/test through the proxy, or http://<proxy-ip>:8080/test
// directly.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspectImage, convertImage, IMAGE_TYPES } from './images.js';

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'test-images');

// [file, what it is, converted by the proxy?, what to expect]
const SAMPLES = [
  ['baseline.jpg', 'JPEG, baseline', false, 'Should show everywhere.'],
  ['progressive.jpg', 'JPEG, progressive', false, 'Mozilla 1.x should show it. If not, set BASELINE_JPEG=on.'],
  ['rgb.png', 'PNG, 24-bit', false, 'Should show everywhere.'],
  ['alpha.png', 'PNG with transparency', false, 'Should show, with the page colour behind the clear parts.'],
  ['palette.png', 'PNG, 256 colours', false, 'Should show everywhere.'],
  ['deep.png', 'PNG, 16 bits per channel', false, 'Should show.'],
  ['plain.gif', 'GIF', false, 'Should show everywhere.'],
  ['cmyk.jpg', 'JPEG in CMYK colours, as the site sent it', false, 'Old browsers show nothing or a broken picture.'],
  ['cmyk.jpg', 'The same CMYK JPEG, converted by the proxy', true, 'Should show.'],
  ['photo.webp', 'WebP, as the site sent it', false, 'Old browsers show nothing or a broken picture.'],
  ['photo.webp', 'WebP converted to JPEG by the proxy (the same encoder makes the photos in rebuilt pages)', true, 'Should show.'],
  ['alpha.webp', 'WebP with transparency converted to PNG by the proxy (the same encoder makes the icons in rebuilt pages)', true, 'Should show.'],
  ['large.jpg', 'Big JPEG, 3000 x 2000, as the site sent it (shown small)', false, 'Uses about 24 MB of memory to draw. May fail on Mac OS 9.'],
  ['large.jpg', 'The same big JPEG, scaled down by the proxy', true, 'Should show.'],
];

function page(req) {
  const host = req.headers.host || 'retroproxy';
  const rows = SAMPLES.map(([file, what, convert, expect], i) => {
    const src = `test/${file}${convert ? '?convert' : ''}`;
    const big = file === 'large.jpg';
    return `<tr valign="top"><td align="right"><b>${i + 1}</b></td>
<td><img src="${src}" width="160" height="${big ? 107 : 100}" border="1" alt="[${i + 1} not shown]"></td>
<td><font face="Arial, Helvetica, sans-serif" size="2"><b>${what}</b><br>${expect}<br><tt>${src}</tt></font></td></tr>`;
  }).join('\n');
  const n = SAMPLES.length;
  return `<!DOCTYPE HTML PUBLIC "-//W3C//DTD HTML 4.01 Transitional//EN">
<html><head><meta http-equiv="Content-Type" content="text/html; charset=utf-8"><title>RetroProxy image test</title></head>
<body bgcolor="#ffffcc"><font face="Arial, Helvetica, sans-serif">
<h2>RetroProxy image test</h2>
<p>Each row is one kind of picture. Note the numbers of the rows whose picture
is missing or broken. The background is yellow so you can see transparency.</p>
<p>This page came from <tt>${host.replace(/[<>&"]/g, '')}</tt>.</p>
<table border="0" cellpadding="4" cellspacing="0">
${rows}
<tr valign="top"><td align="right"><b>${n + 1}</b></td>
<td><img src="http://retroproxy/test/rgb.png" width="160" height="100" border="1" alt="[${n + 1} not shown]"></td>
<td><font face="Arial, Helvetica, sans-serif" size="2"><b>PNG from the address <tt>http://retroproxy/</tt></b><br>
Older versions of the proxy loaded pictures in rebuilt pages from this made-up address. They now come from each page's own site instead, so this row being broken no longer matters.</font></td></tr>
</table>
<hr><small>RetroProxy</small></font></body></html>`;
}

export async function serveImageTest(req, res, ownPath) {
  const u = new URL(req.url, 'http://retroproxy');
  const pathname = ownPath || u.pathname;
  if (pathname === '/test') {
    const html = page(req);
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': Buffer.byteLength(html), 'Cache-Control': 'no-cache' });
    return res.end(html);
  }
  const name = /^\/test\/([\w-]+\.(?:jpg|png|gif|webp))$/.exec(pathname)?.[1];
  let buf;
  try {
    buf = name && fs.readFileSync(path.join(DIR, name));
  } catch {}
  if (!buf) {
    res.writeHead(404);
    return res.end();
  }
  const info = inspectImage(buf);
  let type = IMAGE_TYPES[info.format] || 'application/octet-stream';
  if (u.searchParams.has('convert')) {
    const out = await convertImage(new Uint8Array(buf), info.format, null);
    buf = out.buf;
    type = out.type;
  }
  res.writeHead(200, { 'Content-Type': type, 'Content-Length': buf.length, 'Cache-Control': 'no-cache' });
  res.end(buf);
}

export function isImageTestPath(path) {
  return /^\/test(\/[\w-]+\.\w+)?$/.test(path);
}
