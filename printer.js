'use strict';

// ---------------------------------------------------------------------------
// ESC/POS receipt + kitchen ticket builder and network (LAN/Wi-Fi) sender.
// Works with standard 58 mm (32-col) and 80 mm (48-col) thermal printers that
// listen on a raw TCP port (usually 9100). When no printer host is configured,
// the kiosk falls back to the browser's Print button (window.print()).
// ---------------------------------------------------------------------------

const net = require('node:net');

const ESC = 0x1b;
const GS = 0x1d;
const LF = 0x0a;

// ESC/POS printers expect single-byte code pages. Keep text ASCII-safe.
function ascii(value) {
  return String(value == null ? '' : value)
    .replace(/₱/g, 'PHP ')
    .replace(/[–—]/g, '-')
    .replace(/[“”]/g, '"')
    .replace(/[‘’]/g, "'")
    .replace(/•/g, '*')
    .replace(/…/g, '...')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\x20-\x7e\n]/g, '');
}

function money(cents) {
  const n = Math.round(Number(cents) || 0);
  const sign = n < 0 ? '-' : '';
  const abs = Math.abs(n);
  const whole = Math.floor(abs / 100)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${sign}${whole}.${String(abs % 100).padStart(2, '0')}`;
}

class Ticket {
  constructor(width) {
    this.width = width;
    this.chunks = [];
  }

  raw(...bytes) {
    this.chunks.push(Buffer.from(bytes));
    return this;
  }

  text(str = '') {
    this.chunks.push(Buffer.from(ascii(str) + '\n', 'ascii'));
    return this;
  }

  init() {
    return this.raw(ESC, 0x40);
  }

  align(mode) {
    // 'left' | 'center' | 'right'
    const n = mode === 'center' ? 1 : mode === 'right' ? 2 : 0;
    return this.raw(ESC, 0x61, n);
  }

  bold(on) {
    return this.raw(ESC, 0x45, on ? 1 : 0);
  }

  size(wide, tall = wide) {
    return this.raw(GS, 0x21, (wide ? 0x10 : 0) | (tall ? 0x01 : 0));
  }

  feed(n = 1) {
    for (let i = 0; i < n; i += 1) this.raw(LF);
    return this;
  }

  cut() {
    return this.raw(GS, 0x56, 66, 0);
  }

  drawerKick() {
    return this.raw(ESC, 0x70, 0, 25, 250);
  }

  rule(char = '-') {
    return this.text(char.repeat(this.width));
  }

  center(text, opts = {}) {
    this.align('center');
    if (opts.bold) this.bold(true);
    if (opts.size) this.size(opts.size, opts.size);
    for (const line of wrap(text, this.width)) this.text(line);
    if (opts.size) this.size(false);
    if (opts.bold) this.bold(false);
    this.align('left');
    return this;
  }

  // Left label + right-aligned value on the same line (wraps label if needed).
  pair(left, right, opts = {}) {
    const r = String(right);
    const room = Math.max(8, this.width - r.length - 1);
    const lines = wrap(left, room);
    lines.forEach((line, i) => {
      if (i < lines.length - 1) {
        this.text(line);
      } else {
        const gap = Math.max(1, this.width - line.length - r.length);
        this.text(line + ' '.repeat(gap) + r);
      }
    });
    if (opts.bold) {
      /* bold handled by caller */
    }
    return this;
  }

  toBuffer() {
    return Buffer.concat(this.chunks);
  }
}

function wrap(text, width) {
  const clean = String(text == null ? '' : text).trim();
  if (!clean) return [''];
  const words = ascii(clean).split(/\s+/);
  const lines = [];
  let line = '';
  for (const word of words) {
    if (!line.length) {
      line = word;
    } else if (line.length + 1 + word.length <= width) {
      line += ' ' + word;
    } else {
      lines.push(line);
      line = word;
    }
    while (line.length > width) {
      lines.push(line.slice(0, width));
      line = line.slice(width);
    }
  }
  if (line) lines.push(line);
  return lines.length ? lines : [''];
}

function columns(settings) {
  return String(settings.receiptWidth) === '80' ? 48 : 32;
}

function paymentLabel(method) {
  return { cash: 'CASH', card: 'CARD', gcash: 'GCASH', maya: 'MAYA' }[method] || String(method || '').toUpperCase();
}

function orderTypeLabel(type) {
  return type === 'take-out' ? 'TAKE-OUT' : 'DINE-IN';
}

function timeOnly(dateTime) {
  return String(dateTime || '').slice(11, 16);
}

function queueText(order, settings) {
  return `${settings.queuePrefix || ''}${String(order.queueNo).padStart(3, '0')}`;
}

function appendItems(t, order, { showPrices }) {
  for (const item of order.items) {
    if (showPrices) {
      t.pair(`${item.qty}x ${item.name}`, money(item.lineTotal));
    } else {
      t.bold(true);
      t.text(`${item.qty}x ${item.name}`);
      t.bold(false);
    }
    for (const opt of item.options || []) {
      const delta = showPrices ? ` +${money(opt.price)}` : '';
      for (const line of wrap(`   + ${opt.name}${delta}`, t.width)) t.text(line);
    }
  }
}

function buildKitchenTicket(order, settings) {
  const w = columns(settings);
  const t = new Ticket(w);
  t.init();
  t.center('KITCHEN TICKET', { bold: true });
  t.rule('=');
  t.align('center');
  t.text('QUEUE');
  t.size(true, true);
  t.text(queueText(order, settings));
  t.size(false);
  t.align('left');
  t.rule('=');
  t.pair('Order', `#${order.id}`);
  t.pair('Type', orderTypeLabel(order.orderType));
  t.pair('Time', `${String(order.createdAt).slice(5, 10)} ${timeOnly(order.createdAt)}`);
  if (order.paymentStatus === 'paid') {
    t.pair('Payment', `${paymentLabel(order.paymentMethod)} (PAID)`);
  } else {
    t.pair('Payment', `${paymentLabel(order.paymentMethod)} (UNPAID)`);
  }
  t.rule();
  appendItems(t, order, { showPrices: false });
  t.rule();
  if (order.note) {
    t.bold(true);
    t.text('NOTE:');
    t.bold(false);
    for (const line of wrap(order.note, w)) t.text(line);
    t.rule();
  }
  if (order.orderType === 'dine-in') {
    t.center('SERVE ON TRAY - DINE-IN', { bold: true });
  } else {
    t.center('PACK FOR TAKE-OUT', { bold: true });
  }
  t.feed(2);
  t.cut();
  return t.toBuffer();
}

