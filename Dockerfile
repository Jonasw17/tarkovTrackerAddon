FROM node:22-alpine

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=7777 \
    DATA_DIR=/data

WORKDIR /app
COPY server.js index.html app.js ./

# /data holds stash.json and the game-data cache; owned by the unprivileged 'node' user
RUN mkdir -p /data && chown node:node /data
VOLUME /data
USER node

EXPOSE 7777
HEALTHCHECK --interval=60s --timeout=5s --start-period=30s --retries=3 \
  CMD wget -qO- http://127.0.0.1:7777/healthz || exit 1

CMD ["node", "server.js"]
