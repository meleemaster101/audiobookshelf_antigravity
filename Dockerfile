ARG NUSQLITE3_DIR="/usr/local/lib/nusqlite3"
ARG NUSQLITE3_PATH="${NUSQLITE3_DIR}/libnusqlite3.so"

### STAGE 0: Fetch the pinned React client runtime. ###
FROM node:24-alpine AS fetch-client

WORKDIR /fetch
COPY package.json /fetch/package.json
COPY scripts/fetch-client-react-runtime.js /fetch/scripts/fetch-client-react-runtime.js
RUN node scripts/fetch-client-react-runtime.js --out /out/client-react

ARG ROUTER_BASE_PATH="/audiobookshelf"

# Apply the configured base path at build time (default /audiobookshelf), so a container
# with that ROUTER_BASE_PATH doesn't rewrite .next at startup.
RUN ROUTER_BASE_PATH="${ROUTER_BASE_PATH}" node --input-type=module -e "\
  const m = await import('/out/client-react/scripts/rewriteBuildBasePath.mjs'); \
  if (!m.rewriteBuildBasePath('/out/client-react/.next', m.getConfiguredBasePath())) throw new Error('Base path was not applied');"

# Normalize runtime permissions in the fetch stage so the final image does not
# duplicate .next in a second layer. Keep compiled server files read-only to
# non-root users and grant write access only to .next/cache for Next's disk cache.
RUN chmod -R u=rwX,go=rX /out/client-react && \
  mkdir -p /out/client-react/.next/cache && \
  chmod 1777 /out/client-react/.next/cache

### STAGE 1: Compile server on the builder CPU (avoid QEMU SIGILL from tsc on arm64) ###
FROM --platform=$BUILDPLATFORM node:24-alpine AS compile-server

WORKDIR /server
COPY index.js package* tsconfig.server.json /server
COPY /server /server/server
RUN npm ci --include=dev --ignore-scripts && npm run build:server

### STAGE 2: Install native server deps for the target arch ###
FROM node:24-alpine AS build-server

ARG NUSQLITE3_DIR
ARG TARGETPLATFORM

ENV NODE_ENV=production

RUN apk add --no-cache --update \
  curl \
  make \
  python3 \
  g++ \
  unzip

WORKDIR /server
COPY index.js package* /server
COPY /server /server/server
COPY --from=compile-server /server/dist-server /server/dist-server

RUN case "$TARGETPLATFORM" in \
  "linux/amd64") \
  NUSQLITE3_URL="https://github.com/mikiher/nunicode-sqlite/releases/download/v1.2/libnusqlite3-linux-musl-x64.zip" && \
  NUSQLITE3_SHA256="6fdd092b6ba471d9bd1d5c3b01da4ca2bd84f41b03c91ccc0db6d75f1d97e52d" ;; \
  "linux/arm64") \
  NUSQLITE3_URL="https://github.com/mikiher/nunicode-sqlite/releases/download/v1.2/libnusqlite3-linux-musl-arm64.zip" && \
  NUSQLITE3_SHA256="91e2fc92e473f07c59df9b430e6ff120e1b56cd9a6317e61ea123259669788a7" ;; \
  *) echo "Unsupported platform: $TARGETPLATFORM" && exit 1 ;; \
  esac && \
  curl -fsSL -o /tmp/library.zip "$NUSQLITE3_URL" && \
  echo "${NUSQLITE3_SHA256}  /tmp/library.zip" | sha256sum -c - && \
  unzip /tmp/library.zip -d $NUSQLITE3_DIR && \
  rm /tmp/library.zip

RUN npm ci --omit=dev

### STAGE 3: Create minimal runtime image ###
FROM node:24-alpine

ARG NUSQLITE3_DIR
ARG NUSQLITE3_PATH

# Install only runtime dependencies
RUN apk upgrade --no-cache && \
  apk add --no-cache \
  tzdata \
  ffmpeg \
  tini

WORKDIR /app

# Permissions are normalized in the fetch-client stage so .next is not duplicated
# in a second layer: server code stays read-only to non-root users, and .next/cache is writable.
COPY --from=fetch-client /out/client-react /app/client-react
COPY --from=build-server /server /app
COPY --from=build-server ${NUSQLITE3_PATH} ${NUSQLITE3_PATH}

EXPOSE 80

ENV PORT=80
ENV NODE_ENV=production
ENV CONFIG_PATH="/config"
ENV METADATA_PATH="/metadata"
ENV SOURCE="docker"
ENV REACT_CLIENT_PATH="/app/client-react"
ENV NUSQLITE3_DIR=${NUSQLITE3_DIR}
ENV NUSQLITE3_PATH=${NUSQLITE3_PATH}

ENTRYPOINT ["tini", "--"]
CMD ["node", "dist-server/index.js"]
