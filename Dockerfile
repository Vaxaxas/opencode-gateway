FROM oven/bun:1.3.14

WORKDIR /app

# Install runtime dependencies (e.g. socks for scripts/socks5-bridge.ts) without devDependencies.
COPY package.json bun.lock ./
RUN bun install --production --frozen-lockfile
COPY src ./src
COPY scripts ./scripts
COPY docs ./docs
COPY README.md ./
COPY LICENSE ./

ENV HOST=0.0.0.0 \
    PORT=8787 \
    DB_PATH=/data/gateway.db \
    PROXY_FILE=/app/proxies.txt \
    OPENCODE_WORKDIR=/workspace \
    OPENCODE_PLATFORM=linux \
    LOG_LEVEL=info

RUN mkdir -p /data && chown -R bun:bun /app /data
USER bun

VOLUME ["/data"]
EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["bun", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||'8787')+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]

CMD ["bun", "src/index.ts"]
