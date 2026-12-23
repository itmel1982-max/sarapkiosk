'use strict';

// ---------------------------------------------------------------------------
// Sarap Kiosk — tiny zero-dependency Excel (.xlsx) writer + daily sales report
//
// An .xlsx file is a ZIP archive of XML parts. We only need a handful of
// parts (workbook, styles, worksheets) and entries are stored uncompressed
// (ZIP method 0), so no external library is required.
// ---------------------------------------------------------------------------

const COL_LETTERS = (() => {
  const out = [];
  for (let i = 0; i < 16384; i += 1) {
    let n = i + 1;
    let s = '';
    while (n > 0) {
      const rem = (n - 1) % 26;
      s = String.fromCharCode(65 + rem) + s;
      n = Math.floor((n - 1) / 26);
    }
    out.push(s);
  }
  return out;
})();

function colName(index) {
  return COL_LETTERS[index] || `C${index + 1}`;
}

// XML 1.0 escaping + remove characters that are not allowed in XML.
function xmlEsc(value) {
  return String(value == null ? '' : value)
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

// Cell styles shared with styles.xml below.
const STYLES = { default: 0, header: 1, money: 2, int: 3, bold: 4, title: 5 };

const STYLES_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<fonts count="4">
<font><sz val="11"/><name val="Calibri"/><family val="2"/></font>
<font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/><family val="2"/></font>
<font><b/><sz val="11"/><color rgb="FF7C2D12"/><name val="Calibri"/><family val="2"/></font>
<font><b/><sz val="15"/><color rgb="FF9A3412"/><name val="Calibri"/><family val="2"/></font>
</fonts>
<fills count="3">
<fill><patternFill patternType="none"/></fill>
<fill><patternFill patternType="gray125"/></fill>
<fill><patternFill patternType="solid"><fgColor rgb="FFC2410C"/><bgColor indexed="64"/></patternFill></fill>
</fills>
<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>
<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
<cellXfs count="6">
<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
<xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>
<xf numFmtId="4" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
<xf numFmtId="3" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
<xf numFmtId="0" fontId="2" fillId="0" borderId="0" xfId="0" applyFont="1"/>
<xf numFmtId="0" fontId="3" fillId="0" borderId="0" xfId="0" applyFont="1"/>
</cellXfs>
<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>
</styleSheet>`;

function cellXml(cell, ref) {
  if (cell === null || cell === undefined || cell === '') return '';
  let value = cell;
  let style = 'default';
  if (typeof cell === 'object') {
    value = cell.v;
    style = cell.style || 'default';
    if (value === null || value === undefined || value === '') return '';
  }
  const s = STYLES[style] || 0;
  const sAttr = s ? ` s="${s}"` : '';
  if (typeof value === 'number' && Number.isFinite(value)) {
    return `<c r="${ref}"${sAttr}><v>${value}</v></c>`;
  }
  if (typeof value === 'boolean') {
    return `<c r="${ref}"${sAttr} t="b"><v>${value ? 1 : 0}</v></c>`;
  }
  const text = String(value);
  const space = /^\s|\s$/.test(text) ? ' xml:space="preserve"' : '';
  return `<c r="${ref}" t="inlineStr"${sAttr}><is><t${space}>${xmlEsc(text)}</t></is></c>`;
}

function sheetXml(sheet) {
  const rows = Array.isArray(sheet.rows) ? sheet.rows : [];
  const cols = Array.isArray(sheet.cols) ? sheet.cols : [];
  const freeze = Boolean(sheet.freezeHeader) && rows.length > 1;
  const parts = ['<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'];
  parts.push('<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">');
  if (freeze) {
    parts.push('<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>');
  }
  if (cols.length) {
    parts.push('<cols>');
    cols.forEach((w, i) => {
      const width = Math.max(6, Math.min(60, Number(w) || 12));
      parts.push(`<col min="${i + 1}" max="${i + 1}" width="${width}" customWidth="1"/>`);
    });
    parts.push('</cols>');
  }
  parts.push('<sheetData>');
  rows.forEach((row, r) => {
    const rowNo = r + 1;
    const cells = (Array.isArray(row) ? row : [row]).map((cell, c) => cellXml(cell, `${colName(c)}${rowNo}`)).join('');
    if (!cells) return;
    const isHeader = r === 0 && sheet.freezeHeader;
    parts.push(`<row r="${rowNo}"${isHeader ? ' ht="22" customHeight="1"' : ''}>${cells}</row>`);
  });
  parts.push('</sheetData></worksheet>');
  return parts.join('');
}

function sheetName(name, index, used) {
  let base = String(name || `Sheet${index + 1}`)
    .replace(/[\[\]:*?/\\]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 31) || `Sheet${index + 1}`;
  let final = base;
  let n = 2;
  while (used.has(final.toLowerCase())) {
    const suffix = ` (${n})`;
    final = base.slice(0, 31 - suffix.length) + suffix;
    n += 1;
  }
  used.add(final.toLowerCase());
  return final;
}

function buildXlsx(sheets) {
  const source = Array.isArray(sheets) ? sheets : sheets && Array.isArray(sheets.sheets) ? sheets.sheets : [];
  const list = source.filter(Boolean);
  if (!list.length) throw new Error('At least one sheet is required.');
  const used = new Set();
  const names = list.map((s, i) => sheetName(s.name, i, used));

  const contentTypes = [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">',
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>',
    '<Default Extension="xml" ContentType="application/xml"/>',
    '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>',
    '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>',
  ];
  const workbookSheets = [];
  const workbookRels = [];
  list.forEach((sheet, i) => {
    contentTypes.push(
      `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`,
    );
    workbookSheets.push(`<sheet name="${xmlEsc(names[i])}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`);
    workbookRels.push(
      `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`,
    );
  });
  contentTypes.push('</Types>');

  const workbookXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
