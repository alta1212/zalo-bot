# syntax=docker/dockerfile:1

# ---------- 1. build: install all deps and compile TypeScript ----------
# Biên dịch TypeScript trên kiến trúc của máy build (nhanh, không qua QEMU); dist/ là JS nên chạy được trên mọi kiến trúc
FROM --platform=$BUILDPLATFORM node:20-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build

# ---------- 2. prod-deps: runtime dependencies only ----------
FROM node:20-bookworm-slim AS prod-deps
# Module native (utf-8-validate, bufferutil) không có bản prebuilt cho arm64 -> node-gyp cần Python + trình biên dịch.
# Chỉ cài ở stage này; stage runtime chỉ copy node_modules nên image cuối vẫn gọn.
RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 make g++ \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json ./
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
