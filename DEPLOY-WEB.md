# 🌐 Sarap Kiosk — Website / Cloud Deployment Guide

This folder is the **website (cloud-hosted) version** of Sarap Kiosk. It is the same zero-dependency Node.js app (no `npm install` packages, no build step), packaged so you can upload/deploy it to a cloud host and open it from any phone, tablet, PC or smart TV browser.

> **Host requirement:** Node.js **22.5 or newer** (for the built-in `node:sqlite`), plus **persistent disk/volume** for the `data/` folder (SQLite DB + uploaded logos). No database server needed.

---

## 1. What's inside

| File | Purpose |
| --- | --- |
| `server.js`, `db.js`, `printer.js`, `monitors.js`, `excel.js` | The app (Node built-ins only) |
| `public/` | All web pages & assets (`/`, `/cashier`, `/cashier-screen`, `/kds`, `/admin`, `/display`) |
| `package.json` | `npm start` → `node server.js`, `engines.node >= 22.5.0`, no dependencies |
| `Procfile` | `web: node server.js` for Heroku-style / Railway / Render-style hosts |
| `Dockerfile` + `.dockerignore` | For Docker-based cloud hosts (persistent volume at `/data`) |
| `test.js` | Self-test suite (`npm test` → 402 checks) — optional on the server |

The local Windows launchers (`Start *.cmd`) are **not needed** in the cloud. Open the pages directly in a browser:

| Page | URL |
| --- | --- |
| Customer Kiosk | `https://<your-domain>/` |
| Cashier Display | `https://<your-domain>/cashier` |
| Customer Screen (second screen) | `https://<your-domain>/cashier-screen` |
| Kitchen Display (KDS) | `https://<your-domain>/kds` |
| Admin Dashboard | `https://<your-domain>/admin` |
| Queue Display | `https://<your-domain>/display` |
| Health check | `https://<your-domain>/api/health` |

---

## 2. Environment variables (set these in your CloudHost panel)

| Variable | Recommended value | Notes |
| --- | --- | --- |
| `PORT` | _(host usually injects this)_ | The app also accepts `KIOSK_PORT`. If neither is set it listens on `3210`. |
| `KIOSK_HOST` | `0.0.0.0` | Default; needed so the host's reverse proxy can reach the app. |
| `KIOSK_DATA_DIR` | `/data` (or `data`) | Folder for `kiosk.db` and `uploads/`. **Must be on a persistent volume/disk** or data resets on redeploy. |
| `KIOSK_DB` | _(optional)_ | Full path override, e.g. `/data/kiosk.db`. Defaults to `<KIOSK_DATA_DIR>/kiosk.db`. |
| `KIOSK_ADMIN_PASSWORD` | a strong password | **Set this before first boot** — it becomes the initial staff/Admin/Cashier/KDS password (default is `admin123`). You can also change it later in Admin → Settings → Security. |
| `KIOSK_PUBLIC_URL` | `https://<your-domain>` | Optional — only used for the startup log links. |

Leave `KIOSK_MONITORS`, `KIOSK_BROWSER`, `KIOSK_RESET_DB` unset in the cloud.

---

## 3. Deploying on CloudHost (or any Node.js host)

### Option A — Node.js app (cPanel "Setup Node.js App" / Application Manager / VPS / PaaS)

1. Upload and extract the zip into the app folder (e.g. `sarap-kiosk/` or `public_html/sarap-kiosk/`). Make sure `package.json` and `server.js` are in the **application root**.
2. Create a **Node.js application** with:
   - **Node version:** 22.5+ (22 LTS or 24 recommended)
   - **Application root:** the folder where `server.js` sits
   - **Application startup file:** `server.js`
   - **Start command:** `npm start` (or `node server.js`)
3. Add the environment variables from §2 (`KIOSK_ADMIN_PASSWORD` especially, and `KIOSK_DATA_DIR` pointing to a persistent folder inside your account).
4. Start/restart the app and open your domain — the first boot creates `data/kiosk.db` and seeds the sample menu/settings automatically.
5. Open `/admin` → Settings to change store name, menu, payment methods, VAT, receipt/GCash/Maya details.

