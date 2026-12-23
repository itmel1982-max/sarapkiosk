'use strict';

// ---------------------------------------------------------------------------
// Sarap Kiosk — self-order kiosk server
//   Node.js built-ins only: http + node:sqlite + SSE. No npm dependencies.
//
// Env:
//   PORT or KIOSK_PORT (default 3210 — cloud hosts usually inject PORT)
//   KIOSK_HOST (default 0.0.0.0)
//   KIOSK_DATA_DIR (default ./data — point to a persistent disk/volume on cloud)
//   KIOSK_DB (default <KIOSK_DATA_DIR>/kiosk.db)
//   KIOSK_ADMIN_PASSWORD (default admin123 — used until changed in Admin)
// ---------------------------------------------------------------------------

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const os = require('node:os');

const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const DATA_DIR = process.env.KIOSK_DATA_DIR ? path.resolve(process.env.KIOSK_DATA_DIR) : path.join(ROOT, 'data');
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
const DB_PATH = process.env.KIOSK_DB ? path.resolve(process.env.KIOSK_DB) : path.join(DATA_DIR, 'kiosk.db');
const PORT = Number(process.env.KIOSK_PORT || process.env.PORT) || 3210;
const HOST = process.env.KIOSK_HOST || '0.0.0.0';
const ADMIN_PASSWORD_DEFAULT = process.env.KIOSK_ADMIN_PASSWORD || 'admin123';
const TOKEN_TTL_MS = 12 * 60 * 60 * 1000;

const db = require('./db');
const printer = require('./printer');
const monitors = require('./monitors');
const excel = require('./excel');

db.openDb(DB_PATH);
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

// ---------------------------------------------------------------------------
// Staff sessions (in-memory bearer tokens)
// ---------------------------------------------------------------------------
const sessions = new Map(); // token -> expiry ms

function issueToken() {
  const token = crypto.randomBytes(24).toString('hex');
  sessions.set(token, Date.now() + TOKEN_TTL_MS);
  return token;
}

function tokenFromRequest(req, url) {
  const header = req.headers['authorization'];
  if (header && /^Bearer\s+/i.test(header)) return header.replace(/^Bearer\s+/i, '').trim();
  if (req.headers['x-kiosk-token']) return String(req.headers['x-kiosk-token']).trim();
  if (url && url.searchParams.get('token')) return url.searchParams.get('token');
  return '';
}

function checkAuth(req, url) {
  const token = tokenFromRequest(req, url);
  if (!token) return null;
  const expiry = sessions.get(token);
  if (!expiry) return null;
  if (expiry < Date.now()) {
    sessions.delete(token);
    return null;
  }
  return token;
}

function adminPasswordMatches(password) {
  const stored = db.getSettings().adminPasswordHash;
  if (stored) return db.verifyPassword(password, stored);
  return String(password) === ADMIN_PASSWORD_DEFAULT;
}

// Native window placement only makes sense on the kiosk PC itself; a dashboard
// opened from a phone/another PC must fall back to normal browser behaviour.
function isLoopbackRequest(req) {
  const address = String((req.socket && req.socket.remoteAddress) || '');
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
}

// ---------------------------------------------------------------------------
// SSE hub
// ---------------------------------------------------------------------------
const sseClients = new Set();

function sseSend(res, event, data) {
  try {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  } catch {
    /* client gone */
  }
}

function broadcast(event, data) {
  for (const client of Array.from(sseClients)) {
    sseSend(client.res, event, data);
  }
}

setInterval(() => {
  for (const client of Array.from(sseClients)) {
    try {
      client.res.write(': ping\n\n');
    } catch {
      sseClients.delete(client);
    }
  }
}, 20000).unref();

// ---------------------------------------------------------------------------
// Cashier customer-facing screen (second screen at the counter)
// ---------------------------------------------------------------------------
// The Cashier Display pushes a sanitized snapshot of the order currently being
// taken or paid (PUT /api/cashier/display, staff auth). The unattended second
// screen polls the public GET /api/cashier/display snapshot, so no login or
// token is ever exposed on the customer-facing page.
const CUSTOMER_DISPLAY_PAID_TTL_MS = 15000;
const CUSTOMER_DISPLAY_STALE_MS = 30 * 60 * 1000;
const CUSTOMER_DISPLAY_MAX_CENTS = 100000000;
let customerDisplay = { snapshot: null, version: 0, updatedAt: 0, expiresAt: 0 };

function displayText(value, max) {
  return String(value == null ? '' : value).replace(/\s+/g, ' ').trim().slice(0, max);
}

function displayCents(value) {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.min(CUSTOMER_DISPLAY_MAX_CENTS, n);
}

function displayQueueLabel(queueNo) {
  const prefix = String(db.getSettings().queuePrefix || '');
  return `${prefix}${String(queueNo).padStart(3, '0')}`;
}

function displayPaymentInfo(total, methodRaw, cashRaw, fallback) {
  const requested = String(methodRaw == null ? '' : methodRaw).toLowerCase();
  const fallbackMethod = db.PAYMENT_METHODS.includes(fallback) ? fallback : 'cash';
  const paymentMethod = db.PAYMENT_METHODS.includes(requested) ? requested : fallbackMethod;
  let cashTendered = 0;
  let changeDue = 0;
  let shortDue = 0;
  if (paymentMethod === 'cash') {
    cashTendered = displayCents(cashRaw);
    if (cashTendered >= total) changeDue = cashTendered - total;
    else shortDue = total - cashTendered;
  }
  return { paymentMethod, cashTendered, changeDue, shortDue };
}

