# syntax=docker/dockerfile:1
# Base image ships Chromium matching the pinned `playwright` npm version (1.65.1).
FROM mcr.microsoft.com/playwright:v1.65.1-jammy AS base
WORKDIR /app
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1

# ---- all deps (build + test) ----
FROM base AS deps
COPY package.json package-lock.json ./
RUN npm ci

# ---- compile ----
FROM deps AS build
COPY tsconfig.json tsconfig.build.json vitest.config.ts vitest.live.config.ts ./
COPY scripts ./scripts
COPY src ./src
RUN npm run build

# ---- test (offline fixtures, zero tokens) ----
FROM build AS test
COPY config ./config
COPY extractor_context.md ./
COPY test ./test
COPY clients ./clients
ENV LLM_MODE=live SCHEDULER_ENABLED=false
CMD ["npm", "test"]

# ---- runtime ----
FROM base AS runtime
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/dist ./dist
COPY config ./config
COPY extractor_context.md ./
RUN mkdir -p /app/data/sessions /app/skills /app/logs /app/test/fixtures && chown -R pwuser:pwuser /app
USER pwuser
VOLUME ["/app/data", "/app/skills", "/app/logs"]
EXPOSE 8085
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:8085/api/v1/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/index.js"]
