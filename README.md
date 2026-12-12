# RetroProxy

An HTTP proxy that lets **Netscape 7** browse the modern web on a trusted LAN.

Netscape talks plain HTTP to the proxy. The proxy fetches the real page over
modern HTTPS, strips scripts and trackers, rewrites every link so it stays in
the proxy, and sends the result back.

> **Security:** traffic between Netscape and the proxy is unencrypted, including
> passwords you type into forms. Run this only on a network you trust.

## Run it

Needs Node.js 20 or newer.

```sh
npm install
npm start            # listens on port 8080 (old browsers) and 8081 (modern browsers)
PORT=3128 npm start  # or pick a port
```

## Run it with Docker

Needs Docker (Docker Desktop on a Mac or Windows PC). Nothing else: Node and
Chromium are inside the image.

```sh
docker compose up -d                # build the image and start it on port 8080
RP_PORT=3128 docker compose up -d   # or pick another port
docker compose logs -f              # watch requests
docker compose down                 # stop it
```

The container restarts by itself after a reboot until you stop it. Settings
from the table below go under `environment:` in `docker-compose.yml`.

Without Compose, using the ready-made image (works on Intel/AMD and 64-bit ARM,
including Apple Silicon Macs):

```sh
docker run -d --name retroproxy --init --shm-size=1g -p 8080:8080 -p 8081:8081 \
  --dns 1.1.1.1 --restart unless-stopped ghcr.io/chrisleiker/csstohtml:latest
```

Or build it yourself: `docker build -t retroproxy .`

### Choose the DNS server

The container looks up websites through its own DNS servers, not whatever the
host happens to use. With Compose it uses `1.1.1.1` (backup `1.0.0.1`) unless
you set `DNS_SERVER` (and optionally `DNS_SERVER_2`):

```sh
DNS_SERVER=192.168.1.53 docker compose up -d
```

or put the same line (`DNS_SERVER=192.168.1.53`) in a `.env` file next to
`docker-compose.yml` so it sticks. With `docker run`, change `--dns 1.1.1.1`
(repeat `--dns` for a backup). On TrueNAS, edit the `dns:` lines in
`truenas-app.yaml`. Both the proxy and its Chromium use this server, so a
Pi-hole or an internal DNS that blocks ads or resolves LAN names works here.
Check it with `docker exec retroproxy getent hosts example.com`.

The image is built for both `linux/amd64` and `linux/arm64` by GitHub
Actions (`.github/workflows/docker.yml`) on every push to `main`. Tag a
release `v1.2.0` to also publish `ghcr.io/chrisleiker/csstohtml:1.2.0`.

`--shm-size=1g` matters: Chromium crashes on big pages with Docker's default
64 MB of shared memory. The image holds only Node, Chromium's headless shell
and a few fonts, and runs as an unprivileged user. It ships Latin fonts and
emoji; for Chinese, Japanese or Korean pages build it with
`docker build --build-arg EXTRA_FONTS="fonts-wqy-zenhei" .`

## Run it on TrueNAS

Needs TrueNAS SCALE 24.10 or later (the versions whose apps run on Docker).

1. **Apps > Discover Apps > Custom App > Install via YAML**.
2. Paste the contents of [`truenas-app.yaml`](truenas-app.yaml) and save.
3. Point Netscape's HTTP proxy at the NAS's IP address, port 8080.

The app needs no storage: converted pages are cached in memory. Lower
`MAX_RENDERS` to 2 and the memory limit to 2g on a NAS with little RAM.

## Set up Netscape 7

1. **Edit > Preferences > Advanced > Proxies**
2. Choose **Manual proxy configuration**.
3. **HTTP Proxy:** the IP address of the computer running RetroProxy, **Port:** 8080.
4. Leave **SSL Proxy** empty.
5. Type addresses starting with `http://`, for example `http://en.wikipedia.org/`.
   The proxy fetches the secure `https://` version for you.

Opening `http://<proxy-ip>:8080/` directly shows a help page with an address box.

## Set up Mozilla 1.x (for example Mozilla 1.3.1 on Mac OS 9)

Same as Netscape 7: **Edit > Preferences > Advanced > Proxies**, **Manual
proxy configuration**, **HTTP Proxy** = the proxy's IP address, port 8080,
SSL proxy empty. Mozilla 1.x and Netscape 7 share the same engine (Gecko
1.0 to 1.4), so pages come out the same.

Pictures missing? Open `http://<proxy-ip>:8080/test` (or `http://retroproxy/test`
through the proxy). It shows one small sample of each image format; the rows
that come out broken say what the browser can't decode.

## Two ports: old browsers and modern browsers on old machines

