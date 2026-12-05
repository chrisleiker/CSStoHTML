# RetroProxy, slim build: Node on Debian slim plus only Chromium's headless
# shell (no full Chrome, Firefox or WebKit) and a small set of fonts.
# Builds for amd64 and arm64.

# ---- Stage 1: npm packages and the headless browser ------------------------
FROM node:22-bookworm-slim AS build
WORKDIR /app
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
# --chmod: the files stay readable even if they are private (mode 600) in the
# folder the image is built from.
COPY --chmod=644 package.json package-lock.json ./
RUN npm ci --omit=dev \
 && npx playwright install --only-shell chromium \
 && npm cache clean --force

# ---- Stage 2: what runs ----------------------------------------------------
FROM node:22-bookworm-slim

# The libraries Chromium's headless shell loads, and fonts: Liberation
# (metric-compatible with Arial/Times/Courier, so text wraps like on real
# sites), DejaVu as a wide-coverage fallback, and colour emoji.
# Add more at build time, e.g. --build-arg EXTRA_FONTS="fonts-wqy-zenhei"
# for Chinese/Japanese/Korean pages.
ARG EXTRA_FONTS=""
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      libasound2 libatk-bridge2.0-0 libatk1.0-0 libatspi2.0-0 libcairo2 \
      libcups2 libdbus-1-3 libdrm2 libgbm1 libglib2.0-0 libnspr4 libnss3 \
      libpango-1.0-0 libx11-6 libxcb1 libxcomposite1 libxdamage1 libxext6 \
      libxfixes3 libxkbcommon0 libxrandr2 libfontconfig1 libfreetype6 \
      fonts-liberation fonts-dejavu-core fonts-noto-color-emoji \
      $EXTRA_FONTS \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
ENV NODE_ENV=production \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    PORT=8080 \
    MODERN_PORT=8081 \
    HOST=0.0.0.0
COPY --from=build /ms-playwright /ms-playwright
COPY --from=build /app/node_modules ./node_modules
COPY --chmod=644 package.json ./
COPY --chmod=755 src ./src

# 8080: Netscape 7 and other old browsers. 8081: modern browsers on old machines.
EXPOSE 8080 8081
# Run as the image's unprivileged "node" user, not root.
USER node

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD node -e "require('http').get('http://127.0.0.1:'+(process.env.PORT||8080)+'/',r=>process.exit(r.statusCode<500?0:1)).on('error',()=>process.exit(1))"

CMD ["node", "src/server.js"]
