FROM node:22-alpine@sha256:0a7108bf6c7bf5de370ffb1a3ed6be93d405b43ff159f681a8d18c0e2bc2e402
WORKDIR /app
COPY --chown=node:node server.js ./
USER node
ENV PORT=8080 IDLE_MS=100 APP_WORKERS=1 MAX_QUEUE=1024
EXPOSE 8080
CMD ["node", "server.js"]