### Option B — Docker host / CloudHost container

1. Upload the zip or push the folder to a Git repo.
2. Build & run:
   ```bash
   docker build -t sarap-kiosk .
   docker run -d --name sarap-kiosk -p 3210:3210 \
     -e KIOSK_ADMIN_PASSWORD="your-strong-password" \
     -e KIOSK_PUBLIC_URL="https://your-domain.com" \
     -v sarap_data:/data \
     sarap-kiosk
   ```
3. Mount a persistent volume at `/data`. Map the host port/domain through CloudHost's proxy.

### Option C — Generic PaaS (Render / Railway / Koyeb / Heroku-style)

- Connect the repo/folder.
- **Build command:** none (or `npm install` — there are zero dependencies).
- **Start command:** `node server.js` / `npm start` (Procfile provided).
- **Health check path:** `/api/health`.
- **Persistent disk:** attach a disk/volume and mount it at `/data`, then set `KIOSK_DATA_DIR=/data`.
- Set `KIOSK_ADMIN_PASSWORD` and `KIOSK_PUBLIC_URL`.

---

## 4. First-run checklist

- [ ] Page loads at `https://<your-domain>/` and shows **Welcome / Touch to Start**.
- [ ] `/admin` login works with your `KIOSK_ADMIN_PASSWORD` (or `admin123` if you didn't set the env var — change it immediately in Admin → Settings → Security).
- [ ] `/cashier`, `/kds`, `/cashier-screen`, `/display` all load.
- [ ] Place a test order on `/` → it appears on `/cashier` as **Awaiting payment** and on `/cashier-screen`.
- [ ] **Confirm payment** on `/cashier` → order reaches `/kds` and `/display`.
- [ ] Restart/redeploy the app → test order and settings are still there (confirms persistent storage is working).
- [ ] Use **HTTPS** (CloudHost's SSL/Let's Encrypt) — passwords and staff tokens travel over the network.

---

## 5. Cloud limitations (important)

| Feature | On local Windows PC | On cloud / website |
| --- | --- | --- |
| Open screens on phones/tablets/TVs | LAN URLs | Public HTTPS URLs — works from anywhere |
| Customer Screen `/cashier-screen` | Second monitor at the counter | Open on a second monitor/tablet/TV browser; **F11** fullscreen. No login needed. |
| Admin "Assign To" multi-monitor launcher | Works (server launches browser windows on that PC) | **Local-only** — a cloud server cannot launch a browser on your PC/tablet. Open each screen URL directly on each device instead. |
| Thermal printer (raw TCP port 9100) | Works on same LAN | **Not reachable from cloud** if printer is on your local LAN. Use the browser **Print receipt** button (browser print dialog), or connect the printer to a local device/VPN. The kiosk's auto-print toggle will simply report printer failure; orders still work. |
| Data | `data/kiosk.db` on PC | Persistent volume required (`KIOSK_DATA_DIR=/data`). Ephemeral hosts reset orders/settings on redeploy. |
| Sessions | In-memory | In-memory — restarting the app logs staff out (normal). Use **one instance only** (SQLite + in-memory SSE). |

---

## 6. Custom domain, SSL, backups

- Point your CloudHost domain/subdomain to the app; enable free SSL/HTTPS.
- Back up the **data folder** regularly (`kiosk.db`, `uploads/`). On Docker: back up the `/data` volume. On cPanel: download `KIOSK_DATA_DIR` contents.
- To reset the store to the seeded demo data, stop the app, delete `kiosk.db` (and optionally `uploads/`), then start it again.

---

## 7. Verify locally before/after upload (optional)

Requires Node 22.5+:

```bash
node --version        # must be v22.5+ (tested on v26.13.1)
node test.js          # 402 checks, 0 failed
PORT=8080 KIOSK_DATA_DIR=./data node server.js
```

Or with Docker:

```bash
docker build -t sarap-kiosk .
docker run --rm -p 8080:3210 -e PORT=3210 -e KIOSK_DATA_DIR=/tmp/kiosk-data sarap-kiosk
```
