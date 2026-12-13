# Futari Production Deployment Guide

Futari runs as a single lightweight Node.js HTTP server (`apps/server`) that:
- Serves the built PWA frontend (`apps/web/dist`), including the Rust/WASM solver, Web Worker, and CC0 SVG tile assets.
- Accepts user bug reports & screenshots (`POST /api/feedback`) and persists them safely to disk outside the web root.
- Exposes a fail-closed, token-authenticated Admin Feedback API (`/api/admin/feedback*`) for reviewing submitted reports and screenshots.

It is designed to run **plain HTTP on localhost / an internal network** behind your existing TLS-terminating reverse proxy (**nginx**).

---

## Environment Variables

| Variable | Default | Description |
| :--- | :--- | :--- |
| `HOST` | `127.0.0.1` | Bind address (keep `127.0.0.1` on bare metal, or `0.0.0.0` inside Docker; host publish defaults to dual-stack `8080:8080`, override via `FUTARI_PORT_BIND` in `.env` e.g. `127.0.0.1:8080:8080`). |
| `PORT` | `8080` | Internal HTTP port proxied by nginx. |
| `FUTARI_DIST_DIR` | `apps/web/dist` | Path to the built Vite frontend bundle. |
| `FUTARI_DATA_DIR` | `apps/server/data` | Writable directory where `feedback/reports/` and `feedback/uploads/` are stored. |
| `FUTARI_ADMIN_TOKEN` | *(empty = disabled)* | Secret Bearer token (**minimum 16 chars**, recommend `openssl rand -hex 32`). If unset, `/api/admin/*` fails closed with `503`. |
| `FUTARI_TRUST_PROXY` | `false` | Set `true` when behind nginx so rate-limiting uses `X-Real-IP` / rightmost `X-Forwarded-For`. |
| `FUTARI_TRUSTED_PROXIES` | `127.0.0.1,::1,::ffff:127.0.0.1` | Comma-separated proxy socket IPs allowed to supply `X-Real-IP` / `X-Forwarded-For` / `X-Forwarded-Host`. |
| `FUTARI_MAX_STORAGE_MB` | `250` | Hard disk quota for stored feedback JSON + screenshots (also capped at 5,000 reports). |

---

## Option A — Docker Compose Behind Nginx (Recommended)

1. Create `.env` next to `docker-compose.yml` (see [`.env.example`](../.env.example)) with a strong admin token, and optionally `FUTARI_TRUSTED_PROXIES` if nginx connects from another host (e.g. over Tailscale):
   ```bash
   cat <<EOF > .env
   FUTARI_ADMIN_TOKEN=$(openssl rand -hex 32)
   # Optional: restrict host port binding (defaults to dual-stack 8080:8080)
   # FUTARI_PORT_BIND=127.0.0.1:8080:8080
   # Optional: include your remote nginx / Tailscale IP (overrides the default list, so keep 172.17.0.1,172.18.0.1)
   # FUTARI_TRUSTED_PROXIES=127.0.0.1,::1,::ffff:127.0.0.1,172.17.0.1,172.18.0.1,100.x.y.z
   EOF
   chmod 600 .env
   ```
2. Build and start the hardened non-root container (publishes dual-stack `8080:8080` by default; override via `FUTARI_PORT_BIND` in `.env` to restrict to loopback or a specific Tailscale IP):
   ```bash
   docker compose up -d --build
   ```
3. Verify internal health:
   ```bash
   curl -s http://127.0.0.1:8080/api/health
   # {"status":"ok"}
   ```
