# 🍔 Sarap Kiosk — Self-Order Kiosk System

A complete, **zero-dependency** self-order kiosk for a small food business:

| Screen | URL | Device |
| --- | --- | --- |
| Customer Kiosk | `http://<server>:3210/` | Portrait touchscreen (1080×1920 recommended) |
| Cashier Display | `http://<server>:3210/cashier` | Cashier's monitor / tablet — takes walk-in orders and confirms payment before the kitchen sees the order |
| Customer Screen | `http://<server>:3210/cashier-screen` | Second screen at the cashier facing the customer — shows the order and the amount to pay |
| Kitchen Display (KDS) | `http://<server>:3210/kds` | Kitchen monitor / tablet (1920×1080) |
| Admin Dashboard | `http://<server>:3210/admin` | Owner's PC, tablet or phone |
| Queue Display | `http://<server>:3210/display` | Second monitor / TV facing customers |

Built on **Node.js built-ins only** (`node:http`, `node:sqlite`, `node:crypto`, `node:net`).
No `npm install`, no build step, no cloud account. Runs on Windows 10/11 (also macOS/Linux).

> **Requirements:** Node.js **22.5 or newer** with `node:sqlite` (developed and tested on **Node v26.13.1**). A current Chrome or Edge browser for the touchscreen.
>
> **🌐 Deploying to a cloud / website host (CloudHost, cPanel Node.js, Docker, Render/Railway):** see **[`DEPLOY-WEB.md`](DEPLOY-WEB.md)** — `package.json`, `Procfile`, `Dockerfile` and env vars (`PORT`, `KIOSK_DATA_DIR`, `KIOSK_ADMIN_PASSWORD`) are included.

---

## 1. Quick start

### Option A — Windows launchers (easiest)

