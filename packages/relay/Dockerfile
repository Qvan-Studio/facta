# The facta relay image. Build from the repository root:
#   docker build -f packages/relay/Dockerfile -t facta-relay .

# Bun 1.4.5, the version in package.json "packageManager". This stage only makes a JavaScript bundle,
# the same for every platform, so it runs on the build machine's own: Bun is never emulated.
FROM --platform=$BUILDPLATFORM oven/bun:1.4.5@sha256:3aa040e5445efa09d75bb428a64ba50db13e2b3ac9b6b0c7f145615f62b2ee18 AS build
WORKDIR /src
# Every workspace manifest: without them the lockfile would not match.
COPY package.json bun.lock ./
COPY packages/eval/package.json packages/eval/
COPY packages/facta/package.json packages/facta/
COPY packages/protocol/package.json packages/protocol/
COPY packages/relay/package.json packages/relay/
# The relay and the workspace packages it depends on; only the bundle is copied on.
RUN bun install --frozen-lockfile --production --filter '@qvan-studio/facta-relay...'
COPY packages/protocol packages/protocol
COPY packages/relay packages/relay
# facta-source resolves the protocol package to its sources, so nothing has to be built first.
RUN bun build packages/relay/src/bin.ts packages/relay/src/healthcheck.ts \
      --conditions=facta-source --target=node --outdir /out \
 && printf '{"type":"module"}\n' > /out/package.json

# Node 24.24.0; the repository needs 24.12.0 or newer (package.json "engines").
FROM node:24.24.0-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202
ENV FACTA_RELAY_HOST=0.0.0.0 \
    FACTA_RELAY_PORT=8710 \
    FACTA_RELAY_DATA_DIR=/data \
    NODE_ENV=production
RUN mkdir -p /data && chown node:node /data
COPY --from=build /out /app
USER node
VOLUME ["/data"]
EXPOSE 8710
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 CMD ["node", "/app/healthcheck.js"]
ENTRYPOINT ["node", "/app/bin.js"]
