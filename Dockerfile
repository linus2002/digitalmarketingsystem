# GetMeds Marketing Hub: one container that runs the API and serves the built React app on port 4000.
# PostgreSQL runs separately (in Coolify: a PostgreSQL resource in the same project, or docker-compose.yml).
# See DEPLOY.md for the Coolify steps and the environment variables. The build itself needs no variables.

# ---- Build: compile the API (TypeScript) and the React app ----
FROM node:22-bookworm-slim AS build
WORKDIR /app

# Workspace manifests first, so the npm install layer is reused when only source code changes.
COPY package.json package-lock.json ./
COPY server/package.json server/
COPY client/package.json client/
# The embedded PostgreSQL in the root devDependencies is only for local development: skip its download.
# --include=dev: the compilers (tsc, vite) are dev dependencies, and NODE_ENV=production passed in as a build
# argument (Coolify can do that) would otherwise leave them out.
RUN npm ci -w server -w client --include-workspace-root=false --include=dev --no-audit --no-fund

COPY server/ server/
COPY client/ client/
RUN npm run build -w server && npm run build -w client


# ---- Runtime: only what the server needs to run ----
FROM node:22-bookworm-slim AS runtime
WORKDIR /app

# ffmpeg: TikTok video conversion and burned-in subtitles. fonts-liberation: Arial-compatible fonts for the
# subtitles (fontconfig maps Arial to Liberation Sans). tini: passes Coolify's stop signal on so a post being sent
# finishes cleanly. setpriv (util-linux, already in the base image) drops from root to the node user at start.
RUN apt-get update \
  && apt-get install -y --no-install-recommends ffmpeg fonts-liberation tini ca-certificates \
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

# Uploaded images/videos and logs: add persistent storage for these in Coolify (see DEPLOY.md). No VOLUME line, so a
# redeploy without storage configured doesn't leave a new anonymous volume behind each time.
# The container starts as root only to give these folders to the node user (a host-folder mount arrives owned by
# root); the entrypoint then runs migrations, the seed and the API as node.
RUN mkdir -p server/uploads logs \
  && chmod +x scripts/docker-entrypoint.sh \
  && chown -R node:node server/uploads logs

EXPOSE 4000

HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||4000)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["/usr/bin/tini", "--", "/app/scripts/docker-entrypoint.sh"]