Double-click any of these in `kiosk\`:

| File | What it does |
| --- | --- |
| `Start Kiosk.cmd` | Starts the server if needed, then opens the **Customer Kiosk** full-screen (Edge/Chrome app mode). |
| `Start Cashier.cmd` | Opens the **Cashier Display** (`/cashier`) — staff log in with the staff password, take walk-in orders, and confirm payments. |
| `Start Customer Screen.cmd` | Opens the **Customer Screen** (`/cashier-screen`) — move it to the second monitor/TV facing the customer and press F11. Needs no login. |
| `Start Kitchen.cmd` | Opens the **Kitchen Display** (`/kds`). |
| `Start Admin.cmd` | Opens the **Admin Dashboard** (`/admin`). |
| `Start Display.cmd` | Opens the **Queue Display** (`/display`) — move it to the second monitor/TV and press F11. |
| `Start Server.cmd` | Runs the server in a console window (shows the local + LAN URLs). |

The server must be running on one PC on the store's LAN/Wi-Fi; the other screens (KDS, display, admin) can be opened from any device on the same network using the server's LAN address (printed in the console).

### Option B — Manual

```powershell
cd C:\Users\itmel33\Downloads\MYSYSTEM\kiosk
node server.js
```

Open <http://127.0.0.1:3210/>. Stop the server with **Ctrl+C**.

First start automatically creates and seeds `data/kiosk.db`:

- **5 categories** — Burgers, Chicken, Fries, Drinks, Desserts
- **19 products** with prices, descriptions, generated food illustrations and customization options
- **Store settings** — Sarap Kiosk, 12 % VAT-inclusive prices, Cash / Card / GCash / Maya enabled

### Default staff login

| Item | Value |
| --- | --- |
| Admin, Cashier & KDS password | `admin123` |

**Change it before going live:** Admin → **Settings → Security**, or start the server once with `KIOSK_ADMIN_PASSWORD` set. The Admin, Cashier Display and KDS share the same password; sessions last 12 hours or until the server restarts.

---

## 2. What each screen does

### 2.1 Customer Kiosk (`/`)

- **Welcome** — “Touch to Start”, store name/tagline, accepted payment icons. Any tap on the screen also starts (touchscreens on Windows sometimes need a tap to wake).
- **Menu** — category chips with item counts, food photo cards with badge, description and price. Out-of-stock (hidden) products never appear. The menu refreshes automatically if the admin changes it.
- **Customization sheet** (bottom sheet) — single-choice groups (radio) and multi-choice groups (checkboxes with “Choose up to N”), live price updates, quantity stepper 1–20, required-group validation.
- **Cart** — edit quantities, remove lines, Dine-in / Take-out, optional name for calling and kitchen note, VAT breakdown (prices are VAT-inclusive), total. Tapping either text box opens the kiosk's own **on-screen keyboard** (QWERTY + `?123` numbers/symbols layer, one-shot Shift, Backspace, Space, Done/Hide) so customers can type without a physical keyboard or the tablet's native pop-up; hardware keyboards still work when the box has focus.
- **Payment** — payment methods enabled in settings:
  - **Cash** — quick amount buttons (Exact, ₱100, ₱200, ₱500, ₱1,000, ₱2,000) + numeric keypad; live “cash tendered / change / still short” readout. Place Order stays disabled until the cash covers the total.
  - **Card, GCash, Maya** — *simulated* in this build: shows the payee (for e-wallets); with the payment-confirmation gate ON (default) the order is held as **awaiting payment** and the cashier records the reference (or the server generates `CARD-XXXXXX`, `GCASH-XXXXXX`, `MAYA-XXXXXX` on confirmation). See §7 for wiring a real gateway.
- **Success screen** — giant queue number, status tracker, receipt card, **Print receipt** button, **Start new order** button, optional voice call (`speechSynthesis`: “Order number … is ready for pickup”) and chimes, auto-return to the welcome screen (60 s after ready, 20 s after completed/cancelled).
  - With the gate ON the order first shows an amber **“Awaiting payment — show order 00N to the cashier and pay ₱X”** banner (4-minute auto-return) and the tracker starts with **Pay at cashier**; the kiosk polls `/api/orders/:id/track` every 2 s and, once the cashier confirms, the tracker flips to *Order received → Preparing → Ready for pickup*, the banner turns green, the success chime plays and the auto-print (if enabled) fires then.
  - With the gate OFF (`requirePaymentConfirm=0`) the flow is the classic one: *Order received → Preparing → Ready for pickup* immediately, printing at order placement.
- **Idle reset** — after 3 minutes of inactivity the kiosk clears the cart and returns to Welcome, so the next customer always starts clean.
- **Cart persistence** — the cart survives an accidental page refresh (`sessionStorage`); prices are re-synced against the live menu before checkout.

### 2.2 Cashier Display (`/cashier`)

- Dark, high-contrast screen for the cashier's monitor/tablet/PC with the store logo/name. Staff log in with the same staff password (session kept for 12 hours; a 403/401 drops back to the login card). Supports **Fullscreen** and auto-fullscreen when opened in an admin-assigned popup, plus a **sound on/off** toggle and a pending-count badge in the browser tab.
- **Incoming orders awaiting payment** appear as cards, oldest first, with queue number, order #/time, Dine-in/Take-out, customer name, kitchen note, every line item with chosen options and line total, and the **order total**. The header shows live stats for the selected day: **Awaiting** (count + ₱ amount), **Confirmed today** (count + ₱ amount), plus current time and the date label.
- **Auto-fit long orders** — when an order card is taller than the visible board (many items or many add-ons), the card automatically scales its item list, note and total down in small steps (`--fit` CSS variable) until it fits the panel, so the payment controls stay on screen. If even the smallest readable size is too tall, the item list scrolls inside the card while the controls stay visible. Cards re-fit on window resize, when the webfont loads, and when switching payment method (cash box vs reference field).
- **＋ Take customer order** (walk-in order taker) — the button in the board header opens a full-screen order taker so the cashier can take a customer's order at the counter when the self-order kiosk is unavailable or busy:
  - **Menu side** — category chips and dark product cards loaded fresh from `GET /api/menu` (sold-out items are dimmed and cannot be added). Tapping an item with options opens the dark option sheet: single-choice (radio) and multi-choice (checkbox, up to max) groups, required-group validation, quantity stepper (1–20) and live price. Items without options are added straight to the ticket.
  - **Order ticket** — line items with chosen options, unit price, quantity `−`/`+` and remove; **Dine-in / Take-out**; optional **customer name** and **kitchen note**; payment-method chips for the methods enabled in Admin; for **Cash** the received amount defaults to the exact total (with an **Exact** button and live change / short readout); subtotal, VAT breakdown and total.
  - **Send to payment board** — the order is sent through the same public `POST /api/orders` endpoint as the kiosk (server-side pricing, stock, option and payment-method validation still apply). With the payment-confirmation gate ON the order taker closes and the new order appears on the payment board highlighted as **awaiting payment**, ready to confirm & print like any kiosk order. With the gate OFF it is created paid and sent straight to the kitchen. Stock/sold-out errors show a toast and refresh the menu and ticket. The cart re-prices and drops unavailable lines whenever the menu is refreshed.
- **🧾 Customer screen (second screen for the customer)** — the header button opens `/cashier-screen` (public, no login) on a second monitor, TV or tablet facing the customer. It polls the sanitized public snapshot `GET /api/cashier/display` every 750 ms (store brand/logo, clock/date, Live pill; landscape, portrait and mobile layouts) and mirrors the counter:
  - **While taking an order (`building`)** — the cart updates live as items are added or removed: quantity badge, item name, chosen options (`+ Extra Cheese`), unit price, line total, item count, order type, customer name and kitchen note; the right panel shows the running **Total so far**, subtotal, VAT included, the selected payment method and, for cash, **Cash entered / Change** as the cashier types.
  - **Awaiting payment (`payment`)** — the selected awaiting-payment order with its queue number (e.g. `Order 001`), items, **Amount to pay** in large type, subtotal/VAT, payment method and, for cash, **Cash received / Change** (or **Still to pay** when the cash draft is short). The newest order waiting for payment is shown by default; tap **🧾 Show on screen** on any awaiting card to switch the customer screen to that order.
  - **Payment confirmed (`paid`)** — a green **✓ Thank you!** screen with the amount paid, method, queue number and cash received/change for about 15 seconds, then it automatically returns to the next awaiting order or the welcome screen.
  - **Idle** — welcome screen with the store name, 3-step “Place order → Check items → Pay the cashier” guide and the accepted payment methods. Signing out of the Cashier Display clears the customer screen back to idle; staff-only `PUT /api/cashier/display` publishes snapshots and all totals/VAT are recomputed server-side (payment/paid snapshots are loaded from the database, and internal fields such as tokens, references and receipt numbers are never exposed).
  - Assign it to any connected monitor from **Admin → 🧾 Customer Screen** in the sidebar (desktop launcher, keyboard `F11`, or the Assign To panel — see §2.5).
- Each card lets the cashier:
  - **Confirm payment** (big green button): records the payment and sends the order to the kitchen (`awaiting_payment` → `pending`, `unpaid` → `paid`). Cash keeps the tendered/change from the kiosk, or the cashier can enter the **cash received** (with an **Exact ₱X** quick button and live change helper; must be ≥ total). For Card/GCash/Maya an optional **reference** field is shown — if left blank the server generates one. The cashier may also switch the **payment method** to any other enabled method before confirming (e.g. customer chose GCash but pays cash). The method/ref/cash inputs are validated server-side; confirming twice is rejected (409).
  - **Cancel order** (only from awaiting payment, with a confirm dialog): cancels it and returns any deducted stock; nothing reaches the kitchen.
- **Real-time** via SSE (`/api/events`) with a 5-second poll fallback; new pending orders play a chime (when sound is on) and the cards update as other cashiers/staff confirm. Confirming broadcasts an `order` update to the KDS, Admin, Queue Display and the customer's success screen; with auto-print on and a printer host set, the **kitchen ticket + customer receipt print at that moment** (never when the unpaid order is created).
- Orders that are awaiting payment **never appear on the KDS, the queue display or in sales reports** (reports count only paid, non-cancelled orders; they do show in the open count on the Admin dashboard and in the Orders history with a red/amber **Unpaid** badge, where an admin can also confirm payment from the order modal).
- The gate is controlled by **Admin → Settings → Payments → “Require cashier payment confirmation before sending orders to the kitchen”** (default **ON**). Turning it OFF restores the old behaviour: every new order is created `pending` + `paid` with a generated reference, printed at placement, and goes straight to the KDS.

### 2.3 Kitchen Display System (`/kds`)

- Login with the staff password. Remembers the session for 12 hours.
- Three columns: **New orders (Pending)** → **Preparing** → **Ready for pickup**, with ticket cards showing queue number, order #/time, Dine-in/Take-out, payment status, customer name, items + chosen options, kitchen notes, and elapsed time (turns amber after 5 min, red after 10 min).
- **Large, kitchen-distance item text** — item names, quantity badges, add-on options and kitchen notes are sized big (up to ~34 px names / ~26 px options on a 1080p monitor) so staff can read tickets from across the kitchen.
- Buttons follow the allowed status flow: **Start Preparing**, **Mark Ready**, **Complete · Hand over**, plus small back-step and cancel buttons.
- **Real-time** via Server-Sent Events (`/api/events`); the “Live” pill shows connection state and a 6-second polling safety net covers dropped connections.
- **Sounds** (Web Audio, no audio files): chime on a new order and when an order becomes ready; toggle with **Sound on/off** (setting is saved per device).
- Header shows live counts (pending / preparing / ready / completed today) and today's sales. Browser tab title shows `(N) New orders`; **Fullscreen** button for a dedicated kitchen screen.

### 2.4 Queue Display (`/display`)

- Customer-facing passive screen (touch-friendly when the monitor is a touchscreen): **Preparing** numbers and **Ready for Pickup** numbers, live clock/date, store name and tagline.
- **Tap a green Ready number when the order is handed over** → it is marked **picked up / completed** and disappears from the Ready list right away (with a short “Order 002 picked up” toast and a soft blip). The Kitchen Display, Admin → Orders and the customer's success screen update in real time, and the order counts toward completed sales.
  - Only `ready` orders can be picked up; tapping is idempotent (double taps / retries are harmless). If the request fails, the tile is put back and an error message explains why.
  - This public endpoint (`POST /api/queue/:id/pickup`) needs no login so the unattended display can do it — staff still control everything else, and a picked-up order cannot be moved back to `pending` from the public endpoint.
- Polls `/api/queue` every 2 seconds. Newly ready numbers get a blinking **NEW** badge for 20 seconds and play a chime. The grid is only re-rendered when the queue actually changes, so taps are never swallowed by the refresh.
- **Numbers always fit their tile** — each tile has inner padding and its giant queue number is auto-scaled down when the label (long prefix, 3–4+ digits, narrow tile) would otherwise touch the frame border; it re-fits on window resize and when the font finishes loading.
- Designed for 16:9 TVs/monitors (adapts to portrait too). Open it, move it to the second display and press **F11**.

### 2.5 Admin Dashboard (`/admin`)

- **Dashboard** — date picker (defaults to today) with:
  - **📊 Export Excel Report** button right next to the date picker: downloads a real Excel workbook (`sarap-kiosk-report-<date>.xlsx`) **for the date currently selected in the picker** (change the date first, then export). Zero extra libraries — the `.xlsx` is generated by the built-in writer (`excel.js`). Sheets: **Sales Summary** (store info, report date, gross sales, VAT, net of VAT, orders, cancelled, average ticket, items sold, status counts, sales by payment method, sales by category, top products), **Orders** (one row per order with receipt no, queue no, date/time, status, type, customer, payment, items, subtotal/VAT/total, cash/change, note), **Order Items** (one row per item with options, qty, unit price, line total) and **Hourly Sales** (24 hours with orders and sales).
  - Gross sales (excludes cancelled orders), VAT included, order count, average ticket, items sold, active-in-kitchen breakdown
  - Sales-by-hour bar chart (24 hours, hover for details)
  - Payment-method breakdown (Cash / Card / GCash / Maya)
  - Top products by quantity and sales by category
  - Recent orders (click a row to open the order)
- **Orders** — filter by date and status, searchable history, click any row for full details (items, options, totals, payment reference, cash/change, timestamps), change status allowed by the workflow, reprint the customer receipt on the network printer, and **Export CSV** (UTF-8 with BOM, Excel-ready, respects the current date/status filter).
- **Products** — search/filter, add/edit/delete, set price, description, badge, sort order, category, availability toggle (hides from kiosk instantly), photo via URL, uploaded image (PNG/JPG/WebP/GIF ≤ 3 MB) or built-in sample illustrations, and a full **customization option group editor**:
  - `single` = pick one (required)
  - `multi` = pick several, optional max selections and optional/required flag
- **Categories** — add/edit/delete with emoji, sort order and visible/hidden toggle. Categories that still contain products cannot be deleted (409).
- **Settings** — store info (name, address, TIN, tagline, queue prefix, receipt header/footer), receipt paper width (58 mm / 80 mm), network printer host/port + **Send test print**, auto-print toggles, payment methods, VAT rate, GCash/Maya payee text, change password.
- Settings changes are broadcast to open kiosk/KDS pages in real time.
- **Display shortcuts with the floating “Assign To” panel** — the sidebar links **🖥 Customer Kiosk**, **💵 Cashier Display**, **🧾 Customer Screen**, **🍳 Kitchen Display** and **📺 Queue Display** each show a small monitor note under the label: the assigned monitor (e.g. `Monitor 2 · 1080×1920`), the kiosk's automatic target (`Auto → Monitor 2 · 1080×1920`), or **`Choose a monitor`** until one is picked (`Monitor 1 · 1920×1080 — click to assign` on the kiosk when only one display is attached). Clicking **any** of the five links opens a floating panel next to it instead of navigating straight away. All five screens — Customer Kiosk, **Cashier Display**, **Customer Screen**, Kitchen Display and Queue Display — can be assigned to any connected monitor, and several can run side by side on different monitors (one full-screen browser window per screen with its own profile).
  - The panel lists **every connected display the PC can see — HDMI, VGA, DisplayPort, built-in — one, two, three or as many as are plugged in** (`Available displays` tiles + an **Assign To** dropdown kept in sync). Each tile shows the monitor number, resolution, portrait/primary note and badge (`Admin screen`, `Recommended` for the automatic non-admin pick, `Portrait`). The list scrolls inside the panel when many monitors are connected, and the panel always stays inside the window.
  - Press **Assign & Open** to open that screen on the chosen monitor. On the kiosk PC the server starts a **full-screen Edge/Chrome app window** with `--app=<screen URL> --start-fullscreen --window-position=<monitor x,y> --window-size=<monitor w,h>` and a dedicated profile per screen (`%LOCALAPPDATA%\SarapKioskBrowserAuto` for the kiosk, `…-cashier` for the Cashier Display, `…-cashierScreen` for the Customer Screen, `…-kds` for the Kitchen Display, `…-display` for the Queue Display), so several assigned screens can run side by side. Displays with 125%/150% Windows scaling are matched correctly.
  - The default (`Recommended`) choice is the automatic non-admin target: non-primary first, then a portrait display, then the largest. Picking any other monitor — even the Admin monitor when only one display exists — is honoured as an explicit choice; the panel warns when assigning the single display will cover the dashboard. The last monitor chosen for each screen is remembered in the browser (`localStorage`).
  - Without an explicit choice, a PC with a second display automatically puts the screen on the **other** monitor (never the Admin monitor); with only one display, the panel still lists that display for assignment.
  - When the dashboard is opened from another device (tablet/phone/another PC) or the native launch is unavailable, the panel lists the displays reported by the browser's Window Management API (Chromium — allow the "window management" permission / pop-ups the first time) and opens a **popup sized to the chosen display** that fills it automatically; if the browser blocks the popup, an inline error appears and **Open in new tab** is always available as a fallback. **Escape**, the ✕ button or clicking outside closes the panel.
  - Launch requests are staff-authenticated and only honoured for loopback (same-PC) requests, so a remote dashboard can never start programs on the server PC.

---

## 3. Order workflow & numbering

```
[requirePaymentConfirm = 1, default]
awaiting_payment ──(cashier confirms payment)──▶ pending ──▶ preparing ──▶ ready ──▶ completed
      │                                             │            │           │
      └──────────────▶ cancelled ◀──────────────────┴────────────┴───────────┘
                           │
                           ├─ re-open (unpaid)  → awaiting_payment
                           └─ re-open (paid)    → pending

