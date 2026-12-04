# RetroProxy in one container: Node, Chromium and every library Chromium
# needs come from Microsoft's Playwright image. Its version must match the
# "playwright" version in package-lock.json (1.65.2).
FROM mcr.microsoft.com/playwright:v1.65.2-noble

WORKDIR /app
ENV NODE_ENV=production

# --chmod: the files stay readable by the app user even if they are private
# (mode 600) in the folder the image is built from.
COPY --chmod=644 package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY --chmod=755 src ./src

ENV PORT=8080 \
    HOST=0.0.0.0
EXPOSE 8080

# Run as the image's unprivileged user, not root.
USER pwuser

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD node -e "require('http').get('http://127.0.0.1:'+(process.env.PORT||8080)+'/',r=>process.exit(r.statusCode<500?0:1)).on('error',()=>process.exit(1))"

CMD ["node", "src/server.js"]
