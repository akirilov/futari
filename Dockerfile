# syntax=docker/dockerfile:1

# --- Stage 1: Build cleanroom Rust/WASM solver ---
FROM rust:1-slim-bookworm AS wasm-builder
WORKDIR /src

RUN rustup target add wasm32-unknown-unknown && \
    cargo install wasm-bindgen-cli --version 0.2.130 --locked

COPY Cargo.toml Cargo.lock ./
COPY crates ./crates

RUN cargo build -p mahjong-wasm --target wasm32-unknown-unknown --release --locked && \
    mkdir -p /wasm-out && \
    wasm-bindgen target/wasm32-unknown-unknown/release/mahjong_wasm.wasm \
      --target web --out-dir /wasm-out --out-name mahjong_wasm

# --- Stage 2: Build Vite + React PWA frontend ---
FROM node:22-slim AS web-builder
WORKDIR /src

COPY locales ./locales
COPY apps/web/package.json apps/web/package-lock.json ./apps/web/
RUN npm --prefix apps/web ci

COPY apps/web ./apps/web
COPY --from=wasm-builder /wasm-out ./apps/web/src/wasm
RUN npm --prefix apps/web run build

# --- Stage 3: Minimal non-root production HTTP runtime ---
FROM node:22-slim AS runtime
WORKDIR /app

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8080 \
    FUTARI_DIST_DIR=/app/dist \
    FUTARI_DATA_DIR=/data \
    FUTARI_TRUST_PROXY=false

COPY apps/server/package.json apps/server/package-lock.json ./apps/server/
RUN npm --prefix ./apps/server ci --omit=dev && \
    mkdir -p /data && \
    chown -R node:node /app /data

COPY --chown=node:node apps/server/src ./apps/server/src
COPY --chown=node:node scripts/review-feedback.mjs ./scripts/review-feedback.mjs
COPY --chown=node:node --from=web-builder /src/apps/web/dist ./dist

USER node
EXPOSE 8080
VOLUME ["/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 8080) + '/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "/app/apps/server/src/server.mjs"]