[requirePaymentConfirm = 0, classic flow]
pending ──▶ preparing ──▶ ready ──▶ completed
   │            │           │
   └────────────┴───────────┴──▶ cancelled ──▶ pending (re-open)
```

- **Queue number** — per-day sequence `1, 2, 3, …` assigned inside a SQLite `BEGIN IMMEDIATE` transaction, so simultaneous orders never collide. Displayed as `001`, `002`, … with an optional prefix from Settings (e.g. prefix `A` → `A001`). Resets automatically at midnight (server local time); the KDS also rolls over at midnight.
- **Receipt number** — `R-YYYYMMDD-0001` per day.
- **Price integrity** — the browser never decides prices. The server recomputes each line from the database (base price + chosen option deltas) and ignores client-supplied prices/totals. Unknown groups/choices, missing required choices, over-max selections, invalid quantities (must be 1–20), empty carts, disabled payment methods, or insufficient cash are rejected with a clear 400 message.
- **Money** — all amounts are stored as integer centavos. Selling prices are VAT-inclusive; `VAT = round(subtotal × rate / (100 + rate))`.
- **Payments** — with the payment-confirmation gate ON (default) a new order is created `status = awaiting_payment`, `payment_status = unpaid`; the kiosk still validates cash (`cashTendered ≥ total`, stores `changeDue`) and the method being enabled, but non-cash references are not generated until the cashier confirms. `POST /api/orders/:id/confirm-payment` is the only way out of `awaiting_payment` (besides cancel) and sets `paymentStatus = paid`, `status = pending`, and a reference (`CASH` or `CARD-`/`GCASH-`/`MAYA-XXXXXX` or the cashier-entered one). With the gate OFF, orders are created `pending` + `paid` immediately (demo mode) — cash orders still require `cashTendered ≥ total`.
- **Unpaid orders** cannot advance on the KDS (`PATCH /api/orders/:id/status` returns 409 “Payment for order #N has not been confirmed yet. Confirm payment first.”), cannot be refunded (409 “Only paid orders can be refunded.”), and do not appear on the KDS, queue display or sales reports. They can be cancelled (stock restored) — re-opening a cancelled unpaid order returns it to `awaiting_payment`.
- **Sales reports** (summary, CSV, Excel) count only orders that are not cancelled **and** are paid; refunded orders (including completed-then-refunded) are excluded from every sales breakdown, and the Excel summary lists awaiting-payment orders as their own row.
- **Cancelled orders** are excluded from sales reports and the CSV still lists them for audit.

---

## 4. Receipt & thermal printer setup

Two printing paths, switchable per store:

### A. Network thermal printer (recommended for unattended kiosks)

Works with ESC/POS 58 mm (32-column) and 80 mm (48-column) thermal printers that accept raw jobs over TCP — most LAN/Wi-Fi/Ethernet receipt printers (Xprinter, EPSON TM, Bixolon, Gprinter, etc.) listen on **port 9100**.

1. Give the printer a fixed IP on the same router/network as the kiosk PC (check its self-test printout or router DHCP table).
2. Admin → **Settings → Receipt & thermal printer**: enter **Printer IP / host** (e.g. `192.168.1.50`) and **Raw TCP port** (`9100`), choose paper width (58 / 80 mm), then click **Send test print**. A test ticket should come out.
3. Enable **Auto-print after order** if receipts should print automatically when an order is placed. Choose whether to print the **customer receipt** and/or the **kitchen ticket**, and whether cash orders should **kick the cash drawer**.
4. No extra driver or software is needed; the server opens a raw TCP connection to the printer for each job.

How the order flow prints:

- With the payment-confirmation gate ON (default) **nothing prints when the unpaid order is created**; the jobs are sent when the cashier taps **Confirm payment** on the Cashier Display (or **💵 Confirm payment** in Admin → Orders), with auto-print on and a printer host configured. While awaiting payment the customer's receipt (browser print too) shows the order as **UNPAID** and the receipt button is held back until the cashier confirms.
- On **Place Order** (gate OFF) or on **payment confirmation** (gate ON), the server sends:
  - **Kitchen ticket** — big queue number, order #, Dine-in/Take-out, time, payment, items/options (**no prices**), notes, “SERVE ON TRAY” / “PACK FOR TAKE-OUT”, cut.
  - **Customer receipt** — store name/address/TIN, receipt header, giant **YOUR ORDER NUMBER**, receipt no, date, type, payment + reference, item lines with options and amounts, subtotal, VATable sale, VAT, **TOTAL**, cash tendered & change (cash only), note, receipt footer, “This serves as your sales invoice.”, cut; then the **cash drawer kick** pulse for cash orders when enabled.
- Printing never blocks an order: unreachable printers are recorded on the order (`printInfo`, e.g. `kitchen:fail,receipt:fail`) and the order still succeeds.
- **Reprint** the customer receipt from Admin → Orders → order detail → **Print receipt**.
- **Cash drawer:** connect the drawer to the printer's RJ11/RJ12 drawer port (standard ESC/POS pulse `1B 70 00 19 FA`). Disable “Kick cash drawer” if your drawer is not wired to the printer.
- Without a printer host, printing is disabled and the kiosk falls back to the browser (below). If you later add a printer IP, remember to turn **Auto-print after order** on.

### B. Browser printing (no thermal printer yet)

- On the success screen tap **Print receipt** — a print-formatted receipt is rendered for the chosen width (`58 mm` / `80 mm`) and the browser print dialog opens. Set your receipt printer as the Windows default printer and pick it once (Chrome/Edge can remember the last used printer).
- If **Auto-print after order** is ON but no printer host is set, the kiosk opens the browser print dialog automatically after each order — with the gate ON, only after the cashier confirms payment (the kiosk polls the order status and prints once `paid`).
- Browser print also supports normal A4/A5 printers for prototyping.

### Printer troubleshooting

| Symptom | Check |
| --- | --- |
| Test print fails / times out (2.5 s) | Is the printer on the same network? Can the kiosk PC ping the printer IP? Port 9100 open? Guest Wi-Fi / AP isolation blocks LAN devices — use the same SSID/VLAN. |
| Garbled characters | Wrong paper width setting (try 58 ↔ 80 mm). Receipt text is ASCII-only for ESC/POS compatibility (`₱` prints as `PHP`). |
| Receipt prints twice | Auto-print on **and** someone tapped Print receipt; or both “Print customer receipt” and browser print are enabled. |
| Cash drawer does not open | Drawer cable connected to printer's DK port; “Kick cash drawer” enabled; test with a cash order (card orders never kick it). |
| Nothing prints but orders work | `printInfo` on the order (Admin → Orders) shows `kitchen:fail` / `receipt:fail`; check printer IP, paper, cover and LEDs. |

---

## 5. Hardware & kiosk-mode notes

- **Touchscreen / monitor** — portrait 1080×1920 (9:16) is the target layout; it also works on 1080×1920 touch panels, portable 15.6″ portrait monitors, and small tablets. Use Chrome or Edge in app/fullscreen mode: `Start Kiosk.cmd` launches `msedge.exe --app=http://127.0.0.1:3210/ --start-fullscreen` (or Chrome if Edge is not found) with a dedicated browser profile, so no browser tabs or bookmarks appear. Press `Alt+F4` to exit, or `F11` to toggle fullscreen.
- **Windows autostart (optional)** — create a Task Scheduler task “At log on” for `Start Kiosk.cmd` and put the server on auto-start (or keep `Start Server.cmd` running in a minimized console / use Task Scheduler for `node server.js`). For a locked-down public kiosk, use a dedicated Windows user with Assigned Access / kiosk mode.
- **Second (or third, fourth…) screen** — run `Start Display.cmd` (or open `/display`) on a monitor and press F11, or assign screens from the dashboard: open Admin on the main monitor and click **🖥 Customer Kiosk**, **💵 Cashier Display**, **🧾 Customer Screen**, **🍳 Kitchen Display** or **📺 Queue Display** in the sidebar, pick a monitor from the floating **Assign To** panel and press **Assign & Open** — that screen opens full-screen on the chosen display while the dashboard stays on its own monitor (see §2.5). Only Win32 Edge/Chrome detection is supported for that native placement; `KIOSK_MONITORS` (JSON array of `{left,top,width,height,primary}`) can simulate multiple displays, and `KIOSK_BROWSER` overrides the browser executable.
- **Cashier** — any PC, tablet or phone on the store network; `Start Cashier.cmd` opens `/cashier`, or assign it to a monitor from Admin. Log in with the staff password.
- **Customer screen** — a second monitor/TV or tablet at the counter facing the customer; `Start Customer Screen.cmd` opens `/cashier-screen` (no login needed), or assign it from Admin → **🧾 Customer Screen**. Press **F11** for full-screen. The Cashier Display header also has a **🧾 Customer screen** link.
- **Kitchen** — a mini PC, laptop, tablet or the same PC on a second window; `Start Kitchen.cmd` opens KDS directly.
- **Network** — only the server PC needs to be reachable by the others. The console prints both `http://127.0.0.1:3210` and the LAN address(es), e.g. `http://192.168.1.20:3210`. Allow Node through Windows Firewall on **private networks** when prompted (or add an inbound rule for TCP 3210).
- **Thermal printer** — see §4. Cash drawer plugs into the printer. A barcode/RFID scanner or cash acceptor is not required for this build.
- **Power** — for a kiosk monitor, disable sleep (“Screen and sleep → Never”) on the kiosk PC and set the browser to start automatically.