function displayOrderSnapshot(order, pay, mode) {
  const items = (Array.isArray(order.items) ? order.items : [])
    .slice(0, 60)
    .map((it) => ({
      name: displayText(it.name, 80),
      qty: Math.max(1, Math.min(99, Math.round(Number(it.qty) || 1))),
      unitPrice: displayCents(it.unitPrice),
      lineTotal: displayCents(it.lineTotal),
      options: (Array.isArray(it.options) ? it.options : [])
        .slice(0, 12)
        .map((op) => displayText(op && op.name, 80))
        .filter(Boolean),
    }))
    .filter((it) => it.name);
  return {
    active: true,
    mode,
    queueNo: order.queueNo,
    queueLabel: displayQueueLabel(order.queueNo),
    orderType: order.orderType === 'take-out' ? 'take-out' : 'dine-in',
    customerName: displayText(order.customerName, 60),
    note: displayText(order.note, 160),
    items,
    itemCount: items.reduce((n, it) => n + it.qty, 0),
    subtotal: displayCents(order.subtotal),
    tax: displayCents(order.tax),
    taxRate: Math.max(0, Number(db.getSettings().taxRate) || 0),
    total: displayCents(order.total),
    ...pay,
    paymentStatus: mode === 'paid' ? 'paid' : 'unpaid',
  };
}

function buildBuildingDisplaySnapshot(body) {
  const source = Array.isArray(body.items) ? body.items.slice(0, 40) : [];
  const items = [];
  for (const raw of source) {
    if (!raw || typeof raw !== 'object') continue;
    const name = displayText(raw.name, 80);
    if (!name) continue;
    const qty = Math.max(1, Math.min(99, Math.round(Number(raw.qty) || 1)));
    const unitPrice = displayCents(raw.unitPrice);
    const lineTotal = Math.min(CUSTOMER_DISPLAY_MAX_CENTS, unitPrice * qty);
    const options = (Array.isArray(raw.options) ? raw.options : [])
      .slice(0, 12)
      .map((op) => displayText(op && typeof op === 'object' ? op.name : op, 80))
      .filter(Boolean);
    items.push({ name, qty, unitPrice, lineTotal, options });
  }
  const subtotal = Math.min(
    CUSTOMER_DISPLAY_MAX_CENTS,
    items.reduce((sum, it) => sum + it.lineTotal, 0),
  );
  const taxRate = Math.max(0, Number(db.getSettings().taxRate) || 0);
  const tax = taxRate > 0 ? Math.round((subtotal * taxRate) / (100 + taxRate)) : 0;
  const pay = displayPaymentInfo(subtotal, body.paymentMethod, body.cashTendered, 'cash');
  return {
    active: true,
    mode: 'building',
    queueNo: null,
    queueLabel: '',
    orderType: body.orderType === 'take-out' ? 'take-out' : 'dine-in',
    customerName: displayText(body.customerName, 60),
    note: displayText(body.note, 160),
    items,
    itemCount: items.reduce((n, it) => n + it.qty, 0),
    subtotal,
    tax,
    taxRate,
    total: subtotal,
    ...pay,
    paymentStatus: 'unpaid',
  };
}

function clearCustomerDisplay() {
  customerDisplay = {
    snapshot: null,
    version: customerDisplay.version + 1,
    updatedAt: Date.now(),
    expiresAt: 0,
  };
}

function publicCustomerDisplay() {
  const now = Date.now();
  const stale = customerDisplay.snapshot && now - customerDisplay.updatedAt > CUSTOMER_DISPLAY_STALE_MS;
  const expired = customerDisplay.expiresAt && now > customerDisplay.expiresAt;
  if (stale || expired) {
    customerDisplay.snapshot = null;
    customerDisplay.expiresAt = 0;
    customerDisplay.updatedAt = now;
  }
  if (!customerDisplay.snapshot) {
    return { active: false, mode: 'idle', version: customerDisplay.version, serverTime: db.localDateTime() };
  }
  return {
    ...customerDisplay.snapshot,
    active: true,
    version: customerDisplay.version,
    serverTime: db.localDateTime(),
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function json(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function sendError(res, status, message) {
  json(res, status, { error: message });
}

function readJson(req, limit = 512 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(db.httpError(413, 'Request body is too large.'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        resolve(parsed && typeof parsed === 'object' ? parsed : {});
      } catch {
        reject(db.httpError(400, 'Invalid JSON body.'));
      }
    });
    req.on('error', reject);
  });
}