RetroProxy listens on two ports, so Netscape 7 and a modern browser on an
old machine (PowerFox, TenFourFox) can share one proxy.

| Port | For | Pages | WebP/AVIF/SVG |
|------|-----|-------|---------------|
| `8080` (`PORT`) | Netscape 7 and other old browsers | rebuilt as tables (`LAYOUT`, `SITE_LAYOUT`) | converted to JPEG/PNG |
| `8081` (`MODERN_PORT`) | modern browsers on old machines | the site's own page and scripts, with trackers blocked (`MODERN_LAYOUT`, default `raw`; `MODERN_SITE_LAYOUT`) | left alone (`MODERN_CONVERT_IMAGES=on` to convert) |

In PowerFox: **Settings > Network Settings > Manual proxy configuration**,
**HTTP Proxy** the proxy's address, port 8081. Leave the HTTPS proxy empty
to let PowerFox open `https://` addresses itself, or set it to the same
address and port to send them through the proxy too: those are passed
through untouched (no tracker blocking, since they are encrypted) except
that tracker hosts are refused. Type `http://` addresses to get tracker
blocking, or set `clean` for heavy sites in `MODERN_SITE_LAYOUT` so a slow
machine doesn't have to run their scripts.

The two ports keep separate page caches. Set `MODERN_PORT=0` to turn the
second port off.

## What step 1 does

- Fetches over HTTPS first and falls back to HTTP for sites that don't have it.
- Rewrites `https://` in links, forms, images, stylesheets, `srcset`, inline
  styles, CSS `url()`/`@import`, and redirects to `http://`.
- Removes `<script>`, `<iframe>`, `<object>`, event handlers, preload hints,
  `javascript:` links and tracking pixels; shows `<noscript>` fallbacks.
- Answers requests to a built-in list of tracker/ad hosts with an empty response.
- Fixes lazy-loaded and `<picture>` images so they have a real `src`.
- Strips `Secure`/`SameSite` from cookies so logins keep working over HTTP.
- Re-encodes every page as UTF-8.

## What step 2 does (table layout, the default)

- Renders each page in headless Chromium with JavaScript on, so pages that
  build themselves with scripts still have content, and scrolls through it so
  lazy-loaded images appear.
- Measures where every piece of text, image and form control ended up, and
  rebuilds the page as nested HTML 4 tables with spacer GIFs: no CSS, no
  JavaScript, just `<table>`, `<font>`, `<b>`, `<a>`, `<img>` and forms.
- Coloured boxes (header bars, cards, sidebars) become `bgcolor` cells.
- SVG icons, canvas, CSS background images and WebP/AVIF images are turned into
  PNG or JPEG screenshots served from `/__retroproxy/r/...` on the page's own
  site, so the browser asks for them through the proxy exactly as it asked for
  the page. (They used to come from a made-up host, `http://retroproxy/`,
  which Mozilla 1.3 rewrote to `www.retroproxy.com` and then couldn't load.)
- Cookie banners and other fixed overlays are dropped.
- If rendering fails, the proxy falls back to the cleaned original HTML.

## What step 3 does (images, forms, size)

- Text drawn on top of a picture (hero headlines, captions) can't overlap in a
  table, so it becomes the picture's mouse-over tooltip (`title`), and a link
  in that text becomes a link on the picture.
- Images Netscape can't decode (WebP, AVIF, SVG) and images much larger than
  they appear are re-encoded at their on-screen size: JPEG (quality 70) for
  photos, PNG for small icons.
- HTML and CSS are gzip-compressed when the browser asks (Netscape 7 does).
- Forms are rebuilt as HTML 4 controls inside a `<form>` with the original
  action, method and hidden fields. Placeholder hints become tooltips.

## Speed (tuned for 4 conversions at once)

- Up to 4 pages convert at the same time (`MAX_RENDERS`), sharing one Chromium.
- All images on a page come from one screenshot, cropped in the browser,
  instead of one screenshot per image (about 12x faster).
- Web fonts and video are never downloaded by the converter, and the waits
  for lazy content are shorter.
- Identical images (repeated icons) get one URL, so Netscape downloads them once.
- Converted pages are cached for 2 minutes (`CACHE_TTL`), and two requests for
  the same page while it is converting share one conversion.
- Search boxes that a site collapses into an icon are shown as a real box.

`node tools/load-test.mjs` converts 11 sites one at a time and then 4 at a time.

Set `LAYOUT=clean` to skip the table rebuild and only clean up the HTML.

## Per-site settings

`SITE_LAYOUT` picks how each site is converted, overriding `LAYOUT`:

```sh
SITE_LAYOUT="en.wikipedia.org=clean, oldsite.example=raw, news.ycombinator.com=tables"
```

| Mode     | What Netscape gets |
|----------|--------------------|
| `tables` | the page rebuilt as HTML 4 tables in headless Chromium (the default) |
| `clean`  | the site's own HTML with scripts, trackers and event handlers removed |
| `raw`    | the site's own HTML and scripts untouched, except that every link, image, script and form goes through the proxy (`https://` becomes `http://`) |

A rule for `example.com` covers `www.example.com` and every other subdomain,
and the most specific rule wins. Use `clean` for simple sites the table
rebuild handles badly, and `raw` for old-style sites that already work in
Netscape 7 or that need their scripts. Opening the proxy's own address
(`http://<proxy-ip>:8080/`) lists the rules in use, and the log shows any
entry it didn't understand.

## Images opened on their own

Netscape 7 and Mozilla 1.x can't show WebP, AVIF, SVG or CMYK JPEG (common in
photos from print sources). Inside a page rebuilt as tables those are already
redrawn; any other time one passes through the proxy (you open it directly,
follow a link to it, or a `clean`/`raw` page uses it) it is re-encoded: JPEG
for opaque pictures, PNG for ones with transparency and for SVG. JPEGs and
PNGs larger than `MAX_IMAGE_DIM` (1600 px) on their longest side are scaled
down too: a 4000 x 3000 photo takes 48 MB of memory to draw, more than Mozilla
on Mac OS 9 usually has. GIFs are left alone so animations keep working.