---

## 6. Data, backup & configuration

Everything is stored locally under `kiosk/data/`:

| Path | Contents |
| --- | --- |
| `data/kiosk.db` | SQLite database: categories, products, orders, order items, settings (incl. admin password hash) |
| `data/uploads/` | Uploaded product photos (`<sha256-prefix>.<ext>`) |

- **Backup** — copy the whole `data\` folder while the server is stopped (or use any SQLite backup tool).
- **Reset to a fresh store** — stop the server, delete `data\kiosk.db` (and `data\uploads\` if desired); next start re-creates and re-seeds the menu. Admin password returns to the default.
- Uploaded images are content-addressed and served read-only from `/uploads/...` with long cache headers; filenames are generated by the server (the original filename is never used).

### Environment variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` or `KIOSK_PORT` | `3210` | HTTP port (`KIOSK_PORT` wins if both are set; cloud hosts usually inject `PORT`) |
| `KIOSK_HOST` | `0.0.0.0` | Bind address (`0.0.0.0` = reachable on the LAN; `127.0.0.1` = this PC only) |
| `KIOSK_DB` | `data/kiosk.db` | SQLite database file |
| `KIOSK_DATA_DIR` | `data` | Data directory (uploads live in `<dir>/uploads`) |
| `KIOSK_ADMIN_PASSWORD` | `admin123` | Default staff password **until** it is changed in Admin → Settings → Security |
| `KIOSK_QUIET` | _(unset)_ | Set to `1` to silence per-request logs |
| `KIOSK_MONITORS` | _(auto-detect)_ | Optional JSON list of displays (e.g. `[{"left":0,"top":0,"width":1920,"height":1080,"primary":true},{"left":1920,"top":0,"width":1080,"height":1920,"primary":false}]`) used instead of Windows detection — for demos/tests |
| `KIOSK_BROWSER` | _(auto: Edge, then Chrome)_ | Browser executable used when the Admin opens the Customer Kiosk on another monitor |

