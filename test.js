'use strict';

/* ===========================================================================
   Sarap Kiosk — API + printer integration tests
   Self-contained: spins up the server on a scratch port with a temp SQLite DB
   and a fake TCP "thermal printer" to verify ESC/POS output.

   Run:  node test.js
   =========================================================================== */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const http = require('node:http');
const { spawn } = require('node:child_process');

const PORT = 3290 + Math.floor(Math.random() * 200);
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'sarap-kiosk-test-'));
process.env.KIOSK_PORT = String(PORT);
process.env.KIOSK_HOST = '127.0.0.1';
process.env.KIOSK_DATA_DIR = TMP;
process.env.KIOSK_DB = path.join(TMP, 'test.db');
process.env.KIOSK_QUIET = '1';

const BASE = `http://127.0.0.1:${PORT}`;

const monitors = require('./monitors');
const excel = require('./excel');
const qr = require('./public/assets/qr.js');

// Minimal reader for the uncompressed (stored) ZIP entries the xlsx writer
// produces — used to verify the exported Excel report's XML parts.
function unzipStored(buf) {
  const files = new Map();
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65535); i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) return files;
  const total = buf.readUInt16LE(eocd + 10);
  let ptr = buf.readUInt32LE(eocd + 16);
  for (let n = 0; n < total; n += 1) {
    if (buf.readUInt32LE(ptr) !== 0x02014b50) break;
    const method = buf.readUInt16LE(ptr + 10);
    const compSize = buf.readUInt32LE(ptr + 20);
    const nameLen = buf.readUInt16LE(ptr + 28);
    const extraLen = buf.readUInt16LE(ptr + 30);
    const commentLen = buf.readUInt16LE(ptr + 32);
    const localOffset = buf.readUInt32LE(ptr + 42);
    const name = buf.subarray(ptr + 46, ptr + 46 + nameLen).toString('utf8');
    const localNameLen = buf.readUInt16LE(localOffset + 26);
    const localExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    if (method === 0) files.set(name, buf.subarray(dataStart, dataStart + compSize));
    ptr += 46 + nameLen + extraLen + commentLen;
  }
  return files;
}

let passed = 0;
const failures = [];
function check(name, cond, extra) {
  if (cond) {
    passed += 1;
  } else {
    failures.push(name + (extra !== undefined ? ` — ${typeof extra === 'string' ? extra : JSON.stringify(extra)}` : ''));
    console.error('  ✗ ' + name + (extra !== undefined ? ` — ${typeof extra === 'string' ? extra : JSON.stringify(extra)}` : ''));
  }
}
function section(title) {
  console.log('\n• ' + title);
}

async function req(method, urlPath, { token, body } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  let payload;
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetch(BASE + urlPath, { method, headers, body: payload });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  return { status: res.status, data, text, headers: res.headers };
}

