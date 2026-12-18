# syntax=docker/dockerfile:1.7

# ==========================================
# Stage 1: Build static assets & prune deps
# ==========================================
FROM node:22-alpine AS builder

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY . .

# 同步第三方库本地回退文件、编译生产版 Tailwind CSS 并做语法校验
RUN npm run build \
 && npm prune --omit=dev \
 && npm cache clean --force

# ==========================================
# Stage 2: Minimal production runtime
# ==========================================
FROM node:22-alpine AS runner

LABEL org.opencontainers.image.title="LibreTV"
LABEL org.opencontainers.image.description="LibreTV - 轻量级在线视频聚合搜索与观看平台（SQLite + Redis）"
LABEL org.opencontainers.image.licenses="Apache-2.0"

WORKDIR /app

ENV NODE_ENV=production \
    PORT=3000 \
    SQLITE_DB_PATH=/app/data/libretv.db \
    REDIS_KEY_PREFIX=libretv: \
    CACHE_TTL=86400 \
    VOD_CACHE_TTL=300 \
    CACHE_MAX_AGE=1d \
    REQUEST_TIMEOUT=8000 \
    MAX_RETRIES=2 \
    DEBUG=false

# 仅复制运行时必要文件，减小镜像体积并避免暴露部署配置与测试文件
COPY --from=builder --chown=node:node /app/package.json ./package.json
COPY --from=builder --chown=node:node /app/node_modules ./node_modules
COPY --from=builder --chown=node:node /app/server.mjs ./server.mjs
COPY --from=builder --chown=node:node /app/lib ./lib
COPY --from=builder --chown=node:node /app/migrations ./migrations
COPY --from=builder --chown=node:node /app/css ./css
COPY --from=builder --chown=node:node /app/js ./js
COPY --from=builder --chown=node:node /app/libs ./libs
COPY --from=builder --chown=node:node /app/image ./image
COPY --from=builder --chown=node:node /app/index.html ./index.html
COPY --from=builder --chown=node:node /app/player.html ./player.html
COPY --from=builder --chown=node:node /app/admin.html ./admin.html
COPY --from=builder --chown=node:node /app/watch.html ./watch.html
COPY --from=builder --chown=node:node /app/manifest.json ./manifest.json
COPY --from=builder --chown=node:node /app/service-worker.js ./service-worker.js
COPY --from=builder --chown=node:node /app/robots.txt ./robots.txt
COPY --from=builder --chown=node:node /app/sources.example.json ./sources.example.json

# 创建 SQLite 数据目录并清理测试文件，使用非 root 用户运行
RUN rm -f /app/lib/*.test.mjs \
 && mkdir -p /app/data \
 && chown -R node:node /app/data

USER node

EXPOSE 3000
VOLUME ["/app/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/healthz').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "server.mjs"]