Example on Windows PowerShell:

```powershell
$env:KIOSK_PORT = "8080"; node server.js
```

### Settings reference (Admin → Settings)

| Setting | Default | Notes |
| --- | --- | --- |
| `storeName`, `storeAddress`, `storeTin` | Sarap Kiosk, sample address, sample TIN | Shown on kiosk, queue display and receipts |
| `tagline` | Sarap ng pagkain, mabilis na order! | Welcome screen + headers |
| `queuePrefix` | _(blank)_ | Up to 3 characters, sanitised to letters/digits |
| `receiptHeader`, `receiptFooter` | Salamat po sa pag-order! / sample footer | Printed on customer receipts |
| `receiptWidth` | `58` | `58` (32 cols) or `80` (48 cols) |
| `printerHost`, `printerPort` | _(blank)_, `9100` | Network printer; blank = browser print only |
| `autoPrintReceipt` | `0` | `1` = print automatically when an order is placed (gate ON: when the cashier confirms payment) |
| `requirePaymentConfirm` | `1` | `1` = new orders wait as `awaiting_payment` on the Cashier Display until staff confirm payment; `0` = classic instant flow straight to the KDS |
| `printCustomerReceipt` | `1` | Print receipt jobs to the network printer |
| `printKitchenTicket` | `1` | Print kitchen tickets to the network printer |
| `cashDrawer` | `1` | Kick drawer for **cash** orders |
| `paymentMethods` | `cash,card,gcash,maya` | At least one must stay enabled |
| `taxRate` | `12` | VAT %, 0–30, extracted from VAT-inclusive prices |
| `gcashPayee`, `mayaPayee` | sample names/numbers | Shown on the kiosk payment screen and receipt |

---

## 7. Going live — important notes