function buildCustomerReceipt(order, settings, { includeDrawer = false } = {}) {
  const w = columns(settings);
  const t = new Ticket(w);
  t.init();
  t.center(settings.storeName || 'Sarap Kiosk', { bold: true, size: true });
  if (settings.storeAddress) {
    for (const line of wrap(settings.storeAddress, w)) t.center(line);
  }
  if (settings.storeTin) t.center(`TIN: ${settings.storeTin}`);
  if (settings.receiptHeader) {
    t.rule();
    for (const line of wrap(settings.receiptHeader, w)) t.center(line);
  }
  t.rule();
  t.align('center');
  t.text('YOUR ORDER NUMBER');
  t.size(true, true);
  t.text(queueText(order, settings));
  t.size(false);
  t.align('left');
  t.rule();
  t.pair('Receipt', order.receiptNo);
  t.pair('Date', String(order.createdAt).slice(0, 16));
  t.pair('Type', orderTypeLabel(order.orderType));
  t.pair('Payment', paymentLabel(order.paymentMethod));
  if (order.paymentRef && order.paymentRef !== 'CASH') t.pair('Ref', order.paymentRef);
  t.rule();
  appendItems(t, order, { showPrices: true });
  t.rule();
  t.pair('Subtotal', money(order.subtotal));
  if (order.tax > 0) {
    const rate = Number(settings.taxRate) || 0;
    t.pair('VATable Sale', money(order.subtotal - order.tax));
    t.pair(`VAT (${rate}%)`, money(order.tax));
  }
  t.bold(true);
  t.pair('TOTAL', `PHP ${money(order.total)}`);
  t.bold(false);
  if (order.paymentMethod === 'cash') {
    t.pair('Cash', money(order.cashTendered));
    t.pair('Change', money(order.changeDue));
  }
  t.rule();
  if (order.note) {
    for (const line of wrap(`Note: ${order.note}`, w)) t.text(line);
    t.rule();
  }
  if (settings.receiptFooter) {
    for (const line of wrap(settings.receiptFooter, w)) t.center(line);
  }
  t.center('Thank You Come Again!', { bold: true });
  t.center('This serves as your sales invoice.', {});
  t.feed(2);
  t.cut();
  if (includeDrawer) t.drawerKick();
  return t.toBuffer();
}

