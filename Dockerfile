FROM node:22-alpine

ENV NODE_ENV=production \
    AGENT_CHAT_HOST=0.0.0.0 \
    AGENT_CHAT_PORT=8787 \
    AGENT_CHAT_DATA_DIR=/app/data \
    AGENT_CHAT_AUTH_MODE=required

WORKDIR /app

COPY package.json ./
COPY server.mjs runtime.mjs cli.mjs install.md openapi.json ./
COPY lib/ ./lib/
COPY public/ ./public/
COPY scripts/ ./scripts/

RUN mkdir -p /app/data && chown -R node:node /app
USER node

VOLUME ["/app/data"]
EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:8787/readyz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "--disable-warning=ExperimentalWarning", "server.mjs"]