This is a complete, working kiosk for a single store with **simulated** electronic payments. Before using it with real money:

1. **Change the admin password** and keep the server on a trusted store network. The staff API uses bearer tokens; if you expose the server to the internet, put it behind HTTPS (reverse proxy such as Caddy/IIS/Nginx) — do not port-forward plain HTTP.
2. **Card / GCash / Maya are demo approvals.** They always succeed and store a generated reference. For production, integrate a licensed payment provider (e.g. PayMongo, Xendit, Maya Business) or a physical EDC/POS terminal:
   - create a pending order/payment intent, render the provider's **QR Ph / dynamic QR** on the kiosk screen, and mark the order `paid` only from the signed gateway webhook;
   - verify webhook signatures server-side; keep the existing idempotent order-creation rules.
3. **Thermal printer** — test the real printer model with the 58 mm and 80 mm settings, and verify the cash drawer kick and paper-end behavior.
4. **Accounting** — the built-in report is a sales summary for the day; export CSV or query SQLite for BIR/accounting needs. Receipts state “This serves as your sales invoice”; check your local invoicing requirements with your accountant.
5. **Operations** — schedule `data\` backups, label the printer with its IP, and note that queue numbers reset daily.

---

## 8. Project structure

```
kiosk/
├─ server.js               HTTP server, REST API, SSE hub, static + upload serving
├─ db.js                   SQLite schema, seed menu, pricing/validation, orders, reports, settings
├─ printer.js              ESC/POS ticket/receipt builder + TCP sender + cash drawer pulse
├─ monitors.js             Multi-monitor detection + per-screen full-screen window placement
├─ excel.js                Zero-dependency .xlsx writer + daily sales report workbook
├─ test.js                 Self-contained API + printer + SSE test suite (402 checks)
├─ package.json            Cloud/web app manifest (npm start → node server.js, zero dependencies)
├─ Procfile                Process declaration for PaaS hosts (web: node server.js)
├─ Dockerfile              Cloud/Docker image (Node 22, persistent /data volume, healthcheck)
├─ DEPLOY-WEB.md           Website / cloud deployment guide (CloudHost, cPanel Node, Docker…)
├─ Start Server.cmd        Windows launchers
├─ Start Kiosk.cmd
├─ Start Cashier.cmd
├─ Start Customer Screen.cmd
├─ Start Kitchen.cmd
├─ Start Admin.cmd
├─ Start Display.cmd
├─ scripts/
│  └─ make-food-svgs.js    Generator for the built-in sample food illustrations
├─ public/
│  ├─ index.html           Customer kiosk (portrait)
│  ├─ cashier.html         Cashier Display (payment confirmation + take customer order)
│  ├─ cashier-screen.html  Customer Screen (second screen: order + amount to pay)
│  ├─ kds.html             Kitchen Display System
│  ├─ admin.html           Admin Dashboard
│  ├─ display.html         Queue Display
│  └─ assets/
│     ├─ ui.js             Shared client helpers (peso formatting, API wrapper, sounds, toasts…)
│     ├─ kiosk.css|js      Customer UI
│     ├─ cashier.css|js    Cashier Display
│     ├─ cashier-screen.css|js  Customer Screen
│     ├─ kds.css|js        Kitchen Display
│     ├─ admin.css|js      Admin Dashboard
│     ├─ display.css|js    Queue Display
│     ├─ fonts/            Manrope + DM Mono (bundled locally, no internet needed)
│     └─ foods/            18 sample SVG food illustrations + placeholder.svg
└─ data/                   Created on first run (kiosk.db, uploads/) — back this up
```

---

## 9. API summary

Content type is JSON. Staff endpoints require `Authorization: Bearer <token>` (obtained from `POST /api/admin/login`). Tokens are in-memory and expire after 12 hours. Errors look like `{ "error": "message" }` with a matching 4xx status.

### Public

| Method | Path | Description |
| --- | --- | --- |
| `GET` | `/api/health` | Service check |
| `GET` | `/api/menu` | Active categories + available products with options, and public settings |
| `GET` | `/api/settings/public` | Store info, payment methods, tax rate, queue prefix, printer flags, `requirePaymentConfirm` |
| `GET` | `/api/queue` | Preparing / ready queue numbers for the display screen |
| `GET` | `/api/cashier/display` | Public customer-screen snapshot (no login): `{active:true, mode:'building'\|'payment'\|'paid', version, updatedAt, expiresAt, orderType, customerName, note, queueNo, queueLabel, items:[{name,qty,unitPrice,lineTotal,options}], itemCount, subtotal, tax, taxRate, total, paymentMethod, cashTendered, changeDue, shortDue, paymentStatus}` or `{active:false, mode:'idle', version, serverTime}` when idle/expired |
| `POST` | `/api/queue/:id/pickup` | Queue Display action: mark a **ready** order picked up (`ready → completed`). Returns `{ok, pickedUp, id, queueNo, status}`; idempotent for already-completed orders; `409` if the order is not ready yet; `404` if unknown |
| `POST` | `/api/orders` | Place an order: `{items:[{productId,qty,choices:{groupId:[choiceId…]}}], orderType, paymentMethod, cashTendered, note, customerName}`. With `requirePaymentConfirm=1` returns the order as `awaiting_payment` / `unpaid` (no print); with `0` as `pending` / `paid` |
| `GET` | `/api/orders/:id/track` | Public order status for the success screen (queue no, status, payment status/method/ref, cash & change; no personal/item details) |
| `GET` | `/api/events?token=…` | SSE stream: `hello`, `order` (created/updated), `settings` |

### Staff (Admin + Cashier + KDS)

| Method | Path | Description |
| --- | --- | --- |
| `POST` | `/api/admin/login` | `{password}` → `{token, expiresAt, role}` |
| `POST` | `/api/admin/logout` | Invalidate the current token |
| `GET` | `/api/cashier/orders?date=YYYY-MM-DD` | Orders awaiting payment for the day (oldest first, with items/options) + `stats: {awaiting, awaitingTotal, confirmed, confirmedTotal}` |
| `PUT` | `/api/cashier/display` | Publish the customer-screen snapshot: `{mode:'idle'}` clears it; `{mode:'building', orderType, customerName, note, items, paymentMethod, cashTendered}` previews the cart being taken (totals/VAT recomputed server-side, max 40 lines, cash clamped); `{mode:'payment', orderId, paymentMethod, cashTendered}` shows an `awaiting_payment` order loaded from the database (404 unknown, 409 not awaiting); `{mode:'paid', orderId}` shows a paid order for ~15 s (409 if unpaid). Returns `{ok, active, mode, version}`; logout clears the snapshot |
| `POST` | `/api/orders/:id/confirm-payment` | `{paymentMethod?, cashTendered?, paymentRef?}` — confirm an `awaiting_payment` order: validates the method is enabled, cash ≥ total, optional reference (generated if blank); sets `pending` + `paid`, broadcasts SSE `order`, auto-prints when configured, returns `{order, print?}`. `409` if already confirmed/paid; `400` on invalid method/cash |
| `GET` | `/api/kds/orders?date=` | Active tickets + day stats (`awaiting_payment` orders are excluded) |
| `GET` | `/api/orders?date=&from=&to=&status=&limit=` | Order history (status may be a comma list) |
| `GET` | `/api/orders/:id` | Order with items and options |
| `PATCH` | `/api/orders/:id/status` | `{status}` following the allowed workflow; broadcasts SSE `order` |
| `POST` | `/api/orders/:id/refund` | Full refund of a **paid** order: marks `payment_status = refunded`, cancels an active order (a completed one stays completed), restores stock once; `409` for unpaid orders |
| `POST` | `/api/orders/:id/print` | Reprint the customer receipt on the network printer |
| `GET` · `PUT` | `/api/admin/settings` | Read / update settings (`{settings:{…}}`, validated and sanitised) |
| `POST` | `/api/admin/password` | `{current, next}` — change staff password |
| `POST` | `/api/admin/printer/test` | Send a test ticket to the configured network printer |
| `POST` | `/api/admin/kiosk/monitors` | `{adminScreen}` → connected displays + automatic target for the Assign To panel: `{ok, local, count, adminMonitorNumber, monitors:[{number,width,height,left,top,primary,portrait,admin}], target:{number,width,height,primary}\|null, reason}` (`reason`: `single-monitor` when there is no other display; `monitors` is empty on remote/detect-failed) |
| `POST` | `/api/admin/kiosk/launch` | `{screen?, monitorNumber?, adminScreen, dryRun?}` — `screen` is `kiosk` (default), `cashier`, `cashierScreen`, `kds` or `display`. Opens that screen full-screen as an Edge/Chrome app window on **any** chosen monitor (an explicit `monitorNumber` wins, even with one display; otherwise the automatic **non-admin** monitor is used). Returns `{ok, launched, screen, path, monitorNumber, monitor, assignedBy:'auto'\|'manual', adminMonitorNumber, monitors, command?, browser?}`. `dryRun:true` reports the command without opening anything; failures: `remote`, `detect-failed`, `single-monitor` (no explicit monitor and only one display), `invalid-monitor`, `no-other-monitor`, `launch-failed`; loopback-only |
| `GET` | `/api/admin/reports/export.xlsx?date=YYYY-MM-DD` | Daily sales report as a real Excel workbook (`.xlsx`, 4 sheets: Sales Summary, Orders, Order Items, Hourly Sales) for the selected date (defaults to today when missing/invalid). Sent as `attachment; filename="sarap-kiosk-report-<date>.xlsx"` |
| `GET` · `POST` | `/api/admin/categories` | List / create categories |
| `PUT` · `DELETE` | `/api/admin/categories/:id` | Update / delete (409 if products remain) |
| `GET` · `POST` | `/api/admin/products` | List (incl. hidden) / create products |
| `PUT` · `DELETE` | `/api/admin/products/:id` | Update / delete |
| `POST` | `/api/admin/uploads` | `{dataUrl}` image upload (png/jpg/webp/gif ≤ 3 MB) → `{url, bytes}` |
| `GET` | `/api/admin/reports/summary?date=` | Daily sales report |
| `GET` | `/api/admin/orders/export.csv?date=&from=&to=&status=` | CSV export of orders |

---

## 10. Tests

```powershell
cd kiosk
node test.js
```

The suite starts its own server on a random port with a temporary database and a fake raw-TCP printer, runs **402 checks**, then cleans everything up. It covers:

- **cloud/website packaging**: `package.json` (zero dependencies, `npm start`, Node ≥ 22.5), `Procfile`, `Dockerfile` (Node 22, persistent `/data`, healthcheck), `DEPLOY-WEB.md`, plus a real cloud-style boot on an injected `PORT` with `KIOSK_DATA_DIR` and custom `KIOSK_ADMIN_PASSWORD` (health check + login + DB created in the data dir)
- seeded menu, static pages (including `/cashier` and `/cashier-screen`), path-traversal protection, upload limits
- server-side pricing (tampered client prices ignored), option validation, cash/change rules, VAT math
- queue numbering under 5 concurrent orders, receipt numbers, status workflow enforcement
- **cashier payment confirmation**: default gate ON (`awaiting_payment` + `unpaid`, no card/e-wallet ref generated yet), `GET /api/cashier/orders` auth/data/stats, confirm-payment auth + method/cash/ref validation + idempotent 409, unpaid orders blocked from KDS status moves, excluded from KDS/queue/reports, cancel from awaiting payment restores stock, reopen unpaid cancelled → `awaiting_payment`, refund blocked for unpaid, cashier method override, auto-print fires on confirmation (not at placement), SSE `awaiting_payment → pending` broadcast, track endpoint payment fields, `requirePaymentConfirm=0` restores the classic instant flow, `/cashier` page/assets, Cashier card auto-fit wiring, **cashier order taker** (button + overlay root, menu/order API wiring, option sheet, cash validation, CSS; a cashier-taken order with options/cash lands on the payment board as `awaiting_payment`, is confirmed paid → pending like a kiosk order, and still enforces required options and cash ≥ total), Cashier monitor launch args + profile, admin sidebar link/notes and confirm-payment button, launcher file, **cashier customer screen** (public `/api/cashier/display` starts idle, `PUT` needs staff auth, unknown mode 400, building snapshots recompute lines/total/VAT and hide internal fields, whitelist payment method, clamp cash/short/change and cap the preview at 40 lines, payment snapshots derive items/totals/queue from SQLite, cash shortage/change, method switch, unknown order 404, 409 before/after confirmation, paid snapshot + cash received/change, logout clears to idle, `/cashier-screen` page + assets + CSS states, `#btnCustomerScreen` link, `cashier.js` display sync, Customer Screen monitor profile/args + launcher file)
- auth, settings sanitisation, password change/logout, reports (paid-only, refunded excluded from by-category), CSV export, SSE broadcasts
- Excel report export: auth required, `.xlsx` content type + dated attachment filename, ZIP/`PK` header, workbook + styles + 4 sheets, selected date and day totals in Sales Summary, orders/items/hourly rows, XML escaping (`&`, `<`, `>`), empty date yields no orders, numeric cells stay numeric
- multi-monitor placement: admin-monitor matching (incl. 125% scaling), non-admin target, portrait preference, launch arguments (`--app`, `--start-fullscreen`, `--window-position`, `--window-size`, per-screen browser profile), screen keys (`kiosk`/`cashier`/`cashierScreen`/`kds`/`display`, unknown → kiosk), explicit `monitorNumber` on any monitor (including the only display and the Admin monitor), `invalid-monitor`, 2-display and 4-display simulations with the `/api/admin/kiosk/monitors` + `/api/admin/kiosk/launch` endpoints (auth, preview `monitors` list, dry-run, single-monitor fallback), and the Admin sidebar links/panel markup (monitor notes on all five display links — kiosk, cashier, customer screen, KDS, queue display — incl. the “Choose a monitor” hint and saved assignments)
- real ESC/POS bytes captured from the fake printer: kitchen ticket vs customer receipt content, 58 mm and 80 mm widths, ASCII safety, drawer kick only for cash orders, reprint, printer-failure tolerance