<sheets>${workbookSheets.join('')}</sheets>
</workbook>`;

  const stylesRelId = `rId${list.length + 1}`;
  workbookRels.push(
    `<Relationship Id="${stylesRelId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>`,
  );
  const workbookRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${workbookRels.join('')}</Relationships>`;

  const rootRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`;

  const entries = [
    { name: '[Content_Types].xml', data: Buffer.from(contentTypes.join(''), 'utf8') },
    { name: '_rels/.rels', data: Buffer.from(rootRelsXml, 'utf8') },
    { name: 'xl/workbook.xml', data: Buffer.from(workbookXml, 'utf8') },
    { name: 'xl/_rels/workbook.xml.rels', data: Buffer.from(workbookRelsXml, 'utf8') },
    { name: 'xl/styles.xml', data: Buffer.from(STYLES_XML, 'utf8') },
  ];
  list.forEach((sheet, i) => {
    entries.push({ name: `xl/worksheets/sheet${i + 1}.xml`, data: Buffer.from(sheetXml(sheet), 'utf8') });
  });
  return zipStored(entries);
}

// ---------------------------------------------------------------------------
// Minimal ZIP writer (stored entries, CRC-32)
// ---------------------------------------------------------------------------
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function zipStored(entries) {
  const localChunks = [];
  const centralChunks = [];
  let offset = 0;
  const DOS_TIME = 0;
  const DOS_DATE = 0x21; // 1980-01-01
  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const data = entry.data;
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(0, 8); // stored
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    localChunks.push(local, nameBuf, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(DOS_TIME, 12);
    central.writeUInt16LE(DOS_DATE, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30); // extra length
    central.writeUInt16LE(0, 32); // comment length
    central.writeUInt16LE(0, 34); // disk number
    central.writeUInt16LE(0, 36); // internal attrs
    central.writeUInt32LE(0, 38); // external attrs
    central.writeUInt32LE(offset, 42);
    centralChunks.push(central, nameBuf);

    offset += local.length + nameBuf.length + data.length;
  }
  const centralBuf = Buffer.concat(centralChunks);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...localChunks, centralBuf, eocd]);
}

// ---------------------------------------------------------------------------
// Daily sales report workbook (based on the selected report date)
// ---------------------------------------------------------------------------
const PAYMENT_LABELS = { cash: 'Cash', card: 'Card', gcash: 'GCash', maya: 'Maya' };
const STATUS_LABELS = {
  awaiting_payment: 'Awaiting Payment',
  pending: 'Pending',
  preparing: 'Preparing',
  ready: 'Ready',
  completed: 'Completed',
  cancelled: 'Cancelled',
};
const ORDER_TYPE_LABELS = { 'dine-in': 'Dine-in', 'take-out': 'Take-out' };