4. Point your existing HTTPS nginx server block at `<futari-host>:8080` (e.g. `127.0.0.1:8080` locally or your host's Tailscale IP) using [`deploy/nginx-futari.conf`](../deploy/nginx-futari.conf) as a template, then reload nginx:
   ```bash
   sudo nginx -t && sudo systemctl reload nginx
   ```

> **Docker proxy IP note:** Check the source IP seen by the container (e.g., `172.17.0.1` / your compose bridge gateway, or your remote nginx/Tailscale IP) and set `FUTARI_TRUSTED_PROXIES` in `.env` if needed so per-IP rate limiting and `X-Forwarded-Host` checks trust nginx's forwarded headers. Setting `FUTARI_TRUSTED_PROXIES` in `.env` replaces the default list, so keep the local/bridge gateway IPs alongside any remote proxy IP.

---

## Option B — Bare-Metal Linux + systemd Behind Nginx

### 1. Build Artifacts
Requires **Rust** (`wasm32-unknown-unknown` target), **`wasm-bindgen-cli` 0.2.130** (or `wasm-pack`), and **Node.js 22+**.

```bash
git clone <your-repo-url> /opt/futari
cd /opt/futari

# Install web & server dependencies
npm --prefix apps/web ci
npm --prefix apps/server ci --omit=dev

# Build Rust/WASM engine + Vite PWA frontend
npm run build
```

### 2. Create Service User, Data Directory & Env File
```bash
sudo useradd --system --no-create-home --shell /usr/sbin/nologin futari
sudo mkdir -p /var/lib/futari /etc/futari
sudo chown -R futari:futari /var/lib/futari
sudo chmod 700 /var/lib/futari

sudo tee /etc/futari/futari.env > /dev/null <<EOF
HOST=127.0.0.1
PORT=8080
FUTARI_DIST_DIR=/opt/futari/apps/web/dist
FUTARI_DATA_DIR=/var/lib/futari
FUTARI_TRUST_PROXY=true
FUTARI_TRUSTED_PROXIES=127.0.0.1,::1,::ffff:127.0.0.1
FUTARI_MAX_STORAGE_MB=250
FUTARI_ADMIN_TOKEN=$(openssl rand -hex 32)
EOF
sudo chmod 600 /etc/futari/futari.env
sudo chown root:root /etc/futari/futari.env
```

### 3. Install & Start systemd Unit
```bash
sudo cp /opt/futari/deploy/futari.service /etc/systemd/system/futari.service
sudo systemctl daemon-reload
sudo systemctl enable --now futari
sudo systemctl status futari
```

### 4. Configure Nginx Reverse Proxy
Copy/adapt [`deploy/nginx-futari.conf`](../deploy/nginx-futari.conf) into your existing HTTPS nginx site config (ensure `client_max_body_size 18M;` and `proxy_set_header X-Real-IP $remote_addr;` are present), then test and reload:

```bash
sudo nginx -t && sudo systemctl reload nginx
```

---

## Reviewing Submitted Feedback & Screenshots

### Option 1: In-Browser Admin Feedback Inbox
1. Open Futari in your browser → **Settings & Packs** → **Open Feedback Inbox (Admin)**.
2. Paste your `FUTARI_ADMIN_TOKEN` (held strictly in memory while the modal is open and wiped automatically when closed or locked).
3. Filter by status (`open` / `reviewed` / `resolved`), click **Load Screenshot** to view attached images safely in an in-modal lightbox, update status, or delete reports.

### Option 2: Server CLI / Disk Inspection
Reports are stored as plain JSON files (`<data-dir>/feedback/reports/<uuid>.json`) and quarantined raster images (`<data-dir>/feedback/uploads/<uuid>_<n>.{png,jpg,webp}`).

```bash
# Bare metal:
FUTARI_DATA_DIR=/var/lib/futari node /opt/futari/scripts/review-feedback.mjs
FUTARI_DATA_DIR=/var/lib/futari node /opt/futari/scripts/review-feedback.mjs --status=open

# Docker:
docker compose exec futari node /app/scripts/review-feedback.mjs --status=open
```

---

## Security Controls Summary

- **Zero-vulnerability production dependencies:** `apps/server` uses only `busboy@1.6.0` (exact-pinned, zero `zod` bloat); both `apps/server` and `apps/web` report `0` production `npm audit` vulnerabilities.
- **Upload & DoS hardening:** Streaming `Transform` 16 MB body cap, max 3 files / 5 MB each, global concurrency cap (4 concurrent uploads), early 12-byte prefix rejection + strict structural PNG (`IHDR` + `<=16384px` + `IEND`) / JPEG (`SOI` + `SOF` `<=16384px` + `EOI`) / WebP (`RIFF` size + `VP8*` `<=16384px`) validation (SVGs & polyglots blocked), atomic disk quota reservation, and Slowloris HTTP timeouts.
- **Quarantined screenshots:** Stored outside `dist/`, never served publicly, served via authenticated `/api/admin/*` with `Content-Disposition: attachment`, `X-Content-Type-Options: nosniff`, and `Content-Security-Policy: default-src 'none'; sandbox`, and displayed in a MIME-verified in-modal lightbox (never navigating to top-level `blob:` tabs).
- **Auth & Rate Limiting:** Constant-time SHA-256 admin token comparison, pre-auth brute-force lockout (`429`), trusted-proxy socket allowlist for `X-Real-IP` / `X-Forwarded-For` / `X-Forwarded-Host`, same-origin + `Sec-Fetch-Site` checks, and honeypot spam filtering.
- **WASM & Frontend Hardening:** Strict length/bounds validation on all `mahjong-wasm` exports (eliminating OOB/underflow panics & OOM DoS), strict `manifest.id` & prototype-key validation on external language packs, RFC 4180 CSV formula injection neutralization, and Workbox `navigateFallbackDenylist: [/^\/api\//]`.
