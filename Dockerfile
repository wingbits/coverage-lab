# syntax=docker/dockerfile:1
#
# Wingbits Coverage Lab. Two stages: build the web page, then a small runtime
# image with Node, the code, the built page and its one runtime dependency
# (better-sqlite3). Node runs the TypeScript directly, so there's no compile
# step for the server.
#
#   docker build -t coverage-lab .
#   docker run -d -p 8505:8505 -e FEED=<receiver IP> -v coverage-lab-data:/data -v /etc/localtime:/etc/localtime:ro coverage-lab

# The page is the same on every platform, so it's built once, natively, rather than
# under emulation for each platform of a multi-platform build.
FROM --platform=$BUILDPLATFORM node:22-alpine AS build
WORKDIR /build
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY tsconfig.json vite.config.ts ./
COPY src ./src
COPY web ./web
RUN npx tsc -p tsconfig.json --noEmit \
 && npx tsc -p web/tsconfig.json \
 && npx vite build

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production \
    DATA_DIR=/data \
    PORT=8505 \
    SQLITE_TMPDIR=/data/.tmp
COPY package.json package-lock.json ./
# better-sqlite3 ships ready-made binaries (Linux x64 and arm64, glibc and musl)
# and picks the right one at run time. --ignore-scripts stops npm trying to
# compile it, which would fail: there's no compiler in this image. Its C source
# and the Windows and macOS binaries aren't needed.
RUN npm ci --omit=dev --ignore-scripts \
 && npm cache clean --force \
 && cd node_modules/better-sqlite3 \
 && rm -rf deps src prebuilds/win32-* prebuilds/darwin-* \
 && mkdir -p /data \
 && chown node:node /data
COPY src ./src
COPY LICENSE NOTICE ./
COPY --from=build /build/dist/web ./dist/web
USER node
VOLUME /data
EXPOSE 8505
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s \
  CMD wget -q -O /dev/null "http://127.0.0.1:${PORT}/api/stations" || exit 1
CMD ["node", "--disable-warning=ExperimentalWarning", "src/main.ts"]
