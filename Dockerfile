FROM node:26.15.0-alpine3.25@sha256:df75aada7d777a1df91caffb68473c444bd6c9704280d878e6d66b4f638a58d3
ARG BUSYBOX_VERSION=1.38.0-r13
RUN apk add --no-cache "busybox=$BUSYBOX_VERSION" "busybox-binsh=$BUSYBOX_VERSION" "ssl_client=$BUSYBOX_VERSION"
WORKDIR /opt/filedrop
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-fund --no-audit && npm cache clean --force && \
    rm -r /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx
COPY app/ ./app/
COPY upload-page/ ./upload-page/
COPY download/ ./download/
USER 12001:12001
CMD ["node", "app/server.js"]
