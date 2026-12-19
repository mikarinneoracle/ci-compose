FROM node:22.23.5-alpine@sha256:1314fb30ec37592d5845e5a160d522c0e680972aa534549940b8d73bde88481a AS dependencies
WORKDIR /app
ARG KIND
COPY ${KIND}/package.json ${KIND}/package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit && npm cache clean --force

FROM node:22.23.5-alpine@sha256:1314fb30ec37592d5845e5a160d522c0e680972aa534549940b8d73bde88481a AS runtime
# Assemble a shell-free filesystem with Node's runtime libraries and TLS roots.
RUN mkdir -p /runtime/etc/apk /runtime/tmp && chmod 1777 /runtime/tmp \
    && cp -r /etc/apk/keys /etc/apk/repositories /runtime/etc/apk/ \
    && apk --root /runtime --initdb --no-cache --no-scripts add musl libstdc++ libgcc libatomic ca-certificates-bundle \
    && cp /etc/alpine-release /etc/os-release /etc/passwd /etc/group /runtime/etc/

FROM scratch
COPY --from=runtime /runtime/ /
COPY --from=runtime /usr/local/bin/node /usr/local/bin/node
ENV PATH=/usr/local/bin
WORKDIR /app
COPY --from=dependencies /app/node_modules ./node_modules
ARG KIND
COPY runtime.js /runtime.js
COPY ${KIND}/index.js ${KIND}/package.json ./
ARG SIDECAR_GID=1000
USER 1000:${SIDECAR_GID}
CMD ["node", "index.js"]
