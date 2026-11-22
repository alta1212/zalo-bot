# syntax=docker/dockerfile:1

# ---------- 1. build: install all deps and compile TypeScript ----------
FROM node:20-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
# postinstall patches codex-as-api (see scripts/patch-codex-as-api.mjs)
COPY scripts/patch-codex-as-api.mjs ./scripts/
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build

# ---------- 2. prod-deps: runtime dependencies only ----------
FROM node:20-bookworm-slim AS prod-deps
WORKDIR /app
COPY package.json package-lock.json ./
COPY scripts/patch-codex-as-api.mjs ./scripts/
RUN npm ci --omit=dev && npm cache clean --force

# ---------- 3. runtime ----------
FROM node:20-bookworm-slim AS runtime
ENV NODE_ENV=production \
    TZ=Asia/Ho_Chi_Minh
WORKDIR /app
COPY --from=prod-deps --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --chown=node:node package.json ./
USER node
# Long-running worker: no HTTP port is exposed.
CMD ["node", "dist/index.js"]