function csvCell(value) {
  const s = String(value == null ? '' : value);
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

function isDateString(value) {
  return /^\d{4}-\d{2}-\d{2}$/.test(String(value || ''));
}

const SETTINGS_KEYS = new Set(Object.keys(db.DEFAULT_SETTINGS).filter((k) => k !== 'adminPasswordHash'));

function sanitizeSettings(patch) {
  const out = {};
  for (const [key, raw] of Object.entries(patch || {})) {
    if (!SETTINGS_KEYS.has(key)) continue;
    let value = raw;
    if (key === 'paymentMethods') {
      const arr = Array.isArray(raw) ? raw : String(raw || '').split(',');
      const valid = Array.from(new Set(arr.map((x) => String(x).trim().toLowerCase()).filter((x) => db.PAYMENT_METHODS.includes(x))));
      if (!valid.length) throw db.httpError(400, 'Enable at least one payment method.');
      value = valid.join(',');
    } else if (key === 'receiptWidth') {
      value = String(raw) === '80' ? '80' : '58';
    } else if (['taxRate'].includes(key)) {
      const n = Number(raw);
      if (!Number.isFinite(n) || n < 0 || n > 30) throw db.httpError(400, 'Tax rate must be between 0 and 30.');
      value = String(n);
    } else if (key === 'printerPort') {
      const n = Math.round(Number(raw));
      if (!Number.isFinite(n) || n < 1 || n > 65535) throw db.httpError(400, 'Printer port must be between 1 and 65535.');
      value = String(n);
    } else if (key === 'queuePrefix') {
      value = String(raw || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 3);
    } else if (key === 'storeLogo') {
      // Store logo is an optional embedded image (PNG / JPG / WebP data URL).
      // Anything else (SVG, remote URLs, javascript: etc.) is rejected outright.
      const logo = String(raw == null ? '' : raw).trim();
      if (!logo) value = '';
      else if (!/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(logo)) {
        throw db.httpError(400, 'Logo must be a PNG, JPG or WebP image.');
      } else if (logo.length > 420000) {
        throw db.httpError(400, 'Logo image is too large — keep it under about 300 KB.');
      } else value = logo;
    } else if (
      ['autoPrintReceipt', 'printCustomerReceipt', 'printKitchenTicket', 'cashDrawer', 'requirePaymentConfirm'].includes(key)
    ) {
      value = raw === true || raw === 1 || raw === '1' || raw === 'true' || raw === 'on' ? '1' : '0';
    } else {
      value = String(raw == null ? '' : raw).trim().slice(0, key === 'receiptFooter' ? 200 : 120);
    }
    if (key === 'printerHost') value = value.replace(/^tcp:\/\//i, '').replace(/\/.*$/, '');
    out[key] = value;
  }
  return out;
}

function fullSettingsForAdmin() {
  const s = db.getSettings();
  const { adminPasswordHash, ...rest } = s;
  return { ...rest, hasPassword: Boolean(adminPasswordHash) };
}

// ---------------------------------------------------------------------------
// Route table
// ---------------------------------------------------------------------------
const routes = [];

function add(method, re, handler, opts = {}) {
  routes.push({ method, re, handler, auth: Boolean(opts.auth) });
}

// ---- Public ---------------------------------------------------------------
add('GET', /^\/api\/health$/, async () => ({
  ok: true,
  name: 'Sarap Kiosk',
  time: db.localDateTime(),
  version: '1.0.0',
}));

add('GET', /^\/api\/menu$/, async () => ({
  categories: db.publicMenu(),
  settings: db.publicSettings(),
  serverTime: db.localDateTime(),
}));

add('GET', /^\/api\/settings\/public$/, async () => db.publicSettings());

add('GET', /^\/api\/queue$/, async () => db.queueSnapshot());

// Public snapshot for the Cashier customer-facing second screen. The snapshot
// is written only by staff (PUT /api/cashier/display) and contains no tokens,
// printer details or internal notes beyond the sanitized order shown.
add('GET', /^\/api\/cashier\/display$/, async () => publicCustomerDisplay());

// Public "picked up" action for the Queue Display: tapping a READY number marks
// that order completed and removes it from the pickup list. Only ready orders
// can be picked up; completing an already-completed order is a harmless no-op
// (idempotent for double taps / retries). Broadcasts the change so KDS, the
// kiosk success screen and the admin dashboard update immediately.
add('POST', /^\/api\/queue\/(\d+)\/pickup$/, async (_req, _res, ctx) => {
  const order = db.getOrderById(ctx.match[1]);
  if (!order) throw db.httpError(404, 'Order not found.');
  if (order.status === 'completed') {
    return { ok: true, alreadyPickedUp: true, id: order.id, queueNo: order.queueNo, status: order.status };
  }
  if (order.status !== 'ready') {
    throw db.httpError(409, `Order #${order.queueNo} is not ready for pickup yet.`);
  }
  const updated = db.updateOrderStatus(order.id, 'completed');
  broadcast('order', { type: 'updated', previousStatus: order.status, order: updated });
  return { ok: true, pickedUp: true, id: updated.id, queueNo: updated.queueNo, status: updated.status };
});

add('POST', /^\/api\/orders$/, async (_req, _res, ctx) => {
  let order = db.createOrder(ctx.body);
  broadcast('order', { type: 'created', order });
  let print = null;
  const settings = db.getSettings();
  // Unpaid orders (awaiting cashier confirmation) are printed when the cashier
  // confirms payment — never at order creation.
  if (order.paymentStatus === 'paid' && settings.autoPrintReceipt === '1' && String(settings.printerHost || '').trim()) {
    print = await printer.printOrder(order, settings);
    if (print.info) order = db.setOrderPrintInfo(order.id, print.info);
  }
  return { order, print: print ? { configured: print.configured, info: print.info } : { configured: false, info: '' } };
});

add('GET', /^\/api\/orders\/(\d+)\/track$/, async (_req, _res, ctx) => {
  const order = db.getOrderById(ctx.match[1]);
  if (!order) throw db.httpError(404, 'Order not found.');
  return {
    id: order.id,
    queueNo: order.queueNo,
    orderDate: order.orderDate,
    orderType: order.orderType,
    status: order.status,
    paymentMethod: order.paymentMethod,
    paymentStatus: order.paymentStatus,
    paymentRef: order.paymentRef,
    cashTendered: order.cashTendered,
    changeDue: order.changeDue,
    createdAt: order.createdAt,
    readyAt: order.readyAt,
    completedAt: order.completedAt,
  };
});

add('GET', /^\/api\/events$/, async (req, res, ctx) => {
  const token = checkAuth(req, ctx.url);
  if (!token) {
    sendError(res, 401, 'Staff login required for live events.');
    return;
  }
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write('retry: 2000\n\n');
  const client = { res };
  sseClients.add(client);
  sseSend(res, 'hello', { time: db.localDateTime(), active: db.activeOrders().length });
  req.on('close', () => sseClients.delete(client));
});

// ---- Staff auth -------------------------------------------------------------
add('POST', /^\/api\/admin\/login$/, async (_req, _res, ctx) => {
  const password = String(ctx.body.password || '');
  if (!adminPasswordMatches(password)) {
    await new Promise((r) => setTimeout(r, 350));
    throw db.httpError(401, 'Incorrect password.');
  }
  const token = issueToken();
  return { token, expiresAt: Date.now() + TOKEN_TTL_MS, role: 'staff' };
});

add('POST', /^\/api\/admin\/logout$/, async (req, _res, ctx) => {
  const token = checkAuth(req, ctx.url);
  if (token) {
    sessions.delete(token);
    clearCustomerDisplay();
  }
  return { ok: true };
}, { auth: false });

// ---- Multi-monitor display assignment (Admin → Kiosk / KDS / Queue Display) ---
// When the dashboard runs on the kiosk PC, the Admin "Assign To" panel lists
// the connected displays (HDMI/VGA included) and opens the chosen screen
// full-screen on the selected monitor — default is the OTHER monitor, never on
// top of the Admin monitor. `monitors` lists displays + default target,
// `launch` opens the window (loopback requests only).
add('POST', /^\/api\/admin\/kiosk\/monitors$/, async (req, _res, ctx) => {
  if (!isLoopbackRequest(req)) {
    return {
      ok: false,
      local: false,
      supported: monitors.isSupported(),
      count: 0,
      monitors: [],
      target: null,
      reason: 'remote',
    };
  }
  let list;
  try {
    list = await monitors.detectMonitors();
  } catch {
    return {
      ok: false,
      local: true,
      supported: monitors.isSupported(),
      count: 0,
      monitors: [],
      target: null,
      reason: 'detect-failed',
    };
  }
  const selection = monitors.selectKioskMonitor(list, ctx.body && ctx.body.adminScreen);
  return {
    ok: true,
    local: true,
    supported: monitors.isSupported(),
    count: list.length,
    adminMonitorNumber: selection.admin ? selection.adminNumber : null,
    adminMonitorMatched: selection.adminMatched,
    monitors: monitors.publicMonitorList(list, selection.admin),
    target: selection.target
      ? {
          number: selection.targetNumber,
          width: selection.target.width,
          height: selection.target.height,
          primary: selection.target.primary,
        }
      : null,
    reason: selection.target ? null : list.length === 0 ? 'no-monitors' : list.length < 2 ? 'single-monitor' : 'no-other-monitor',
  };
}, { auth: true });

add('POST', /^\/api\/admin\/kiosk\/launch$/, async (req, _res, ctx) => {
  const body = ctx.body || {};
  const screen = monitors.normalizeScreen(body.screen);
  const path = monitors.SCREEN_PATHS[screen];
  if (!isLoopbackRequest(req)) {
    return { ok: false, local: false, launched: false, screen, count: 0, monitors: [], reason: 'remote' };
  }
  let list;
  try {
    list = await monitors.detectMonitors();
  } catch {
    return { ok: false, local: true, launched: false, screen, count: 0, monitors: [], reason: 'detect-failed' };
  }
  const auto = monitors.selectKioskMonitor(list, body.adminScreen);
  const publicList = monitors.publicMonitorList(list, auto.admin);
  // Explicit choice from the "Assign To" panel wins and is honoured on ANY
  // connected monitor — even when there is only one display. Without an
  // explicit choice, the automatic target is the other (non-admin) monitor.
  let target = auto.target;
  let targetNumber = auto.targetNumber;
  let assignedBy = 'auto';
  if (body.monitorNumber !== undefined && body.monitorNumber !== null && body.monitorNumber !== '') {
    const picked = monitors.findMonitorByNumber(list, body.monitorNumber);
    if (!picked) {
      return {
        ok: false,
        local: true,
        launched: false,
        screen,
        count: list.length,
        monitors: publicList,
        reason: 'invalid-monitor',
      };
    }
    target = picked;
    targetNumber = list.indexOf(picked) + 1;
    assignedBy = 'manual';
  }
  if (!target) {
    return {
      ok: false,
      local: true,
      launched: false,
      screen,
      count: list.length,
      monitors: publicList,
      adminMonitorNumber: auto.admin ? auto.adminNumber : null,
      reason: list.length === 0 ? 'no-monitors' : list.length === 1 ? 'single-monitor' : 'no-other-monitor',
    };
  }
  const base = {
    ok: true,
    local: true,
    screen,
    path,
    count: list.length,
    monitors: publicList,
    monitor: target,
    monitorNumber: targetNumber,
    assignedBy,
    adminMonitorNumber: auto.admin ? auto.adminNumber : null,
    adminMonitorMatched: auto.adminMatched,
  };
  const url = `http://127.0.0.1:${PORT}${path}`;
  if (body.dryRun === true) {
    const plan = monitors.buildLaunchPlan({ url, monitor: target, screen });
    return {
      ...base,
      launched: false,
      dryRun: true,
      browserFound: plan.browserFound,
      command: { exe: plan.exe, args: plan.args },
    };
  }
  try {
    const launched = await monitors.launchKioskOnMonitor(target, { url, screen });
    return { ...base, launched: true, browser: launched.browser };
  } catch (error) {
    return {
      ...base,
      ok: false,
      launched: false,
      reason: 'launch-failed',
      error: error && error.message ? error.message : 'Could not open the window.',
    };
  }
}, { auth: true });

// ---- KDS --------------------------------------------------------------------
add('GET', /^\/api\/kds\/orders$/, async (_req, _res, ctx) => {
  const date = isDateString(ctx.url.searchParams.get('date')) ? ctx.url.searchParams.get('date') : db.localDate();
  const orders = db.activeOrders(date);
  const summary = db.reportSummary(date);
  return {
    date,
    orders,
    stats: {
      active: orders.length,
      pending: orders.filter((o) => o.status === 'pending').length,
      preparing: orders.filter((o) => o.status === 'preparing').length,
      ready: orders.filter((o) => o.status === 'ready').length,
      completed: summary.statusCounts.completed,
      sales: summary.grossSales,
    },
  };
}, { auth: true });

// ---- Staff order management --------------------------------------------------
add('GET', /^\/api\/orders$/, async (_req, _res, ctx) => {
  const q = ctx.url.searchParams;
  const orders = db.listOrders({
    date: isDateString(q.get('date')) ? q.get('date') : null,
    from: isDateString(q.get('from')) ? q.get('from') : null,
    to: isDateString(q.get('to')) ? q.get('to') : null,
    status: q.get('status') || null,
    limit: q.get('limit') || 200,
  });
  return { orders, count: orders.length };
}, { auth: true });

add('GET', /^\/api\/orders\/(\d+)$/, async (_req, _res, ctx) => {
  const order = db.getOrderById(ctx.match[1]);
  if (!order) throw db.httpError(404, 'Order not found.');
  return { order };
}, { auth: true });

add('PATCH', /^\/api\/orders\/(\d+)\/status$/, async (_req, _res, ctx) => {
  const previous = db.getOrderById(ctx.match[1]);
  if (!previous) throw db.httpError(404, 'Order not found.');
  const order = db.updateOrderStatus(ctx.match[1], String(ctx.body.status || ''));
  broadcast('order', { type: 'updated', previousStatus: previous.status, order });
  return { order };
}, { auth: true });

add('POST', /^\/api\/orders\/(\d+)\/print$/, async (_req, _res, ctx) => {
  const order = db.getOrderById(ctx.match[1]);
  if (!order) throw db.httpError(404, 'Order not found.');
  await printer.printReceiptForOrder(order, db.getSettings());
  return { ok: true };
}, { auth: true });

// ---- Cashier: payment confirmation -----------------------------------------
// With "Require cashier payment confirmation" ON (the default) new orders wait
// as status "awaiting_payment" and never reach the KDS until the cashier
// confirms the payment here. Confirming moves the order to "pending" + "paid",
// broadcasts the update and prints the kitchen ticket + receipt if auto-print
// is enabled.
// ---- Cashier: customer-facing second screen snapshot -----------------------
// PUT /api/cashier/display  { mode: 'idle' | 'building' | 'payment' | 'paid', ... }
// - building: cart preview pushed while the cashier takes a walk-in order
//   ({items:[{name,qty,unitPrice,options:[name]}], orderType, customerName, note,
//     paymentMethod, cashTendered})
// - payment: the selected awaiting-payment order (server builds items/totals
//   from the database; cashier sends {orderId, paymentMethod, cashTendered})
// - paid: shown for 15 seconds after payment confirmation ({orderId})
// The public GET returns the sanitized snapshot for /cashier-screen.
add('PUT', /^\/api\/cashier\/display$/, async (_req, _res, ctx) => {
  const body = ctx.body || {};
  const mode = String(body.mode || 'idle').toLowerCase();
  const nextVersion = customerDisplay.version + 1;
  if (mode === 'idle') {
    customerDisplay = { snapshot: null, version: nextVersion, updatedAt: Date.now(), expiresAt: 0 };
    return { ok: true, active: false, mode: 'idle', version: nextVersion };
  }
  let snapshot;
  let expiresAt = 0;
  if (mode === 'building') {
    snapshot = buildBuildingDisplaySnapshot(body);
  } else if (mode === 'payment' || mode === 'paid') {
    const orderId = Math.round(Number(body.orderId));
    const order = Number.isInteger(orderId) && orderId > 0 ? db.getOrderById(orderId) : null;
    if (!order) throw db.httpError(404, 'Order not found.');
    if (mode === 'payment') {
      if (order.status !== 'awaiting_payment') throw db.httpError(409, 'Order is no longer waiting for payment.');
      const pay = displayPaymentInfo(order.total, body.paymentMethod, body.cashTendered, order.paymentMethod);
      snapshot = displayOrderSnapshot(order, pay, 'payment');
    } else {
      if (order.paymentStatus !== 'paid') throw db.httpError(409, 'Order payment has not been confirmed yet.');
      snapshot = displayOrderSnapshot(
        order,
        {
          paymentMethod: order.paymentMethod,
          cashTendered: displayCents(order.cashTendered),
          changeDue: displayCents(order.changeDue),
          shortDue: 0,
        },
        'paid',
      );
      expiresAt = Date.now() + CUSTOMER_DISPLAY_PAID_TTL_MS;
    }
  } else {
    throw db.httpError(400, 'Unknown customer screen mode.');
  }
  snapshot.version = nextVersion;
  customerDisplay = { snapshot, version: nextVersion, updatedAt: Date.now(), expiresAt };
  return { ok: true, active: true, mode: snapshot.mode, version: nextVersion };
}, { auth: true });

add('GET', /^\/api\/cashier\/orders$/, async (_req, _res, ctx) => {
  const date = isDateString(ctx.url.searchParams.get('date')) ? ctx.url.searchParams.get('date') : db.localDate();
  const orders = db
    .listOrders({ date, status: 'awaiting_payment', limit: 200 })
    .slice()
    .sort((a, b) => a.id - b.id);
  const all = db.listOrders({ date, limit: 500 });
  const confirmed = all.filter((o) => o.paymentStatus === 'paid' && o.status !== 'cancelled');
  return {
    date,
    orders,
    stats: {
      awaiting: orders.length,
      awaitingTotal: orders.reduce((s, o) => s + o.total, 0),
      confirmed: confirmed.length,
      confirmedTotal: confirmed.reduce((s, o) => s + o.total, 0),
    },
  };
}, { auth: true });

add('POST', /^\/api\/orders\/(\d+)\/confirm-payment$/, async (_req, _res, ctx) => {
  const previous = db.getOrderById(ctx.match[1]);
  if (!previous) throw db.httpError(404, 'Order not found.');
  let order = db.confirmOrderPayment(ctx.match[1], ctx.body || {});
  broadcast('order', { type: 'updated', previousStatus: previous.status, order });
  let print = null;
  const settings = db.getSettings();
  if (settings.autoPrintReceipt === '1' && String(settings.printerHost || '').trim()) {
    print = await printer.printOrder(order, settings);
    if (print.info) order = db.setOrderPrintInfo(order.id, print.info);
  }
  return { order, print: print ? { configured: print.configured, info: print.info } : { configured: false, info: '' } };
}, { auth: true });

// Refund Payment: full refund of a paid order (cash back on hand or via the
// original method — recorded in the report, stock returned, kitchen ticket
// cancelled if it has not been completed yet).
add('POST', /^\/api\/orders\/(\d+)\/refund$/, async (_req, _res, ctx) => {
  const previous = db.getOrderById(ctx.match[1]);
  if (!previous) throw db.httpError(404, 'Order not found.');
  const order = db.refundOrder(ctx.match[1], { reason: ctx.body.reason });
  broadcast('order', { type: 'updated', previousStatus: previous.status, order });
  broadcast('menu', { changed: true });
  return { order };
}, { auth: true });

// ---- Admin: settings + printer ------------------------------------------------
add('GET', /^\/api\/admin\/settings$/, async () => ({ settings: fullSettingsForAdmin() }), { auth: true });

add('PUT', /^\/api\/admin\/settings$/, async (_req, _res, ctx) => {
  const patch = sanitizeSettings(ctx.body.settings || ctx.body || {});
  for (const [key, value] of Object.entries(patch)) db.setSetting(key, value);
  broadcast('settings', { publicSettings: db.publicSettings() });
  return { settings: fullSettingsForAdmin() };
}, { auth: true });

add('POST', /^\/api\/admin\/password$/, async (_req, _res, ctx) => {
  const current = String(ctx.body.current || '');
  const next = String(ctx.body.next || '');
  if (!adminPasswordMatches(current)) throw db.httpError(400, 'Current password is incorrect.');
  if (next.length < 4) throw db.httpError(400, 'New password must be at least 4 characters.');
  db.setSetting('adminPasswordHash', db.hashPassword(next));
  return { ok: true };
}, { auth: true });

add('POST', /^\/api\/admin\/printer\/test$/, async () => {
  await printer.printerTest(db.getSettings());
  return { ok: true };
}, { auth: true });

// ---- Admin: categories ---------------------------------------------------------
add('GET', /^\/api\/admin\/categories$/, async () => ({ categories: db.listCategories({ all: true }) }), { auth: true });

add('POST', /^\/api\/admin\/categories$/, async (_req, _res, ctx) => {
  const category = db.saveCategory(ctx.body);
  return { category };
}, { auth: true });

add('PUT', /^\/api\/admin\/categories\/(\d+)$/, async (_req, _res, ctx) => {
  if (!db.getCategory(ctx.match[1])) throw db.httpError(404, 'Category not found.');
  const category = db.saveCategory({ ...ctx.body, id: Number(ctx.match[1]) });
  return { category };
}, { auth: true });

add('DELETE', /^\/api\/admin\/categories\/(\d+)$/, async (_req, _res, ctx) => {
  db.deleteCategory(ctx.match[1]);
  return { ok: true };
}, { auth: true });

// ---- Admin: products -----------------------------------------------------------
add('GET', /^\/api\/admin\/products$/, async () => ({ products: db.listProducts({ all: true }) }), { auth: true });

add('POST', /^\/api\/admin\/products$/, async (_req, _res, ctx) => {
  const product = db.saveProduct(ctx.body);
  return { product };
}, { auth: true });

add('PUT', /^\/api\/admin\/products\/(\d+)$/, async (_req, _res, ctx) => {
  if (!db.getProduct(ctx.match[1])) throw db.httpError(404, 'Product not found.');
  const product = db.saveProduct({ ...ctx.body, id: Number(ctx.match[1]) });
  return { product };
}, { auth: true });

add('DELETE', /^\/api\/admin\/products\/(\d+)$/, async (_req, _res, ctx) => {
  db.deleteProduct(ctx.match[1]);
  return { ok: true };
}, { auth: true });

// Quick stock edit from the Products table. Send { stock: 12 } to set a count
// or { stock: null } to stop tracking the item.
add('PATCH', /^\/api\/admin\/products\/(\d+)\/stock$/, async (_req, _res, ctx) => {
  if (!Object.prototype.hasOwnProperty.call(ctx.body, 'stock')) {
    throw db.httpError(400, 'Stock value is required (use null or "" for not tracked).');
  }
  const product = db.setProductStock(ctx.match[1], ctx.body.stock);
  broadcast('menu', { changed: true });
  return { product };
}, { auth: true });

add('POST', /^\/api\/admin\/uploads$/, async (_req, _res, ctx) => {
  const dataUrl = String(ctx.body.dataUrl || '');
  const match = /^data:image\/(png|jpeg|jpg|webp|gif);base64,([A-Za-z0-9+/=\s]+)$/.exec(dataUrl);
  if (!match) throw db.httpError(400, 'Upload a PNG, JPG, WebP or GIF image.');
  const ext = match[1] === 'jpeg' ? 'jpg' : match[1];
  const buffer = Buffer.from(match[2].replace(/\s+/g, ''), 'base64');
  if (buffer.length < 32) throw db.httpError(400, 'Image file is empty.');
  if (buffer.length > 3 * 1024 * 1024) throw db.httpError(400, 'Image is too large (max 3 MB).');
  const name = `${crypto.createHash('sha256').update(buffer).digest('hex').slice(0, 20)}.${ext}`;
  fs.writeFileSync(path.join(UPLOAD_DIR, name), buffer);
  return { url: `/uploads/${name}`, bytes: buffer.length };
}, { auth: true });

// ---- Admin: reports ------------------------------------------------------------
add('GET', /^\/api\/admin\/reports\/summary$/, async (_req, _res, ctx) => {
  const q = ctx.url.searchParams;
  const date = isDateString(q.get('date')) ? q.get('date') : db.localDate();
  return db.reportSummary(date);
}, { auth: true });

add('GET', /^\/api\/admin\/orders\/export\.csv$/, async (_req, res, ctx) => {
  const q = ctx.url.searchParams;
  const orders = db.listOrders({
    date: isDateString(q.get('date')) ? q.get('date') : null,
    from: isDateString(q.get('from')) ? q.get('from') : null,
    to: isDateString(q.get('to')) ? q.get('to') : null,
    status: q.get('status') || null,
    limit: 500,
  });
  const header = [
    'Receipt No', 'Queue No', 'Date', 'Created At', 'Status', 'Order Type', 'Payment Method', 'Payment Ref',
    'Items', 'Subtotal (PHP)', 'VAT (PHP)', 'Total (PHP)', 'Cash Tendered (PHP)', 'Change (PHP)', 'Note',
    'Payment Status', 'Refund Ref', 'Refunded At', 'Refund Amount (PHP)', 'Refund Reason',
  ];
  const lines = [header.map(csvCell).join(',')];
  for (const o of orders) {
    const items = o.items
      .map((it) => {
        const opt = (it.options || []).map((x) => x.name).join('; ');
        return `${it.qty}x ${it.name}${opt ? ` (${opt})` : ''}`;
      })
      .join(' | ');
    lines.push(
      [
        o.receiptNo,
        o.queueNo,
        o.orderDate,
        o.createdAt,
        o.status,
        o.orderType,
        o.paymentMethod,
        o.paymentRef,
        items,
        (o.subtotal / 100).toFixed(2),
        (o.tax / 100).toFixed(2),
        (o.total / 100).toFixed(2),
        (o.cashTendered / 100).toFixed(2),
        (o.changeDue / 100).toFixed(2),
        o.note,
        o.paymentStatus,
        o.refundRef,
        o.refundedAt,
        ((o.refundAmount || 0) / 100).toFixed(2),
        o.refundReason,
      ]
        .map(csvCell)
        .join(','),
    );
  }
  const body = '\uFEFF' + lines.join('\r\n') + '\r\n';
  res.writeHead(200, {
    'Content-Type': 'text/csv; charset=utf-8',
    'Content-Disposition': `attachment; filename="sarap-kiosk-orders-${db.localDate()}.csv"`,
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}, { auth: true });

// Excel (.xlsx) daily sales report for the date picked on the Dashboard.
add('GET', /^\/api\/admin\/reports\/export\.xlsx$/, async (_req, res, ctx) => {
  const q = ctx.url.searchParams;
  const date = isDateString(q.get('date')) ? q.get('date') : db.localDate();
  const summary = db.reportSummary(date);
  const orders = db.listOrders({ date, limit: 500 });
  const settings = db.getSettings();
  const store = {
    storeName: settings.storeName,
    storeAddress: settings.storeAddress,
    storeTin: settings.storeTin,
  };
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const generatedAt = `${db.localDate(now)} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
  const body = excel.buildDailyReportXlsx({ date, store, summary, orders, generatedAt });
  res.writeHead(200, {
    'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'Content-Disposition': `attachment; filename="sarap-kiosk-report-${date}.xlsx"`,
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
  });
  res.end(body);
}, { auth: true });

// ---------------------------------------------------------------------------
// Static files
// ---------------------------------------------------------------------------
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
};

const PAGE_ALIASES = {
  '/': '/index.html',
  '/kiosk': '/index.html',
  '/kds': '/kds.html',
  '/cashier': '/cashier.html',
  '/cashier-screen': '/cashier-screen.html',
  '/admin': '/admin.html',
  '/display': '/display.html',
};

function serveFile(res, filePath, headers = {}) {
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }
    const type = MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
    res.writeHead(200, {
      'Content-Type': type,
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
      ...headers,
    });
    res.end(data);
  });
}

function handleStatic(req, res, pathname) {
  let rel = pathname;
  if (PAGE_ALIASES[rel]) rel = PAGE_ALIASES[rel];
  if (rel.startsWith('/uploads/')) {
    const name = rel.slice('/uploads/'.length);
    if (!/^[a-z0-9]+\.[a-z0-9]+$/i.test(name)) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not found');
      return;
    }
    serveFile(res, path.join(UPLOAD_DIR, name), { 'Cache-Control': 'public, max-age=31536000, immutable' });
    return;
  }
  let decoded;
  try {
    decoded = decodeURIComponent(rel);
  } catch {
    res.writeHead(400, { 'Content-Type': 'text/plain' });
    res.end('Bad request');
    return;
  }
  const filePath = path.normalize(path.join(PUBLIC_DIR, decoded));
  if (!filePath.startsWith(PUBLIC_DIR + path.sep) && filePath !== PUBLIC_DIR) {
    res.writeHead(403, { 'Content-Type': 'text/plain' });
    res.end('Forbidden');
    return;
  }
  fs.stat(filePath, (err, stats) => {
    if (err || !stats.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }
    serveFile(res, filePath);
  });
}

// ---------------------------------------------------------------------------
// Request dispatcher
// ---------------------------------------------------------------------------
async function handleRequest(req, res) {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = url.pathname;
  if (!pathname.startsWith('/api/')) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { 'Content-Type': 'text/plain' });
      res.end('Method not allowed');
      return;
    }
    handleStatic(req, res, pathname);
    return;
  }
  for (const route of routes) {
    if (route.method !== req.method) continue;
    const match = route.re.exec(pathname);
    if (!match) continue;
    try {
      if (route.auth && !checkAuth(req, url)) {
        sendError(res, 401, 'Staff login required.');
        return;
      }
      let body = {};
      if (req.method !== 'GET') {
        const limit = pathname === '/api/admin/uploads' ? 6 * 1024 * 1024 : 512 * 1024;
        body = await readJson(req, limit);
      }
      const result = await route.handler(req, res, { match, url, body });
      if (res.headersSent || res.writableEnded) return;
      json(res, 200, result == null ? { ok: true } : result);
    } catch (error) {
      const status = Number(error && error.status) || 500;
      if (status >= 500) console.error('[kiosk] request failed:', error);
      if (!res.headersSent) sendError(res, status, error && error.message ? error.message : 'Server error.');
      else res.end();
    }
    return;
  }
  sendError(res, 404, 'Endpoint not found.');
}

const server = http.createServer((req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  handleRequest(req, res).catch((error) => {
    console.error('[kiosk] unhandled error:', error);
    if (!res.headersSent) sendError(res, 500, 'Server error.');
  });
});

function localUrls() {
  const urls = [`http://localhost:${PORT}`];
  try {
    for (const list of Object.values(os.networkInterfaces())) {
      for (const net of list || []) {
        if (net.family === 'IPv4' && !net.internal) urls.push(`http://${net.address}:${PORT}`);
      }
    }
  } catch {
    /* ignore */
  }
  return urls;
}

function start() {
  return new Promise((resolve) => {
    server.listen(PORT, HOST, () => {
      if (!process.env.KIOSK_QUIET) {
        console.log('==============================================================');
        console.log('  Sarap Kiosk server is running');
        console.log('==============================================================');
        if (process.env.KIOSK_PUBLIC_URL) {
          console.log(`  Public URL     : ${process.env.KIOSK_PUBLIC_URL}`);
        } else {
          for (const base of localUrls()) {
            console.log(`  Customer kiosk : ${base}/`);
            console.log(`  Cashier        : ${base}/cashier`);
            console.log(`  Customer screen: ${base}/cashier-screen`);
            console.log(`  Kitchen (KDS)  : ${base}/kds`);
            console.log(`  Admin dashboard: ${base}/admin`);
            console.log(`  Queue display  : ${base}/display`);
            if (base !== localUrls()[0]) break;
          }
          console.log(`  Other devices on the same LAN/Wi-Fi can open the LAN URLs above.`);
        }
        console.log(`  Data folder    : ${DATA_DIR}`);
        if (ADMIN_PASSWORD_DEFAULT === 'admin123') {
          console.log('  Default staff password: admin123 (change it in Admin > Settings)');
        } else {
          console.log('  Staff password: set via KIOSK_ADMIN_PASSWORD (change it in Admin > Settings)');
        }
        console.log('  Press Ctrl+C to stop.');
      }
      resolve(server);
    });
  });
}

function stop() {
  for (const client of Array.from(sseClients)) {
    try {
      client.res.end();
    } catch {
      /* ignore */
    }
  }
  sseClients.clear();
  return new Promise((resolve) => {
    server.close(() => {
      db.closeDb();
      resolve();
    });
    setTimeout(resolve, 800).unref();
  });
}

if (require.main === module) {
  start();
  const shutdown = async () => {
    await stop();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  process.on('SIGBREAK', shutdown);
}

module.exports = { server, start, stop, PORT };