function money(cents) {
  return { v: (Number(cents) || 0) / 100, style: 'money' };
}
function count(n) {
  return { v: Number(n) || 0, style: 'int' };
}
function headerRow(labels) {
  return labels.map((label) => ({ v: label, style: 'header' }));
}

function hourLabel(h) {
  const suffix = h < 12 ? 'AM' : 'PM';
  const base = h % 12 === 0 ? 12 : h % 12;
  return `${base}:00 ${suffix}`;
}

function buildDailyReportXlsx({ date, store, summary, orders, generatedAt }) {
  const s = summary || {};
  const list = Array.isArray(orders) ? orders.slice().sort((a, b) => a.id - b.id) : [];
  const sc = s.statusCounts || {};
  const byPayment = s.byPayment || {};
  const paymentKeys = Object.keys(PAYMENT_LABELS).filter((k) => byPayment[k]);
  const gross = s.grossSales || 0;
  const tax = s.tax || 0;
  const net = gross - tax;
  const refunds = s.refunds || { count: 0, amount: 0 };
  const gen = generatedAt || new Date().toISOString();

  // ---- Sheet 1: Sales Summary -------------------------------------------
  const summaryRows = [
    [{ v: `${store.storeName || 'Sarap Kiosk'} — Daily Sales Report`, style: 'title' }],
    [{ v: 'Store', style: 'bold' }, store.storeName || ''],
    [{ v: 'Address', style: 'bold' }, store.storeAddress || ''],
    [{ v: 'TIN', style: 'bold' }, store.storeTin || ''],
    [{ v: 'Report date', style: 'bold' }, date],
    [{ v: 'Generated', style: 'bold' }, gen],
    [],
    headerRow(['Metric', 'Value']),
    ['Gross sales (PHP)', money(gross)],
    ['VAT included (PHP)', money(tax)],
    ['Net of VAT (PHP)', money(net)],
    ['Orders (excluding cancelled)', count(s.orders)],
    ['Cancelled orders', count(s.cancelled)],
    ['Average ticket (PHP)', money(s.avgTicket)],
    ['Items sold', count(s.itemsSold)],
    ['Awaiting payment orders', count(sc.awaiting_payment)],
    ['Pending orders', count(sc.pending)],
    ['Preparing orders', count(sc.preparing)],
    ['Ready orders', count(sc.ready)],
    ['Completed orders', count(sc.completed)],
    ['Refunded orders', count(refunds.count)],
    ['Refund amount (PHP)', money(refunds.amount)],
    [],
    [{ v: 'Sales by payment method', style: 'bold' }],
    headerRow(['Payment method', 'Orders', 'Amount (PHP)']),
  ];
  let payCount = 0;
  let payAmount = 0;
  for (const key of paymentKeys) {
    const entry = byPayment[key] || { count: 0, amount: 0 };
    payCount += entry.count;
    payAmount += entry.amount;
    summaryRows.push([PAYMENT_LABELS[key] || key, count(entry.count), money(entry.amount)]);
  }
  summaryRows.push([{ v: 'Total', style: 'bold' }, { v: payCount, style: 'int' }, { v: payAmount / 100, style: 'money' }]);
  summaryRows.push([]);
  summaryRows.push([{ v: 'Sales by category', style: 'bold' }]);
  summaryRows.push(headerRow(['Category', 'Qty sold', 'Sales (PHP)']));
  let catQty = 0;
  let catSales = 0;
  for (const c of s.byCategory || []) {
    catQty += c.qty;
    catSales += c.sales;
    summaryRows.push([c.name, count(c.qty), money(c.sales)]);
  }
  summaryRows.push([{ v: 'Total', style: 'bold' }, { v: catQty, style: 'int' }, { v: catSales / 100, style: 'money' }]);
  summaryRows.push([]);
  summaryRows.push([{ v: 'Top products', style: 'bold' }]);
  summaryRows.push(headerRow(['Product', 'Qty sold', 'Sales (PHP)']));
  for (const p of s.topProducts || []) summaryRows.push([p.name, count(p.qty), money(p.sales)]);

  // ---- Sheet 2: Orders ---------------------------------------------------
  const orderRows = [
    headerRow([
      'Receipt No', 'Queue No', 'Date', 'Time', 'Status', 'Order Type', 'Customer', 'Payment Method',
      'Payment Ref', 'Items', 'Subtotal (PHP)', 'VAT (PHP)', 'Total (PHP)', 'Cash Tendered (PHP)',
      'Change (PHP)', 'Note', 'Payment Status', 'Refund Ref', 'Refunded At', 'Refund Amount (PHP)', 'Refund Reason',
    ]),
  ];
  for (const o of list) {
    const items = (o.items || [])
      .map((it) => {
        const opt = (it.options || []).map((x) => x.name).join('; ');
        return `${it.qty}x ${it.name}${opt ? ` (${opt})` : ''}`;
      })
      .join(' | ');
    orderRows.push([
      o.receiptNo,
      count(o.queueNo),
      o.orderDate,
      String(o.createdAt || '').slice(11, 19),
      STATUS_LABELS[o.status] || o.status,
      ORDER_TYPE_LABELS[o.orderType] || o.orderType,
      o.customerName || '',
      PAYMENT_LABELS[o.paymentMethod] || o.paymentMethod,
      o.paymentRef || '',
      items,
      money(o.subtotal),
      money(o.tax),
      money(o.total),
      money(o.cashTendered),
      money(o.changeDue),
      o.note || '',
      o.paymentStatus === 'refunded' ? 'Refunded' : 'Paid',
      o.refundRef || '',
      o.refundedAt || '',
      money(o.refundAmount || 0),
      o.refundReason || '',
    ]);
  }

  // ---- Sheet 3: Order Items ---------------------------------------------
  const itemRows = [
    headerRow([
      'Receipt No', 'Queue No', 'Date', 'Time', 'Order Status', 'Product', 'Options', 'Qty',
      'Unit Price (PHP)', 'Line Total (PHP)',
    ]),
  ];
  for (const o of list) {
    for (const it of o.items || []) {
      const opt = (it.options || [])
        .map((x) => `${x.name}${x.price ? ` (+${(x.price / 100).toFixed(2)})` : ''}`)
        .join('; ');
      itemRows.push([
        o.receiptNo,
        count(o.queueNo),
        o.orderDate,
        String(o.createdAt || '').slice(11, 19),
        STATUS_LABELS[o.status] || o.status,
        it.name,
        opt,
        count(it.qty),
        money(it.unitPrice),
        money(it.lineTotal),
      ]);
    }
  }

  // ---- Sheet 4: Hourly Sales --------------------------------------------
  const hourlyRows = [headerRow(['Hour', 'Orders', 'Sales (PHP)'])];
  let hourOrders = 0;
  let hourSales = 0;
  for (const h of s.hourly || []) {
    hourOrders += h.orders || 0;
    hourSales += h.sales || 0;
    hourlyRows.push([hourLabel(Number(h.hour) || 0), count(h.orders), money(h.sales)]);
  }
  hourlyRows.push([{ v: 'Total', style: 'bold' }, { v: hourOrders, style: 'int' }, { v: hourSales / 100, style: 'money' }]);

  return buildXlsx({
    sheets: [
      { name: 'Sales Summary', cols: [34, 23, 17], rows: summaryRows },
      {
        name: 'Orders',
        cols: [18, 9, 11, 9, 11, 10, 18, 14, 20, 42, 13, 11, 12, 15, 11, 26, 13, 16, 18, 16, 30],
        rows: orderRows,
        freezeHeader: true,
      },
      {
        name: 'Order Items',
        cols: [18, 9, 11, 9, 11, 28, 38, 6, 14, 14],
        rows: itemRows,
        freezeHeader: true,
      },
      { name: 'Hourly Sales', cols: [12, 10, 14], rows: hourlyRows, freezeHeader: true },
    ],
  });
}

module.exports = { buildXlsx, buildDailyReportXlsx, zipStored, crc32 };
