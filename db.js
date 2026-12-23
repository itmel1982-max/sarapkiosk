'use strict';

// ---------------------------------------------------------------------------
// Sarap Kiosk — data layer (Node built-in SQLite, no external dependencies)
// Money is stored as integer centavos (PHP 59.00 -> 5900).
// ---------------------------------------------------------------------------

const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

let db = null;

const DEFAULT_SETTINGS = {
  storeName: 'Sarap Kiosk',
  storeAddress: 'Unit 12, Mabuhay Plaza, Quezon City',
  storeTin: '000-000-000-000',
  storeLogo: '',
  tagline: 'Sarap ng pagkain, mabilis na order!',
  receiptHeader: 'Salamat po sa pag-order!',
  receiptFooter: 'Please present your receipt when your number is called.',
  receiptWidth: '58',
  autoPrintReceipt: '0',
  printCustomerReceipt: '1',
  printKitchenTicket: '1',
  printerHost: '',
  printerPort: '9100',
  cashDrawer: '1',
  requirePaymentConfirm: '1',
  queuePrefix: '',
  taxRate: '12',
  paymentMethods: 'cash,card,gcash,maya',
  gcashPayee: 'Sarap Kiosk *0917 000 0000',
  mayaPayee: 'Sarap Kiosk *0917 000 0000',
  adminPasswordHash: '',
};

function localDate(d = new Date()) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${dd}`;
}

function localDateTime(d = new Date()) {
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${localDate(d)} ${hh}:${mm}:${ss}`;
}

// ---------------------------------------------------------------------------
// Password hashing (scrypt) for the admin / staff login
// ---------------------------------------------------------------------------
function hashPassword(password) {
  const salt = crypto.randomBytes(12).toString('hex');
  const hash = crypto.scryptSync(String(password), salt, 32).toString('hex');
  return `scrypt$${salt}$${hash}`;
}