function buildTestTicket(settings) {
  const t = new Ticket(columns(settings));
  t.init();
  t.center(settings.storeName || 'Sarap Kiosk', { bold: true });
  t.rule('=');
  t.center('PRINTER TEST - OK', { bold: true });
  t.text(`Date: ${new Date().toLocaleString('en-PH')}`);
  t.text(`Width: ${columns(settings)} columns (${settings.receiptWidth || '58'}mm)`);
  t.rule();
  t.center('Kiosk -> LAN/Wi-Fi -> Thermal Printer');
  t.feed(2);
  t.cut();
  return t.toBuffer();
}

// ---------------------------------------------------------------------------
// Network sending
// ---------------------------------------------------------------------------
function sendBytes(host, port, bytes, timeoutMs = 2500) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const socket = net.createConnection({ host: String(host), port: Number(port) || 9100 });
    const done = (err) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      if (err) reject(err);
      else resolve();
    };
    socket.setTimeout(timeoutMs);
    socket.on('connect', () => {
      socket.write(bytes, (err) => {
        if (err) return done(err);
        socket.end();
      });
    });
    socket.on('timeout', () => done(new Error(`Printer ${host}:${port} did not respond in time.`)));
    socket.on('error', (err) => done(err));
    socket.on('close', () => done());
  });
}

async function sendJobs(settings, jobs) {
  const host = String(settings.printerHost || '').trim();
  const port = Number(settings.printerPort) || 9100;
  if (!host) return { configured: false, results: [] };
  const results = [];
  for (const job of jobs) {
    try {
      await sendBytes(host, port, job.bytes);
      results.push({ kind: job.kind, ok: true });
    } catch (error) {
      results.push({ kind: job.kind, ok: false, error: error.message || String(error) });
    }
  }
  return { configured: true, results };
}

/**
 * Build the print jobs for a new order based on settings.
 * Returns [] when no network printer host is configured.
 */
function jobsForOrder(order, settings) {
  if (!String(settings.printerHost || '').trim()) return [];
  const jobs = [];
  if (settings.printKitchenTicket !== '0') {
    jobs.push({ kind: 'kitchen', bytes: buildKitchenTicket(order, settings) });
  }
  if (settings.printCustomerReceipt !== '0') {
    const includeDrawer = order.paymentMethod === 'cash' && settings.cashDrawer !== '0';
    jobs.push({ kind: 'receipt', bytes: buildCustomerReceipt(order, settings, { includeDrawer }) });
  } else if (order.paymentMethod === 'cash' && settings.cashDrawer !== '0') {
    // Drawer-only pulse when receipts are disabled but the drawer is enabled.
    const t = new Ticket(columns(settings));
    t.init().drawerKick();
    jobs.push({ kind: 'drawer', bytes: t.toBuffer() });
  }
  return jobs;
}

/** Print an order; never throws — returns a compact status string for storage. */
async function printOrder(order, settings) {
  const jobs = jobsForOrder(order, settings);
  if (!jobs.length) return { configured: false, info: '' };
  const { results } = await sendJobs(settings, jobs);
  const info = results.map((r) => `${r.kind}:${r.ok ? 'ok' : 'fail'}`).join(',');
  return { configured: true, info, results };
}

async function printReceiptForOrder(order, settings) {
  const host = String(settings.printerHost || '').trim();
  if (!host) throw Object.assign(new Error('No network printer configured. Use the browser Print button instead.'), { status: 400 });
  const bytes = buildCustomerReceipt(order, settings, {
    includeDrawer: order.paymentMethod === 'cash' && settings.cashDrawer !== '0',
  });
  await sendBytes(host, Number(settings.printerPort) || 9100, bytes);
  return true;
}

async function printerTest(settings) {
  const host = String(settings.printerHost || '').trim();
  if (!host) throw Object.assign(new Error('Set a printer IP address / hostname first.'), { status: 400 });
  await sendBytes(host, Number(settings.printerPort) || 9100, buildTestTicket(settings));
  return true;
}

module.exports = {
  Ticket,
  ascii,
  money,
  wrap,
  buildKitchenTicket,
  buildCustomerReceipt,
  buildTestTicket,
  sendBytes,
  printOrder,
  printReceiptForOrder,
  printerTest,
  jobsForOrder,
};
