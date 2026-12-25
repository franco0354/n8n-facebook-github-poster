FROM mcr.microsoft.com/playwright:v1.58.2-noble

WORKDIR /app

# Skip re-downloading browsers — Chromium is already baked into the base image
ENV NODE_ENV=production \
    PORT=3000 \
    PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1

COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund

COPY server.mjs ./

EXPOSE 3000

CMD ["node", "server.mjs"]