The four web pages were also smoke-tested end-to-end in headless Chrome (portrait kiosk flow including customization, cart, cash & GCash payments; KDS login + status moves; queue display; admin login, dashboard, orders, product/category create-edit-delete, availability toggles, settings save) with **74 UI checks passing** and screenshots reviewed at 1080×1920, 1920×1080 and 1440×900.

A follow-up headless-Chrome pass added **54 UI checks** for the latest changes: queue-display tap-to-pickup (optimistic removal, toast, no flash-back after polls, preparing tiles inert, empty-ready state), KDS larger ticket text at 1920×1080 and 1366×768 (computed font sizes, no overflow, live SSE pickup removal) and the kiosk virtual keyboard (open on tap, auto-Shift, typing, Shift toggle, Backspace, `?123` layer, counters, max-length, Done/Escape, values saved to cart/order).

The display-assignment panel + Excel export added **46 UI checks** (headless Chrome): the **📊 Export Excel Report** button sits right beside the date picker, follows the selected date, downloads a valid `.xlsx` whose sheets contain that date and the day's orders, and shows a dated success toast; the floating Assign To panel opens beside each sidebar link for 1, 2, 4 and 6 simulated displays (tiles + Assign To select in sync, `Recommended` default, clamped inside the viewport and scrollable), assigning any monitor (including the single display / Admin screen) sends `{screen, monitorNumber, adminScreen}`, shows a success toast and remembers the choice per screen, keeps KDS/Queue Display/Kiosk profiles separate, Escape/outside-click close the panel, and the remote-dashboard Window Management fallback opens the popup on the chosen display (with blocked-popup error + working “Open in new tab”); KDS and Queue Display auto-fullscreen only in admin-assigned popups.

