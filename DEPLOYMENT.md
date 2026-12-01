# DevSync Reproducible Deployment & Operations Guide

## 1. Architecture Prerequisites
- **PostgreSQL (Neon)**: Pooled `DATABASE_URL` (`?sslmode=require`) + non-pooled `DIRECT_URL` (`?sslmode=require`) for Prisma migrations.
- **API Host (`server/`)**: Node.js 22+ on a VPS / VM / container host with Docker socket access when enabling M1/M3 per-project container execution, PTY terminal, and DAP debugging. (Never mount the Docker socket inside project containers; prefer gVisor / Sysbox for untrusted multi-tenant workloads.)
- **Frontend (`client/`)**: Static SPA build (`client/dist/`) served by Nginx, Caddy, Cloudflare Pages, or Vercel.

---

## 2. Environment Configuration (`server/.env`)
```env
NODE_ENV=production
PORT=5000
CLIENT_ORIGIN=https://app.example.com

# Neon PostgreSQL (use SSL in production)
DATABASE_URL=postgresql://app_role:***@ep-example-pooler.region.aws.neon.tech/neondb?sslmode=require
DIRECT_URL=postgresql://migration_role:***@ep-example.region.aws.neon.tech/neondb?sslmode=require

# Cryptographic secrets (32+ bytes / base64 32-byte key for AES-256-GCM Git creds)
JWT_ACCESS_SECRET=<random-64-char-hex>
JWT_REFRESH_SECRET=<random-64-char-hex>
GIT_CRED_KEY=<openssl rand -base64 32>

# Code Execution (Judge0 & Docker Runtime)
JUDGE0_API_URL=https://judge0.internal.example.com
JUDGE0_API_KEY=<judge0-key-if-rapidapi>
DOCKER_SOCKET=/var/run/docker.sock
WORKSPACE_DIR=/var/lib/devsync/workspaces
GIT_DATA_DIR=/var/lib/devsync/git
ENV_CONTAINER_CPUS=1
ENV_CONTAINER_MEMORY_MB=512
ENV_CONTAINER_PIDS=256
ENV_IDLE_MINUTES=10

# WebRTC STUN / coturn REST API
# Leave TURN_URL & TURN_SECRET unset ONLY if you accept STUN-only (local/open-NAT) operation.
# Replace with your real coturn hostname/IP before production deployment (do not use turn.example.com).
STUN_URLS=stun:stun.l.google.com:19302
TURN_URL=turn:turn.yourdomain.com:3478
TURN_SECRET=<shared-coturn-static-auth-secret>
TURN_CREDENTIAL_TTL_SEC=3600
VOICE_MAX_PARTICIPANTS=8

# Google Gemini AI
GEMINI_API_KEY=<server-only-gemini-key>
GEMINI_MODEL=gemini-2.5-flash
GEMINI_COMPLETION_MODEL=gemini-2.5-flash-lite
```

---

## 3. Neon Database Migrations
Run schema migrations using the non-pooled `DIRECT_URL` before booting new API instances:
```bash
cd server
npm ci --omit=dev
npx prisma generate
npx prisma migrate deploy
```
Verification against a disposable empty Postgres database confirms clean schema application via `npx prisma migrate deploy`.

---

## 4. Docker Runtime & Security Isolation
Pre-pull supported base images (or let environment builds pull them) and run DevSync project containers with non-root UID, `NetworkMode=none` at runtime, `CapDrop=ALL`, `SecurityOpt=no-new-privileges:true`, CPU/memory/PID caps, and read-only rootfs except `/workspace`:
```bash
docker pull node:20-alpine
docker pull python:3.12-alpine
docker pull eclipse-temurin:21-jdk-alpine
docker pull gcc:14-bookworm
```
Check API health + Docker connectivity on the host before exposing traffic:
```bash
curl -s http://127.0.0.1:5000/api/v1/health
```

---

