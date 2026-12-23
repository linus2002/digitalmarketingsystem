# GetMeds Marketing Hub: one container that runs the API and serves the built React app on port 4000.
# PostgreSQL runs separately (in Coolify: a PostgreSQL resource in the same project, or docker-compose.yml).
# See DEPLOY.md for the Coolify steps and the environment variables.

# ---- Build: compile the API (TypeScript) and the React app ----
FROM node:22-bookworm-slim AS build
WORKDIR /app

# Workspace manifests first, so the npm install layer is reused when only source code changes.
COPY package.json package-lock.json ./
COPY server/package.json server/
COPY client/package.json client/
# The embedded PostgreSQL in the root devDependencies is only for local development: skip its download.
RUN npm ci -w server -w client --include-workspace-root=false --no-audit --no-fund

COPY server/ server/
COPY client/ client/
RUN npm run build -w server && npm run build -w client


# ---- Runtime: only what the server needs to run ----
FROM node:22-bookworm-slim AS runtime
WORKDIR /app

# ffmpeg: TikTok video conversion. tini: passes Coolify's stop signal on so a post being sent finishes cleanly.
RUN apt-get update \
  && apt-get install -y --no-install-recommends ffmpeg tini ca-certificates \
  && rm -rf /var/lib/apt/lists/*

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=4000 \
    LOG_DIR=/app/logs \
    COOKIE_SECURE=true \
    TRUST_PROXY=true \
    WHISPER_ENABLED=false
# WHISPER_ENABLED=false: Debian's ffmpeg has no "whisper" filter, so the Caption Bot can't listen to videos here.

COPY package.json package-lock.json ./
COPY server/package.json server/
COPY client/package.json client/
RUN npm ci -w server --include-workspace-root=false --omit=dev --no-audit --no-fund && npm cache clean --force

COPY --from=build /app/server/dist server/dist
COPY --from=build /app/client/dist client/dist
COPY server/migrations server/migrations
COPY scripts/supervise.mjs scripts/docker-entrypoint.sh scripts/

# Uploaded images/videos and logs live in volumes so they survive redeploys.
RUN mkdir -p server/uploads logs \
  && chmod +x scripts/docker-entrypoint.sh \
  && chown -R node:node server/uploads logs
VOLUME ["/app/server/uploads", "/app/logs"]

USER node
EXPOSE 4000

HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||4000)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["/usr/bin/tini", "--", "/app/scripts/docker-entrypoint.sh"]
