FROM node:26.15.0-bookworm-slim@sha256:4a5807762790d6e489c993634938788d597859e636be4c5219f4f3690119ba2f
WORKDIR /opt/filedrop
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-fund --no-audit && npm cache clean --force
COPY app/ ./app/
COPY upload-page/ ./upload-page/
USER 12001:12001
CMD ["node", "app/server.js"]
