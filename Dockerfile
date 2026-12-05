FROM node:22-slim AS deps
WORKDIR /usr/src/app
COPY package*.json ./
RUN npm ci --omit=dev

FROM node:22-slim
WORKDIR /usr/src/app
# More libuv threads: every CDN probe does a DNS lookup on this pool.
ENV NODE_ENV=production \
    LOG_LEVEL=info \
    PORT=61328 \
    UV_THREADPOOL_SIZE=16
COPY --from=deps /usr/src/app/node_modules ./node_modules
COPY package.json addon.js server.js ./
COPY lib ./lib
COPY public ./public
EXPOSE 61328
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "require('http').get('http://127.0.0.1:61328/health', r => process.exit(r.statusCode === 200 ? 0 : 1)).on('error', () => process.exit(1))"
USER node
CMD ["node", "server.js"]