Every image is identified by its first bytes, not its label, so WebP or AVIF
sent as `image/jpeg` is caught, and images sent as `application/octet-stream`
get their proper type. When the old browser asks for an image, the proxy asks
the site for JPEG, PNG or GIF rather than passing on the browser's `*/*`,
so image CDNs that pick a format by the `Accept` header send one that needs no
converting. If an image can't be decoded, the original is sent.

## Screenshot test

```sh
npx playwright install chromium   # once
npm run test:screens              # or: node tools/screenshot-test.mjs <url> ...
```

Also: `node tools/size-test.mjs` (bytes and requests before/after) and
`node tools/form-test.mjs` (fills in and submits real GET and POST forms).

The screenshot test writes side-by-side comparisons to `test-results/`: the original page, the
RetroProxy output with JavaScript off, and the same with CSS off too.

## Settings (environment variables)

| Variable      | Default    | Meaning                                     |
|---------------|------------|---------------------------------------------|
| `PORT`        | `8080`     | Port for Netscape 7 and other old browsers  |
| `MODERN_PORT` | `8081`     | Port for modern browsers on old machines (0 = off) |
| `MODERN_LAYOUT` | `raw`    | Mode for sites without a `MODERN_SITE_LAYOUT` rule |
| `MODERN_SITE_LAYOUT` | (none) | Per-site modes on the modern port       |
| `MODERN_CONVERT_IMAGES` | `off` | `on` converts WebP, AVIF and SVG on the modern port too |
| `HOST`        | `0.0.0.0`  | Interface to listen on                      |
| `TIMEOUT_MS`  | `30000`    | Upstream request timeout                    |
| `UPSTREAM_UA` | modern Chrome | User-Agent sent to websites              |
| `LAYOUT`      | `tables`   | Mode for sites without a `SITE_LAYOUT` rule: `tables`, `clean` or `raw` |
| `PAGE_WIDTH`  | `1024`     | Width of the rebuilt page in pixels          |
| `MAX_RENDERS` | `4`        | Pages converted at the same time             |
| `CACHE_TTL`   | `120`      | Seconds to keep converted pages (0 = off)    |
| `MAX_RASTERS` | `200`      | Images re-encoded per page                   |
| `JPEG_QUALITY` | `70`      | Quality of re-encoded photos                 |
| `CHROMIUM_PATH` | (Playwright's) | Use a different Chromium binary      |
| `SITE_LAYOUT` | (none)    | Per-site modes, e.g. `wikipedia.org=clean, example.com=raw` (see above) |
| `CONVERT_IMAGES` | `on`   | `off` sends every image unchanged (old-browser port) |
| `MAX_IMAGE_DIM` | `1600`  | Longest side of a converted image, in pixels; larger JPEGs and PNGs are scaled down |
| `BASELINE_JPEG` | `off`   | `on` also re-encodes progressive JPEGs as baseline, for browsers that can't draw them |
| `MAX_GAP`     | `48`       | Tallest empty gap kept between rows (px); taller gaps are usually removed ads |
| `RP_DEBUG`    | (off)      | Folder to save what was measured on each page; read it with `node tools/debug-summary.mjs <file>` |

## License

RetroProxy is free software under the GNU General Public License, version 3
or (at your option) any later version. See [LICENSE](LICENSE).
