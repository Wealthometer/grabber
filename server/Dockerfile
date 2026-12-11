# Builds the API server AND the web app into one image.
# Build from the repo root:  docker build -f server/Dockerfile -t grabber .

# ---- build the web app ----
FROM node:22-slim AS web
WORKDIR /app/web
COPY web/package*.json ./
RUN npm ci
COPY web/ ./
# Same-origin API when served by this server
ENV VITE_API_URL=""
RUN npm run build

# ---- build the server ----
FROM node:22-slim AS server
WORKDIR /app/server
COPY server/package*.json ./
RUN npm ci --omit=optional
COPY server/ ./
RUN npm run build && npm prune --omit=dev --omit=optional

# ---- runtime ----
FROM node:22-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg ca-certificates curl python3 python3-venv \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app/server
COPY --from=server /app/server/node_modules ./node_modules
COPY --from=server /app/server/dist ./dist
COPY --from=server /app/server/package.json ./package.json
COPY --from=web /app/web/dist ./public
RUN mkdir -p bin \
 && ARCH="$(dpkg --print-architecture)" \
 && if [ "$ARCH" = "arm64" ]; then ASSET=yt-dlp_linux_aarch64; else ASSET=yt-dlp_linux; fi \
 && curl -fsSL -o bin/yt-dlp "https://github.com/yt-dlp/yt-dlp/releases/latest/download/$ASSET" \
 && chmod +x bin/yt-dlp \
 && python3 -m venv /opt/gallery-dl \
 && /opt/gallery-dl/bin/pip install --no-cache-dir gallery-dl \
 && chown -R node:node /app/server /opt/gallery-dl
USER node
ENV NODE_ENV=production \
    PORT=3000 \
    FFMPEG_PATH=/usr/bin/ffmpeg \
    GALLERYDL_PATH=/opt/gallery-dl/bin/gallery-dl \
    AUTO_UPDATE_YTDLP=true
EXPOSE 3000
CMD ["node", "dist/index.js"]