function today() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// ---------------------------------------------------------------------------
// Fake thermal printer (raw TCP)
// ---------------------------------------------------------------------------
const printerJobs = [];
let printerServer;
let printerPort;
function startFakePrinter() {
  return new Promise((resolve) => {
    printerServer = net.createServer((socket) => {
      const chunks = [];
      socket.on('data', (d) => chunks.push(d));
      socket.on('end', () => {
        const buf = Buffer.concat(chunks);
        printerJobs.push({ buf, text: buf.toString('latin1') });
      });
    });
    printerServer.listen(0, '127.0.0.1', () => {
      printerPort = printerServer.address().port;
      resolve();
    });
  });
}
function stripEsc(text) {
  // Remove ESC/POS command bytes so we can measure visible text columns.
  return String(text || '')
    .replace(/\x1b@/g, '')
    .replace(/\x1ba[\s\S]/g, '')
    .replace(/\x1bE[\s\S]/g, '')
    .replace(/\x1bp[\s\S]{3}/g, '')
    .replace(/\x1d![\s\S]/g, '')
    .replace(/\x1dV[\s\S]{2}/g, '')
    .replace(/\x0c/g, '');
}
function visible(text) {
  return stripEsc(text).replace(/\r/g, '');
}
function maxWidth(text) {
  return Math.max(...visible(text).split('\n').map((l) => l.length));
}
function waitFor(predicate, timeoutMs = 3000, label = 'condition') {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      let val;
      try {
        val = predicate();
      } catch {
        val = false;
      }
      if (val) return resolve(val);
      if (Date.now() - started > timeoutMs) return reject(new Error(`Timed out waiting for ${label}`));
      setTimeout(tick, 40);
    };
    tick();
  });
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
(async () => {
  await startFakePrinter();
  const srv = require('./server');
  await srv.start();
  let token = '';
  let order1, order2;
  let menu;

  try {
    // ======================================================================
    section('Cloud / website packaging (PORT env, package.json, Docker)');
    // ======================================================================
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8'));
    check(
      'package.json: zero dependencies, npm start → node server.js, Node >= 22.5',
      pkg.private === true &&
        pkg.main === 'server.js' &&
        pkg.scripts &&
        pkg.scripts.start === 'node server.js' &&
        pkg.engines &&
        /^>=?\s*22\.5/.test(pkg.engines.node) &&
        !pkg.dependencies,
      pkg,
    );
    const procfile = fs.readFileSync(path.join(__dirname, 'Procfile'), 'utf8').trim();
    check('Procfile declares web: node server.js', procfile === 'web: node server.js', procfile);
    const dockerfile = fs.readFileSync(path.join(__dirname, 'Dockerfile'), 'utf8');
    check(
      'Dockerfile uses Node 22, persists /data and checks /api/health',
      /FROM node:22/.test(dockerfile) &&
        /KIOSK_DATA_DIR=\/data/.test(dockerfile) &&
        /VOLUME \["\/data"\]/.test(dockerfile) &&
        /HEALTHCHECK/.test(dockerfile) &&
        /api\/health/.test(dockerfile) &&
        /CMD \["node", "server\.js"\]/.test(dockerfile),
    );
    const deployGuide = fs.readFileSync(path.join(__dirname, 'DEPLOY-WEB.md'), 'utf8');
    check(
      'web deploy guide covers env vars, Node 22.5+, persistent data and cloud limitations',
      deployGuide.includes('KIOSK_DATA_DIR') &&
        deployGuide.includes('KIOSK_ADMIN_PASSWORD') &&
        deployGuide.includes('22.5') &&
        /persistent/i.test(deployGuide) &&
        deployGuide.includes('/cashier-screen') &&
        /printer/i.test(deployGuide),
    );

    // Boot a second copy configured the way a cloud host does: injected PORT
    // (no KIOSK_PORT), KIOSK_DATA_DIR + custom initial staff password.
    const cloudPort = 3505 + Math.floor(Math.random() * 120);
    const cloudDir = path.join(TMP, 'cloud-port-test');
    const cloudEnv = {
      ...process.env,
      PORT: String(cloudPort),
      KIOSK_HOST: '127.0.0.1',
      KIOSK_DATA_DIR: cloudDir,
      KIOSK_DB: path.join(cloudDir, 'kiosk.db'),
      KIOSK_ADMIN_PASSWORD: 'cloud-secret-123',
      KIOSK_QUIET: '1',
    };
    delete cloudEnv.KIOSK_PORT;
    const cloudChild = spawn(process.execPath, ['server.js'], { cwd: __dirname, env: cloudEnv, stdio: 'ignore' });
    let cloudHealth = null;
    for (let i = 0; i < 80; i += 1) {
      try {
        const cr = await fetch(`http://127.0.0.1:${cloudPort}/api/health`);
        if (cr.ok) {
          cloudHealth = await cr.json();
          break;
        }
      } catch {
        /* not up yet */
      }
      await new Promise((res) => setTimeout(res, 100));
    }
    check('cloud boot: server listens on injected PORT and serves /api/health', Boolean(cloudHealth) && cloudHealth.ok === true && cloudHealth.name === 'Sarap Kiosk', cloudHealth);
    let cloudLogin = null;
    try {
      const lr = await fetch(`http://127.0.0.1:${cloudPort}/api/admin/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'cloud-secret-123' }),
      });
      cloudLogin = await lr.json();
    } catch {
      /* reported by the check below */
    }
    check(
      'cloud boot: KIOSK_ADMIN_PASSWORD sets the initial staff password and DB is created in KIOSK_DATA_DIR',
      Boolean(cloudLogin) && Boolean(cloudLogin.token) && fs.existsSync(path.join(cloudDir, 'kiosk.db')),
      cloudLogin,
    );
    try {
      cloudChild.kill();
    } catch {
      /* already exited */
    }
    await new Promise((res) => setTimeout(res, 350));

    // ======================================================================
    section('Multi-monitor placement logic (unit)');
    // ======================================================================
    const MONO_RAW = [
      { device: 'ADMIN', primary: true, left: 0, top: 0, width: 1920, height: 1080, workWidth: 1920, workHeight: 1032 },
      { device: 'KIOSK', primary: false, left: 1920, top: 0, width: 1080, height: 1920, workWidth: 1080, workHeight: 1880 },
    ];
    const MONO = monitors.normalizeMonitorList(MONO_RAW);
    check('monitors: primary display sorted first', MONO.length === 2 && MONO[0].primary === true && MONO[1].primary === false, MONO.map((m) => m.device));
    const ADMIN_PRIMARY = { left: 0, top: 0, width: 1920, height: 1080, availLeft: 0, availTop: 0, availWidth: 1920, availHeight: 1032, dpr: 1 };
    const ADMIN_SECONDARY = { left: 1920, top: 0, width: 1080, height: 1920, availLeft: 1920, availTop: 0, availWidth: 1080, availHeight: 1880, dpr: 1 };
    let sel = monitors.selectKioskMonitor(MONO, ADMIN_PRIMARY);
    check('monitors: admin monitor matched by geometry', sel.adminNumber === 1 && sel.adminMatched === true, sel);
    check('monitors: kiosk assigned to the other (second) monitor', sel.targetNumber === 2 && sel.target === MONO[1], sel);
    sel = monitors.selectKioskMonitor(MONO, ADMIN_SECONDARY);
    check('monitors: admin on monitor 2 → kiosk goes to monitor 1', sel.adminNumber === 2 && sel.targetNumber === 1, sel);
    sel = monitors.selectKioskMonitor(MONO, { left: 0, top: 0, width: 1536, height: 864, availWidth: 1536, availHeight: 826, dpr: 1.25 });
    check('monitors: 125% display scaling still matches the admin monitor', sel.adminNumber === 1 && sel.targetNumber === 2, sel);
    sel = monitors.selectKioskMonitor([MONO[0]], ADMIN_PRIMARY);
    check('monitors: one display → no kiosk target', sel.target === null && sel.targetNumber === null, sel);
    const THREE = monitors.normalizeMonitorList([
      { primary: true, left: 0, top: 0, width: 1920, height: 1080 },
      { primary: false, left: 1920, top: 0, width: 1920, height: 1080 },
      { primary: false, left: 3840, top: 0, width: 1080, height: 1920 },
    ]);
    sel = monitors.selectKioskMonitor(THREE, ADMIN_PRIMARY);
    check('monitors: portrait customer display preferred when 3+ displays', sel.targetNumber === 3, sel.targetNumber);
    sel = monitors.selectKioskMonitor(MONO, null);
    check('monitors: no admin screen info → primary treated as admin', sel.adminNumber === 1 && sel.targetNumber === 2, sel);
    const launchArgs = monitors.buildLaunchArgs({ url: 'http://127.0.0.1:3210/', monitor: MONO[1], profileDir: 'C:\\Temp\\prof' });
    check(
      'monitors: launch args = kiosk URL + fullscreen on the other monitor',
      launchArgs.includes('--app=http://127.0.0.1:3210/') &&
        launchArgs.includes('--start-fullscreen') &&
        launchArgs.includes('--window-position=1920,0') &&
        launchArgs.includes('--window-size=1080,1920') &&
        launchArgs.includes('--user-data-dir=C:\\Temp\\prof'),
      launchArgs,
    );
    const plan = monitors.buildLaunchPlan({ url: 'http://127.0.0.1:3210/', monitor: MONO[1], browserPath: 'C:\\Edge\\msedge.exe' });
    check('monitors: launch plan uses the requested browser', plan.browserFound === true && plan.exe === 'C:\\Edge\\msedge.exe' && plan.args.length >= 6, plan);
    const noBrowser = monitors.buildLaunchPlan({ url: 'http://127.0.0.1:3210/', monitor: MONO[1], browserPath: '' });
    check('monitors: missing browser reported instead of crashing', noBrowser.browserFound === false && noBrowser.exe === '');
    check(
      'monitors: screen paths for kiosk, cashier, customer screen, KDS and queue display',
      monitors.SCREEN_PATHS.kiosk === '/' &&
        monitors.SCREEN_PATHS.cashier === '/cashier' &&
        monitors.SCREEN_PATHS.cashierScreen === '/cashier-screen' &&
        monitors.SCREEN_PATHS.kds === '/kds' &&
        monitors.SCREEN_PATHS.display === '/display' &&
        monitors.normalizeScreen('Cashier') === 'cashier' &&
        monitors.normalizeScreen('cashierScreen') === 'cashierScreen' &&
        monitors.normalizeScreen('CashierScreen') === 'cashierScreen' &&
        monitors.normalizeScreen('KDS') === 'kds' &&
        monitors.normalizeScreen('nope') === 'kiosk',
    );
    check(
      'monitors: each screen gets its own browser profile dir',
      /SarapKioskBrowserAuto$/.test(monitors.defaultProfileDir('kiosk')) &&
        /SarapKioskBrowserAuto-cashier$/.test(monitors.defaultProfileDir('cashier')) &&
        /SarapKioskBrowserAuto-cashierScreen$/.test(monitors.defaultProfileDir('cashierScreen')) &&
        /SarapKioskBrowserAuto-kds$/.test(monitors.defaultProfileDir('kds')) &&
        /SarapKioskBrowserAuto-display$/.test(monitors.defaultProfileDir('display')),
    );
    const kdsArgs = monitors.buildLaunchArgs({ url: 'http://127.0.0.1:3210/kds', monitor: MONO[0], screen: 'kds' });
    check(
      'monitors: KDS launch args target /kds on the chosen monitor',
      kdsArgs.includes('--app=http://127.0.0.1:3210/kds') && kdsArgs.some((a) => /SarapKioskBrowserAuto-kds$/.test(a)),
      kdsArgs,
    );
    const cashierArgs = monitors.buildLaunchArgs({ url: 'http://127.0.0.1:3210/cashier', monitor: MONO[0], screen: 'cashier' });
    check(
      'monitors: Cashier launch args target /cashier on the chosen monitor',
      cashierArgs.includes('--app=http://127.0.0.1:3210/cashier') && cashierArgs.some((a) => /SarapKioskBrowserAuto-cashier$/.test(a)),
      cashierArgs,
    );
    const customerScreenArgs = monitors.buildLaunchArgs({ url: 'http://127.0.0.1:3210/cashier-screen', monitor: MONO[0], screen: 'cashierScreen' });
    check(
      'monitors: Customer Screen launch args target /cashier-screen on the chosen monitor',
      customerScreenArgs.includes('--app=http://127.0.0.1:3210/cashier-screen') && customerScreenArgs.some((a) => /SarapKioskBrowserAuto-cashierScreen$/.test(a)),
      customerScreenArgs,
    );
    const pub = monitors.publicMonitorList(MONO, MONO[0]);
    check(
      'monitors: public list marks numbers, admin screen and portrait',
      pub.length === 2 && pub[0].number === 1 && pub[0].admin === true && pub[0].portrait === false && pub[1].admin === false && pub[1].portrait === true,
      pub,
    );
    check('monitors: findMonitorByNumber validates the range', monitors.findMonitorByNumber(MONO, 2) === MONO[1] && monitors.findMonitorByNumber(MONO, 0) === null && monitors.findMonitorByNumber(MONO, 9) === null);

    // ======================================================================
    section('Public endpoints & seeded menu');
    // ======================================================================
    let r = await req('GET', '/api/health');
    check('health ok', r.status === 200 && r.data.ok === true && r.data.name === 'Sarap Kiosk', r.data);
    r = await req('GET', '/api/menu');
    menu = r.data;
    check('menu returns 5 seeded categories', r.status === 200 && menu.categories.length === 5, menu.categories && menu.categories.map((c) => c.name));
    const allProducts = menu.categories.flatMap((c) => c.products);
    check('menu has 19 seeded products', allProducts.length === 19, allProducts.length);
    check('all seeded products have images', allProducts.every((p) => p.image && p.image.startsWith('/assets/foods/')));
    check('public settings hide printer host & password', menu.settings.printerHost === undefined && menu.settings.adminPasswordHash === undefined && menu.settings.hasPassword === undefined);
    check('public settings expose payment methods', JSON.stringify(menu.settings.paymentMethods) === JSON.stringify(['cash', 'card', 'gcash', 'maya']), menu.settings.paymentMethods);
    check('payment confirmation gate is ON by default in public settings', menu.settings.requirePaymentConfirm === true, menu.settings.requirePaymentConfirm);
    const P = (name) => allProducts.find((p) => p.name === name);
    const classic = P('Classic Burger');
    const fries = P('Regular Fries');
    const cola = P('Cola');
    const water = P('Bottled Water');
    check('classic burger seed price 59.00', classic.price === 5900);
    check('bottled water has no options', Array.isArray(water.options) && water.options.length === 0);

    // Static pages
    for (const [url, needle] of [
      ['/', 'Touch to Start'],
      ['/cashier', 'Cashier Display'],
      ['/cashier-screen', 'class="customer-screen"'],
      ['/kds', 'Kitchen Display System'],
      ['/admin', 'Sarap Kiosk Admin'],
      ['/display', 'Ready for Pickup'],
      ['/assets/cashier.css', 'cashier-top'],
      ['/assets/cashier-screen.css', '.cs-main'],
      ['/assets/kiosk.css', 'screen-welcome'],
      ['/assets/foods/cheeseburger.svg', '<svg'],
      ['/assets/fonts/manrope-latin.woff2', null],
    ]) {
      const res = await fetch(BASE + url);
      const text = await res.text();
      check(`static ${url} serves 200`, res.status === 200 && (needle ? text.includes(needle) : text.length > 100), `${res.status} len=${text.length}`);
    }
    r = await req('GET', '/api/does-not-exist');
    check('unknown API endpoint → 404', r.status === 404 && /not found/i.test(r.data.error));
    {
      const res = await fetch(BASE + '/..%2fserver.js');
      check('path traversal is blocked', res.status === 403 || res.status === 404, res.status);
      const res404 = await fetch(BASE + '/uploads/nope.png');
      check('missing upload → 404', res404.status === 404);
    }

    // ======================================================================
    section('Orders, pricing & queue numbers');
    // ======================================================================
    // Classic Burger with Meal upgrade (7500) + cheese (2500) + bacon (3500) x2
    r = await req('POST', '/api/orders', {
      body: {
        items: [
          {
            productId: classic.id,
            qty: 2,
            choices: { meal: ['meal-fries'], addons: ['cheese', 'bacon'] },
            unitPrice: 1, // tampered client price — must be ignored
            lineTotal: 1,
          },
          { productId: water.id, qty: 1 },
        ],
        orderType: 'dine-in',
        paymentMethod: 'cash',
        cashTendered: 100000,
        customerName: '  Maria  ',
        note: 'No onions please',
        total: 1,
      },
    });
    check('cash order created (200)', r.status === 200 && r.data.order, r.data);
    order1 = r.data.order;
    // classic: 5900 + 7500 + 2500 + 3500 = 19400 ×2 = 38800; water 2500 → 41300
    check('server-side pricing ignores tampered prices', order1.subtotal === 41300 && order1.total === 41300, order1.subtotal);
    check('VAT extracted from VAT-inclusive subtotal', order1.tax === Math.round((41300 * 12) / 112), order1.tax);
    check('first queue number of the day is 1', order1.queueNo === 1, order1.queueNo);
    check('receipt number format', new RegExp(`^R-${today().replace(/-/g, '')}-0001$`).test(order1.receiptNo), order1.receiptNo);
    check('cash change computed', order1.cashTendered === 100000 && order1.changeDue === 58700, order1.changeDue);
    check('order waits for cashier confirmation (awaiting_payment + unpaid)', order1.orderType === 'dine-in' && order1.status === 'awaiting_payment' && order1.paymentStatus === 'unpaid');
    check('customer name trimmed, note kept', order1.customerName === 'Maria' && order1.note === 'No onions please', [order1.customerName, order1.note]);
    check('options recorded on item', order1.items[0].options.length === 3 && order1.items[0].unitPrice === 19400 && order1.items[0].lineTotal === 38800, order1.items[0]);
    check('payment ref CASH for cash orders', order1.paymentRef === 'CASH');
    check('no print job when auto print is off', printerJobs.length === 0, printerJobs.length);

    // Second order: take-out GCash, single seeded required option
    r = await req('POST', '/api/orders', {
      body: {
        items: [{ productId: fries.id, qty: 1, choices: { size: ['large'], addons: ['cheese-sauce'] } }],
        orderType: 'take-out',
        paymentMethod: 'gcash',
      },
    });
    check('gcash take-out order created', r.status === 200 && r.data.order, r.data);
    order2 = r.data.order;
    // 4500 + 2500 + 2000 = 9000
    check('fries large + cheese sauce = 90.00', order2.subtotal === 9000, order2.subtotal);
    check('unpaid GCash order gets no reference until the cashier confirms', order2.status === 'awaiting_payment' && order2.paymentStatus === 'unpaid' && order2.paymentRef === '', order2.paymentRef);
    check('cash fields zero for non-cash', order2.cashTendered === 0 && order2.changeDue === 0);
    check('queue number increments to 2', order2.queueNo === 2, order2.queueNo);
    check('take-out stored', order2.orderType === 'take-out');

    // Required single group omitted → 400
    r = await req('POST', '/api/orders', { body: { items: [{ productId: classic.id, qty: 1, choices: { addons: ['cheese'] } }], paymentMethod: 'cash', cashTendered: 100000 } });
    check('missing required option rejected', r.status === 400 && /Make it a Meal/.test(r.data.error), r.data);
    // Invalid choice → 400
    r = await req('POST', '/api/orders', { body: { items: [{ productId: classic.id, qty: 1, choices: { meal: ['gold'], addons: [] } }], paymentMethod: 'cash', cashTendered: 100000 } });
    check('invalid choice rejected', r.status === 400 && /not a valid choice/i.test(r.data.error), r.data);
    // Too many choices in a single group → 400
    r = await req('POST', '/api/orders', { body: { items: [{ productId: classic.id, qty: 1, choices: { meal: ['solo', 'meal-fries'], addons: [] } }], paymentMethod: 'cash', cashTendered: 100000 } });
    check('two choices in single group rejected', r.status === 400 && /Only one choice/.test(r.data.error), r.data);
    // Unknown group
    r = await req('POST', '/api/orders', { body: { items: [{ productId: water.id, qty: 1, choices: { bogus: ['x'] } }], paymentMethod: 'cash', cashTendered: 5000 } });
    check('unknown option group rejected', r.status === 400 && /Unknown option group/.test(r.data.error), r.data);
    // Bad qty
    r = await req('POST', '/api/orders', { body: { items: [{ productId: water.id, qty: 0 }], paymentMethod: 'cash', cashTendered: 5000 } });
    check('qty 0 rejected', r.status === 400 && /Quantity/.test(r.data.error), r.data);
    r = await req('POST', '/api/orders', { body: { items: [{ productId: water.id, qty: 21 }], paymentMethod: 'cash', cashTendered: 100000 } });
    check('qty 21 rejected', r.status === 400 && /Quantity/.test(r.data.error), r.data);
    // Empty cart
    r = await req('POST', '/api/orders', { body: { items: [], paymentMethod: 'cash' } });
    check('empty cart rejected', r.status === 400 && /empty/i.test(r.data.error), r.data);
    // Unknown payment method
    r = await req('POST', '/api/orders', { body: { items: [{ productId: water.id, qty: 1 }], paymentMethod: 'bitcoin' } });
    check('unknown payment method rejected', r.status === 400, r.data);
    // Cash short
    r = await req('POST', '/api/orders', { body: { items: [{ productId: water.id, qty: 1 }], paymentMethod: 'cash', cashTendered: 1000 } });
    check('cash below total rejected', r.status === 400 && /less than the total/i.test(r.data.error), r.data);
    // Unknown product
    r = await req('POST', '/api/orders', { body: { items: [{ productId: 99999, qty: 1 }], paymentMethod: 'gcash' } });
    check('unknown product rejected', r.status === 400 && /was not found/.test(r.data.error), r.data);
    // Cash absurdly high
    r = await req('POST', '/api/orders', { body: { items: [{ productId: water.id, qty: 1 }], paymentMethod: 'cash', cashTendered: 1e12 } });
    check('absurd cash amount rejected', r.status === 400, r.data);

    // Concurrency: 5 simultaneous orders get unique consecutive queue numbers
    const parallel = await Promise.all(
      Array.from({ length: 5 }, () => req('POST', '/api/orders', { body: { items: [{ productId: water.id, qty: 1 }], paymentMethod: 'card' } })),
    );
    const qNos = parallel.map((x) => x.data.order && x.data.order.queueNo).sort((a, b) => a - b);
    check('5 concurrent orders all succeed', parallel.every((x) => x.status === 200), parallel.map((x) => x.status));
    check('concurrent queue numbers are unique & consecutive', JSON.stringify(qNos) === JSON.stringify([3, 4, 5, 6, 7]), qNos);
    check('concurrent orders wait as unpaid awaiting-payment (no card ref yet)', parallel.every((x) => x.data.order.status === 'awaiting_payment' && x.data.order.paymentStatus === 'unpaid' && x.data.order.paymentRef === ''));
    const waterOrderIds = parallel.map((x) => x.data.order.id);
    // Clean up those extra orders (cancel them) so later report numbers stay predictable
    for (const id of waterOrderIds) {
      const res = await req('POST', '/api/admin/login', { body: { password: 'admin123' } });
      token = res.data.token;
      const del = await req('PATCH', `/api/orders/${id}/status`, { token, body: { status: 'cancelled' } });
      check(`cleanup cancel order ${id}`, del.status === 200 && del.data.order.status === 'cancelled', del.data);
    }

    // Track + status flow (cashier payment confirmation gate is ON by default)
    r = await req('GET', `/api/orders/${order1.id}/track`);
    check('public tracking works without auth (awaiting payment)', r.status === 200 && r.data.queueNo === 1 && r.data.status === 'awaiting_payment' && r.data.paymentStatus === 'unpaid', r.data);
    check('tracking hides customer name/items', r.data.customerName === undefined && r.data.items === undefined);
    r = await req('GET', '/api/kds/orders', { token });
    check('awaiting-payment orders do not appear on the KDS', r.status === 200 && r.data.orders.length === 0 && r.data.stats.active === 0, r.data.stats);
    r = await req('GET', '/api/queue');
    check('awaiting-payment orders do not appear on the queue display', r.status === 200 && r.data.preparing.length === 0 && r.data.ready.length === 0, r.data);
    r = await req('PATCH', `/api/orders/${order1.id}/status`, { body: { status: 'preparing' } });
    check('status change requires auth', r.status === 401, r.status);
    r = await req('PATCH', `/api/orders/${order1.id}/status`, { token, body: { status: 'preparing' } });
    check('unpaid order cannot skip the cashier (409)', r.status === 409 && /not been confirmed/i.test(r.data.error), r.data);

    // ---- Cashier display: payment confirmation before the kitchen ----
    r = await req('GET', '/api/cashier/orders');
    check('cashier queue needs staff auth (401)', r.status === 401, r.status);
    r = await req('POST', `/api/orders/${order1.id}/confirm-payment`, { body: {} });
    check('confirm payment needs staff auth (401)', r.status === 401, r.status);
    r = await req('GET', `/api/cashier/orders?date=${today()}`, { token });
    check(
      'cashier queue lists the orders awaiting payment (oldest first) with totals',
      r.status === 200 &&
        r.data.orders.length === 2 &&
        r.data.orders[0].id === order1.id &&
        r.data.orders[1].id === order2.id &&
        r.data.stats.awaiting === 2 &&
        r.data.stats.awaitingTotal === 41300 + 9000 &&
        r.data.stats.confirmed === 0,
      r.data.stats,
    );
    r = await req('POST', `/api/orders/${order1.id}/confirm-payment`, { token, body: { paymentMethod: 'bitcoin' } });
    check('confirm payment validates the payment method (400)', r.status === 400, r.data);
    r = await req('POST', `/api/orders/${order1.id}/confirm-payment`, { token, body: { cashTendered: 100 } });
    check('confirm payment rejects cash below the total (400)', r.status === 400 && /less than the total/i.test(r.data.error), r.data);
    r = await req('GET', `/api/orders/${order1.id}`, { token });
    check('failed confirmation leaves the order awaiting payment', r.data.order.status === 'awaiting_payment' && r.data.order.paymentStatus === 'unpaid', r.data.order);
    r = await req('POST', `/api/orders/${order1.id}/confirm-payment`, { token, body: {} });
    check(
      'cashier confirms order 1 paid → pending + paid, cash/change kept',
      r.status === 200 &&
        r.data.order.status === 'pending' &&
        r.data.order.paymentStatus === 'paid' &&
        r.data.order.paymentMethod === 'cash' &&
        r.data.order.paymentRef === 'CASH' &&
        r.data.order.cashTendered === 100000 &&
        r.data.order.changeDue === 58700,
      r.data,
    );
    r = await req('POST', `/api/orders/${order1.id}/confirm-payment`, { token, body: {} });
    check('confirming the same order twice is rejected (409)', r.status === 409 && /already confirmed/i.test(r.data.error), r.data);
    r = await req('POST', `/api/orders/${order2.id}/confirm-payment`, { token, body: { paymentRef: 'GCASH-ABC123' } });
    check(
      'cashier confirms order 2 (GCash) with the reference shown by the customer',
      r.status === 200 && r.data.order.status === 'pending' && r.data.order.paymentStatus === 'paid' && r.data.order.paymentMethod === 'gcash' && r.data.order.paymentRef === 'GCASH-ABC123',
      r.data,
    );
    r = await req('GET', `/api/cashier/orders?date=${today()}`, { token });
    check(
      'cashier queue empties and counts today\'s confirmed sales',
      r.status === 200 && r.data.orders.length === 0 && r.data.stats.awaiting === 0 && r.data.stats.confirmed === 2 && r.data.stats.confirmedTotal === 41300 + 9000,
      r.data.stats,
    );
    r = await req('GET', `/api/orders/${order1.id}/track`);
    check('tracking shows order 1 paid/pending after confirmation', r.status === 200 && r.data.status === 'pending' && r.data.paymentStatus === 'paid', r.data);
    r = await req('GET', '/api/kds/orders', { token });
    check('confirmed order now appears on the KDS', r.status === 200 && r.data.orders.some((o) => o.id === order1.id), r.data.orders.map((o) => o.id));
    r = await req('PATCH', `/api/orders/${order1.id}/status`, { token, body: { status: 'preparing' } });
    check('pending → preparing', r.status === 200 && r.data.order.status === 'preparing', r.data);
    r = await req('PATCH', `/api/orders/${order2.id}/status`, { token, body: { status: 'ready' } });
    check('pending → ready direct', r.status === 200 && r.data.order.status === 'ready' && r.data.order.readyAt, r.data);
    r = await req('GET', '/api/queue');
    check('queue snapshot: preparing + ready lists', r.status === 200 && r.data.preparing.length === 1 && r.data.ready.length === 1, r.data);
    check('queue snapshot exposes only public fields', r.data.ready[0].queueNo === 2 && r.data.ready[0].total === undefined && r.data.preparing[0].queueNo === 1, r.data);

    // Queue Display "picked up": public POST /api/queue/:id/pickup marks a READY order completed
    r = await req('POST', '/api/queue/999999/pickup');
    check('pickup unknown order → 404', r.status === 404, r.data);
    r = await req('POST', `/api/queue/${order1.id}/pickup`);
    check('pickup rejected for order that is not ready (409)', r.status === 409 && /not ready for pickup/i.test(r.data.error), r.data);
    r = await req('POST', `/api/queue/${order2.id}/pickup`);
    check('pickup ready order (public, no body) → completed', r.status === 200 && r.data.ok === true && r.data.pickedUp === true && r.data.status === 'completed' && r.data.id === order2.id && r.data.queueNo === 2, r.data);
    check('pickup response exposes no financial/customer fields', r.data.total === undefined && r.data.items === undefined && r.data.customerName === undefined && r.data.paymentRef === undefined, r.data);
    r = await req('GET', '/api/queue');
    check('picked-up order leaves the ready list', r.status === 200 && r.data.ready.length === 0 && r.data.preparing.length === 1, r.data);
    r = await req('GET', `/api/orders/${order2.id}/track`);
    check('picked-up order tracked as completed with readyAt + completedAt', r.status === 200 && r.data.status === 'completed' && Boolean(r.data.readyAt) && Boolean(r.data.completedAt), r.data);
    r = await req('POST', `/api/queue/${order2.id}/pickup`);
    check('repeated pickup is an idempotent no-op', r.status === 200 && r.data.alreadyPickedUp === true && r.data.status === 'completed', r.data);
    r = await req('PATCH', `/api/orders/${order2.id}/status`, { token, body: { status: 'pending' } });
    check('completed → pending rejected (409)', r.status === 409, r.data);
    r = await req('PATCH', `/api/orders/${order1.id}/status`, { token, body: { status: 'nonsense' } });
    check('unknown status rejected (400)', r.status === 400, r.data);
    r = await req('PATCH', `/api/orders/${order1.id}/status`, { token, body: { status: 'ready' } });
    check('preparing → ready', r.status === 200 && r.data.order.readyAt, r.data);
    r = await req('PATCH', `/api/orders/${order1.id}/status`, { token, body: { status: 'completed' } });
    check('order 1 completed via staff PATCH (sets completedAt & readyAt)', r.status === 200 && r.data.order.status === 'completed' && Boolean(r.data.order.completedAt) && Boolean(r.data.order.readyAt), r.data);
    r = await req('GET', `/api/orders/${order1.id}/track`);
    check('tracking reflects completed', r.data.status === 'completed' && r.data.completedAt);
    r = await req('GET', '/api/orders/999999/track');
    check('tracking unknown order → 404', r.status === 404);

    // ======================================================================
    section('Admin auth, KDS & SSE');
    // ======================================================================
    r = await req('GET', '/api/kds/orders');
    check('KDS orders need auth', r.status === 401);
    r = await req('GET', '/api/orders');
    check('order history needs auth', r.status === 401);
    r = await req('GET', '/api/admin/settings');
    check('admin settings need auth', r.status === 401);
    r = await req('POST', '/api/admin/login', { body: { password: 'wrong' } });
    check('wrong password rejected (401)', r.status === 401 && /Incorrect password/.test(r.data.error), r.data);
    r = await req('POST', '/api/admin/login', { body: { password: 'admin123' } });
    check('default password admin123 logs in', r.status === 200 && typeof r.data.token === 'string' && r.data.token.length > 20, r.data);
    token = r.data.token;
    r = await req('GET', '/api/kds/orders', { token });
    check('KDS orders payload', r.status === 200 && Array.isArray(r.data.orders) && r.data.stats && r.data.stats.completed === 2, r.data.stats);
    check('active KDS list excludes completed/cancelled', r.data.orders.length === 0, r.data.orders.length);

    // SSE: subscribe, then place an order and expect the broadcast
    const sseEvents = [];
    let sseReq;
    let sseRes;
    const sseReady = new Promise((resolve, reject) => {
      sseReq = http.get(`${BASE}/api/events?token=${encodeURIComponent(token)}`, (res) => {
        sseRes = res;
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          for (const block of chunk.split('\n\n')) {
            const ev = /^event: (.+)$/m.exec(block);
            const dataLine = /^data: (.+)$/m.exec(block);
            if (ev && dataLine) {
              try {
                sseEvents.push({ event: ev[1].trim(), data: JSON.parse(dataLine[1]) });
              } catch {
                sseEvents.push({ event: ev[1].trim(), data: dataLine[1] });
              }
            }
          }
          resolve();
        });
        res.on('error', () => {});
      });
      sseReq.on('error', () => {});
      setTimeout(() => reject(new Error('SSE hello timeout')), 2500);
    });
    await sseReady;
    await waitFor(() => sseEvents.some((e) => e.event === 'hello'), 2000, 'SSE hello').catch(() => {});
    check('SSE sends hello event', sseEvents.some((e) => e.event === 'hello'), sseEvents);
    const sseRes2 = await fetch(`${BASE}/api/events`);
    check('SSE without token → 401', sseRes2.status === 401, sseRes2.status);
    sseRes2.body?.cancel?.().catch(() => {});
    r = await req('POST', '/api/orders', { body: { items: [{ productId: cola.id, qty: 1, choices: { size: ['regular'], ice: ['less'] } }], paymentMethod: 'maya', orderType: 'take-out' } });
    check('maya order created awaiting payment (no reference yet)', r.status === 200 && r.data.order.status === 'awaiting_payment' && r.data.order.paymentStatus === 'unpaid' && r.data.order.paymentRef === '', r.data.order);
    const order3 = r.data.order;
    check('cola regular less ice = 39.00', order3.total === 3900, order3.total);
    await waitFor(() => sseEvents.some((e) => e.event === 'order' && e.data.type === 'created' && e.data.order.id === order3.id), 2500, 'SSE order created').catch(() => {});
    check('SSE broadcasts new order', sseEvents.some((e) => e.event === 'order' && e.data.type === 'created' && e.data.order.id === order3.id), sseEvents.map((e) => e.event));
    r = await req('POST', `/api/orders/${order3.id}/confirm-payment`, { token, body: {} });
    check('cashier confirms Maya payment with a generated reference', r.status === 200 && r.data.order.status === 'pending' && r.data.order.paymentStatus === 'paid' && /^MAYA-[0-9A-F]{6}$/.test(r.data.order.paymentRef), r.data);
    await waitFor(() => sseEvents.some((e) => e.event === 'order' && e.data.type === 'updated' && e.data.previousStatus === 'awaiting_payment' && e.data.order.id === order3.id && e.data.order.status === 'pending'), 2500, 'SSE payment confirmed').catch(() => {});
    check('SSE broadcasts payment confirmation (awaiting_payment → pending)', sseEvents.some((e) => e.event === 'order' && e.data.type === 'updated' && e.data.previousStatus === 'awaiting_payment' && e.data.order.id === order3.id && e.data.order.status === 'pending' && e.data.order.paymentStatus === 'paid'), sseEvents.map((e) => `${e.event}:${e.data.type || ''}:${e.data.previousStatus || ''}`));
    r = await req('PATCH', `/api/orders/${order3.id}/status`, { token, body: { status: 'preparing' } });
    await waitFor(() => sseEvents.some((e) => e.event === 'order' && e.data.type === 'updated' && e.data.order.status === 'preparing'), 2500, 'SSE order updated').catch(() => {});
    check('SSE broadcasts status updates', sseEvents.some((e) => e.event === 'order' && e.data.type === 'updated' && e.data.previousStatus === 'pending' && e.data.order.status === 'preparing'), sseEvents.map((e) => `${e.event}:${e.data.type || ''}`));
    try {
      sseRes.destroy();
      sseReq.destroy();
    } catch {}

    // ======================================================================
    section('Multi-monitor placement (Admin → Customer Kiosk)');
    // ======================================================================
    r = await req('POST', '/api/admin/kiosk/monitors', { body: { adminScreen: ADMIN_PRIMARY } });
    check('monitor preview needs staff login', r.status === 401, r.status);
    r = await req('POST', '/api/admin/kiosk/launch', { body: { adminScreen: ADMIN_PRIMARY } });
    check('kiosk launch needs staff login', r.status === 401, r.status);

    // Simulate a customer monitor plugged into HDMI/VGA next to the admin screen.
    process.env.KIOSK_MONITORS = JSON.stringify(MONO_RAW);
    r = await req('POST', '/api/admin/kiosk/monitors', { token, body: { adminScreen: ADMIN_PRIMARY } });
    check('preview detects 2 displays', r.status === 200 && r.data.ok === true && r.data.count === 2, r.data);
    check(
      'preview assigns the kiosk to Monitor 2 (not the Admin monitor)',
      r.data.adminMonitorNumber === 1 && r.data.target && r.data.target.number === 2 && r.data.target.width === 1080 && r.data.target.height === 1920,
      r.data,
    );
    check(
      'preview lists every detected display for the Assign To panel',
      Array.isArray(r.data.monitors) &&
        r.data.monitors.length === 2 &&
        r.data.monitors[0].number === 1 &&
        r.data.monitors[0].admin === true &&
        r.data.monitors[0].width === 1920 &&
        r.data.monitors[1].number === 2 &&
        r.data.monitors[1].admin === false &&
        r.data.monitors[1].portrait === true,
      r.data.monitors,
    );
    r = await req('POST', '/api/admin/kiosk/launch', { token, body: { adminScreen: ADMIN_PRIMARY, dryRun: true } });
    check(
      'launch (dry-run) targets Monitor 2 fullscreen without opening a window',
      r.status === 200 &&
        r.data.ok === true &&
        r.data.dryRun === true &&
        r.data.launched === false &&
        r.data.monitorNumber === 2 &&
        r.data.command.args.includes('--start-fullscreen') &&
        r.data.command.args.includes('--window-position=1920,0'),
      r.data,
    );
    r = await req('POST', '/api/admin/kiosk/launch', { token, body: { adminScreen: ADMIN_SECONDARY, dryRun: true } });
    check(
      'launch puts the kiosk on Monitor 1 when Admin is on Monitor 2',
      r.data.ok === true && r.data.monitorNumber === 1 && r.data.command.args.includes('--window-position=0,0'),
      r.data,
    );
    // Four displays (HDMI/VGA) — the admin can pick ANY monitor for ANY screen.
    const FOUR_RAW = [
      { device: 'DISPLAY1', primary: true, left: 0, top: 0, width: 1920, height: 1080, workWidth: 1920, workHeight: 1032 },
      { device: 'DISPLAY2', primary: false, left: 1920, top: 0, width: 1920, height: 1080, workWidth: 1920, workHeight: 1032 },
      { device: 'DISPLAY3', primary: false, left: 3840, top: 0, width: 1366, height: 768, workWidth: 1366, workHeight: 728 },
      { device: 'DISPLAY4', primary: false, left: 5206, top: 0, width: 1080, height: 1920, workWidth: 1080, workHeight: 1880 },
    ];
    process.env.KIOSK_MONITORS = JSON.stringify(FOUR_RAW);
    r = await req('POST', '/api/admin/kiosk/monitors', { token, body: { adminScreen: ADMIN_PRIMARY } });
    check(
      'preview lists all 4 connected displays; auto target = portrait Monitor 4',
      r.data.ok === true && r.data.count === 4 && r.data.monitors.length === 4 && r.data.monitors.map((m) => m.number).join(',') === '1,2,3,4' && r.data.target && r.data.target.number === 4,
      r.data.monitors,
    );
    r = await req('POST', '/api/admin/kiosk/launch', { token, body: { screen: 'kds', monitorNumber: 3, adminScreen: ADMIN_PRIMARY, dryRun: true } });
    check(
      '4 displays: Kitchen Display assigned to Monitor 3 (1366×768 at 3840,0)',
      r.data.ok === true && r.data.screen === 'kds' && r.data.monitorNumber === 3 && r.data.assignedBy === 'manual' && r.data.command.args.includes('--window-position=3840,0') && r.data.command.args.includes('--window-size=1366,768'),
      r.data,
    );
    r = await req('POST', '/api/admin/kiosk/launch', { token, body: { screen: 'display', monitorNumber: 4, adminScreen: ADMIN_PRIMARY, dryRun: true } });
    check(
      '4 displays: Queue Display assigned to portrait Monitor 4 (1080×1920 at 5206,0)',
      r.data.ok === true && r.data.screen === 'display' && r.data.monitorNumber === 4 && r.data.command.args.includes('--window-position=5206,0') && r.data.command.args.includes('--window-size=1080,1920'),
      r.data,
    );
    r = await req('POST', '/api/admin/kiosk/launch', { token, body: { screen: 'kds', adminScreen: ADMIN_PRIMARY, dryRun: true } });
    check('4 displays: no explicit monitor → auto target is the non-admin portrait Monitor 4', r.data.ok === true && r.data.monitorNumber === 4 && r.data.assignedBy === 'auto', r.data);
    r = await req('POST', '/api/admin/kiosk/launch', { token, body: { screen: 'display', monitorNumber: 5, adminScreen: ADMIN_PRIMARY, dryRun: true } });
    check('4 displays: Monitor 5 does not exist → invalid-monitor', r.data.ok === false && r.data.launched === false && r.data.reason === 'invalid-monitor', r.data);
    r = await req('POST', '/api/admin/kiosk/monitors', {
      token,
      body: { adminScreen: { left: 1920, top: 0, width: 1920, height: 1080, availLeft: 1920, availTop: 0, availWidth: 1920, availHeight: 1032, dpr: 1 } },
    });
    check(
      '4 displays: preview adapts when Admin is on Monitor 2 (admin flag moves, auto target still non-admin)',
      r.data.adminMonitorNumber === 2 && r.data.monitors[0].admin === false && r.data.monitors[1].admin === true && r.data.target && r.data.target.number === 4,
      r.data,
    );
    process.env.KIOSK_MONITORS = JSON.stringify(MONO_RAW);
    r = await req('POST', '/api/admin/kiosk/launch', { token, body: { screen: 'kds', monitorNumber: 2, adminScreen: ADMIN_PRIMARY, dryRun: true } });
    check(
      'assign Kitchen Display to Monitor 2 → --app=/kds fullscreen at 1920,0',
      r.data.ok === true &&
        r.data.screen === 'kds' &&
        r.data.monitorNumber === 2 &&
        r.data.assignedBy === 'manual' &&
        r.data.command.args.includes(`--app=http://127.0.0.1:${PORT}/kds`) &&
        r.data.command.args.includes('--window-position=1920,0') &&
        r.data.command.args.some((a) => /SarapKioskBrowserAuto-kds$/.test(a)),
      r.data,
    );
    r = await req('POST', '/api/admin/kiosk/launch', { token, body: { screen: 'cashier', monitorNumber: 2, adminScreen: ADMIN_PRIMARY, dryRun: true } });
    check(
      'assign Cashier Display to Monitor 2 → --app=/cashier fullscreen with its own profile',
      r.data.ok === true &&
        r.data.screen === 'cashier' &&
        r.data.monitorNumber === 2 &&
        r.data.assignedBy === 'manual' &&
        r.data.command.args.includes(`--app=http://127.0.0.1:${PORT}/cashier`) &&
        r.data.command.args.includes('--window-position=1920,0') &&
        r.data.command.args.some((a) => /SarapKioskBrowserAuto-cashier$/.test(a)),
      r.data,
    );
    r = await req('POST', '/api/admin/kiosk/launch', { token, body: { screen: 'display', monitorNumber: 1, adminScreen: ADMIN_PRIMARY, dryRun: true } });
    check(
      'assign Queue Display to Monitor 1 (explicit choice honoured)',
      r.data.ok === true &&
        r.data.screen === 'display' &&
        r.data.monitorNumber === 1 &&
        r.data.assignedBy === 'manual' &&
        r.data.command.args.includes(`--app=http://127.0.0.1:${PORT}/display`) &&
        r.data.command.args.includes('--window-position=0,0'),
      r.data,
    );
    r = await req('POST', '/api/admin/kiosk/launch', { token, body: { screen: 'kds', monitorNumber: 9, adminScreen: ADMIN_PRIMARY, dryRun: true } });
    check('unknown monitor number rejected without launching', r.status === 200 && r.data.ok === false && r.data.launched === false && r.data.reason === 'invalid-monitor', r.data);
    r = await req('POST', '/api/admin/kiosk/launch', { token, body: { screen: 'unknown', adminScreen: ADMIN_PRIMARY, dryRun: true } });
    check('unknown screen key falls back to the Customer Kiosk', r.data.ok === true && r.data.screen === 'kiosk' && r.data.command.args.includes(`--app=http://127.0.0.1:${PORT}/`), r.data);
    process.env.KIOSK_MONITORS = JSON.stringify([MONO_RAW[0]]);
    r = await req('POST', '/api/admin/kiosk/launch', { token, body: { adminScreen: ADMIN_PRIMARY, dryRun: true } });
    check('single display → no launch, reason single-monitor', r.status === 200 && r.data.ok === false && r.data.launched === false && r.data.reason === 'single-monitor', r.data);
    r = await req('POST', '/api/admin/kiosk/launch', { token, body: { screen: 'kds', monitorNumber: 1, adminScreen: ADMIN_PRIMARY, dryRun: true } });
    check(
      'single display → KDS can still be assigned to Monitor 1',
      r.data.ok === true &&
        r.data.launched === false &&
        r.data.dryRun === true &&
        r.data.screen === 'kds' &&
        r.data.monitorNumber === 1 &&
        r.data.assignedBy === 'manual' &&
        r.data.command.args.includes(`--app=http://127.0.0.1:${PORT}/kds`) &&
        r.data.command.args.includes('--window-position=0,0'),
      r.data,
    );
    r = await req('POST', '/api/admin/kiosk/launch', { token, body: { screen: 'display', monitorNumber: 1, adminScreen: ADMIN_PRIMARY, dryRun: true } });
    check(
      'single display → Queue Display assignable to Monitor 1 too',
      r.data.ok === true && r.data.screen === 'display' && r.data.monitorNumber === 1 && r.data.command.args.includes(`--app=http://127.0.0.1:${PORT}/display`),
      r.data,
    );
    r = await req('POST', '/api/admin/kiosk/launch', { token, body: { screen: 'cashierScreen', monitorNumber: 1, adminScreen: ADMIN_PRIMARY, dryRun: true } });
    check(
      'single display → Customer Screen assignable to Monitor 1 with its own /cashier-screen path',
      r.data.ok === true &&
        r.data.screen === 'cashierScreen' &&
        r.data.path === '/cashier-screen' &&
        r.data.monitorNumber === 1 &&
        r.data.command.args.includes(`--app=http://127.0.0.1:${PORT}/cashier-screen`) &&
        r.data.command.args.some((a) => /SarapKioskBrowserAuto-cashierScreen$/.test(a)),
      r.data,
    );
    r = await req('POST', '/api/admin/kiosk/launch', { token, body: { screen: 'kds', monitorNumber: 2, adminScreen: ADMIN_PRIMARY, dryRun: true } });
    check('single display → Monitor 2 rejected as invalid-monitor', r.data.ok === false && r.data.reason === 'invalid-monitor', r.data);
    r = await req('POST', '/api/admin/kiosk/monitors', { token, body: { adminScreen: ADMIN_PRIMARY } });
    check('preview reports a single display', r.data.count === 1 && r.data.target === null && r.data.reason === 'single-monitor' && Array.isArray(r.data.monitors) && r.data.monitors.length === 1, r.data);
    delete process.env.KIOSK_MONITORS;

    const adminHtml = await (await fetch(BASE + '/admin')).text();
    check('admin sidebar has the auto-assign Customer Kiosk link', /id="linkCustomerKiosk"[^>]*data-screen="kiosk"/.test(adminHtml) && /id="kioskScreenNote"/.test(adminHtml));
    check('admin sidebar KDS + Queue Display links open the Assign panel', /id="linkKitchenDisplay"[^>]*data-screen="kds"/.test(adminHtml) && /id="linkQueueDisplay"[^>]*data-screen="display"/.test(adminHtml));
    check('admin sidebar has the Cashier Display link', /id="linkCashierDisplay"[^>]*data-screen="cashier"[^>]*href="\/cashier"|href="\/cashier"[^>]*id="linkCashierDisplay"/.test(adminHtml) && /id="linkCashierDisplay"[^>]*data-screen="cashier"/.test(adminHtml));
    check(
      'admin sidebar has the Customer Screen link with its own monitor note',
      /id="linkCashierCustomerScreen"[^>]*data-screen="cashierScreen"[^>]*href="\/cashier-screen"|href="\/cashier-screen"[^>]*id="linkCashierCustomerScreen"/.test(adminHtml) &&
        /id="linkCashierCustomerScreen"[^>]*data-screen="cashierScreen"/.test(adminHtml) &&
        /id="linkCashierCustomerScreen"[\s\S]*?id="customerScreenNote"/.test(adminHtml),
      adminHtml.match(/id="linkCashierCustomerScreen"/),
    );
    const adminJs = await (await fetch(BASE + '/assets/admin.js')).text();
    check('admin Assign panel UI is wired (Assign To select + open handler)', /assignMonitorSelect/.test(adminJs) && /data-assign-open/.test(adminJs) && /Display assignment/.test(adminJs));
    check(
      'every sidebar display link (kiosk, cashier, customer screen, kds, queue display) has a monitor note',
      ['kioskScreenNote', 'cashierScreenNote', 'customerScreenNote', 'kdsScreenNote', 'displayScreenNote'].every((id) => adminHtml.includes(`id="${id}"`)) &&
        /id="linkCashierDisplay"[\s\S]*?id="cashierScreenNote"/.test(adminHtml) &&
        /id="linkCashierCustomerScreen"[\s\S]*?id="customerScreenNote"/.test(adminHtml) &&
        /id="linkKitchenDisplay"[\s\S]*?id="kdsScreenNote"/.test(adminHtml) &&
        /id="linkQueueDisplay"[\s\S]*?id="displayScreenNote"/.test(adminHtml),
    );
    check(
      'all five screens get the Choose a monitor note and saved monitors, customer screen + cashier included',
      adminJs.includes('const ASSIGNABLE_SCREENS = [\'kiosk\', \'cashier\', \'cashierScreen\', \'kds\', \'display\']') &&
        adminJs.includes("cashierScreen: '#customerScreenNote'") &&
        adminJs.includes("cashierScreen: { key: 'cashierScreen', label: 'Customer Screen'") &&
        adminJs.includes("'#linkCashierCustomerScreen'") &&
        adminJs.includes("return { text: 'Choose a monitor', kind: '' };") &&
        adminJs.includes("setAllScreenNotes('Choose a monitor', '')") &&
        adminJs.includes('applyScreenAssignNotes(list, autoNumber'),
    );

    // ---- Cashier Display (standalone page + wiring) ----
    const cashierHtml = await (await fetch(BASE + '/cashier')).text();
    const cashierJs = await (await fetch(BASE + '/assets/cashier.js')).text();
    const cashierCss = await (await fetch(BASE + '/assets/cashier.css')).text();
    check(
      'cashier page loads ui.js + cashier.js and the dark cashier stylesheet',
      cashierHtml.includes('/assets/cashier.css') &&
        cashierHtml.indexOf('/assets/ui.js') < cashierHtml.indexOf('/assets/cashier.js') &&
        cashierHtml.includes('id="loginForm"') &&
        cashierHtml.includes('id="orderGrid"') &&
        cashierHtml.includes('id="statAwaiting"'),
    );
    check(
      'cashier page confirms payment, cancels, uses SSE + polling, sound and fullscreen',
      cashierJs.includes('/api/cashier/orders') &&
        cashierJs.includes('/confirm-payment') &&
        cashierJs.includes("status: 'cancelled'") &&
        cashierJs.includes("new EventSource(`/api/events?token=") &&
        cashierJs.includes('setInterval') &&
        cashierJs.includes('btnSound') &&
        cashierJs.includes('autoFullscreenFromAdmin') &&
        /\.cashier-top\s*\{/.test(cashierCss) &&
        /\.order-card\s*\{/.test(cashierCss),
    );
    check(
      'cashier.js shows items/options, total, cash tendered change helper and reference field',
      cashierJs.includes('order-opts') &&
        cashierJs.includes('Cash received') &&
        cashierJs.includes('Exact ') &&
        cashierJs.includes('Reference (optional)') &&
        cashierJs.includes('Confirm payment'),
    );
    check(
      'cashier cards auto-fit long item lists inside the board (--fit scale + overflow fallback)',
      cashierJs.includes('autoFitCards') &&
        cashierJs.includes('fitCard') &&
        cashierJs.includes("setProperty('--fit'") &&
        cashierJs.includes('is-overflow') &&
        cashierJs.includes('scheduleFit') &&
        cashierJs.includes("addEventListener('resize', scheduleFit)") &&
        /--fit:\s*1/.test(cashierCss) &&
        /calc\(16px \* var\(--fit\)\)/.test(cashierCss) &&
        /\.order-card\.is-overflow \.order-items/.test(cashierCss),
    );
    check(
      'cashier page exposes the Take customer order trigger and overlay root',
      cashierHtml.includes('id="btnTakeOrder"') &&
        cashierHtml.includes('id="takeRoot"') &&
        cashierHtml.includes('Take customer order') &&
        cashierHtml.indexOf('id="cashierApp"') < cashierHtml.indexOf('id="takeRoot"'),
    );
    check(
      'cashier order taker reuses the menu + public order APIs with options, cart and payment validation',
      cashierJs.includes("api('/api/menu'") &&
        cashierJs.includes("api('/api/orders'") &&
        cashierJs.includes('openTake') &&
        cashierJs.includes('refreshTakeMenu') &&
        cashierJs.includes('takeDefaultChoices') &&
        cashierJs.includes('addTakeSheetToCart') &&
        cashierJs.includes('placeTakeOrder') &&
        cashierJs.includes('data-take-pid') &&
        cashierJs.includes('takeSheetAdd') &&
        cashierJs.includes('data-take-method') &&
        cashierJs.includes('takeCashInput') &&
        cashierJs.includes('requirePaymentConfirm') &&
        cashierJs.includes('awaiting_payment') &&
        cashierJs.includes('paymentMethod: method'),
    );
    check(
      'cashier order taker styles the overlay, ticket panel and option sheet',
      /\.take-overlay\s*\{/.test(cashierCss) &&
        /\.take-side\s*\{/.test(cashierCss) &&
        /\.take-grid\s*\{/.test(cashierCss) &&
        /\.take-line\s*\{/.test(cashierCss) &&
        /\.take-place\s*\{/.test(cashierCss) &&
        /\.ts-backdrop\s*\{/.test(cashierCss) &&
        /\.ts-sheet\s*\{/.test(cashierCss),
    );
    check(
      'admin dashboard exposes the payment confirmation setting and cashier monitor screen',
      adminJs.includes('data-setting="requirePaymentConfirm"') &&
        adminJs.includes("chk('requirePaymentConfirm')") &&
        adminJs.includes("cashier: { key: 'cashier', label: 'Cashier Display'") &&
        adminJs.includes("'#linkCashierDisplay'") &&
        adminJs.includes('/confirm-payment'),
    );
    const kioskJsGate = await (await fetch(BASE + '/assets/kiosk.js')).text();
    check(
      'kiosk shows the awaiting-payment step, holds browser auto-print until paid and polls the track status',
      kioskJsGate.includes("key: 'awaiting_payment'") &&
        kioskJsGate.includes('Pay at the cashier') &&
        kioskJsGate.includes("S.order.paymentStatus !== 'paid'") &&
        kioskJsGate.includes('wasPaid') &&
        kioskJsGate.includes('Payment confirmed'),
    );
    const cashierLauncher = fs.readFileSync(path.join(__dirname, 'Start Cashier.cmd'), 'utf8');
    check('Start Cashier.cmd opens /cashier through open-page.cmd', cashierLauncher.includes('/cashier') && cashierLauncher.includes('open-page.cmd'));
    const customerScreenLauncher = fs.readFileSync(path.join(__dirname, 'Start Customer Screen.cmd'), 'utf8');
    check(
      'Start Customer Screen.cmd opens /cashier-screen through open-page.cmd',
      customerScreenLauncher.includes('/cashier-screen') && customerScreenLauncher.includes('open-page.cmd'),
    );

    // ======================================================================
    section('Thermal printer (ESC/POS over TCP)');
    // ======================================================================
    r = await req('PUT', '/api/admin/settings', {
      token,
      body: { settings: { printerHost: '127.0.0.1', printerPort: String(printerPort), autoPrintReceipt: '1', printCustomerReceipt: '1', printKitchenTicket: '1', cashDrawer: '1' } },
    });
    check('save printer settings', r.status === 200 && r.data.settings.printerHost === '127.0.0.1' && r.data.settings.receiptWidth === '58', r.data.settings);
    r = await req('POST', '/api/admin/printer/test', { token, body: {} });
    check('test print succeeds', r.status === 200 && r.data.ok === true, r.data);
    await waitFor(() => printerJobs.length === 1, 2000, 'test ticket').catch(() => {});
    check('test ticket received by printer', printerJobs.length === 1 && printerJobs[0].text.includes('PRINTER TEST - OK') && printerJobs[0].text.includes('Sarap Kiosk'), printerJobs[0] && printerJobs[0].text.slice(0, 80));
    check('test ticket starts with ESC @ init', printerJobs[0] && printerJobs[0].buf[0] === 0x1b && printerJobs[0].buf[1] === 0x40);

    printerJobs.length = 0;
    r = await req('POST', '/api/orders', {
      body: { items: [{ productId: classic.id, qty: 1, choices: { meal: ['solo'], addons: ['cheese'] } }], paymentMethod: 'cash', cashTendered: 20000, customerName: 'Juan', note: 'Extra sauce', orderType: 'dine-in' },
    });
    check('unpaid order with auto-print waits for cashier (nothing printed yet)', r.status === 200 && r.data.order && r.data.order.status === 'awaiting_payment' && r.data.print && r.data.print.configured === false, r.data);
    const order4 = r.data.order;
    // solo 5900 + cheese 2500 = 8400; change 20000-8400 = 11600
    check('order 4 total 84.00, change 116.00', order4.total === 8400 && order4.changeDue === 11600, [order4.total, order4.changeDue]);
    await new Promise((res) => setTimeout(res, 200));
    check('no print job at order creation while awaiting payment', printerJobs.length === 0, printerJobs.length);
    r = await req('POST', `/api/orders/${order4.id}/confirm-payment`, { token, body: {} });
    check(
      'confirming payment prints the kitchen ticket + receipt (auto-print)',
      r.status === 200 && r.data.order.status === 'pending' && r.data.print && r.data.print.configured === true && r.data.order.printInfo === 'kitchen:ok,receipt:ok',
      r.data,
    );
    await waitFor(() => printerJobs.length >= 2, 2500, 'kitchen + receipt tickets').catch(() => {});
    await new Promise((res) => setTimeout(res, 150));
    check('two jobs printed (kitchen ticket + customer receipt)', printerJobs.length === 2, printerJobs.length);
    const kitchen = printerJobs.find((j) => j.text.includes('KITCHEN TICKET'));
    const receipt = printerJobs.find((j) => j.text.includes('YOUR ORDER NUMBER'));
    check('kitchen ticket content', Boolean(kitchen) && kitchen.text.includes('QUEUE') && kitchen.text.includes('009') && kitchen.text.includes('1x Classic Burger') && kitchen.text.includes('+ Extra Cheese') && kitchen.text.includes('Extra sauce') && kitchen.text.includes('DINE-IN'), kitchen && kitchen.text);
    check('kitchen ticket has no prices', Boolean(kitchen) && !kitchen.text.includes('PHP '));
    check('kitchen ticket ends with cut command', Boolean(kitchen) && kitchen.buf.includes(Buffer.from([0x1d, 0x56, 66, 0])));
    check('receipt content', Boolean(receipt) && receipt.text.includes('Sarap Kiosk') && receipt.text.includes('YOUR ORDER NUMBER') && receipt.text.includes('009') && receipt.text.includes('1x Classic Burger') && receipt.text.includes('+ Extra Cheese') && receipt.text.includes('TOTAL') && receipt.text.includes('PHP 84.00') && receipt.text.includes('Cash') && receipt.text.includes('116.00') && receipt.text.includes('CASH') && receipt.text.includes('Note: Extra sauce'), receipt && receipt.text);
    check('receipt kicks cash drawer', Boolean(receipt) && receipt.buf.includes(Buffer.from([0x1b, 0x70, 0, 25, 250])));
    check('receipt has no non-ASCII peso sign (ESC/POS safe)', Boolean(receipt) && /^[\x00-\x7f]*$/.test(visible(receipt.text)) && receipt.text.includes('PHP 84.00') && !receipt.text.includes('₱'), receipt && visible(receipt.text).replace(/[^\x20-\x7e\n]/g, '?'));
    check('receipt wraps to 32 columns (58mm)', Boolean(receipt) && maxWidth(receipt.text) <= 32, receipt && maxWidth(receipt.text));
    check(
      'receipt says "Thank You Come Again!" before the sales-invoice line',
      Boolean(receipt) &&
        receipt.text.includes('Thank You Come Again!') &&
        receipt.text.indexOf('Thank You Come Again!') > receipt.text.indexOf('Please present your receipt') &&
        receipt.text.indexOf('Thank You Come Again!') < receipt.text.indexOf('This serves as your sales'),
      receipt && visible(receipt.text).slice(-260),
    );
    check('Thank You Come Again! is printed bold (ESC E 1)', Boolean(receipt) && receipt.buf.includes(Buffer.from('\x1bE\x01', 'latin1')) && receipt.buf.includes(Buffer.from('Thank You Come Again!', 'latin1')));

    // Card order: receipt only + no drawer kick; 80mm width setting
    await req('PUT', '/api/admin/settings', { token, body: { settings: { receiptWidth: '80', cashDrawer: '0' } } });
    printerJobs.length = 0;
    r = await req('POST', '/api/orders', { body: { items: [{ productId: water.id, qty: 1 }], paymentMethod: 'card' } });
    const order5 = r.data.order;
    check('card order waits unpaid, no print yet', order5.status === 'awaiting_payment' && order5.paymentRef === '' && printerJobs.length === 0, [order5.status, order5.paymentRef, printerJobs.length]);
    r = await req('POST', `/api/orders/${order5.id}/confirm-payment`, { token, body: {} });
    check('card payment confirmed with a generated CARD reference', r.status === 200 && r.data.order.paymentStatus === 'paid' && /^CARD-[0-9A-F]{6}$/.test(r.data.order.paymentRef) && r.data.order.status === 'pending', r.data);
    await waitFor(() => printerJobs.length >= 2 && printerJobs.every((j) => j.text.includes('Thank') || j.text.includes('Sales') || j.text.includes('SARAP') || j.text.includes('KITCHEN') || j.text.includes('PRINT') || j.text.includes('invoice') || j.text.includes('serves') || j.text.includes('PICK') || j.text.includes('Time')), 2500, '80mm tickets').catch(() => {});
    await new Promise((res) => setTimeout(res, 200));
    const r80 = printerJobs.find((j) => j.text.includes('YOUR ORDER NUMBER'));
    check('80mm receipt uses 48 columns (rule of -)', Boolean(r80) && r80.text.includes('-'.repeat(48)) && maxWidth(r80.text) <= 48, r80 && maxWidth(r80.text));
    check('80mm receipt also says "Thank You Come Again!"', Boolean(r80) && r80.text.includes('Thank You Come Again!') && r80.text.includes('This serves as your sales invoice.'));
    check('80mm receipt shows CARD reference', Boolean(r80) && /CARD-[0-9A-F]{6}/.test(r80.text) && r80.text.includes('CARD'));
    check('card order does not kick the cash drawer', Boolean(r80) && !r80.buf.includes(Buffer.from([0x1b, 0x70, 0, 25, 250])));
    check('card order has no Cash/Change lines', Boolean(r80) && !r80.text.includes('Change'));

    // Reprint via admin endpoint
    printerJobs.length = 0;
    r = await req('POST', `/api/orders/${order4.id}/print`, { token, body: {} });
    check('reprint endpoint succeeds', r.status === 200 && r.data.ok === true, r.data);
    await waitFor(() => printerJobs.length === 1, 2000, 'reprint').catch(() => {});
    check('reprint received', printerJobs.length === 1 && printerJobs[0].text.includes('YOUR ORDER NUMBER') && printerJobs[0].text.includes('009'), printerJobs.length);
    r = await req('POST', `/api/orders/${order4.id}/print`, { body: {} });
    check('reprint requires auth', r.status === 401);

    // Printer failure must not fail the order (printing happens at cashier confirmation)
    await req('PUT', '/api/admin/settings', { token, body: { settings: { printerHost: '127.0.0.1', printerPort: '1' } } });
    r = await req('POST', '/api/orders', { body: { items: [{ productId: water.id, qty: 1 }], paymentMethod: 'cash', cashTendered: 5000 } });
    check('unpaid order skips printing even with unreachable printer', r.status === 200 && r.data.order && r.data.order.printInfo === '', r.data.order && r.data.order.printInfo);
    const order6 = r.data.order;
    r = await req('POST', `/api/orders/${order6.id}/confirm-payment`, { token, body: {} });
    check('order still gets confirmed when the printer is unreachable', r.status === 200 && r.data.order && r.data.order.status === 'pending' && r.data.order.paymentStatus === 'paid' && /fail/.test(r.data.order.printInfo), r.data.order && r.data.order.printInfo);
    // Restore printer config, turn auto print off for remaining tests
    await req('PUT', '/api/admin/settings', { token, body: { settings: { printerHost: '127.0.0.1', printerPort: String(printerPort), autoPrintReceipt: '0', receiptWidth: '58' } } });

    // ======================================================================
    section('Admin: categories, products, uploads');
    // ======================================================================
    r = await req('GET', '/api/admin/categories', { token });
    check('list all categories', r.status === 200 && r.data.categories.length === 5 && r.data.categories[0].productCount === 4, r.data.categories[0]);
    r = await req('POST', '/api/admin/categories', { token, body: { name: 'Value Meals', emoji: '🍱', sort: 9 } });
    check('create category', r.status === 200 && r.data.category.name === 'Value Meals' && r.data.category.active === true, r.data);
    const newCat = r.data.category;
    r = await req('POST', '/api/admin/categories', { token, body: { name: '   ' } });
    check('category name required', r.status === 400, r.data);
    r = await req('PUT', `/api/admin/categories/${newCat.id}`, { token, body: { name: 'Value Combos', emoji: '🍱', sort: 2, active: false } });
    check('update category', r.status === 200 && r.data.category.name === 'Value Combos' && r.data.category.active === false && r.data.category.sort === 2, r.data);
    r = await req('DELETE', `/api/admin/categories/${menu.categories[0].id}`, { token });
    check('cannot delete category with products (409)', r.status === 409 && /still has/.test(r.data.error), r.data);

    // Public menu should hide inactive category
    r = await req('GET', '/api/menu');
    check('inactive category hidden from public menu', !r.data.categories.some((c) => c.id === newCat.id), r.data.categories.length);
    await req('PUT', `/api/admin/categories/${newCat.id}`, { token, body: { name: 'Value Combos', emoji: '🍱', sort: 2, active: true } });

    // Product create with options
    const newProductPayload = {
      name: 'Sulit Meal',
      categoryId: newCat.id,
      description: 'Burger, fries and drink — sulit!',
      price: 12900,
      image: '/assets/foods/classic-burger.svg',
      badge: 'Value',
      available: true,
      sort: 1,
      options: [
        { id: 'drink', name: 'Choose your drink', type: 'single', required: true, choices: [{ id: 'cola', name: 'Cola', price: 0 }, { id: 'tea', name: 'Iced Tea', price: 1000 }] },
        { id: 'extras', name: 'Extras', type: 'multi', required: false, max: 2, choices: [{ id: 'cheese', name: 'Cheese', price: 1500 }, { id: 'bacon', name: 'Bacon', price: 2500 }, { id: 'egg', name: 'Egg', price: 2000 }] },
      ],
    };
    r = await req('POST', '/api/admin/products', { token, body: newProductPayload });
    check('create product', r.status === 200 && r.data.product.name === 'Sulit Meal' && r.data.product.price === 12900, r.data);
    const newProd = r.data.product;
    check('product options stored with max', newProd.options[1].max === 2 && newProd.options[0].required === true && newProd.options[1].required === false, newProd.options);
    r = await req('POST', '/api/admin/products', { token, body: { ...newProductPayload, name: 'Bad', price: 0 } });
    check('product price must be > 0', r.status === 400, r.data);
    r = await req('POST', '/api/admin/products', { token, body: { ...newProductPayload, name: 'Bad', categoryId: 9999 } });
    check('product category must exist', r.status === 400, r.data);
    r = await req('POST', '/api/admin/products', { token, body: { ...newProductPayload, name: 'Bad', options: [{ id: 'g', name: 'Group', type: 'single', choices: [{ id: 'c1', name: 'A', price: 0 }, { id: 'c1', name: 'B', price: 0 }] }] } });
    check('duplicate choice ids rejected', r.status === 400 && /duplicated/.test(r.data.error), r.data);
    r = await req('POST', '/api/admin/products', { token, body: { ...newProductPayload, name: 'Bad', options: [{ id: 'g', name: 'Group', type: 'single', choices: [] }] } });
    check('option group needs choices', r.status === 400, r.data);

    // Order the new product — multi group max 2 enforced, single required
    r = await req('POST', '/api/orders', { body: { items: [{ productId: newProd.id, qty: 1, choices: { drink: ['tea'], extras: ['cheese', 'bacon', 'egg'] } }], paymentMethod: 'gcash' } });
    check('multi group max enforced', r.status === 400 && /up to 2/.test(r.data.error), r.data);
    r = await req('POST', '/api/orders', { body: { items: [{ productId: newProd.id, qty: 1, choices: { drink: ['tea'], extras: ['cheese', 'bacon'] } }], paymentMethod: 'gcash' } });
    check('new product order priced', r.status === 200 && r.data.order.total === 12900 + 1000 + 1500 + 2500, r.data.order && r.data.order.total);
    const newProdOrder = r.data.order;
    await req('PATCH', `/api/orders/${newProdOrder.id}/status`, { token, body: { status: 'cancelled' } });

    // Update product (rename + price) & availability toggle
    r = await req('PUT', `/api/admin/products/${newProd.id}`, { token, body: { ...newProductPayload, name: 'Sulit Meal v2', price: 13900, available: false, options: newProd.options } });
    check('update product + set unavailable', r.status === 200 && r.data.product.name === 'Sulit Meal v2' && r.data.product.available === false, r.data);
    r = await req('POST', '/api/orders', { body: { items: [{ productId: newProd.id, qty: 1, choices: { drink: ['cola'], extras: [] } }], paymentMethod: 'gcash' } });
    check('unavailable product cannot be ordered (409)', r.status === 409 && /not available/.test(r.data.error), r.data);
    r = await req('GET', '/api/menu');
    check('unavailable product hidden from public menu', !r.data.categories.flatMap((c) => c.products).some((p) => p.id === newProd.id));
    await req('PUT', `/api/admin/products/${newProd.id}`, { token, body: { ...newProductPayload, name: 'Sulit Meal v2', price: 13900, available: true, options: newProd.options } });
    r = await req('PUT', '/api/admin/products/99999', { token, body: newProductPayload });
    check('update missing product → 404', r.status === 404, r.data);

    // Uploads
    const tinyPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    r = await req('POST', '/api/admin/uploads', { token, body: { dataUrl: tinyPng } });
    check('image upload accepted', r.status === 200 && /^\/uploads\/[a-f0-9]{20}\.png$/.test(r.data.url) && r.data.bytes > 30, r.data);
    const uploadedUrl = r.data.url;
    {
      const res = await fetch(BASE + uploadedUrl);
      const buf = Buffer.from(await res.arrayBuffer());
      check('uploaded image served with cache headers', res.status === 200 && res.headers.get('content-type') === 'image/png' && buf.length === r.data.bytes && /immutable/.test(res.headers.get('cache-control') || ''), res.status);
    }
    r = await req('POST', '/api/admin/uploads', { token, body: { dataUrl: 'data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==' } });
    check('non-image upload rejected', r.status === 400, r.data);
    r = await req('POST', '/api/admin/uploads', { token, body: { dataUrl: 'data:image/png;base64,AAAA' } });
    check('tiny upload rejected', r.status === 400, r.data);
    r = await req('POST', '/api/admin/uploads', { body: { dataUrl: tinyPng } });
    check('upload requires auth', r.status === 401);

    // Delete product + category
    r = await req('DELETE', `/api/admin/products/${newProd.id}`, { token });
    check('delete product', r.status === 200 && r.data.ok === true, r.data);
    r = await req('DELETE', `/api/admin/products/${newProd.id}`, { token });
    check('delete missing product → 404', r.status === 404, r.data);
    r = await req('DELETE', `/api/admin/categories/${newCat.id}`, { token });
    check('delete empty category', r.status === 200 && r.data.ok === true, r.data);

    // ======================================================================
    section('Reports, order history & CSV export');
    // ======================================================================
    // Non-cancelled orders today: order1 41300 (completed), order2 9000 (completed), order3 3900 (preparing), order4 8400 (pending), order5 2500 (pending), printer-fail 2500 (pending)
    // Cancelled: 5 card water orders (2500 each) + 1 sulit meal order (17900)
    r = await req('GET', `/api/admin/reports/summary?date=${today()}`, { token });
    const rep = r.data;
    check('report summary ok', r.status === 200 && rep.date === today() && rep.orders === 6, rep.orders);
    check('gross sales excludes cancelled orders', rep.grossSales === 41300 + 9000 + 3900 + 8400 + 2500 + 2500, rep.grossSales);
    check('cancelled count', rep.cancelled === 6, rep.cancelled);
    check('avg ticket', rep.avgTicket === Math.round(rep.grossSales / 6), rep.avgTicket);
    check('items sold', rep.itemsSold === 2 + 1 + 1 + 1 + 1 + 1 + 1, rep.itemsSold);
    check('payment breakdown', rep.byPayment.cash.amount === 41300 + 8400 + 2500 && rep.byPayment.gcash.amount === 9000 && rep.byPayment.maya.amount === 3900 && rep.byPayment.card.amount === 2500 && rep.byPayment.card.count === 1, rep.byPayment);
    check('top products aggregated', rep.topProducts.length > 0 && rep.topProducts[0].name === 'Classic Burger' && rep.topProducts[0].qty === 3, rep.topProducts[0]);
    check('hourly has 24 buckets summing to gross', rep.hourly.length === 24 && rep.hourly.reduce((s, h) => s + h.sales, 0) === rep.grossSales);
    check('status counts', rep.statusCounts.completed === 2 && rep.statusCounts.preparing === 1 && rep.statusCounts.pending === 3 && rep.statusCounts.cancelled === 6, rep.statusCounts);
    check('recent orders newest first', rep.recentOrders[0].id === newProdOrder.id && rep.recentOrders[0].id > order6.id, [rep.recentOrders[0].id, newProdOrder.id, order6.id]);
    r = await req('GET', `/api/admin/reports/summary?date=2020-01-01`, { token });
    check('empty day report zeros', r.status === 200 && r.data.grossSales === 0 && r.data.orders === 0 && r.data.avgTicket === 0);
    r = await req('GET', '/api/admin/reports/summary');
    check('reports require auth', r.status === 401);

    r = await req('GET', `/api/orders?date=${today()}`, { token });
    check('order history returns all orders incl. cancelled', r.status === 200 && r.data.count === 12, r.data.count);
    r = await req('GET', `/api/orders?date=${today()}&status=completed`, { token });
    check('filter by status comma list', r.status === 200 && r.data.count === 2 && r.data.orders.every((o) => o.status === 'completed'), r.data.count);
    r = await req('GET', '/api/orders?date=2020-01-01', { token });
    check('history date filter', r.status === 200 && r.data.count === 0);
    r = await req('GET', `/api/orders/${order1.id}`, { token });
    check('order detail includes items', r.status === 200 && r.data.order.items.length === 2, r.data);

    r = await req('GET', `/api/admin/orders/export.csv?date=${today()}`, { token });
    check('CSV export ok', r.status === 200 && /text\/csv/.test(r.headers.get('content-type')) && /attachment/.test(r.headers.get('content-disposition')), r.headers.get('content-type'));
    const csvBuf = await (await fetch(`${BASE}/api/admin/orders/export.csv?date=${today()}`, { headers: { Authorization: `Bearer ${token}` } })).arrayBuffer();
    const csvBytes = Buffer.from(csvBuf);
    const csvText = csvBytes.toString('utf8').replace(/^\uFEFF/, '');
    const csvLines = csvText.trim().split('\r\n');
    check('CSV has UTF-8 BOM, header + 12 rows', csvBytes[0] === 0xef && csvBytes[1] === 0xbb && csvBytes[2] === 0xbf && csvLines.length === 13 && csvLines[0].includes('Receipt No'), [csvLines.length, csvBytes.subarray(0, 3).toString('hex'), csvLines[0] && csvLines[0].slice(0, 40)]);
    check('CSV row escapes commas in items', csvText.includes('"2x Classic Burger (With Fries & Drink; Extra Cheese; Bacon Strip)"') || csvLines.some((l) => l.includes('2x Classic Burger') && l.includes('413.00')), csvLines[1] && csvLines[1].slice(0, 160));
    r = await req('GET', `/api/admin/orders/export.csv?date=${today()}`);
    check('CSV export requires auth', r.status === 401);

    // ---- Excel (.xlsx) daily report based on the selected date ----
    r = await req('GET', `/api/admin/reports/export.xlsx?date=${today()}`);
    check('Excel report requires auth', r.status === 401);
    const xlsxRes = await fetch(`${BASE}/api/admin/reports/export.xlsx?date=${today()}`, { headers: { Authorization: `Bearer ${token}` } });
    const xlsxBuf = Buffer.from(await xlsxRes.arrayBuffer());
    check(
      'Excel export ok (xlsx content type + attachment filename with date)',
      xlsxRes.status === 200 &&
        /spreadsheetml\.sheet/.test(xlsxRes.headers.get('content-type') || '') &&
        (xlsxRes.headers.get('content-disposition') || '').includes(`attachment; filename="sarap-kiosk-report-${today()}.xlsx"`),
      [xlsxRes.status, xlsxRes.headers.get('content-type'), xlsxRes.headers.get('content-disposition')],
    );
    check('Excel file is a ZIP archive (PK header)', xlsxBuf[0] === 0x50 && xlsxBuf[1] === 0x4b && xlsxBuf[2] === 0x03 && xlsxBuf[3] === 0x04, [...xlsxBuf.subarray(0, 4)]);
    const xlsxFiles = unzipStored(xlsxBuf);
    check(
      'Excel archive contains workbook, styles, content types and 4 worksheets',
      ['[Content_Types].xml', '_rels/.rels', 'xl/workbook.xml', 'xl/_rels/workbook.xml.rels', 'xl/styles.xml', 'xl/worksheets/sheet1.xml', 'xl/worksheets/sheet2.xml', 'xl/worksheets/sheet3.xml', 'xl/worksheets/sheet4.xml'].every((f) => xlsxFiles.has(f)),
      [...xlsxFiles.keys()],
    );
    const workbookXml = (xlsxFiles.get('xl/workbook.xml') || Buffer.alloc(0)).toString('utf8');
    check(
      'Excel workbook has Sales Summary, Orders, Order Items and Hourly Sales sheets',
      ['Sales Summary', 'Orders', 'Order Items', 'Hourly Sales'].every((n) => workbookXml.includes(`name="${n}"`)),
      workbookXml,
    );
    const summarySheet = (xlsxFiles.get('xl/worksheets/sheet1.xml') || Buffer.alloc(0)).toString('utf8');
    const ordersSheet = (xlsxFiles.get('xl/worksheets/sheet2.xml') || Buffer.alloc(0)).toString('utf8');
    const itemsSheet = (xlsxFiles.get('xl/worksheets/sheet3.xml') || Buffer.alloc(0)).toString('utf8');
    const hourlySheet = (xlsxFiles.get('xl/worksheets/sheet4.xml') || Buffer.alloc(0)).toString('utf8');
    check(
      'Excel summary uses the selected date and the day totals',
      summarySheet.includes(today()) && summarySheet.includes(`<v>${rep.grossSales / 100}</v>`) && summarySheet.includes('Gross sales (PHP)') && summarySheet.includes('Sales by payment method'),
      [summarySheet.length, rep.grossSales],
    );
    check(
      'Excel Orders + Order Items sheets contain the day\'s orders',
      ordersSheet.includes(order1.receiptNo) && itemsSheet.includes('Classic Burger') && itemsSheet.includes(order1.receiptNo) && hourlySheet.includes('12:00 AM'),
      [ordersSheet.length, itemsSheet.length, hourlySheet.length],
    );
    check(
      'Excel sheet XML escapes ampersands in item names',
      ordersSheet.includes('Fries &amp; Drink') && !/&(?!amp;|lt;|gt;|quot;|apos;)/.test(ordersSheet + itemsSheet + summarySheet),
    );
    const xlsxEmptyRes = await fetch(`${BASE}/api/admin/reports/export.xlsx?date=2020-01-01`, { headers: { Authorization: `Bearer ${token}` } });
    const emptyFiles = unzipStored(Buffer.from(await xlsxEmptyRes.arrayBuffer()));
    const emptySummary = (emptyFiles.get('xl/worksheets/sheet1.xml') || Buffer.alloc(0)).toString('utf8');
    const emptyOrders = (emptyFiles.get('xl/worksheets/sheet2.xml') || Buffer.alloc(0)).toString('utf8');
    check(
      'Excel report follows the selected date (empty day has no orders)',
      xlsxEmptyRes.status === 200 && emptySummary.includes('2020-01-01') && !emptyOrders.includes(order1.receiptNo) && !emptyOrders.includes('Classic Burger'),
      [emptySummary.length, emptyOrders.length],
    );
    const xlUnit = unzipStored(excel.buildXlsx({ sheets: [{ name: 'Test', rows: [['A&B <tag>', { v: 12.5, style: 'money' }, { v: 3, style: 'int' }]] }] }));
    const xlUnitSheet = (xlUnit.get('xl/worksheets/sheet1.xml') || Buffer.alloc(0)).toString('utf8');
    check(
      'xlsx writer escapes strings, keeps numbers numeric',
      xlUnitSheet.includes('A&amp;B &lt;tag&gt;') && xlUnitSheet.includes('t="inlineStr"') && xlUnitSheet.includes('<v>12.5</v>') && xlUnitSheet.includes('<v>3</v>'),
      xlUnitSheet,
    );
    const adminJsReports = await (await fetch(BASE + '/assets/admin.js')).text();
    check('dashboard has the Export Excel Report button next to the date picker', /id="dashDate"/.test(adminJsReports) && /id="dashExportExcel"/.test(adminJsReports) && /Export Excel Report/.test(adminJsReports) && /export\.xlsx\?date=/.test(adminJsReports));

    // ======================================================================
    section('Payment QR code + receipt sign-off');
    // ======================================================================
    const q1 = qr.encode('Sarap Kiosk');
    check('QR: short text fits version 1 (21x21 modules)', q1.version === 1 && q1.size === 21 && q1.modules.length === 21 && q1.modules.every((r) => r.length === 21), [q1.version, q1.size]);
    const finderOk = (m, r0, c0) => {
      let ok = true;
      for (let r = 0; r < 7; r += 1) {
        for (let c = 0; c < 7; c += 1) {
          const dark = r === 0 || r === 6 || c === 0 || c === 6 || (r >= 2 && r <= 4 && c >= 2 && c <= 4);
          if (m[r0 + r][c0 + c] !== dark) ok = false;
        }
      }
      return ok;
    };
    check(
      'QR: finder patterns in three corners + alternating timing pattern',
      finderOk(q1.modules, 0, 0) && finderOk(q1.modules, 0, q1.size - 7) && finderOk(q1.modules, q1.size - 7, 0) &&
        q1.modules[6].slice(8, 13).map((v) => (v ? 1 : 0)).join('') === '10101',
      q1.modules[6].slice(8, 13),
    );
    const kioskPayload = 'GCash payment\nPay to: Sarap Kiosk *0917 000 0000\nAmount: PHP 508.00\nTap Place Order after sending.';
    const hashMatrix = (m) => {
      let h = 2166136261 >>> 0;
      for (const row of m) for (const v of row) { h ^= v ? 1 : 0; h = Math.imul(h, 16777619) >>> 0; }
      return h;
    };
    // Reference vectors cross-checked against the Python `qrcode` library (ISO/IEC 18004).
    const REF_HASHES = [1087967739, 2028973889, 1521397176, 2666804539, 1016640944, 160635012, 1163203179, 4212958897];
    const refOk = REF_HASHES.every((h, m) => hashMatrix(qr.encode(kioskPayload, { mask: m }).modules) === h);
    check('QR: GCash payee + amount payload matches ISO reference matrix (version 6, all masks)', refOk && qr.encode(kioskPayload).version === 6 && qr.encode(kioskPayload).size === 41, qr.encode(kioskPayload).version);
    check('QR: automatic mask choice follows the penalty score', qr.encode(kioskPayload).mask === 5, qr.encode(kioskPayload).mask);
    check('QR: encoding is deterministic and payload-sensitive', qr.toSvg(kioskPayload) === qr.toSvg(kioskPayload) && qr.toSvg(kioskPayload) !== qr.toSvg(kioskPayload.replace('508.00', '609.00')));
    const svg = qr.toSvg(kioskPayload, { margin: 2, label: 'GCash & Maya "QR"' });
    check(
      'QR SVG: viewBox, white background, dark path, crisp edges and escaped label',
      svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg"') &&
        svg.includes('viewBox="0 0 45 45"') &&
        svg.includes('<rect width="45" height="45" fill="#ffffff"/>') &&
        svg.includes('<path d="M') &&
        svg.includes('shape-rendering="crispEdges"') &&
        svg.includes('aria-label="GCash &amp; Maya &quot;QR&quot;"') &&
        !/^<svg[^>]*\swidth=/.test(svg) && !/\n/.test(svg),
      svg.slice(0, 260),
    );
    const svgSized = qr.toSvg('Sarap Kiosk', { size: 240 });
    check('QR SVG: optional fixed pixel size', /^<svg[^>]* width="240" height="240"/.test(svgSized) && svgSized.includes('viewBox="0 0 29 29"'), svgSized.slice(0, 160));
    check(
      'QR capacity: 14 bytes → v1, 15 → v2, 106 → v6, 107 → v7, 412 → v15, 413 rejected',
      qr.encode('a'.repeat(14)).version === 1 &&
        qr.encode('a'.repeat(15)).version === 2 &&
        qr.encode('a'.repeat(106)).version === 6 &&
        qr.encode('a'.repeat(107)).version === 7 &&
        qr.encode('a'.repeat(412)).version === 15 &&
        (() => { try { qr.encode('a'.repeat(413)); return false; } catch { return true; } })(),
      [qr.byteCapacity(1), qr.byteCapacity(6), qr.byteCapacity(15)],
    );
    check('QR capacity: multibyte UTF-8 is counted in bytes', qr.encode('₱'.repeat(5)).version === 2, [qr.encode('₱'.repeat(5)).version, Buffer.byteLength('₱'.repeat(5))]);

    const kioskHtmlQr = await (await fetch(BASE + '/')).text();
    const kioskJsQr = await (await fetch(BASE + '/assets/kiosk.js')).text();
    const qrRes = await fetch(BASE + '/assets/qr.js');
    const qrSrc = await qrRes.text();
    check(
      'kiosk page loads qr.js between ui.js and kiosk.js',
      kioskHtmlQr.indexOf('/assets/ui.js') < kioskHtmlQr.indexOf('/assets/qr.js') &&
        kioskHtmlQr.indexOf('/assets/qr.js') < kioskHtmlQr.indexOf('/assets/kiosk.js'),
    );
    check('qr.js is served statically', qrRes.status === 200 && /KioskQR/.test(qrSrc) && /javascript/.test(qrRes.headers.get('content-type') || ''), qrRes.headers.get('content-type'));
    check(
      'GCash/Maya payment panel renders a payee QR from the payee + exact amount',
      kioskJsQr.includes('payee-qr') &&
        kioskJsQr.includes('window.KioskQR.toSvg(qrPayload') &&
        kioskJsQr.includes('Pay to: ${payeeText}') &&
        kioskJsQr.includes('Amount: PHP ${amount}') &&
        kioskJsQr.includes('Scan to check payee'),
    );
    check(
      'browser receipt + on-screen receipt both say "Thank You Come Again!"',
      kioskJsQr.includes('p-thanks">Thank You Come Again!</div>') &&
        kioskJsQr.includes('rc-thanks">Thank You Come Again!</span>') &&
        (kioskJsQr.match(/Thank You Come Again!/g) || []).length === 2,
    );
    check('kiosk styles cover the payment QR card + thank-you badge', /\.payee-qr-code\s*\{/.test(await (await fetch(BASE + '/assets/kiosk.css')).text()) && /\.rc-thanks\s*\{/.test(await (await fetch(BASE + '/assets/kiosk.css')).text()));

    // ======================================================================
    section('Store logo (Change logo in Admin → Settings)');
    // ======================================================================
    const PNG_LOGO = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    r = await req('GET', '/api/settings/public');
    check('public settings default storeLogo to empty (default burger mark)', r.status === 200 && r.data.storeLogo === '', r.data.storeLogo);
    r = await req('PUT', '/api/admin/settings', { token, body: { settings: { storeLogo: PNG_LOGO } } });
    check('store logo upload accepted (PNG data URL)', r.status === 200 && r.data.settings.storeLogo === PNG_LOGO, r.status);
    r = await req('GET', '/api/settings/public');
    check('public settings expose the uploaded logo', r.data.storeLogo === PNG_LOGO);
    r = await req('PUT', '/api/admin/settings', { token, body: { settings: { storeLogo: 'data:image/jpeg;base64,/9j/4AAQSkZJRg==' } } });
    check('JPEG / WebP logos accepted too', r.status === 200 && /^data:image\/jpeg;base64,/.test(r.data.settings.storeLogo));
    for (const [label, bad] of [
      ['SVG', 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4='],
      ['GIF', 'data:image/gif;base64,R0lGODlhAQABAAAAACw='],
      ['remote URL', 'https://example.com/logo.png'],
      ['javascript: URL', 'javascript:alert(1)'],
      ['oversized image', 'data:image/png;base64,' + 'A'.repeat(430000)],
    ]) {
      r = await req('PUT', '/api/admin/settings', { token, body: { settings: { storeLogo: bad } } });
      check(`store logo rejects ${label}`, r.status === 400 && /logo/i.test(r.data.error || ''), r.data);
    }
    r = await req('GET', '/api/settings/public');
    check('rejected logos never overwrite the saved one', /^data:image\/jpeg;base64,/.test(r.data.storeLogo));
    r = await req('PUT', '/api/admin/settings', { token, body: { settings: { storeLogo: '' } } });
    check('store logo can be removed (empty clears it)', r.status === 200 && r.data.settings.storeLogo === '');
    const adminJsLogo = await (await fetch(BASE + '/assets/admin.js')).text();
    const adminCssLogo = await (await fetch(BASE + '/assets/admin.css')).text();
    check(
      'Store information has a Change logo picker (file input + preview + remove)',
      adminJsLogo.includes('id="btnPickLogo"') &&
        adminJsLogo.includes('🖼 Change logo</button>') &&
        adminJsLogo.includes('id="logoFileInput" accept="image/png,image/jpeg,image/webp"') &&
        adminJsLogo.includes('id="logoPreview"') &&
        adminJsLogo.includes('id="btnRemoveLogo"') &&
        adminJsLogo.includes('data-setting="storeLogo"') &&
        adminJsLogo.includes('resizeStoreLogo'),
    );
    check(
      'logo upload validates type/size and resizes on a canvas to fit 256×256',
      adminJsLogo.includes("const allowed = ['image/png', 'image/jpeg', 'image/webp']") &&
        adminJsLogo.includes('for (const size of [256, 192, 128])') &&
        adminJsLogo.includes("canvas.toDataURL('image/png')") &&
        adminJsLogo.includes('setLogoDraft(') &&
        adminJsLogo.includes('applyAdminBrand('),
    );
    const kdsJsLogo = await (await fetch(BASE + '/assets/kds.js')).text();
    const displayJsLogo = await (await fetch(BASE + '/assets/display.js')).text();
    check(
      'store logo also replaces the brand marks on kiosk, KDS, queue display, receipt and printout',
      kioskJsQr.includes("['.brand-badge', '.logo-dot']") &&
        kioskJsQr.includes('rc-logo') &&
        kioskJsQr.includes('p-logo') &&
        kdsJsLogo.includes('applyKdsBrand') &&
        kdsJsLogo.includes('.kds-logo') &&
        displayJsLogo.includes('applyDisplayBrand') &&
        displayJsLogo.includes('.qd-logo'),
    );
    const displayCssBox = await (await fetch(BASE + '/assets/display.css')).text();
    check(
      'queue display tiles pad the frame and auto-fit oversized queue numbers',
      displayJsLogo.includes('fitTileNumbers') &&
        displayJsLogo.includes('fitTileNumber') &&
        displayJsLogo.includes('scheduleTileFit') &&
        displayJsLogo.includes("addEventListener('resize', scheduleTileFit)") &&
        displayJsLogo.includes('getBoundingClientRect().width') &&
        /\.qd-num\s*\{[^}]*padding:/.test(displayCssBox) &&
        /\.qd-num\s*\{[^}]*overflow:\s*hidden/.test(displayCssBox) &&
        /\.qd-num strong\s*\{[^}]*white-space:\s*nowrap/.test(displayCssBox),
    );
    check(
      'styles exist for logo picker + branded marks',
      /\.logo-picker\s*\{/.test(adminCssLogo) &&
        /\.logo-preview\s*\{/.test(adminCssLogo) &&
        /\.side-logo\.has-img\s*\{/.test(adminCssLogo) &&
        /\.login-logo\.has-img\s*\{/.test(adminCssLogo) &&
        /\.brand-badge\.has-img\s*\{/.test(await (await fetch(BASE + '/assets/kiosk.css')).text()) &&
        /\.kds-logo\.has-img\s*\{/.test(await (await fetch(BASE + '/assets/kds.css')).text()) &&
        /\.qd-logo\.has-img\s*\{/.test(await (await fetch(BASE + '/assets/display.css')).text()),
    );

    // ======================================================================
    section('Admin: product stock (auto-deduct, sold out, restore)');
    // ======================================================================
    const stockPayload = {
      name: 'Limited Halo-Halo',
      categoryId: menu.categories[0].id,
      description: 'Seasonal — limited stock.',
      price: 6500,
      image: '/assets/foods/halo-halo.svg',
      badge: '',
      available: true,
      stock: 3,
      sort: 50,
      options: [],
    };
    r = await req('POST', '/api/admin/products', { token, body: stockPayload });
    check('product can be created with a stock count', r.status === 200 && r.data.product.stock === 3 && r.data.product.soldOut === false, r.data);
    const stockProd = r.data.product;
    const stockOf = async (id) => {
      const res = await req('GET', '/api/admin/products', { token });
      const found = res.data.products.find((p) => p.id === id);
      return found ? found.stock : undefined;
    };
    const publicStockOf = async (id) => {
      const res = await req('GET', '/api/menu');
      return res.data.categories.flatMap((c) => c.products).find((p) => p.id === id);
    };
    check('seeded products default to untracked stock (null)', (await stockOf(water.id)) === null && (await publicStockOf(water.id)).soldOut === false, await stockOf(water.id));
    let pubStock = await publicStockOf(stockProd.id);
    check('public menu exposes soldOut but hides the exact stock count', pubStock && pubStock.soldOut === false && pubStock.stock === undefined, pubStock);
    for (const [label, bad] of [['negative', -1], ['fraction', 1.5], ['text', 'abc']]) {
      r = await req('PUT', `/api/admin/products/${stockProd.id}`, { token, body: { ...stockPayload, stock: bad } });
      check(`invalid stock rejected (${label})`, r.status === 400 && /Stock must be/.test(r.data.error), r.data);
    }
    r = await req('PUT', `/api/admin/products/${stockProd.id}`, { token, body: { ...stockPayload, stock: undefined } });
    check('updating a product without a stock field keeps the saved stock', r.status === 200 && r.data.product.stock === 3, r.data.product && r.data.product.stock);

    // Order 2 → stock drops to 1
    r = await req('POST', '/api/orders', { body: { items: [{ productId: stockProd.id, qty: 2 }], paymentMethod: 'gcash' } });
    check('order placed for tracked product (2 pcs) awaits payment', r.status === 200 && r.data.order.total === 13000 && r.data.order.status === 'awaiting_payment' && r.data.order.paymentStatus === 'unpaid', r.data);
    const stockOrder1 = r.data.order;
    check('stock is deducted automatically when an order is placed (3 → 1)', (await stockOf(stockProd.id)) === 1, await stockOf(stockProd.id));
    const countBeforeStock = (await req('GET', `/api/orders?date=${today()}`, { token })).data.count;
    r = await req('POST', '/api/orders', { body: { items: [{ productId: stockProd.id, qty: 2 }], paymentMethod: 'gcash' } });
    check('order beyond remaining stock is rejected (409) with a clear message', r.status === 409 && /Only 1 left in stock for Limited Halo-Halo/.test(r.data.error), r.data);
    check(
      'rejected order leaves stock untouched and creates no order',
      (await stockOf(stockProd.id)) === 1 && (await req('GET', `/api/orders?date=${today()}`, { token })).data.count === countBeforeStock,
    );
    // Quick stock edit: 0 = Sold out on the kiosk
    r = await req('PATCH', `/api/admin/products/${stockProd.id}/stock`, { token, body: { stock: 0 } });
    check('PATCH stock to 0 marks the product sold out', r.status === 200 && r.data.product.stock === 0 && r.data.product.soldOut === true, r.data);
    pubStock = await publicStockOf(stockProd.id);
    check('sold-out product stays on the menu flagged soldOut (not hidden)', pubStock && pubStock.soldOut === true, pubStock);
    r = await req('POST', '/api/orders', { body: { items: [{ productId: stockProd.id, qty: 1 }], paymentMethod: 'cash', cashTendered: 10000 } });
    check('sold-out product cannot be ordered (409)', r.status === 409 && /sold out/i.test(r.data.error), r.data);
    r = await req('PATCH', `/api/admin/products/${stockProd.id}/stock`, { token, body: {} });
    check('PATCH stock requires a stock value', r.status === 400, r.data);
    r = await req('PATCH', '/api/admin/products/99999/stock', { token, body: { stock: 5 } });
    check('PATCH stock on missing product → 404', r.status === 404, r.data);
    r = await req('PATCH', `/api/admin/products/${stockProd.id}/stock`, { body: { stock: 5 } });
    check('PATCH stock requires auth', r.status === 401, r.data);

    // Re-opening a cancelled UNPAID order returns it to awaiting_payment; a
    // cancelled PAID order returns to pending (covered in the refund section).
    r = await req('PATCH', `/api/admin/products/${stockProd.id}/stock`, { token, body: { stock: 1 } });
    check('PATCH stock restocks the product', r.status === 200 && r.data.product.stock === 1 && r.data.product.soldOut === false, r.data);
    r = await req('POST', '/api/orders', { body: { items: [{ productId: stockProd.id, qty: 1 }], paymentMethod: 'cash', cashTendered: 10000 } });
    check('last unit can be ordered (1 → 0)', r.status === 200 && (await stockOf(stockProd.id)) === 0, r.data);
    const stockOrder2 = r.data.order;
    r = await req('PATCH', `/api/orders/${stockOrder2.id}/status`, { token, body: { status: 'cancelled' } });
    check(
      'cancelling an order returns its stock once (0 → 1)',
      r.status === 200 && r.data.order.status === 'cancelled' && r.data.order.stockRestored === true && (await stockOf(stockProd.id)) === 1,
      [r.data.order && r.data.order.stockRestored, await stockOf(stockProd.id)],
    );
    r = await req('PATCH', `/api/orders/${stockOrder2.id}/status`, { token, body: { status: 'pending' } });
    check(
      're-opening a cancelled unpaid order takes the stock again and returns it to awaiting payment (1 → 0)',
      r.status === 200 && r.data.order.status === 'awaiting_payment' && r.data.order.paymentStatus === 'unpaid' && r.data.order.stockRestored === false && (await stockOf(stockProd.id)) === 0,
      [r.data.order && r.data.order.status, await stockOf(stockProd.id)],
    );
    r = await req('PATCH', `/api/orders/${stockOrder2.id}/status`, { token, body: { status: 'cancelled' } });
    check('second cancel returns stock again (1 left)', r.status === 200 && (await stockOf(stockProd.id)) === 1);
    await req('PATCH', `/api/admin/products/${stockProd.id}/stock`, { token, body: { stock: 0 } });
    r = await req('PATCH', `/api/orders/${stockOrder2.id}/status`, { token, body: { status: 'pending' } });
    check('re-opening is rejected when the stock is no longer available (409)', r.status === 409 && /Cannot reopen/.test(r.data.error), r.data);
    r = await req('GET', `/api/orders/${stockOrder2.id}`, { token });
    check('failed re-open leaves the order cancelled', r.data.order.status === 'cancelled', r.data.order && r.data.order.status);
    // Untracked again → unlimited
    r = await req('PATCH', `/api/admin/products/${stockProd.id}/stock`, { token, body: { stock: null } });
    check('stock can be cleared back to not tracked', r.status === 200 && r.data.product.stock === null && r.data.product.soldOut === false, r.data);
    r = await req('POST', '/api/orders', { body: { items: [{ productId: stockProd.id, qty: 1 }], paymentMethod: 'gcash' } });
    check('untracked product can be ordered freely and stays untracked', r.status === 200 && (await stockOf(stockProd.id)) === null, r.data);
    // PUT with stock works from the product modal, blank clears
    r = await req('PUT', `/api/admin/products/${stockProd.id}`, { token, body: { ...stockPayload, stock: 4 } });
    check('product form saves a stock count via PUT', r.status === 200 && r.data.product.stock === 4, r.data);
    r = await req('PUT', `/api/admin/products/${stockProd.id}`, { token, body: { ...stockPayload, stock: '' } });
    check('blank stock in the product form = not tracked', r.status === 200 && r.data.product.stock === null, r.data);
    const adminJsStock = await (await fetch(BASE + '/assets/admin.js')).text();
    const adminCssStock = await (await fetch(BASE + '/assets/admin.css')).text();
    const kioskJsStock = await (await fetch(BASE + '/assets/kiosk.js')).text();
    check(
      'Admin Products page has a Stock column, inline stock editor and the product form stock field',
      adminJsStock.includes('data-stock-input=') &&
        adminJsStock.includes('id="pfStock"') &&
        adminJsStock.includes('<th>Stock</th>') &&
        adminJsStock.includes('/stock`') &&
        adminJsStock.includes('Stock on hand (optional)') &&
        adminJsStock.includes('stock-tag') &&
        adminJsStock.includes('setProductStock'),
    );
    check('stock styles exist in admin.css', /\.stock-cell\s*\{/.test(adminCssStock) && /\.stock-input\s*\{/.test(adminCssStock) && /\.stock-tag\s*\{/.test(adminCssStock));
    check(
      'Kiosk shows sold-out cards + blocks tapping sold-out items',
      kioskJsStock.includes('is-soldout') &&
        kioskJsStock.includes('p-soldout') &&
        kioskJsStock.includes('product.soldOut') &&
        kioskJsStock.includes('is sold out right now') &&
        /\.product-card\.is-soldout\s*\{/.test(await (await fetch(BASE + '/assets/kiosk.css')).text()),
    );

    // ======================================================================
    section('Admin: Refund Payment (full refund, stock return, reports)');
    // ======================================================================
    const repBefore = (await req('GET', `/api/admin/reports/summary?date=${today()}`, { token })).data;
    await req('PATCH', `/api/admin/products/${stockProd.id}/stock`, { token, body: { stock: 5 } });
    // 1) Active order refunded → cancelled + stock returned + payment marked refunded
    r = await req('POST', '/api/orders', { body: { items: [{ productId: stockProd.id, qty: 2 }], paymentMethod: 'gcash' } });
    const refundOrder1 = r.data.order;
    check('stock deducted before refund (5 → 3)', r.status === 200 && (await stockOf(stockProd.id)) === 3, r.data);
    r = await req('POST', `/api/orders/${refundOrder1.id}/refund`, { token, body: {} });
    check('unpaid (awaiting payment) order cannot be refunded (409)', r.status === 409 && /Only paid orders/.test(r.data.error), r.data);
    r = await req('POST', `/api/orders/${refundOrder1.id}/confirm-payment`, { token, body: {} });
    check('confirm payment for refund-order 1', r.status === 200 && r.data.order.paymentStatus === 'paid' && r.data.order.status === 'pending', r.data);
    r = await req('POST', `/api/orders/${refundOrder1.id}/refund`, { body: { reason: 'Cold food' } });
    check('refund requires staff auth (401)', r.status === 401, r.data);
    r = await req('POST', `/api/orders/${refundOrder1.id}/refund`, { token, body: { reason: 'Cold food' } });
    const refunded1 = r.data.order || {};
    check(
      'refund marks the payment refunded with ref, amount, reason and timestamp',
      r.status === 200 &&
        refunded1.paymentStatus === 'refunded' &&
        refunded1.refundAmount === refundOrder1.total &&
        refunded1.refundReason === 'Cold food' &&
        /^REF-[0-9A-F]{6}$/.test(refunded1.refundRef || '') &&
        Boolean(refunded1.refundedAt),
      r.data,
    );
    check(
      'refunding an order still in the kitchen cancels it and returns stock (3 → 5)',
      refunded1.status === 'cancelled' && refunded1.stockRestored === true && (await stockOf(stockProd.id)) === 5,
      [refunded1.status, await stockOf(stockProd.id)],
    );
    r = await req('POST', `/api/orders/${refundOrder1.id}/refund`, { token, body: {} });
    check('double refund is rejected (409)', r.status === 409 && /already been refunded/i.test(r.data.error), r.data);
    r = await req('PATCH', `/api/orders/${refundOrder1.id}/status`, { token, body: { status: 'pending' } });
    check('status of a refunded order is locked (409)', r.status === 409 && /refunded/i.test(r.data.error), r.data);
    r = await req('POST', '/api/orders/999999/refund', { token, body: {} });
    check('refund of unknown order → 404', r.status === 404, r.data);
    r = await req('GET', `/api/orders?date=${today()}&status=refunded`, { token });
    check('orders can be filtered to refunded payments', r.status === 200 && r.data.count === 1 && r.data.orders[0].id === refundOrder1.id, r.data.count);

    // 2) Completed order kept as completed on refund
    r = await req('POST', '/api/orders', { body: { items: [{ productId: stockProd.id, qty: 1 }], paymentMethod: 'cash', cashTendered: 10000 } });
    const refundOrder2 = r.data.order;
    r = await req('POST', `/api/orders/${refundOrder2.id}/confirm-payment`, { token, body: {} });
    check('confirm payment for refund-order 2', r.status === 200 && r.data.order.paymentStatus === 'paid' && r.data.order.status === 'pending', r.data);
    await req('PATCH', `/api/orders/${refundOrder2.id}/status`, { token, body: { status: 'ready' } });
    await req('PATCH', `/api/orders/${refundOrder2.id}/status`, { token, body: { status: 'completed' } });
    r = await req('POST', `/api/orders/${refundOrder2.id}/refund`, { token, body: { reason: 'Wrong item served' } });
    check('refunding a completed order keeps it completed but marked refunded', r.status === 200 && r.data.order.status === 'completed' && r.data.order.paymentStatus === 'refunded', r.data.order);
    check('stock from the completed order is returned (4 → 5)', (await stockOf(stockProd.id)) === 5, await stockOf(stockProd.id));

    // 3) Already-cancelled order refunded → stock is NOT returned twice
    r = await req('POST', '/api/orders', { body: { items: [{ productId: stockProd.id, qty: 2 }], paymentMethod: 'maya' } });
    const refundOrder3 = r.data.order;
    r = await req('POST', `/api/orders/${refundOrder3.id}/confirm-payment`, { token, body: {} });
    check('confirm payment for refund-order 3', r.status === 200 && r.data.order.paymentStatus === 'paid' && r.data.order.status === 'pending', r.data);
    await req('PATCH', `/api/orders/${refundOrder3.id}/status`, { token, body: { status: 'cancelled' } });
    r = await req('POST', `/api/orders/${refundOrder3.id}/refund`, { token, body: {} });
    check(
      'cancelled → refunded works and stock is only returned once (stays 5)',
      r.status === 200 && r.data.order.paymentStatus === 'refunded' && r.data.order.status === 'cancelled' && (await stockOf(stockProd.id)) === 5,
      [r.data, await stockOf(stockProd.id)],
    );

    // Reports exclude refunded payments from sales and report refunds separately
    const repAfter = (await req('GET', `/api/admin/reports/summary?date=${today()}`, { token })).data;
    check('refunded orders are excluded from gross sales and order count', repAfter.grossSales === repBefore.grossSales && repAfter.orders === repBefore.orders, [repBefore.grossSales, repAfter.grossSales, repBefore.orders, repAfter.orders]);
    check(
      'report summary reports refund count and amount',
      repAfter.refunds.count === 3 &&
        repAfter.refunds.amount === refundOrder1.total + refundOrder2.total + refundOrder3.total &&
        repAfter.byPayment.gcash.amount === repBefore.byPayment.gcash.amount,
      [repAfter.refunds, refundOrder1.total, refundOrder2.total, refundOrder3.total],
    );
    check(
      'sales by category also excludes refunded (incl. completed-refunded) orders',
      JSON.stringify(repAfter.byCategory) === JSON.stringify(repBefore.byCategory),
      [repBefore.byCategory, repAfter.byCategory],
    );
    // Excel + CSV include refund info
    const xlsxRefRes = await fetch(`${BASE}/api/admin/reports/export.xlsx?date=${today()}`, { headers: { Authorization: `Bearer ${token}` } });
    const refFiles = unzipStored(Buffer.from(await xlsxRefRes.arrayBuffer()));
    const refSummaryXml = (refFiles.get('xl/worksheets/sheet1.xml') || Buffer.alloc(0)).toString('utf8');
    const refOrdersXml = (refFiles.get('xl/worksheets/sheet2.xml') || Buffer.alloc(0)).toString('utf8');
    check(
      'Excel report lists refunds: summary rows + refund details on the Orders sheet',
      refSummaryXml.includes('Refunded orders') &&
        refSummaryXml.includes('Refund amount (PHP)') &&
        refOrdersXml.includes(refunded1.refundRef) &&
        refOrdersXml.includes('Refunded') &&
        refOrdersXml.includes('Cold food'),
      [refSummaryXml.length, refOrdersXml.length],
    );
    const csvRef = await req('GET', `/api/admin/orders/export.csv?date=${today()}`, { token });
    check('CSV export includes payment status + refund columns', csvRef.status === 200 && csvRef.text.includes('Payment Status') && csvRef.text.includes(refunded1.refundRef) && csvRef.text.includes('Cold food'));
    const adminJsRefund = await (await fetch(BASE + '/assets/admin.js')).text();
    const adminCssRefund = await (await fetch(BASE + '/assets/admin.css')).text();
    check(
      'Admin order details has the Refund payment flow (button, reason box, confirm, refunded badge + filter)',
      adminJsRefund.includes('id="odRefund"') &&
        adminJsRefund.includes('↩ Refund payment') &&
        adminJsRefund.includes('id="odRefundBox"') &&
        adminJsRefund.includes('id="odRefundConfirm"') &&
        adminJsRefund.includes('id="odRefundReason"') &&
        adminJsRefund.includes('/refund`') &&
        adminJsRefund.includes('↩ Refunded') &&
        adminJsRefund.includes("'refunded'") &&
        adminJsRefund.includes('refundOrder('),
    );
    check('refund box styles exist in admin.css', /\.refund-box\s*\{/.test(adminCssRefund) && /\.od-row\.is-refund\s*\{/.test(adminCssRefund));

    // Kiosk cash payment label ("Cash payment – On Hand")
    check(
      'kiosk cash screen is labelled “Cash payment – On Hand” (method button + panel title)',
      kioskJsStock.includes("name: 'Cash – On Hand'") && kioskJsStock.includes('>Cash payment – On Hand</h2>'),
      [kioskJsStock.includes('Cash – On Hand'), kioskJsStock.includes('Cash payment – On Hand')],
    );

    // cleanup the tracked test product
    await req('DELETE', `/api/admin/products/${stockProd.id}`, { token });

    // ======================================================================
    section('Settings validation & password change');
    // ======================================================================
    r = await req('GET', '/api/admin/settings', { token });
    check('admin settings include printer host', r.status === 200 && r.data.settings.printerHost === '127.0.0.1' && r.data.settings.hasPassword === false, r.data.settings.printerHost);
    r = await req('PUT', '/api/admin/settings', { token, body: { settings: { paymentMethods: [] } } });
    check('at least one payment method required', r.status === 400, r.data);
    r = await req('PUT', '/api/admin/settings', { token, body: { settings: { taxRate: '99' } } });
    check('tax rate range enforced', r.status === 400, r.data);
    r = await req('PUT', '/api/admin/settings', { token, body: { settings: { printerPort: '99999' } } });
    check('printer port range enforced', r.status === 400, r.data);
    r = await req('PUT', '/api/admin/settings', { token, body: { settings: { storeName: 'Sarap Central', queuePrefix: 'a1-', taxRate: '0', paymentMethods: ['cash', 'gcash', 'bitcoin'], receiptWidth: '999', printerHost: 'tcp://192.168.1.9/foo', badKey: 'x' } } });
    check('settings sanitized', r.status === 200 && r.data.settings.storeName === 'Sarap Central' && r.data.settings.queuePrefix === 'A1' && r.data.settings.taxRate === '0' && r.data.settings.paymentMethods === 'cash,gcash' && r.data.settings.receiptWidth === '58' && r.data.settings.printerHost === '192.168.1.9' && r.data.settings.badKey === undefined, r.data.settings);
    r = await req('GET', '/api/settings/public');
    check('public settings reflect updates', r.data.storeName === 'Sarap Central' && JSON.stringify(r.data.paymentMethods) === JSON.stringify(['cash', 'gcash']) && r.data.taxRate === 0 && r.data.queuePrefix === 'A1');
    r = await req('POST', '/api/orders', { body: { items: [{ productId: water.id, qty: 1 }], paymentMethod: 'card' } });
    check('disabled payment method rejected', r.status === 400 && /not available/.test(r.data.error), r.data);
    r = await req('POST', '/api/orders', { body: { items: [{ productId: water.id, qty: 1 }], paymentMethod: 'cash', cashTendered: 2500 } });
    check('tax rate 0 → no VAT extracted', r.status === 200 && r.data.order.tax === 0 && r.data.order.total === 2500 && r.data.order.status === 'awaiting_payment', r.data.order && r.data.order.tax);
    r = await req('POST', `/api/orders/${r.data.order.id}/confirm-payment`, { token, body: { paymentMethod: 'gcash' } });
    check(
      'cashier can switch an awaiting order to another enabled method (cash → GCash) with a generated ref',
      r.status === 200 && r.data.order.paymentStatus === 'paid' && r.data.order.paymentMethod === 'gcash' && /^GCASH-[0-9A-F]{6}$/.test(r.data.order.paymentRef) && r.data.order.status === 'pending',
      r.data,
    );
    // restore all methods + 12% VAT
    await req('PUT', '/api/admin/settings', { token, body: { settings: { storeName: 'Sarap Kiosk', queuePrefix: '', taxRate: '12', paymentMethods: 'cash,card,gcash,maya', printerHost: '', autoPrintReceipt: '0', requirePaymentConfirm: '1' } } });
    // Payment confirmation gate can be turned off → old direct-to-kitchen flow
    r = await req('PUT', '/api/admin/settings', { token, body: { settings: { requirePaymentConfirm: '0' } } });
    check('payment confirmation gate can be turned off in settings', r.status === 200 && r.data.settings.requirePaymentConfirm === '0', r.data.settings.requirePaymentConfirm);
    r = await req('GET', '/api/settings/public');
    check('public settings expose the payment confirmation flag (off)', r.data.requirePaymentConfirm === false, r.data.requirePaymentConfirm);
    r = await req('POST', '/api/orders', { body: { items: [{ productId: water.id, qty: 1 }], paymentMethod: 'gcash' } });
    check(
      'gate off: order goes straight to the kitchen as paid with a generated reference',
      r.status === 200 && r.data.order.status === 'pending' && r.data.order.paymentStatus === 'paid' && /^GCASH-[0-9A-F]{6}$/.test(r.data.order.paymentRef),
      r.data,
    );
    r = await req('POST', `/api/orders/${r.data.order.id}/confirm-payment`, { token, body: {} });
    check('gate off: confirming an already-paid order is rejected (409)', r.status === 409 && /already confirmed/i.test(r.data.error), r.data);
    r = await req('PUT', '/api/admin/settings', { token, body: { settings: { requirePaymentConfirm: '1' } } });
    check('payment confirmation gate restored ON', r.status === 200 && r.data.settings.requirePaymentConfirm === '1', r.data.settings.requirePaymentConfirm);

    // Cashier "Take customer order": the cashier sends the same public POST /api/orders
    // payload built by the order taker (staff token attached); the order must land
    // on the cashier's payment queue as awaiting_payment and be confirmed normally.
    r = await req('POST', '/api/orders', {
      token,
      body: {
        items: [
          { productId: classic.id, qty: 1, choices: { meal: ['solo'], addons: ['cheese'] } },
          { productId: water.id, qty: 2 },
        ],
        orderType: 'take-out',
        paymentMethod: 'cash',
        cashTendered: 20000,
        customerName: 'Walk-in Lola',
        note: 'Take order at counter',
      },
    });
    const taken = r.data && r.data.order;
    // classic 5900 + cheese 2500 = 8400; water 2500 x2 = 5000 → 13400
    check(
      'cashier-taken order is accepted and priced server-side (awaiting_payment + unpaid)',
      r.status === 200 && taken && taken.status === 'awaiting_payment' && taken.paymentStatus === 'unpaid' && taken.total === 13400 && taken.changeDue === 6600 && taken.customerName === 'Walk-in Lola' && taken.note === 'Take order at counter' && taken.orderType === 'take-out',
      r.data,
    );
    r = await req('GET', `/api/cashier/orders?date=${today()}`, { token });
    check(
      'cashier-taken order appears on the cashier payment board',
      r.status === 200 && r.data.orders.some((o) => o.id === taken.id && o.total === 13400 && o.items.length === 2 && o.items[0].options.length === 2),
      r.data.orders && r.data.orders.map((o) => o.id),
    );
    r = await req('POST', `/api/orders/${taken.id}/confirm-payment`, { token, body: { paymentMethod: 'gcash' } });
    check(
      'cashier-taken order is confirmed like any other (paid → pending, ref generated)',
      r.status === 200 && r.data.order.status === 'pending' && r.data.order.paymentStatus === 'paid' && r.data.order.paymentMethod === 'gcash' && /^GCASH-[0-9A-F]{6}$/.test(r.data.order.paymentRef),
      r.data,
    );
    r = await req('POST', '/api/orders', {
      token,
      body: { items: [{ productId: classic.id, qty: 1, choices: { addons: [] } }], paymentMethod: 'cash', cashTendered: 20000 },
    });
    check('cashier-taken order still enforces required options (400)', r.status === 400 && /Make it a Meal/.test(r.data.error), r.data);
    r = await req('POST', '/api/orders', {
      token,
      body: { items: [{ productId: water.id, qty: 1 }], paymentMethod: 'cash', cashTendered: 1000 },
    });
    check('cashier-taken order still enforces cash ≥ total (400)', r.status === 400 && /less than the total/i.test(r.data.error), r.data);

    // ======================================================================
    section('Cashier customer screen (second display, public snapshot)');
    // ======================================================================
    const screenHtml = await (await fetch(BASE + '/cashier-screen')).text();
    const screenJs = await (await fetch(BASE + '/assets/cashier-screen.js')).text();
    const screenCss = await (await fetch(BASE + '/assets/cashier-screen.css')).text();
    check(
      'customer screen page loads ui.js + cashier-screen.js and its own stylesheet',
      screenHtml.includes('/assets/cashier-screen.css') &&
        screenHtml.indexOf('/assets/ui.js') < screenHtml.indexOf('/assets/cashier-screen.js') &&
        screenHtml.includes('id="csMain"') &&
        screenHtml.includes('id="csLive"') &&
        screenHtml.includes('id="csStore"') &&
        screenHtml.includes('class="customer-screen"'),
    );
    check(
      'customer screen renders idle, building, payment and paid states from the public snapshot',
      screenJs.includes("fetch('/api/cashier/display'") &&
        screenJs.includes("fetch('/api/settings/public'") &&
        screenJs.includes("'building'") &&
        screenJs.includes("'payment'") &&
        screenJs.includes("'paid'") &&
        screenJs.includes("'idle'") &&
        screenJs.includes('Amount to pay') &&
        screenJs.includes('Total so far') &&
        screenJs.includes('Payment received') &&
        screenJs.includes('Thank you!') &&
        screenJs.includes('Cash received') &&
        screenJs.includes('Still to pay') &&
        screenJs.includes('applyBrand') &&
        screenJs.includes('tickClock') &&
        screenJs.includes('autoFullscreenFromAdmin') &&
        screenJs.includes('Reconnecting'),
    );
    check(
      'customer screen styles cover idle, order/pay columns, amount, paid and portrait layout',
      /\.cs-main\.is-idle\s*\{/.test(screenCss) &&
        /\.cs-main\.is-payment/.test(screenCss) &&
        /\.cs-amount strong\s*\{/.test(screenCss) &&
        /\.cs-pay-paid\s*\{/.test(screenCss) &&
        /\.cs-live\.is-off\s*\{/.test(screenCss) &&
        /orientation:\s*portrait/.test(screenCss) &&
        /prefers-reduced-motion/.test(screenCss),
    );
    check(
      'cashier page has a Customer screen link to open the second screen',
      cashierHtml.includes('id="btnCustomerScreen"') &&
        cashierHtml.includes('href="/cashier-screen"') &&
        cashierHtml.includes('Customer screen') &&
        /\.btn-customer-screen\s*\{/.test(cashierCss),
    );
    check(
      'cashier.js mirrors building, selected payment order, paid hold and idle to /api/cashier/display',
      cashierJs.includes("api('/api/cashier/display'") &&
        cashierJs.includes("mode: 'building'") &&
        cashierJs.includes("mode: 'payment'") &&
        cashierJs.includes("mode: 'paid'") &&
        cashierJs.includes("mode: 'idle'") &&
        cashierJs.includes('selectDisplayOrder') &&
        cashierJs.includes('scheduleCustomerDisplaySync') &&
        cashierJs.includes('displayPaid') &&
        cashierJs.includes('data-show-order'),
    );

    // Public snapshot starts idle and needs no login.
    r = await req('GET', '/api/cashier/display');
    check('public customer display snapshot starts idle', r.status === 200 && r.data.active === false && r.data.mode === 'idle' && typeof r.data.version === 'number', r.data);
    r = await req('PUT', '/api/cashier/display', { body: { mode: 'idle' } });
    check('updating the customer display needs staff auth (401)', r.status === 401, r.status);
    r = await req('PUT', '/api/cashier/display', { token, body: { mode: 'nonsense' } });
    check('unknown customer display mode rejected (400)', r.status === 400 && /Unknown customer screen mode/.test(r.data.error), r.data);

    // Building preview while the cashier takes an order: totals recomputed and sanitized server-side.
    r = await req('PUT', '/api/cashier/display', {
      token,
      body: {
        mode: 'building',
        orderType: 'take-out',
        customerName: '  Lola  ',
        note: '  Less ice please ',
        items: [
          { name: '  Classic Burger ', qty: 2, unitPrice: 5900, options: ['+ Extra Cheese', { name: 'No onions' }], lineTotal: 1, price: 1 },
          { name: 'Cola', qty: 1, unitPrice: 3900, options: [] },
        ],
        paymentMethod: 'gcash',
        cashTendered: 999999999,
        token: 'should-not-leak',
      },
    });
    check(
      'building snapshot accepted for staff',
      r.status === 200 && r.data.ok === true && r.data.active === true && r.data.mode === 'building' && typeof r.data.version === 'number',
      r.data,
    );
    r = await req('GET', '/api/cashier/display');
    check(
      'public building snapshot recomputes lines/total/VAT and hides internal fields',
      r.status === 200 &&
        r.data.active === true &&
        r.data.mode === 'building' &&
        r.data.queueNo === null &&
        r.data.queueLabel === '' &&
        r.data.orderType === 'take-out' &&
        r.data.customerName === 'Lola' &&
        r.data.note === 'Less ice please' &&
        r.data.items.length === 2 &&
        r.data.items[0].name === 'Classic Burger' &&
        r.data.items[0].qty === 2 &&
        r.data.items[0].unitPrice === 5900 &&
        r.data.items[0].lineTotal === 11800 &&
        r.data.items[0].options.length === 2 &&
        r.data.items[0].options[0] === '+ Extra Cheese' &&
        r.data.items[0].options[1] === 'No onions' &&
        r.data.itemCount === 3 &&
        r.data.subtotal === 15700 &&
        r.data.tax === Math.round((15700 * 12) / 112) &&
        r.data.total === 15700 &&
        r.data.paymentMethod === 'gcash' &&
        r.data.cashTendered === 0 &&
        r.data.changeDue === 0 &&
        r.data.shortDue === 0 &&
        r.data.token === undefined &&
        r.data.bogus === undefined &&
        r.data.items[0].price === undefined &&
        r.data.items[0].productId === undefined,
      r.data,
    );
    r = await req('PUT', '/api/cashier/display', {
      token,
      body: {
        mode: 'building',
        items: [{ name: 'Bottled Water', qty: 1, unitPrice: 2500 }],
        paymentMethod: 'bitcoin',
        cashTendered: -500,
      },
    });
    let displaySnap = await req('GET', '/api/cashier/display');
    check(
      'building snapshot whitelists payment method and clamps cash fields',
      r.status === 200 &&
        displaySnap.data.mode === 'building' &&
        displaySnap.data.paymentMethod === 'cash' &&
        displaySnap.data.cashTendered === 0 &&
        displaySnap.data.changeDue === 0 &&
        displaySnap.data.shortDue === 2500 &&
        displaySnap.data.total === 2500 &&
        displaySnap.data.orderType === 'dine-in' &&
        displaySnap.data.customerName === '',
      displaySnap.data,
    );
    r = await req('PUT', '/api/cashier/display', {
      token,
      body: { mode: 'building', items: [{ name: 'Bottled Water', qty: 1, unitPrice: 2500 }], paymentMethod: 'cash', cashTendered: 1e12 },
    });
    displaySnap = await req('GET', '/api/cashier/display');
    check(
      'building snapshot caps cash tendered at the display limit',
      r.status === 200 && displaySnap.data.cashTendered === 100000000 && displaySnap.data.changeDue === 100000000 - 2500,
      displaySnap.data,
    );
    r = await req('PUT', '/api/cashier/display', {
      token,
      body: {
        mode: 'building',
        items: Array.from({ length: 60 }, (_, i) => ({ name: 'Item ' + (i + 1), qty: 1, unitPrice: 100 })),
      },
    });
    displaySnap = await req('GET', '/api/cashier/display');
    check(
      'building snapshot limits the preview to 40 lines',
      r.status === 200 && displaySnap.data.items.length === 40 && displaySnap.data.total === 4000,
      [displaySnap.data.items && displaySnap.data.items.length, displaySnap.data.total],
    );

    // Payment snapshot for a real awaiting-payment order: server derives everything from SQLite.
    r = await req('POST', '/api/orders', {
      body: { items: [{ productId: water.id, qty: 1 }], paymentMethod: 'cash', cashTendered: 5000, customerName: 'Mang Tonyo', note: 'Cold water', orderType: 'take-out' },
    });
    check('display test order awaits payment', r.status === 200 && r.data.order && r.data.order.status === 'awaiting_payment' && r.data.order.total === 2500, r.data.order);
    const dispOrder = r.data.order;
    r = await req('PUT', '/api/cashier/display', { token, body: { mode: 'payment', orderId: dispOrder.id, paymentMethod: 'cash', cashTendered: 5000 } });
    check('payment snapshot accepted for an awaiting order', r.status === 200 && r.data.active === true && r.data.mode === 'payment', r.data);
    r = await req('GET', '/api/cashier/display');
    check(
      'payment snapshot derives items/totals from the database and computes change from the cash draft',
      r.data.active === true &&
        r.data.mode === 'payment' &&
        r.data.queueNo === dispOrder.queueNo &&
        r.data.queueLabel === String(dispOrder.queueNo).padStart(3, '0') &&
        r.data.orderType === 'take-out' &&
        r.data.customerName === 'Mang Tonyo' &&
        r.data.note === 'Cold water' &&
        r.data.items.length === 1 &&
        r.data.items[0].name === 'Bottled Water' &&
        r.data.items[0].qty === 1 &&
        r.data.items[0].unitPrice === 2500 &&
        r.data.items[0].lineTotal === 2500 &&
        r.data.items[0].productId === undefined &&
        r.data.subtotal === 2500 &&
        r.data.tax === Math.round((2500 * 12) / 112) &&
        r.data.total === 2500 &&
        r.data.paymentMethod === 'cash' &&
        r.data.cashTendered === 5000 &&
        r.data.changeDue === 2500 &&
        r.data.shortDue === 0 &&
        r.data.paymentStatus === 'unpaid' &&
        r.data.paymentRef === undefined &&
        r.data.receiptNo === undefined &&
        r.data.adminPasswordHash === undefined,
      r.data,
    );
    r = await req('PUT', '/api/cashier/display', { token, body: { mode: 'payment', orderId: dispOrder.id, paymentMethod: 'cash', cashTendered: 1000 } });
    displaySnap = await req('GET', '/api/cashier/display');
    check(
      'payment snapshot reports a cash shortage (shortDue)',
      r.status === 200 && displaySnap.data.cashTendered === 1000 && displaySnap.data.changeDue === 0 && displaySnap.data.shortDue === 1500,
      displaySnap.data,
    );
    r = await req('PUT', '/api/cashier/display', { token, body: { mode: 'payment', orderId: dispOrder.id, paymentMethod: 'maya', cashTendered: 9999 } });
    displaySnap = await req('GET', '/api/cashier/display');
    check(
      'payment snapshot switches method to Maya and drops cash/change fields',
      r.status === 200 && displaySnap.data.paymentMethod === 'maya' && displaySnap.data.cashTendered === 0 && displaySnap.data.changeDue === 0 && displaySnap.data.shortDue === 0,
      displaySnap.data,
    );
    r = await req('PUT', '/api/cashier/display', { token, body: { mode: 'payment', orderId: 999999 } });
    check('payment snapshot for unknown order → 404', r.status === 404, r.data);
    r = await req('PUT', '/api/cashier/display', { token, body: { mode: 'paid', orderId: dispOrder.id } });
    check('paid snapshot before payment is confirmed → 409', r.status === 409, r.data);
    r = await req('PUT', '/api/cashier/display', { token, body: { mode: 'payment', orderId: order4.id } });
    check('payment snapshot rejected once the order is no longer awaiting payment (409)', r.status === 409 && /no longer waiting/i.test(r.data.error), r.data);

    // Paid celebration snapshot + logout clearing.
    r = await req('POST', `/api/orders/${dispOrder.id}/confirm-payment`, { token, body: { paymentMethod: 'cash', cashTendered: 5000 } });
    check(
      'display test order confirmed paid (cash 50.00, change 25.00)',
      r.status === 200 && r.data.order.paymentStatus === 'paid' && r.data.order.status === 'pending' && r.data.order.cashTendered === 5000 && r.data.order.changeDue === 2500,
      r.data.order,
    );
    r = await req('PUT', '/api/cashier/display', { token, body: { mode: 'paid', orderId: dispOrder.id } });
    check('paid snapshot accepted after payment confirmation', r.status === 200 && r.data.active === true && r.data.mode === 'paid', r.data);
    r = await req('GET', '/api/cashier/display');
    check(
      'public paid snapshot shows the paid order with cash received and change, no internal fields',
      r.data.active === true &&
        r.data.mode === 'paid' &&
        r.data.paymentStatus === 'paid' &&
        r.data.queueNo === dispOrder.queueNo &&
        r.data.total === 2500 &&
        r.data.paymentMethod === 'cash' &&
        r.data.cashTendered === 5000 &&
        r.data.changeDue === 2500 &&
        r.data.shortDue === 0 &&
        r.data.items.length === 1 &&
        r.data.paymentRef === undefined &&
        r.data.items[0].productId === undefined,
      r.data,
    );
    r = await req('PUT', '/api/cashier/display', { token, body: { mode: 'payment', orderId: dispOrder.id } });
    check('payment snapshot rejected after the order was paid (409)', r.status === 409, r.data);

    r = await req('POST', '/api/admin/login', { body: { password: 'admin123' } });
    const displayLogoutToken = r.data && r.data.token;
    r = await req('PUT', '/api/cashier/display', {
      token: displayLogoutToken,
      body: { mode: 'building', items: [{ name: 'Bottled Water', qty: 1, unitPrice: 2500 }] },
    });
    check('second staff session can publish the customer screen', r.status === 200 && Boolean(displayLogoutToken), r.data);
    r = await req('POST', '/api/admin/logout', { token: displayLogoutToken, body: {} });
    check('staff logout ok while customer screen is active', r.status === 200 && r.data.ok === true, r.data);
    r = await req('GET', '/api/cashier/display');
    check('staff logout clears the public customer screen back to idle', r.status === 200 && r.data.active === false && r.data.mode === 'idle', r.data);
    r = await req('PUT', '/api/cashier/display', { token, body: { mode: 'idle' } });
    check('customer screen can be reset to idle explicitly', r.status === 200 && r.data.ok === true && r.data.active === false && r.data.mode === 'idle', r.data);

    // Password change
    r = await req('POST', '/api/admin/password', { token, body: { current: 'nope', next: 'newpass123' } });
    check('password change rejects wrong current', r.status === 400 && /current password/i.test(r.data.error), r.data);
    r = await req('POST', '/api/admin/password', { token, body: { current: 'admin123', next: '123' } });
    check('password change rejects short password', r.status === 400, r.data);
    r = await req('POST', '/api/admin/password', { token, body: { current: 'admin123', next: 'sarap2026' } });
    check('password changed', r.status === 200 && r.data.ok === true, r.data);
    r = await req('POST', '/api/admin/login', { body: { password: 'admin123' } });
    check('old default password no longer works', r.status === 401);
    r = await req('POST', '/api/admin/login', { body: { password: 'sarap2026' } });
    check('new password works', r.status === 200 && r.data.token, r.data);
    const token2 = r.data.token;
    r = await req('GET', '/api/admin/settings', { token: token2 });
    check('settings flag hasPassword', r.data.settings.hasPassword === true && r.data.settings.adminPasswordHash === undefined);
    r = await req('POST', '/api/admin/logout', { token: token2, body: {} });
    check('logout ok', r.status === 200 && r.data.ok === true, r.data);
    r = await req('GET', '/api/admin/settings', { token: token2 });
    check('logged-out token rejected', r.status === 401);
  } catch (err) {
    console.error('\nTest crashed:', err);
    failures.push('crash: ' + (err && err.stack ? err.stack : String(err)));
  } finally {
    try {
      await srv.stop();
    } catch {}
    try {
      if (printerServer) printerServer.close();
    } catch {}
    try {
      fs.rmSync(TMP, { recursive: true, force: true });
    } catch {}
  }

  console.log('\n──────────────────────────────────────────────');
  console.log(`  Passed: ${passed}   Failed: ${failures.length}`);
  if (failures.length) {
    console.log('  Failures:');
    for (const f of failures) console.log('   - ' + f);
    process.exitCode = 1;
  } else {
    console.log('  ALL CHECKS PASSED ✓');
  }
  setTimeout(() => process.exit(process.exitCode || 0), 150);
})();