The **Customer Screen** (second screen at the cashier) added **28 UI checks** in headless Chrome with `/cashier` and `/cashier-screen` open side by side: idle welcome (brand, 3 steps, payment methods, clock, Live pill, fits 1600×900); cashier header link; opening the order taker shows the “Adding your items” preview; adding items with options + a plain item updates quantity badges, options, unit prices, line totals and the running **Total so far** with subtotal/VAT; take-out, customer name and kitchen note mirror live; switching the method to GCash hides the cash block and back to Cash with cash entered shows **Change**; placing the order highlights it on the board as “On customer screen” and the screen switches to **Amount to pay** equal to the board total with queue number, items, cash received and change; changing the board draft method/cash updates the customer screen live (GCash hides cash; short cash shows **Still to pay**; **Exact** clears short/change); **Confirm payment** shows the green ✓ **Thank you!** screen with paid amount, queue and change, then auto-expires to idle after ~15 s; portrait (1080×1920) stacks order above amount, mobile (430×900) has no overflow, closing the taker returns to idle, and no uncaught JS exceptions occurred.

---

## 11. Troubleshooting

| Problem | Fix |
| --- | --- |
| `Error: Cannot find module 'node:sqlite'` or syntax errors | Use Node.js **22.5+** (tested on v26.13.1). Check with `node -v`. |
| `EADDRINUSE` on start | Port 3210 is already in use — another kiosk instance is running or another app uses it. Stop it or start with `KIOSK_PORT=8080`. |
| Other devices cannot open the pages | Use the LAN URL printed in the console, allow Node through Windows Firewall (private network), and make sure devices are on the same Wi-Fi/LAN (not guest/isolated SSID). |
| Kiosk page looks zoomed/clipped | Use full-screen / app mode (`Start Kiosk.cmd`) and a 1080×1920 portrait display; press `Ctrl+0` to reset browser zoom if the page was zoomed. |
| Success screen does not advance | The kiosk polls `/api/orders/:id/track` every 2 s; make sure the server is still running and the kitchen is changing the order status in KDS/Admin. If the banner still says **Awaiting payment**, the cashier has not confirmed the payment on `/cashier` yet. |
| New orders never reach the Kitchen Display | With the payment-confirmation gate ON (default), orders wait on the Cashier Display (`/cashier`) until staff tap **Confirm payment**. Open `/cashier` (or Admin → Orders → the order → **💵 Confirm payment**), or switch the gate OFF in Admin → Settings → Payments to restore the old instant flow. |
| Customer kiosk is broken or unavailable | Open `/cashier`, sign in, tap **＋ Take customer order**, build the order (same menu, options, pricing and stock as the kiosk), then **Send to payment board**. The order appears as **awaiting payment** — tap **Confirm payment** to print and send it to the kitchen. |
| Customer screen stays on “Welcome” or shows the wrong order | The screen shows the newest order awaiting payment automatically; tap **🧾 Show on screen** on another awaiting card to switch it. The customer screen needs no login — check it shows **Live** in the footer (otherwise the server/network is unreachable). Signing out of the Cashier Display returns it to the welcome screen. |
| Order numbers seem high after testing | They only increment; reset by deleting `data\kiosk.db` when the server is stopped (fresh store). |
| Wrong date on receipts / reports | The server uses the PC's local date/time — fix the Windows clock and time zone. |
| Forgot admin password | Stop the server and delete the `adminPasswordHash` row from the `settings` table (e.g. with a SQLite tool) — the default/`KIOSK_ADMIN_PASSWORD` applies again — or reset the database as above. |
| Browser print dialog blocked | Allow pop-ups for the kiosk page if the browser blocks it; the Print receipt button still works. |
| A screen opens on the same monitor as Admin | Make sure the Windows display is set to **Extend** these displays (not Duplicate), the dashboard is open on the Admin monitor, and the server is running on that same PC (native placement is loopback-only). Open the floating **Assign To** panel from the sidebar link and pick the non-admin monitor explicitly. Windows scaling above 100% is handled; if the panel lists only one monitor, Windows is not reporting the others as active. |
| Excel report missing / wrong day | The report follows the date shown in the Dashboard date picker (not the Orders filter). Change the date first, then click **📊 Export Excel Report**; the file downloads as `sarap-kiosk-report-<date>.xlsx`. |

---

*Sarap Kiosk v1.0 — Node.js only, no dependencies, runs on a single PC on your store's LAN.*
