// Step 1 HTML cleanup: remove scripts and trackers, and rewrite every
// URL so that clicks, forms and images all come back through the proxy.
import * as cheerio from 'cheerio';
import { toClientUrl, bestFromSrcset, rewriteCssUrls } from './urls.js';
import { isBlocked } from './blocklist.js';

const URL_ATTRS = {
  a: ['href'],
  area: ['href'],
  link: ['href'],
  img: ['src', 'longdesc'],
  input: ['src'],
  form: ['action'],
  frame: ['src'],
  body: ['background'],
  table: ['background'],
  td: ['background'],
  th: ['background'],
  video: ['poster'],
};

const REMOVE_SELECTORS = [
  'script', 'iframe', 'object', 'embed', 'applet', 'template', 'portal',
  'link[rel~="preload"]', 'link[rel~="modulepreload"]', 'link[rel~="prefetch"]',
  'link[rel~="preconnect"]', 'link[rel~="dns-prefetch"]', 'link[rel~="manifest"]',
  'link[rel~="serviceworker"]', 'link[as="script"]',
  'meta[http-equiv="Content-Security-Policy" i]', 'meta[http-equiv="content-type" i]',
  'meta[charset]', 'meta[http-equiv="origin-trial" i]', 'meta[name="referrer" i]',
];

export function rewriteHtml(html, pageUrl) {
  const $ = cheerio.load(html, { decodeEntities: false });

  // A <base href> changes how relative links resolve.
  let base = pageUrl;
  const baseHref = $('base[href]').attr('href');
  if (baseHref) {
    try {
      base = new URL(baseHref, pageUrl).href;
    } catch {}
  }
  $('base').remove();

  $(REMOVE_SELECTORS.join(',')).remove();

  // Scripts are gone, so show the fallback content meant for no-JS browsers.
  $('noscript').each((_, el) => {
    const inner = $(el).html() || '';
    $(el).replaceWith(inner);
  });

  // <picture>: keep only the <img>, choosing the best source.
  $('picture').each((_, el) => {
    const pic = $(el);
    const img = pic.find('img').first();
    if (!img.length) return pic.remove();
    const plain = pic.find('source').filter((_, s) => {
      const t = ($(s).attr('type') || '').toLowerCase();
      return !t || /jpe?g|png|gif/.test(t);
    }).first();
    if (plain.length && !img.attr('src')) img.attr('src', bestFromSrcset(plain.attr('srcset')));
    pic.replaceWith(img);
  });
  $('source').remove();

  // Lazy-loaded images normally get their real src from JavaScript.
  $('img').each((_, el) => {
    const img = $(el);
    const lazy =
      img.attr('data-src') || img.attr('data-lazy-src') || img.attr('data-original') || img.attr('data-url');
    const lazySet = img.attr('data-srcset') || img.attr('data-lazy-srcset');
    const src = img.attr('src') || '';
    const placeholder = !src || src.startsWith('data:image/gif') || src.startsWith('data:image/svg');
    if (placeholder && lazy) img.attr('src', lazy);
    else if (placeholder && (lazySet || img.attr('srcset'))) img.attr('src', bestFromSrcset(lazySet || img.attr('srcset')));
    else if (!src && img.attr('srcset')) img.attr('src', bestFromSrcset(img.attr('srcset')));
    img.removeAttr('srcset').removeAttr('sizes').removeAttr('loading').removeAttr('decoding').removeAttr('fetchpriority');
    for (const a of Object.keys(el.attribs)) if (a.startsWith('data-')) img.removeAttr(a);
  });

  // Rewrite URL attributes, drop event handlers and tracking pixels.
  $('*').each((_, el) => {
    const node = $(el);
    const attrs = el.attribs || {};
    for (const name of Object.keys(attrs)) {
      if (name.startsWith('on')) node.removeAttr(name);
    }
    for (const name of URL_ATTRS[el.tagName] || []) {
      if (attrs[name] != null) {
        const abs = (() => {
          try {
            return new URL(attrs[name], base).href;
          } catch {
            return attrs[name];
          }
        })();
        if ((el.tagName === 'img' || el.tagName === 'link') && isBlocked(abs)) {
          node.remove();
          return;
        }
        node.attr(name, toClientUrl(attrs[name], base));
      }
    }
    if (attrs.style && attrs.style.includes('url(')) node.attr('style', rewriteCssUrls(attrs.style, base));
    if (el.tagName === 'a') node.removeAttr('ping');
    if (el.tagName === 'form' && attrs.action == null) node.attr('action', toClientUrl(pageUrl, base));
  });

  // 1x1 tracking pixels that weren't on the blocklist.
  $('img').each((_, el) => {
    const w = $(el).attr('width');
    const h = $(el).attr('height');
    if ((w === '1' || w === '0') && (h === '1' || h === '0')) $(el).remove();
  });

  $('style').each((_, el) => {
    $(el).text(rewriteCssUrls($(el).text(), base));
  });

  // Declare UTF-8 in a form Netscape 7 understands.
  let head = $('head');
  if (!head.length) {
    $('html').prepend('<head></head>');
    head = $('head');
  }
  head.prepend('<meta http-equiv="Content-Type" content="text/html; charset=utf-8">');

  return $.html();
}

// "raw" mode: keep the page as the site sent it, scripts included, and only
// make links, images, forms and frames point at http:// so they come back
// through the proxy. Content-Security-Policy is removed because it would
// block the http:// versions of the page's own files.
const RAW_URL_ATTRS = {
  ...URL_ATTRS,
  script: ['src'],
  iframe: ['src'],
  embed: ['src'],
  source: ['src'],
  audio: ['src'],
  video: ['src', 'poster'],
  object: ['data'],
};

export function rewriteHtmlRaw(html, pageUrl) {
  const $ = cheerio.load(html, { decodeEntities: false });
  let base = pageUrl;
  const baseHref = $('base[href]').attr('href');
  if (baseHref) {
    try {
      base = new URL(baseHref, pageUrl).href;
    } catch {}
  }
  $('base').remove();
  $('meta[http-equiv="Content-Security-Policy" i], meta[http-equiv="content-type" i], meta[charset]').remove();
  $('script[integrity], link[integrity]').removeAttr('integrity');

  $('*').each((_, el) => {
    const node = $(el);
    const attrs = el.attribs || {};
    for (const name of RAW_URL_ATTRS[el.tagName] || []) {
      if (attrs[name] != null) node.attr(name, toClientUrl(attrs[name], base));
    }
    for (const name of ['srcset', 'data-srcset']) {
      if (attrs[name]) {
        node.attr(
          name,
          attrs[name]
            .split(/,(?=\s*\S)/)
            .map((part) => {
              const [u, ...rest] = part.trim().split(/\s+/);
              return [toClientUrl(u, base), ...rest].join(' ');
            })
            .join(', ')
        );
      }
    }
    if (attrs.style && attrs.style.includes('url(')) node.attr('style', rewriteCssUrls(attrs.style, base));
    if (el.tagName === 'form' && attrs.action == null) node.attr('action', toClientUrl(pageUrl, base));
  });
  $('style').each((_, el) => {
    $(el).text(rewriteCssUrls($(el).text(), base));
  });

  let head = $('head');
  if (!head.length) {
    $('html').prepend('<head></head>');
    head = $('head');
  }
  head.prepend('<meta http-equiv="Content-Type" content="text/html; charset=utf-8">');
  return $.html();
}