function verifyPassword(password, stored) {
  if (!stored) return String(password) === 'admin123';
  const parts = String(stored).split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  try {
    const expected = Buffer.from(parts[2], 'hex');
    const actual = crypto.scryptSync(String(password), parts[1], expected.length);
    return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Seed menu (categories, products, and customization option groups)
// ---------------------------------------------------------------------------
const SEED = [
  {
    name: 'Burgers',
    emoji: '🍔',
    products: [
      {
        name: 'Classic Burger',
        description: '100% beef patty, lettuce, tomato, onion and our signature sauce.',
        price: 5900,
        image: '/assets/foods/classic-burger.svg',
        badge: 'Bestseller',
        options: [
          {
            id: 'meal',
            name: 'Make it a Meal',
            type: 'single',
            required: true,
            choices: [
              { id: 'solo', name: 'Solo (burger only)', price: 0 },
              { id: 'meal-fries', name: 'With Fries & Drink', price: 7500 },
            ],
          },
          {
            id: 'addons',
            name: 'Add-ons',
            type: 'multi',
            required: false,
            max: 4,
            choices: [
              { id: 'cheese', name: 'Extra Cheese', price: 2500 },
              { id: 'bacon', name: 'Bacon Strip', price: 3500 },
              { id: 'patty', name: 'Extra Beef Patty', price: 6000 },
            ],
          },
        ],
      },
      {
        name: 'Cheeseburger',
        description: 'Juicy beef patty with melted cheddar, pickles and ketchup-mayo.',
        price: 7500,
        image: '/assets/foods/cheeseburger.svg',
        badge: '',
        options: [
          {
            id: 'meal',
            name: 'Make it a Meal',
            type: 'single',
            required: true,
            choices: [
              { id: 'solo', name: 'Solo (burger only)', price: 0 },
              { id: 'meal-fries', name: 'With Fries & Drink', price: 7500 },
            ],
          },
          {
            id: 'addons',
            name: 'Add-ons',
            type: 'multi',
            required: false,
            max: 4,
            choices: [
              { id: 'cheese', name: 'Extra Cheese', price: 2500 },
              { id: 'bacon', name: 'Bacon Strip', price: 3500 },
              { id: 'patty', name: 'Extra Beef Patty', price: 6000 },
            ],
          },
        ],
      },
      {
        name: 'Double Cheeseburger',
        description: 'Two beef patties, double cheddar and all the fixings.',
        price: 12500,
        image: '/assets/foods/double-cheeseburger.svg',
        badge: 'Hungry Size',
        options: [
          {
            id: 'meal',
            name: 'Make it a Meal',
            type: 'single',
            required: true,
            choices: [
              { id: 'solo', name: 'Solo (burger only)', price: 0 },
              { id: 'meal-fries', name: 'With Fries & Drink', price: 7500 },
            ],
          },
          {
            id: 'addons',
            name: 'Add-ons',
            type: 'multi',
            required: false,
            max: 4,
            choices: [
              { id: 'cheese', name: 'Extra Cheese', price: 2500 },
              { id: 'bacon', name: 'Bacon Strip', price: 3500 },
              { id: 'patty', name: 'Extra Beef Patty', price: 6000 },
            ],
          },
        ],
      },
      {
        name: 'Spicy Chicken Sandwich',
        description: 'Crispy chicken fillet with spicy mayo and crunchy slaw.',
        price: 9900,
        image: '/assets/foods/spicy-chicken-sandwich.svg',
        badge: 'Spicy',
        options: [
          {
            id: 'spice',
            name: 'Spice Level',
            type: 'single',
            required: true,
            choices: [
              { id: 'mild', name: 'Mild', price: 0 },
              { id: 'extra', name: 'Extra Spicy', price: 0 },
            ],
          },
          {
            id: 'meal',
            name: 'Make it a Meal',
            type: 'single',
            required: true,
            choices: [
              { id: 'solo', name: 'Solo (sandwich only)', price: 0 },
              { id: 'meal-fries', name: 'With Fries & Drink', price: 7500 },
            ],
          },
          {
            id: 'addons',
            name: 'Add-ons',
            type: 'multi',
            required: false,
            max: 3,
            choices: [
              { id: 'cheese', name: 'Cheese Slice', price: 2500 },
              { id: 'slaw', name: 'Extra Coleslaw', price: 1500 },
            ],
          },
        ],
      },
    ],
  },
  {
    name: 'Chicken',
    emoji: '🍗',
    products: [
      {
        name: 'Fried Chicken 1 pc',
        description: 'Crispy fried chicken with rice, gravy and a drink.',
        price: 7900,
        image: '/assets/foods/fried-chicken.svg',
        badge: 'Bestseller',
        options: [
          {
            id: 'addons',
            name: 'Add-ons',
            type: 'multi',
            required: false,
            max: 3,
            choices: [
              { id: 'gravy', name: 'Extra Gravy', price: 1500 },
              { id: 'rice', name: 'Extra Rice', price: 2000 },
              { id: 'cheese-dip', name: 'Cheese Dip', price: 2500 },
            ],
          },
        ],
      },
      {
        name: 'Fried Chicken 2 pcs',
        description: 'Two pieces of crispy fried chicken with rice, gravy and a drink.',
        price: 14900,
        image: '/assets/foods/fried-chicken.svg',
        badge: 'Value',
        options: [
          {
            id: 'addons',
            name: 'Add-ons',
            type: 'multi',
            required: false,
            max: 4,
            choices: [
              { id: 'gravy', name: 'Extra Gravy', price: 1500 },
              { id: 'rice', name: 'Extra Rice', price: 2000 },
              { id: 'cheese-dip', name: 'Cheese Dip', price: 2500 },
            ],
          },
        ],
      },
      {
        name: 'Chicken Tenders (4 pcs)',
        description: 'Golden chicken tenders with your choice of dip.',
        price: 11900,
        image: '/assets/foods/chicken-tenders.svg',
        badge: '',
        options: [
          {
            id: 'dip',
            name: 'Choose your Dip',
            type: 'single',
            required: true,
            choices: [
              { id: 'gravy', name: 'Gravy', price: 0 },
              { id: 'bbq', name: 'BBQ', price: 1000 },
              { id: 'ranch', name: 'Ranch', price: 1000 },
              { id: 'cheese', name: 'Cheese Dip', price: 1500 },
            ],
          },
          {
            id: 'addons',
            name: 'Add-ons',
            type: 'multi',
            required: false,
            max: 3,
            choices: [
              { id: 'rice', name: 'Extra Rice', price: 2000 },
              { id: 'fries', name: 'Side of Fries', price: 4500 },
            ],
          },
        ],
      },
      {
        name: 'Chicken Bucket (6 pcs)',
        description: 'Six pieces of crispy fried chicken, perfect for sharing.',
        price: 39900,
        image: '/assets/foods/chicken-bucket.svg',
        badge: 'Good for Sharing',
        options: [
          {
            id: 'addons',
            name: 'Add-ons',
            type: 'multi',
            required: false,
            max: 4,
            choices: [
              { id: 'gravy', name: 'Extra Gravy', price: 1500 },
              { id: 'rice', name: 'Extra Rice', price: 2000 },
            ],
          },
        ],
      },
    ],
  },
  {
    name: 'Fries',
    emoji: '🍟',
    products: [
      {
        name: 'Regular Fries',
        description: 'Golden, crisp and lightly salted fries.',
        price: 4500,
        image: '/assets/foods/fries.svg',
        badge: 'Bestseller',
        options: [
          {
            id: 'size',
            name: 'Size',
            type: 'single',
            required: true,
            choices: [
              { id: 'regular', name: 'Regular', price: 0 },
              { id: 'large', name: 'Large', price: 2500 },
            ],
          },
          {
            id: 'addons',
            name: 'Add-ons',
            type: 'multi',
            required: false,
            max: 3,
            choices: [
              { id: 'cheese-sauce', name: 'Cheese Sauce', price: 2000 },
              { id: 'sour-cream', name: 'Sour Cream', price: 1500 },
            ],
          },
        ],
      },
      {
        name: 'Loaded Fries',
        description: 'Fries smothered in cheese sauce, bacon bits and spring onions.',
        price: 9500,
        image: '/assets/foods/loaded-fries.svg',
        badge: 'Must Try',
        options: [
          {
            id: 'addons',
            name: 'Add-ons',
            type: 'multi',
            required: false,
            max: 3,
            choices: [
              { id: 'cheese-sauce', name: 'Extra Cheese Sauce', price: 2000 },
              { id: 'bacon', name: 'Extra Bacon Bits', price: 2500 },
            ],
          },
        ],
      },
      {
        name: 'Curly Fries',
        description: 'Seasoned curly fries with a crunchy coating.',
        price: 6500,
        image: '/assets/foods/curly-fries.svg',
        badge: '',
        options: [
          {
            id: 'size',
            name: 'Size',
            type: 'single',
            required: true,
            choices: [
              { id: 'regular', name: 'Regular', price: 0 },
              { id: 'large', name: 'Large', price: 2500 },
            ],
          },
          {
            id: 'addons',
            name: 'Add-ons',
            type: 'multi',
            required: false,
            max: 3,
            choices: [
              { id: 'cheese-dip', name: 'Cheese Dip', price: 2000 },
            ],
          },
        ],
      },
    ],
  },
  {
    name: 'Drinks',
    emoji: '🥤',
    products: [
      {
        name: 'Cola',
        description: 'Ice-cold cola — the classic partner for every meal.',
        price: 3900,
        image: '/assets/foods/cola.svg',
        badge: 'Bestseller',
        options: [
          {
            id: 'size',
            name: 'Size',
            type: 'single',
            required: true,
            choices: [
              { id: 'regular', name: 'Regular', price: 0 },
              { id: 'large', name: 'Large', price: 2000 },
            ],
          },
          {
            id: 'ice',
            name: 'Ice',
            type: 'single',
            required: true,
            choices: [
              { id: 'normal', name: 'Normal Ice', price: 0 },
              { id: 'less', name: 'Less Ice', price: 0 },
              { id: 'no', name: 'No Ice', price: 0 },
            ],
          },
        ],
      },
      {
        name: 'Iced Tea',
        description: 'House-brewed iced tea with a hint of lemon.',
        price: 4500,
        image: '/assets/foods/iced-tea.svg',
        badge: '',
        options: [
          {
            id: 'size',
            name: 'Size',
            type: 'single',
            required: true,
            choices: [
              { id: 'regular', name: 'Regular', price: 0 },
              { id: 'large', name: 'Large', price: 2000 },
            ],
          },
          {
            id: 'ice',
            name: 'Ice',
            type: 'single',
            required: true,
            choices: [
              { id: 'normal', name: 'Normal Ice', price: 0 },
              { id: 'less', name: 'Less Ice', price: 0 },
              { id: 'no', name: 'No Ice', price: 0 },
            ],
          },
        ],
      },
      {
        name: 'Lemonade',
        description: 'Fresh, tangy lemonade served ice cold.',
        price: 4900,
        image: '/assets/foods/lemonade.svg',
        badge: 'Refreshing',
        options: [
          {
            id: 'size',
            name: 'Size',
            type: 'single',
            required: true,
            choices: [
              { id: 'regular', name: 'Regular', price: 0 },
              { id: 'large', name: 'Large', price: 2000 },
            ],
          },
          {
            id: 'ice',
            name: 'Ice',
            type: 'single',
            required: true,
            choices: [
              { id: 'normal', name: 'Normal Ice', price: 0 },
              { id: 'less', name: 'Less Ice', price: 0 },
              { id: 'no', name: 'No Ice', price: 0 },
            ],
          },
        ],
      },
      {
        name: 'Bottled Water',
        description: '500 mL purified drinking water.',
        price: 2500,
        image: '/assets/foods/water.svg',
        badge: '',
        options: [],
      },
    ],
  },
  {
    name: 'Desserts',
    emoji: '🍨',
    products: [
      {
        name: 'Hot Fudge Sundae',
        description: 'Creamy vanilla sundae with warm chocolate fudge.',
        price: 4500,
        image: '/assets/foods/sundae.svg',
        badge: 'Bestseller',
        options: [
          {
            id: 'addons',
            name: 'Add-ons',
            type: 'multi',
            required: false,
            max: 3,
            choices: [
              { id: 'fudge', name: 'Extra Fudge', price: 1500 },
              { id: 'nuts', name: 'Crushed Nuts', price: 1000 },
              { id: 'cherry', name: 'Extra Cherry', price: 500 },
            ],
          },
        ],
      },
      {
        name: 'Chocolate Float',
        description: 'Cola float topped with a scoop of vanilla ice cream.',
        price: 7500,
        image: '/assets/foods/float.svg',
        badge: '',
        options: [
          {
            id: 'addons',
            name: 'Add-ons',
            type: 'multi',
            required: false,
            max: 2,
            choices: [
              { id: 'scoop', name: 'Extra Scoop', price: 2500 },
              { id: 'fudge', name: 'Fudge Drizzle', price: 1500 },
            ],
          },
        ],
      },
      {
        name: 'Peach Mango Pie',
        description: 'Flaky golden pie filled with sweet peach-mango filling.',
        price: 4900,
        image: '/assets/foods/pie.svg',
        badge: '',
        options: [],
      },
      {
        name: 'Halo-Halo',
        description: 'Shaved ice, milk, sweet beans, leche flan and ube halaya.',
        price: 9900,
        image: '/assets/foods/halo-halo.svg',
        badge: 'Pinoy Classic',
        options: [
          {
            id: 'addons',
            name: 'Add-ons',
            type: 'multi',
            required: false,
            max: 2,
            choices: [
              { id: 'flan', name: 'Extra Leche Flan', price: 2500 },
              { id: 'ube', name: 'Extra Ube Halaya', price: 2000 },
              { id: 'ice-cream', name: 'Extra Ice Cream Scoop', price: 3000 },
            ],
          },
        ],
      },
    ],
  },
];

// ---------------------------------------------------------------------------
// Schema + seed
// ---------------------------------------------------------------------------
function openDb(dbPath) {
  if (dbPath !== ':memory:') fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  db.exec(`
    CREATE TABLE IF NOT EXISTS categories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      emoji TEXT NOT NULL DEFAULT '',
      sort INTEGER NOT NULL DEFAULT 0,
      active INTEGER NOT NULL DEFAULT 1
    );
    CREATE TABLE IF NOT EXISTS products (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      category_id INTEGER NOT NULL REFERENCES categories(id) ON DELETE RESTRICT,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      price INTEGER NOT NULL,
      image TEXT NOT NULL DEFAULT '',
      badge TEXT NOT NULL DEFAULT '',
      available INTEGER NOT NULL DEFAULT 1,
      stock INTEGER,
      options TEXT NOT NULL DEFAULT '[]',
      sort INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      queue_no INTEGER NOT NULL,
      order_date TEXT NOT NULL,
      receipt_no TEXT NOT NULL UNIQUE,
      order_type TEXT NOT NULL DEFAULT 'dine-in',
      status TEXT NOT NULL DEFAULT 'pending',
      payment_method TEXT NOT NULL,
      payment_status TEXT NOT NULL DEFAULT 'paid',
      payment_ref TEXT NOT NULL DEFAULT '',
      refunded_at TEXT,
      refund_reason TEXT NOT NULL DEFAULT '',
      refund_amount INTEGER NOT NULL DEFAULT 0,
      refund_ref TEXT NOT NULL DEFAULT '',
      stock_restored INTEGER NOT NULL DEFAULT 0,
      cash_tendered INTEGER NOT NULL DEFAULT 0,
      change_due INTEGER NOT NULL DEFAULT 0,
      subtotal INTEGER NOT NULL,
      tax INTEGER NOT NULL DEFAULT 0,
      total INTEGER NOT NULL,
      customer_name TEXT NOT NULL DEFAULT '',
      note TEXT NOT NULL DEFAULT '',
      print_info TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      ready_at TEXT,
      completed_at TEXT
    );
    CREATE TABLE IF NOT EXISTS order_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
      product_id INTEGER,
      name TEXT NOT NULL,
      image TEXT NOT NULL DEFAULT '',
      unit_price INTEGER NOT NULL,
      qty INTEGER NOT NULL,
      options_json TEXT NOT NULL DEFAULT '[]',
      line_total INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_orders_date ON orders(order_date);
    CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status);
    CREATE INDEX IF NOT EXISTS idx_items_order ON order_items(order_id);
  `);

  // Lightweight migrations for databases created by older versions of the kiosk.
  const productCols = db.prepare('PRAGMA table_info(products)').all().map((c) => c.name);
  if (!productCols.includes('stock')) db.exec('ALTER TABLE products ADD COLUMN stock INTEGER');
  const orderCols = db.prepare('PRAGMA table_info(orders)').all().map((c) => c.name);
  const addOrderCol = (name, ddl) => {
    if (!orderCols.includes(name)) db.exec(`ALTER TABLE orders ADD COLUMN ${name} ${ddl}`);
  };
  addOrderCol('refunded_at', 'TEXT');
  addOrderCol('refund_reason', "TEXT NOT NULL DEFAULT ''");
  addOrderCol('refund_amount', 'INTEGER NOT NULL DEFAULT 0');
  addOrderCol('refund_ref', "TEXT NOT NULL DEFAULT ''");
  addOrderCol('stock_restored', 'INTEGER NOT NULL DEFAULT 0');

  const count = db.prepare('SELECT COUNT(*) AS n FROM categories').get().n;
  if (Number(count) === 0) seedMenu();
  for (const [key, value] of Object.entries(DEFAULT_SETTINGS)) {
    if (key === 'adminPasswordHash') continue;
    db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)').run(key, value);
  }
  return db;
}

function seedMenu() {
  const now = localDateTime();
  const insCat = db.prepare('INSERT INTO categories (name, emoji, sort, active) VALUES (?, ?, ?, 1)');
  const insProd = db.prepare(
    `INSERT INTO products (category_id, name, description, price, image, badge, available, options, sort, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`,
  );
  db.exec('BEGIN');
  try {
    SEED.forEach((cat, ci) => {
      const catId = Number(insCat.run(cat.name, cat.emoji, ci).lastInsertRowid);
      cat.products.forEach((p, pi) => {
        insProd.run(
          catId,
          p.name,
          p.description,
          p.price,
          p.image,
          p.badge || '',
          JSON.stringify(p.options || []),
          pi,
          now,
          now,
        );
      });
    });
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------
function getSettings() {
  const rows = db.prepare('SELECT key, value FROM settings').all();
  const out = { ...DEFAULT_SETTINGS };
  for (const row of rows) out[row.key] = row.value;
  return out;
}

function getSetting(key) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? row.value : DEFAULT_SETTINGS[key];
}

function setSetting(key, value) {
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(
    key,
    String(value),
  );
}

function publicSettings() {
  const s = getSettings();
  const enabled = String(s.paymentMethods || '')
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);
  const printerConfigured = Boolean(String(s.printerHost || '').trim());
  return {
    storeName: s.storeName,
    storeAddress: s.storeAddress,
    storeLogo: s.storeLogo || '',
    tagline: s.tagline,
    receiptHeader: s.receiptHeader,
    receiptFooter: s.receiptFooter,
    receiptWidth: s.receiptWidth,
    taxRate: Number(s.taxRate) || 0,
    queuePrefix: s.queuePrefix || '',
    paymentMethods: enabled,
    gcashPayee: s.gcashPayee,
    mayaPayee: s.mayaPayee,
    printerConfigured,
    // When no network printer is configured, the kiosk opens the browser print
    // dialog for the receipt automatically after the order is placed.
    autoPrintBrowser: s.autoPrintReceipt === '1' && !printerConfigured,
    cashDrawer: s.cashDrawer !== '0',
    // When ON, new orders wait for the cashier to confirm payment before they
    // appear on the Kitchen Display (status "awaiting_payment").
    requirePaymentConfirm: s.requirePaymentConfirm !== '0',
  };
}

// ---------------------------------------------------------------------------
// Categories + products
// ---------------------------------------------------------------------------
function rowCategory(row) {
  return {
    id: Number(row.id),
    name: row.name,
    emoji: row.emoji,
    sort: Number(row.sort),
    active: Boolean(row.active),
    productCount: row.product_count != null ? Number(row.product_count) : undefined,
  };
}

function parseOptions(raw) {
  try {
    const parsed = JSON.parse(raw || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function rowProduct(row) {
  return {
    id: Number(row.id),
    categoryId: Number(row.category_id),
    name: row.name,
    description: row.description,
    price: Number(row.price),
    image: row.image,
    badge: row.badge,
    available: Boolean(row.available),
    // stock: null = not tracked (unlimited); a whole number = units on hand.
    stock: row.stock == null ? null : Number(row.stock),
    soldOut: row.stock != null && Number(row.stock) <= 0,
    options: parseOptions(row.options),
    sort: Number(row.sort),
  };
}

function listCategories({ all = false } = {}) {
  const rows = db
    .prepare(
      `SELECT c.*, (SELECT COUNT(*) FROM products p WHERE p.category_id = c.id) AS product_count
       FROM categories c ${all ? '' : 'WHERE c.active = 1'} ORDER BY c.sort, c.id`,
    )
    .all();
  return rows.map(rowCategory);
}

function saveCategory({ id, name, emoji, sort, active }) {
  if (!name || !String(name).trim()) throw httpError(400, 'Category name is required.');
  if (id) {
    db.prepare('UPDATE categories SET name = ?, emoji = ?, sort = ?, active = ? WHERE id = ?').run(
      String(name).trim(),
      String(emoji || ''),
      Number(sort) || 0,
      active === false || active === 0 ? 0 : 1,
      Number(id),
    );
    return getCategory(Number(id));
  }
  const info = db
    .prepare('INSERT INTO categories (name, emoji, sort, active) VALUES (?, ?, ?, ?)')
    .run(String(name).trim(), String(emoji || ''), Number(sort) || 0, active === false || active === 0 ? 0 : 1);
  return getCategory(Number(info.lastInsertRowid));
}

function getCategory(id) {
  const row = db.prepare('SELECT * FROM categories WHERE id = ?').get(Number(id));
  return row ? rowCategory(row) : null;
}

function deleteCategory(id) {
  const used = Number(db.prepare('SELECT COUNT(*) AS n FROM products WHERE category_id = ?').get(Number(id)).n);
  if (used > 0) throw httpError(409, `Category still has ${used} product(s). Move or delete them first.`);
  const info = db.prepare('DELETE FROM categories WHERE id = ?').run(Number(id));
  if (!info.changes) throw httpError(404, 'Category not found.');
}

function validateOptions(options) {
  if (options == null) return [];
  if (!Array.isArray(options)) throw httpError(400, 'Options must be a JSON array of groups.');
  const seenGroups = new Set();
  return options.map((g, gi) => {
    if (!g || typeof g !== 'object') throw httpError(400, `Option group #${gi + 1} is invalid.`);
    const id = String(g.id || `group-${gi + 1}`).trim();
    if (!id || seenGroups.has(id)) throw httpError(400, `Option group id "${id}" is missing or duplicated.`);
    seenGroups.add(id);
    const type = g.type === 'multi' ? 'multi' : 'single';
    const name = String(g.name || '').trim();
    if (!name) throw httpError(400, `Option group "${id}" needs a name.`);
    if (!Array.isArray(g.choices) || g.choices.length === 0) throw httpError(400, `Option group "${name}" needs at least one choice.`);
    const seenChoices = new Set();
    const choices = g.choices.map((c, ci) => {
      const cid = String((c && c.id) || `choice-${ci + 1}`).trim();
      if (!cid || seenChoices.has(cid)) throw httpError(400, `Choice id "${cid}" is missing or duplicated in "${name}".`);
      seenChoices.add(cid);
      const cname = String((c && c.name) || '').trim();
      if (!cname) throw httpError(400, `Every choice in "${name}" needs a name.`);
      const price = Math.round(Number(c.price) || 0);
      if (price < 0) throw httpError(400, `Choice price in "${name}" cannot be negative.`);
      return { id: cid, name: cname, price };
    });
    const out = {
      id,
      name,
      type,
      required: type === 'single' ? g.required !== false : Boolean(g.required),
      choices,
    };
    if (type === 'multi') {
      const max = Math.round(Number(g.max) || 0);
      out.max = max > 0 ? Math.min(max, choices.length) : choices.length;
    }
    return out;
  });
}

function listProducts({ all = false, categoryId = null } = {}) {
  let sql = `SELECT p.* FROM products p JOIN categories c ON c.id = p.category_id`;
  const where = [];
  const params = [];
  if (!all) {
    where.push('c.active = 1', 'p.available = 1');
  }
  if (categoryId) {
    where.push('p.category_id = ?');
    params.push(Number(categoryId));
  }
  if (where.length) sql += ' WHERE ' + where.join(' AND ');
  sql += ' ORDER BY c.sort, c.id, p.sort, p.id';
  return db.prepare(sql).all(...params).map(rowProduct);
}

function getProduct(id) {
  const row = db.prepare('SELECT * FROM products WHERE id = ?').get(Number(id));
  return row ? rowProduct(row) : null;
}

// Stock: null means "not tracked" (unlimited). Any whole number 0..999999 is a
// real stock count; 0 marks the item as sold out on the kiosk.
function normalizeStock(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > 999999) {
    throw httpError(400, 'Stock must be a whole number of 0 or more — or leave it blank for not tracked.');
  }
  return n;
}

function saveProduct(payload = {}) {
  const id = payload.id ? Number(payload.id) : null;
  const name = String(payload.name || '').trim();
  if (!name) throw httpError(400, 'Product name is required.');
  const categoryId = Number(payload.categoryId);
  if (!getCategory(categoryId)) throw httpError(400, 'Choose a valid category.');
  const price = Math.round(Number(payload.price));
  if (!Number.isFinite(price) || price <= 0) throw httpError(400, 'Price must be greater than zero.');
  const options = validateOptions(payload.options === undefined ? [] : payload.options);
  const hasStockField = Object.prototype.hasOwnProperty.call(payload, 'stock');
  const stock = hasStockField ? normalizeStock(payload.stock) : null;
  const now = localDateTime();
  const fields = [
    categoryId,
    name,
    String(payload.description || '').trim(),
    price,
    String(payload.image || '').trim(),
    String(payload.badge || '').trim(),
    payload.available === false || payload.available === 0 || payload.available === '0' ? 0 : 1,
    JSON.stringify(options),
    Number(payload.sort) || 0,
    stock,
    now,
  ];
  if (id) {
    const exists = getProduct(id);
    if (!exists) throw httpError(404, 'Product not found.');
    // Old clients (and the availability toggle) may not send `stock`; keep the
    // saved count in that case instead of silently clearing it.
    if (hasStockField) {
      db.prepare(
        `UPDATE products SET category_id = ?, name = ?, description = ?, price = ?, image = ?, badge = ?,
         available = ?, options = ?, sort = ?, stock = ?, updated_at = ? WHERE id = ?`,
      ).run(...fields, id);
    } else {
      db.prepare(
        `UPDATE products SET category_id = ?, name = ?, description = ?, price = ?, image = ?, badge = ?,
         available = ?, options = ?, sort = ?, updated_at = ? WHERE id = ?`,
      ).run(fields[0], fields[1], fields[2], fields[3], fields[4], fields[5], fields[6], fields[7], fields[8], now, id);
    }
    return getProduct(id);
  }
  const info = db
    .prepare(
      `INSERT INTO products (category_id, name, description, price, image, badge, available, options, sort, stock, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(fields[0], fields[1], fields[2], fields[3], fields[4], fields[5], fields[6], fields[7], fields[8], fields[9], now, now);
  return getProduct(Number(info.lastInsertRowid));
}

function setProductStock(id, rawStock) {
  const product = getProduct(id);
  if (!product) throw httpError(404, 'Product not found.');
  const stock = normalizeStock(rawStock);
  db.prepare('UPDATE products SET stock = ?, updated_at = ? WHERE id = ?').run(stock, localDateTime(), product.id);
  return getProduct(product.id);
}

function deleteProduct(id) {
  const info = db.prepare('DELETE FROM products WHERE id = ?').run(Number(id));
  if (!info.changes) throw httpError(404, 'Product not found.');
}

function setProductAvailability(id, available) {
  const info = db
    .prepare('UPDATE products SET available = ?, updated_at = ? WHERE id = ?')
    .run(available ? 1 : 0, localDateTime(), Number(id));
  if (!info.changes) throw httpError(404, 'Product not found.');
  return getProduct(id);
}

function publicMenu() {
  const cats = listCategories().map((c) => ({ ...c }));
  // Customers only need to know whether an item is sold out — not the exact
  // stock count, which stays in the Admin dashboard.
  const products = listProducts().map(({ stock, ...p }) => ({ ...p, soldOut: stock != null && stock <= 0 }));
  return cats.map((c) => ({ ...c, products: products.filter((p) => p.categoryId === c.id) }));
}

// ---------------------------------------------------------------------------
// Orders
// ---------------------------------------------------------------------------
const ORDER_STATUSES = ['awaiting_payment', 'pending', 'preparing', 'ready', 'completed', 'cancelled'];
const PAYMENT_METHODS = ['cash', 'card', 'gcash', 'maya'];

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function rowItem(row) {
  return {
    id: Number(row.id),
    productId: row.product_id != null ? Number(row.product_id) : null,
    name: row.name,
    image: row.image,
    unitPrice: Number(row.unit_price),
    qty: Number(row.qty),
    options: parseOptions(row.options_json),
    lineTotal: Number(row.line_total),
  };
}

function rowOrder(row, items) {
  return {
    id: Number(row.id),
    queueNo: Number(row.queue_no),
    orderDate: row.order_date,
    receiptNo: row.receipt_no,
    orderType: row.order_type,
    status: row.status,
    paymentMethod: row.payment_method,
    paymentStatus: row.payment_status,
    paymentRef: row.payment_ref,
    refundedAt: row.refunded_at || null,
    refundReason: row.refund_reason || '',
    refundAmount: Number(row.refund_amount) || 0,
    refundRef: row.refund_ref || '',
    stockRestored: Boolean(row.stock_restored),
    cashTendered: Number(row.cash_tendered),
    changeDue: Number(row.change_due),
    subtotal: Number(row.subtotal),
    tax: Number(row.tax),
    total: Number(row.total),
    customerName: row.customer_name,
    note: row.note,
    printInfo: row.print_info || '',
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    readyAt: row.ready_at,
    completedAt: row.completed_at,
    items: (items || []).map(rowItem),
  };
}

function attachItems(rows) {
  if (!rows.length) return [];
  const ids = rows.map((r) => Number(r.id));
  const placeholders = ids.map(() => '?').join(',');
  const itemRows = db.prepare(`SELECT * FROM order_items WHERE order_id IN (${placeholders}) ORDER BY id`).all(...ids);
  const byOrder = new Map();
  for (const item of itemRows) {
    const key = Number(item.order_id);
    if (!byOrder.has(key)) byOrder.set(key, []);
    byOrder.get(key).push(item);
  }
  return rows.map((r) => rowOrder(r, byOrder.get(Number(r.id)) || []));
}

function getOrderById(id) {
  const row = db.prepare('SELECT * FROM orders WHERE id = ?').get(Number(id));
  if (!row) return null;
  return attachItems([row])[0];
}

// Server-side pricing: recompute every line from the database so the client
// can never tamper with prices. `choices` is { [groupId]: [choiceId, ...] }
// or an array of { groupId, choiceId }.
function priceItem(productId, qtyRaw, choicesRaw) {
  const qty = Number(qtyRaw);
  if (!Number.isInteger(qty) || qty < 1 || qty > 20) throw httpError(400, 'Quantity must be between 1 and 20.');
  const product = getProduct(productId);
  if (!product) throw httpError(400, `Product #${productId} was not found.`);
  if (!product.available) throw httpError(409, `${product.name} is not available right now.`);
  if (product.soldOut) throw httpError(409, `${product.name} is sold out right now.`);

  const chosen = new Map(); // groupId -> Set(choiceId)
  if (Array.isArray(choicesRaw)) {
    for (const entry of choicesRaw) {
      if (!entry || typeof entry !== 'object') continue;
      const gid = String(entry.groupId || '');
      const cid = String(entry.choiceId || '');
      if (!gid || !cid) continue;
      if (!chosen.has(gid)) chosen.set(gid, new Set());
      chosen.get(gid).add(cid);
    }
  } else if (choicesRaw && typeof choicesRaw === 'object') {
    for (const [gid, list] of Object.entries(choicesRaw)) {
      const arr = Array.isArray(list) ? list : [list];
      chosen.set(String(gid), new Set(arr.map(String)));
    }
  }

  const picked = [];
  for (const group of product.options) {
    const set = chosen.get(group.id) || new Set();
    const validIds = new Set(group.choices.map((c) => c.id));
    for (const cid of set) {
      if (!validIds.has(cid)) throw httpError(400, `"${cid}" is not a valid choice for ${product.name} (${group.name}).`);
    }
    if (group.required && set.size === 0) throw httpError(400, `Please choose ${group.name} for ${product.name}.`);
    if (group.type === 'single' && set.size > 1) throw httpError(400, `Only one choice is allowed for ${group.name}.`);
    if (group.type === 'multi' && group.max && set.size > group.max) {
      throw httpError(400, `Choose up to ${group.max} add-ons for ${group.name}.`);
    }
    for (const choice of group.choices) {
      if (!set.has(choice.id)) continue;
      picked.push({ groupId: group.id, group: group.name, choiceId: choice.id, name: choice.name, price: choice.price });
    }
  }
  // Reject unknown option groups too, so bad carts are caught early.
  for (const gid of chosen.keys()) {
    if (!product.options.some((g) => g.id === gid)) throw httpError(400, `Unknown option group "${gid}" for ${product.name}.`);
  }

  const unitPrice = product.price + picked.reduce((sum, c) => sum + c.price, 0);
  const lineTotal = unitPrice * qty;
  return {
    productId: product.id,
    name: product.name,
    image: product.image,
    unitPrice,
    qty,
    options: picked.map((c) => ({ group: c.group, name: c.name, price: c.price })),
    lineTotal,
  };
}

function makePaymentRef(method) {
  const code = crypto.randomBytes(3).toString('hex').toUpperCase();
  if (method === 'cash') return 'CASH';
  if (method === 'card') return `CARD-${code}`;
  if (method === 'gcash') return `GCASH-${code}`;
  if (method === 'maya') return `MAYA-${code}`;
  return code;
}

function createOrder(payload = {}) {
  const settings = getSettings();
  const enabled = String(settings.paymentMethods || '').split(',').map((x) => x.trim());
  const paymentMethod = String(payload.paymentMethod || '').toLowerCase();
  if (!PAYMENT_METHODS.includes(paymentMethod)) throw httpError(400, 'Choose a valid payment method.');
  if (!enabled.includes(paymentMethod)) throw httpError(400, 'That payment method is not available right now.');

  const orderType = payload.orderType === 'take-out' ? 'take-out' : 'dine-in';
  if (!Array.isArray(payload.items) || payload.items.length === 0) throw httpError(400, 'Your cart is empty.');
  if (payload.items.length > 40) throw httpError(400, 'Too many items in one order (max 40 lines).');

  const lines = payload.items.map((item) => priceItem(item.productId, item.qty, item.choices));
  const subtotal = lines.reduce((sum, l) => sum + l.lineTotal, 0);
  if (subtotal <= 0) throw httpError(400, 'Your cart is empty.');
  const taxRate = Math.max(0, Number(settings.taxRate) || 0);
  // Prices are VAT-inclusive: extract the VAT portion for the receipt breakdown.
  const tax = taxRate > 0 ? Math.round((subtotal * taxRate) / (100 + taxRate)) : 0;
  const total = subtotal;

  let cashTendered = 0;
  let changeDue = 0;
  if (paymentMethod === 'cash') {
    cashTendered = Math.round(Number(payload.cashTendered));
    if (!Number.isFinite(cashTendered) || cashTendered < total) {
      throw httpError(400, 'Cash tendered is less than the total amount.');
    }
    if (cashTendered > 100000000) throw httpError(400, 'Cash tendered amount is too large.');
    changeDue = cashTendered - total;
  }
  const requireConfirm = settings.requirePaymentConfirm !== '0';
  const initialStatus = requireConfirm ? 'awaiting_payment' : 'pending';
  const initialPaymentStatus = requireConfirm ? 'unpaid' : 'paid';
  // Unpaid e-wallet/card orders get their reference when the cashier confirms.
  const paymentRef = requireConfirm && paymentMethod !== 'cash' ? '' : makePaymentRef(paymentMethod);
  const customerName = String(payload.customerName || '').trim().slice(0, 60);
  const note = String(payload.note || '').trim().slice(0, 160);
  const nowDate = localDate();
  const now = localDateTime();

  // Aggregate quantity per product so two cart lines of the same item are
  // checked against the stock count together.
  const stockNeeded = new Map();
  for (const line of lines) {
    if (line.productId == null) continue;
    stockNeeded.set(line.productId, (stockNeeded.get(line.productId) || 0) + line.qty);
  }

  db.exec('BEGIN IMMEDIATE');
  let orderId;
  try {
    // Deduct tracked stock atomically with the order insert. If any line is
    // short, the whole order is rejected and rolled back.
    for (const [productId, qty] of stockNeeded) {
      const row = db.prepare('SELECT name, stock FROM products WHERE id = ?').get(productId);
      if (!row || row.stock == null) continue;
      const left = Number(row.stock);
      if (left < qty) {
        throw httpError(409, left <= 0 ? `${row.name} is sold out right now.` : `Only ${left} left in stock for ${row.name}.`);
      }
      db.prepare('UPDATE products SET stock = stock - ?, updated_at = ? WHERE id = ?').run(qty, now, productId);
    }
    const queueNo =
      Number(db.prepare('SELECT COALESCE(MAX(queue_no), 0) AS n FROM orders WHERE order_date = ?').get(nowDate).n) + 1;
    const receiptNo = `R-${nowDate.replace(/-/g, '')}-${String(queueNo).padStart(4, '0')}`;
    const info = db
      .prepare(
        `INSERT INTO orders (queue_no, order_date, receipt_no, order_type, status, payment_method, payment_status,
           payment_ref, cash_tendered, change_due, subtotal, tax, total, customer_name, note, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        queueNo,
        nowDate,
        receiptNo,
        orderType,
        initialStatus,
        paymentMethod,
        initialPaymentStatus,
        paymentRef,
        cashTendered,
        changeDue,
        subtotal,
        tax,
        total,
        customerName,
        note,
        now,
        now,
      );
    orderId = Number(info.lastInsertRowid);
    const insItem = db.prepare(
      `INSERT INTO order_items (order_id, product_id, name, image, unit_price, qty, options_json, line_total)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const line of lines) {
      insItem.run(
        orderId,
        line.productId,
        line.name,
        line.image,
        line.unitPrice,
        line.qty,
        JSON.stringify(line.options),
        line.lineTotal,
      );
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return getOrderById(orderId);
}

function setOrderPrintInfo(id, printInfo) {
  db.prepare('UPDATE orders SET print_info = ? WHERE id = ?').run(String(printInfo || ''), Number(id));
  return getOrderById(id);
}

const STATUS_FLOW = {
  awaiting_payment: ['cancelled'],
  pending: ['preparing', 'ready', 'cancelled'],
  preparing: ['ready', 'pending', 'cancelled'],
  ready: ['completed', 'preparing', 'cancelled'],
  completed: [],
  cancelled: ['pending'],
};

function orderStockNeeds(order) {
  const needs = new Map();
  for (const item of order.items || []) {
    if (item.productId == null) continue;
    needs.set(item.productId, (needs.get(item.productId) || 0) + item.qty);
  }
  return needs;
}

// Put tracked stock back when an order is cancelled or refunded.
function restoreOrderStock(order) {
  const now = localDateTime();
  for (const [productId, qty] of orderStockNeeds(order)) {
    const row = db.prepare('SELECT stock FROM products WHERE id = ?').get(productId);
    if (!row || row.stock == null) continue;
    db.prepare('UPDATE products SET stock = stock + ?, updated_at = ? WHERE id = ?').run(qty, now, productId);
  }
}

// Take stock again when a cancelled order is re-opened. Throws when the
// remaining stock is no longer enough (the caller rolls the transaction back).
function reserveOrderStock(order, prefix = '') {
  const now = localDateTime();
  for (const [productId, qty] of orderStockNeeds(order)) {
    const row = db.prepare('SELECT name, stock FROM products WHERE id = ?').get(productId);
    if (!row || row.stock == null) continue;
    const left = Number(row.stock);
    if (left < qty) {
      const detail = left <= 0 ? `${row.name} is sold out` : `only ${left} left in stock for ${row.name}`;
      throw httpError(409, `${prefix}${detail}.`);
    }
    db.prepare('UPDATE products SET stock = stock - ?, updated_at = ? WHERE id = ?').run(qty, now, productId);
  }
}

function updateOrderStatus(id, status) {
  const order = getOrderById(id);
  if (!order) throw httpError(404, 'Order not found.');
  if (!ORDER_STATUSES.includes(status)) throw httpError(400, 'Unknown order status.');
  if (order.status === status) return order;
  if (order.paymentStatus === 'refunded') {
    throw httpError(409, 'This order was refunded — its status can no longer be changed.');
  }
  if (order.status === 'awaiting_payment' && status !== 'cancelled') {
    throw httpError(409, `Payment for order #${order.queueNo} has not been confirmed yet. Confirm payment first.`);
  }
  if (!STATUS_FLOW[order.status].includes(status)) {
    throw httpError(409, `Cannot move order #${order.queueNo} from ${order.status} to ${status}.`);
  }
  // A cancelled order that was never paid goes back to awaiting payment
  // (cashier confirmation), not straight to the kitchen.
  const reopening = order.status === 'cancelled';
  const nextStatus = reopening && status === 'pending' && order.paymentStatus !== 'paid' ? 'awaiting_payment' : status;
  const now = localDateTime();
  let readyAt = order.readyAt;
  let completedAt = order.completedAt;
  if (nextStatus === 'ready') readyAt = now;
  if (nextStatus === 'completed') {
    completedAt = now;
    if (!readyAt) readyAt = now;
  }
  if (nextStatus === 'pending' || nextStatus === 'preparing' || nextStatus === 'awaiting_payment') {
    readyAt = null;
    completedAt = null;
  }
  let stockRestored = order.stockRestored;
  db.exec('BEGIN IMMEDIATE');
  try {
    if (status === 'cancelled' && !stockRestored) {
      restoreOrderStock(order);
      stockRestored = true;
    }
    if (reopening) {
      reserveOrderStock(order, 'Cannot reopen: ');
      stockRestored = false;
    }
    db.prepare(
      'UPDATE orders SET status = ?, updated_at = ?, ready_at = ?, completed_at = ?, stock_restored = ? WHERE id = ?',
    ).run(nextStatus, now, readyAt, completedAt, stockRestored ? 1 : 0, Number(id));
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return getOrderById(id);
}

// Cashier confirms that an awaiting-payment order has been paid. The order
// becomes "pending" + "paid" and only then shows up on the Kitchen Display.
// The cashier may override the payment method, record the cash received (for
// change) or type the e-wallet / card reference shown on the customer's phone.
function confirmOrderPayment(id, payload = {}) {
  const order = getOrderById(id);
  if (!order) throw httpError(404, 'Order not found.');
  if (order.paymentStatus === 'refunded') throw httpError(409, 'This order was refunded and cannot be paid again.');
  if (order.status !== 'awaiting_payment') {
    throw httpError(
      409,
      order.paymentStatus === 'paid'
        ? `Payment for order #${order.queueNo} was already confirmed.`
        : `Order #${order.queueNo} is not waiting for payment.`,
    );
  }
  const settings = getSettings();
  const enabled = String(settings.paymentMethods || '').split(',').map((x) => x.trim());
  const requested =
    payload.paymentMethod == null || payload.paymentMethod === ''
      ? order.paymentMethod
      : String(payload.paymentMethod).toLowerCase();
  if (!PAYMENT_METHODS.includes(requested)) throw httpError(400, 'Choose a valid payment method.');
  if (requested !== order.paymentMethod && !enabled.includes(requested)) {
    throw httpError(400, 'That payment method is not available right now.');
  }
  const paymentMethod = requested;
  let cashTendered = 0;
  let changeDue = 0;
  if (paymentMethod === 'cash') {
    const hasInput = payload.cashTendered !== undefined && payload.cashTendered !== null && payload.cashTendered !== '';
    cashTendered = hasInput
      ? Math.round(Number(payload.cashTendered))
      : order.paymentMethod === 'cash'
        ? order.cashTendered
        : order.total;
    if (!Number.isFinite(cashTendered) || cashTendered < order.total) {
      throw httpError(400, 'Cash received is less than the total amount.');
    }
    if (cashTendered > 100000000) throw httpError(400, 'Cash received amount is too large.');
    changeDue = cashTendered - order.total;
  }
  let paymentRef = order.paymentMethod === paymentMethod ? String(order.paymentRef || '') : '';
  const refInput = String(payload.paymentRef == null ? '' : payload.paymentRef).trim().slice(0, 40);
  if (refInput) paymentRef = refInput;
  if (!paymentRef) paymentRef = makePaymentRef(paymentMethod);
  const now = localDateTime();
  db.prepare(
    `UPDATE orders SET status = 'pending', payment_status = 'paid', payment_method = ?, payment_ref = ?,
       cash_tendered = ?, change_due = ?, updated_at = ? WHERE id = ?`,
  ).run(paymentMethod, paymentRef, cashTendered, changeDue, now, Number(id));
  return getOrderById(id);
}

// Full refund of a paid order. The payment is marked refunded (never deleted),
// the stock is returned once, and orders still in the kitchen are cancelled so
// they disappear from the KDS and the queue display.
function refundOrder(id, payload = {}) {
  const order = getOrderById(id);
  if (!order) throw httpError(404, 'Order not found.');
  if (order.paymentStatus === 'refunded') throw httpError(409, 'This order has already been refunded.');
  if (order.paymentStatus !== 'paid') throw httpError(409, 'Only paid orders can be refunded.');
  const reason = String(payload.reason == null ? '' : payload.reason).trim().slice(0, 160);
  const now = localDateTime();
  const refundRef = `REF-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
  const nextStatus = order.status === 'completed' || order.status === 'cancelled' ? order.status : 'cancelled';
  let stockRestored = order.stockRestored;
  db.exec('BEGIN IMMEDIATE');
  try {
    if (!stockRestored) {
      restoreOrderStock(order);
      stockRestored = true;
    }
    db.prepare(
      `UPDATE orders SET payment_status = 'refunded', refunded_at = ?, refund_reason = ?, refund_amount = ?,
         refund_ref = ?, status = ?, stock_restored = ?, updated_at = ? WHERE id = ?`,
    ).run(now, reason, order.total, refundRef, nextStatus, stockRestored ? 1 : 0, now, Number(id));
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return getOrderById(id);
}

function listOrders({ date = null, from = null, to = null, status = null, limit = 100 } = {}) {
  const where = [];
  const params = [];
  if (date) {
    where.push('order_date = ?');
    params.push(date);
  }
  if (from) {
    where.push('order_date >= ?');
    params.push(from);
  }
  if (to) {
    where.push('order_date <= ?');
    params.push(to);
  }
  if (status) {
    const tokens = String(status).split(',').map((s) => s.trim());
    // "refunded" is a payment state, not an order status — filter on it too.
    if (tokens.includes('refunded')) where.push("payment_status = 'refunded'");
    const list = tokens.filter((s) => ORDER_STATUSES.includes(s));
    if (list.length) {
      where.push(`status IN (${list.map(() => '?').join(',')})`);
      params.push(...list);
    }
  }
  const lim = Math.max(1, Math.min(500, Number(limit) || 100));
  const sql = `SELECT * FROM orders ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id DESC LIMIT ${lim}`;
  return attachItems(db.prepare(sql).all(...params));
}

function activeOrders(date = localDate()) {
  const rows = db
    .prepare(
      `SELECT * FROM orders WHERE order_date = ? AND status IN ('pending', 'preparing', 'ready') ORDER BY id ASC`,
    )
    .all(date);
  return attachItems(rows);
}

function queueSnapshot(date = localDate()) {
  const rows = db
    .prepare(
      `SELECT id, queue_no, status, ready_at, order_type FROM orders
       WHERE order_date = ? AND status IN ('preparing', 'ready') ORDER BY queue_no ASC`,
    )
    .all(date);
  const preparing = [];
  const ready = [];
  for (const row of rows) {
    const entry = { id: Number(row.id), queueNo: Number(row.queue_no), orderType: row.order_type, readyAt: row.ready_at };
    if (row.status === 'ready') ready.push(entry);
    else preparing.push(entry);
  }
  return { date, preparing, ready };
}

function reportSummary(date = localDate()) {
  const orders = listOrders({ date, limit: 500 });
  const refunded = orders.filter((o) => o.paymentStatus === 'refunded');
  // Only paid, non-cancelled orders count as sales — this also excludes
  // refunded payments and orders still waiting for the cashier to confirm.
  const valid = orders.filter((o) => o.status !== 'cancelled' && o.paymentStatus === 'paid');
  const grossSales = valid.reduce((s, o) => s + o.total, 0);
  const tax = valid.reduce((s, o) => s + o.tax, 0);
  const itemsSold = valid.reduce((s, o) => s + o.items.reduce((a, i) => a + i.qty, 0), 0);
  const byPayment = {};
  for (const m of PAYMENT_METHODS) byPayment[m] = { count: 0, amount: 0 };
  for (const o of valid) {
    if (!byPayment[o.paymentMethod]) byPayment[o.paymentMethod] = { count: 0, amount: 0 };
    byPayment[o.paymentMethod].count += 1;
    byPayment[o.paymentMethod].amount += o.total;
  }
  const productMap = new Map();
  for (const o of valid) {
    for (const it of o.items) {
      const key = it.name;
      const entry = productMap.get(key) || { name: it.name, qty: 0, sales: 0 };
      entry.qty += it.qty;
      entry.sales += it.lineTotal;
      productMap.set(key, entry);
    }
  }
  const topProducts = Array.from(productMap.values())
    .sort((a, b) => b.qty - a.qty || b.sales - a.sales)
    .slice(0, 8);

  const catRows = db
    .prepare(
      `SELECT COALESCE(c.name, 'Other') AS name, SUM(oi.line_total) AS sales, SUM(oi.qty) AS qty
       FROM order_items oi
       JOIN orders o ON o.id = oi.order_id
       LEFT JOIN products p ON p.id = oi.product_id
       LEFT JOIN categories c ON c.id = p.category_id
       WHERE o.order_date = ? AND o.status != 'cancelled' AND o.payment_status = 'paid'
       GROUP BY COALESCE(c.name, 'Other') ORDER BY sales DESC`,
    )
    .all(date);
  const byCategory = catRows.map((r) => ({ name: r.name, sales: Number(r.sales), qty: Number(r.qty) }));

  const hourly = Array.from({ length: 24 }, (_, h) => ({ hour: h, sales: 0, orders: 0 }));
  for (const o of valid) {
    const h = Number(String(o.createdAt).slice(11, 13)) || 0;
    hourly[h].sales += o.total;
    hourly[h].orders += 1;
  }

  const statusCounts = { awaiting_payment: 0, pending: 0, preparing: 0, ready: 0, completed: 0, cancelled: 0 };
  for (const o of orders) statusCounts[o.status] = (statusCounts[o.status] || 0) + 1;

  return {
    date,
    grossSales,
    orders: valid.length,
    cancelled: statusCounts.cancelled,
    avgTicket: valid.length ? Math.round(grossSales / valid.length) : 0,
    tax,
    itemsSold,
    statusCounts,
    byPayment,
    topProducts,
    byCategory,
    hourly,
    recentOrders: orders.slice(0, 12),
    refunds: {
      count: refunded.length,
      amount: refunded.reduce((s, o) => s + (o.refundAmount || o.total), 0),
    },
  };
}

function closeDb() {
  if (db) {
    try {
      db.close();
    } catch {
      /* ignore */
    }
    db = null;
  }
}

module.exports = {
  openDb,
  closeDb,
  getSettings,
  setSetting,
  publicSettings,
  hashPassword,
  verifyPassword,
  listCategories,
  getCategory,
  saveCategory,
  deleteCategory,
  listProducts,
  getProduct,
  saveProduct,
  deleteProduct,
  setProductAvailability,
  setProductStock,
  publicMenu,
  createOrder,
  getOrderById,
  listOrders,
  activeOrders,
  queueSnapshot,
  reportSummary,
  updateOrderStatus,
  confirmOrderPayment,
  refundOrder,
  setOrderPrintInfo,
  validateOptions,
  httpError,
  localDate,
  localDateTime,
  ORDER_STATUSES,
  PAYMENT_METHODS,
  DEFAULT_SETTINGS,
};
