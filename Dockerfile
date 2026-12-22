FROM node:20-alpine

LABEL org.opencontainers.image.title="Proxmox Out-of-Band Micro-Panel" \
      org.opencontainers.image.description="Lightweight Proxmox VE noVNC console for Host Shell, QEMU VMs, and LXC containers"

ENV NODE_ENV=production \
    PORT=3000 \
    PVE_VERIFY_SSL=false \
    SESSION_TTL_HOURS=12 \
    COOKIE_SECURE=false \
    DIRECT_CONSOLE_ALLOWLIST=

WORKDIR /app

COPY --chown=node:node package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force

COPY --chown=node:node server.js ./
COPY --chown=node:node public ./public

USER node
EXPOSE 3000

HEALTHCHECK --interval=60s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -q --spider http://127.0.0.1:${PORT:-3000}/healthz || exit 1

CMD ["node", "server.js"]