## 5. coturn TURN Server Configuration (`/etc/turnserver.conf`)
DevSync checks `TURN_URL` and `TURN_SECRET` on the server:
- If `TURN_URL` or `TURN_SECRET` is missing, empty, or uses a placeholder (`turn.example.com` or the sample secret), `GET /api/v1/projects/:projectId/voice/ice-servers` omits the placeholder TURN entry, returns `turnConfigured: false` (`natTraversalMode: "stun-only"`), and surfaces a **STUN-only (No TURN)** diagnostic in the Voice popover.
- Cross-network calls behind symmetric NATs or strict corporate firewalls **require** a reachable `coturn` relay (`TURN_URL` + `TURN_SECRET` or comma-separated `turn:` / `turns:` URLs).

Enable `use-auth-secret` matching `TURN_SECRET` so DevSync issues time-limited (`1h`) HMAC-SHA1 ephemeral TURN credentials:
```conf
listening-port=3478
tls-listening-port=5349
fingerprint
use-auth-secret
static-auth-secret=<same-as-TURN_SECRET>
realm=turn.yourdomain.com
total-quota=200
bps-capacity=0
no-multicast-peers
no-cli
```
Open firewall ports `3478/udp`, `3478/tcp`, `5349/tcp`, and UDP relay port range `49152-65535/udp`.

### Manual Cross-Network Browser Verification Checklist (Live Cursors & Voice)
1. **Different networks**: Open the workspace in Browser A (desktop Wi-Fi) and Browser B (mobile hotspot / cellular or separate network) as two project collaborators (`Owner` + `Editor`).
2. **Live cursor & selection**: Both users open the same file -> type concurrently, select multi-line text, rapidly switch between two files, disconnect/reconnect Wi-Fi on one browser, and revoke/re-grant access -> verify named colored cursors, selection highlights, zero ghost cursors after file switch/disconnect/revocation, and automatic cursor restoration after reconnect.
3. **Cross-network voice**: Both users click **Voice**:
   - Confirm microphone permission prompt & Voice diagnostics popover shows `Microphone: Live`, `NAT relay: TURN ready` (or `STUN-only (No TURN)` when unconfigured), `Remote audio: Playing`, and status `Live`.
   - If autoplay blocks audio in either browser, verify the **Enable audio** button appears and resumes remote speech on click.
   - Verify bidirectional speech, **Mute**/**Unmute** synchronization, and clean departure on **Leave** or role revocation.

---

## 6. Nginx Reverse Proxy (WebSockets, SSE Streaming & Frontend Deep Links)
Critical rules:
1. Pass `Upgrade` and `Connection` headers + long read timeouts for Socket.IO (`/socket.io/`).
2. Disable proxy buffering (`proxy_buffering off;`) for Gemini SSE streaming (`/api/v1/projects/*/ai/chat`).
3. Forward `X-Request-Id` and SPA `try_files $uri /index.html;` so workspace deep links (`/project/<id>?file=<fileId>#history`) reload cleanly.

```nginx
server {
  listen 443 ssl http2;
  server_name app.example.com;

  root /var/www/devsync/client/dist;
  index index.html;

  # SPA routing for /login, /dashboard, /project/:projectId?file=...#history
  location / {
    try_files $uri $uri/ /index.html;
  }

  # AI SSE endpoint: disable buffering so chunks stream immediately
  location ~ ^/api/v1/projects/[^/]+/ai/chat$ {
    proxy_pass http://127.0.0.1:5000;
    proxy_http_version 1.1;
    proxy_set_header Connection "";
    proxy_buffering off;
    proxy_cache off;
    chunked_transfer_encoding on;
    proxy_read_timeout 120s;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
  }

  # REST API
  location /api/ {
    proxy_pass http://127.0.0.1:5000;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    client_max_body_size 2m;
  }

  # Socket.IO WebSockets (Yjs, Presence, Terminal PTY, DAP, Voice Signaling)
  location /socket.io/ {
    proxy_pass http://127.0.0.1:5000;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_read_timeout 3600s;
    proxy_send_timeout 3600s;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
  }
}
```
