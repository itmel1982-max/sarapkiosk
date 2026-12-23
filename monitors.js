'use strict';

// ---------------------------------------------------------------------------
// Sarap Kiosk — multi-monitor helper (Admin → Customer Kiosk)
//
// The Admin Dashboard usually runs on the store's main "Admin monitor". When
// the kiosk PC has more than one display connected (built-in screen + an
// HDMI/VGA customer monitor, for example) the Customer Kiosk should open
// full-screen on the *other* display — never on top of the admin dashboard.
//
// Detection
//   Windows  : PowerShell + System.Windows.Forms.Screen (physical pixels).
//   Anywhere : KIOSK_MONITORS='[{"left":0,"top":0,"width":1920,"height":1080,
//              "primary":true}, {...}]' JSON override (tests / demos).
//
// Placement
//   Edge/Chrome app window launched with
//     --app=<url> --start-fullscreen --window-position=<x>,<y>
//   using a dedicated browser profile, so the kiosk fills the chosen display
//   with no tabs/address bar and the admin window is left untouched.
// ---------------------------------------------------------------------------

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile, spawn } = require('node:child_process');

const DETECT_TIMEOUT_MS = 8000;
const AUTO_PROFILE = 'SarapKioskBrowserAuto';

// Screens the Admin Dashboard can assign to a monitor.
const SCREEN_PATHS = {
  kiosk: '/',
  cashier: '/cashier',
  cashierScreen: '/cashier-screen',
  kds: '/kds',
  display: '/display',
};
function normalizeScreen(value) {
  const raw = String(value == null ? '' : value).trim();
  if (Object.prototype.hasOwnProperty.call(SCREEN_PATHS, raw)) return raw;
  const lower = raw.toLowerCase();
  for (const key of Object.keys(SCREEN_PATHS)) {
    if (key.toLowerCase() === lower) return key;
  }
  return 'kiosk';
}

const PS_SCREEN_SCRIPT = `
Add-Type -AssemblyName System.Windows.Forms
$screens = [System.Windows.Forms.Screen]::AllScreens | ForEach-Object {
  [pscustomobject]@{
    device = $_.DeviceName
    primary = [bool]$_.Primary
    left = [int]$_.Bounds.X
    top = [int]$_.Bounds.Y
    width = [int]$_.Bounds.Width
    height = [int]$_.Bounds.Height
    workLeft = [int]$_.WorkingArea.X
    workTop = [int]$_.WorkingArea.Y
    workWidth = [int]$_.WorkingArea.Width
    workHeight = [int]$_.WorkingArea.Height
  }
}
ConvertTo-Json -InputObject @($screens) -Compress
`.trim();

// ---------------------------------------------------------------------------
// Monitor list helpers
// ---------------------------------------------------------------------------
function toInt(value, fallback = 0) {
  const n = Math.round(Number(value));
  return Number.isFinite(n) ? n : fallback;
}

function normalizeMonitor(raw, index = 0) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const width = Math.max(1, toInt(src.width, 0));
  const height = Math.max(1, toInt(src.height, 0));
  const left = toInt(src.left, 0);
  const top = toInt(src.top, 0);
  return {
    device: String(src.device || `DISPLAY${index + 1}`).slice(0, 80),
    primary: src.primary === true || src.primary === 1 || src.primary === '1',
    left,
    top,
    width,
    height,
    workLeft: toInt(src.workLeft, left),
    workTop: toInt(src.workTop, top),
    workWidth: Math.max(1, toInt(src.workWidth, width)),
    workHeight: Math.max(1, toInt(src.workHeight, height)),
  };
}

// Stable order: primary first, then left-to-right / top-to-bottom. The number
// shown to the admin ("Monitor 2") is the 1-based index in this list.
function normalizeMonitorList(list) {
  const monitors = (Array.isArray(list) ? list : [])
    .map((raw, index) => normalizeMonitor(raw, index))
    .filter((m) => m.width > 0 && m.height > 0);
  monitors.sort((a, b) => Number(b.primary) - Number(a.primary) || a.left - b.left || a.top - b.top);
  return monitors;
}

function parseOverride(value) {
  const text = String(value == null ? '' : value).trim();
  if (!text) return null;
  try {
    const parsed = JSON.parse(text);
    if (!Array.isArray(parsed) || !parsed.length) return null;
    return normalizeMonitorList(parsed);
  } catch {
    return null;
  }
}

function isSupported() {
  return Boolean(parseOverride(process.env.KIOSK_MONITORS)) || process.platform === 'win32';
}

// ---------------------------------------------------------------------------
// Detection
// ---------------------------------------------------------------------------
function detectWithPowerShell() {
  const exe = process.env.KIOSK_POWERSHELL || 'powershell.exe';
  return new Promise((resolve, reject) => {
    execFile(
      exe,
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', PS_SCREEN_SCRIPT],
      { timeout: DETECT_TIMEOUT_MS, windowsHide: true, maxBuffer: 256 * 1024, encoding: 'utf8' },
      (error, stdout) => {
        if (error) {
          reject(new Error('Could not read the connected displays.'));
          return;
        }
        resolve(String(stdout || ''));
      },
    );
  });
}

async function detectMonitors() {
  const override = parseOverride(process.env.KIOSK_MONITORS);
  if (override) return override;
  if (process.platform !== 'win32') return [];
  const raw = await detectWithPowerShell();
  const text = raw.trim();
  if (!text) return [];
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [];
  }
  return normalizeMonitorList(Array.isArray(parsed) ? parsed : [parsed]);
}

// ---------------------------------------------------------------------------
// Which monitor is the Admin monitor, and which one gets the Customer Kiosk?
// ---------------------------------------------------------------------------
function monitorWorkRect(m) {
  return { left: m.workLeft, top: m.workTop, width: m.workWidth, height: m.workHeight };
}
function monitorFullRect(m) {
  return { left: m.left, top: m.top, width: m.width, height: m.height };
}

// The browser reports its screen in CSS pixels; Windows reports monitors in
// physical pixels. With display scaling (125%, 150%) those differ, so try the
// values as-is *and* multiplied by devicePixelRatio, then keep the closest.
function adminRectangles(adminScreen) {
  const src = adminScreen && typeof adminScreen === 'object' ? adminScreen : null;
  if (!src) return [];
  const dpr = Number(src.dpr) > 0.25 ? Number(src.dpr) : 1;
  const rects = [];
  const push = (left, top, width, height, scale) => {
    const l = Number(left);
    const t = Number(top);
    const w = Number(width);
    const h = Number(height);
    if (![l, t, w, h].every((n) => Number.isFinite(n)) || w <= 0 || h <= 0) return;
    rects.push({ left: l * scale, top: t * scale, width: w * scale, height: h * scale });
  };
  for (const scale of dpr === 1 ? [1] : [dpr, 1]) {
    push(src.availLeft, src.availTop, src.availWidth, src.availHeight, scale);
    push(src.left, src.top, src.width, src.height, scale);
  }
  return rects;
}

function rectDistance(a, b) {
  const acx = a.left + a.width / 2;
  const acy = a.top + a.height / 2;
  const bcx = b.left + b.width / 2;
  const bcy = b.top + b.height / 2;
  return Math.abs(acx - bcx) + Math.abs(acy - bcy) + Math.abs(a.width - b.width) + Math.abs(a.height - b.height);
}

function matchAdminMonitor(monitors, adminScreen) {
  const rects = adminRectangles(adminScreen);
  let best = null;
  let bestScore = Infinity;
  let bestRef = null;
  for (const rect of rects) {
    for (const monitor of monitors) {
      for (const ref of [monitorWorkRect(monitor), monitorFullRect(monitor)]) {
        const score = rectDistance(rect, ref);
        if (score < bestScore) {
          bestScore = score;
          best = monitor;
          bestRef = ref;
        }
      }
    }
  }
  if (!best || !bestRef) return null;
  const tolerance = Math.max(140, (bestRef.width + bestRef.height) * 0.2);
  return bestScore <= tolerance ? best : null;
}

// Prefer a non-primary display, then a portrait one (the kiosk layout is
// portrait), then the largest. The admin monitor is never a candidate.
function candidateRank(m) {
  return (m.primary ? 0 : 1000) + (m.height > m.width ? 200 : 0) + Math.min(99, Math.round((m.width * m.height) / 1e5));
}

function selectKioskMonitor(monitors, adminScreen) {
  const list = Array.isArray(monitors) ? monitors.filter(Boolean) : [];
  if (!list.length) {
    return { admin: null, adminNumber: null, adminMatched: false, target: null, targetNumber: null };
  }
  const matched = matchAdminMonitor(list, adminScreen);
  // If the admin screen cannot be matched (odd scaling, stale info) fall back
  // to the primary display, which is where the admin dashboard normally runs.
  const admin = matched || list.find((m) => m.primary) || list[0];
  const others = list.filter((m) => m !== admin).sort((a, b) => candidateRank(b) - candidateRank(a));
  const target = others[0] || null;
  return {
    admin,
    adminNumber: list.indexOf(admin) + 1,
    adminMatched: Boolean(matched),
    target,
    targetNumber: target ? list.indexOf(target) + 1 : null,
  };
}

// Public shape of a monitor for the Admin "Assign To" panel.
function publicMonitor(m, index, admin) {
  return {
    number: index + 1,
    device: m.device,
    primary: Boolean(m.primary),
    left: m.left,
    top: m.top,
    width: m.width,
    height: m.height,
    portrait: m.height > m.width,
    admin: Boolean(admin && m === admin),
  };
}

function publicMonitorList(list, admin) {
  return (Array.isArray(list) ? list : []).filter(Boolean).map((m, index) => publicMonitor(m, index, admin));
}

function findMonitorByNumber(list, number) {
  const n = toInt(number, 0);
  if (!Array.isArray(list) || n < 1 || n > list.length) return null;
  return list[n - 1];
}

// ---------------------------------------------------------------------------
// Launching a screen window on the chosen monitor
// ---------------------------------------------------------------------------
// One browser profile per screen (Customer Kiosk keeps the original profile
// name) so a KDS window on one monitor and a kiosk window on another do not
// fight over the same browser process / window bounds.
function defaultProfileDir(screen = 'kiosk') {
  const base = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const key = normalizeScreen(screen);
  return path.join(base, key === 'kiosk' ? AUTO_PROFILE : `${AUTO_PROFILE}-${key}`);
}

function buildLaunchArgs({ url, monitor, profileDir, screen }) {
  const m = monitor || {};
  const left = toInt(m.left, 0);
  const top = toInt(m.top, 0);
  const width = Math.max(320, toInt(m.width, 1920));
  const height = Math.max(240, toInt(m.height, 1080));
  return [
    `--app=${url}`,
    '--start-fullscreen',
    `--window-position=${left},${top}`,
    `--window-size=${width},${height}`,
    `--user-data-dir=${profileDir || defaultProfileDir(screen)}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-features=Translate',
  ];
}

function findBrowser() {
  const candidates = [];
  if (process.env.KIOSK_BROWSER) candidates.push(process.env.KIOSK_BROWSER);
  if (process.platform === 'win32') {
    const pf = process.env.ProgramFiles || 'C:\\Program Files';
    const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    const local = process.env.LOCALAPPDATA || '';
    candidates.push(
      path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      local ? path.join(local, 'Microsoft', 'Edge', 'Application', 'msedge.exe') : '',
      local ? path.join(local, 'Google', 'Chrome', 'Application', 'chrome.exe') : '',
    );
  } else if (process.platform === 'darwin') {
    candidates.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    );
  } else {
    candidates.push('/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge');
  }
  for (const exe of candidates) {
    if (exe && fs.existsSync(exe)) return exe;
  }
  return null;
}

function buildLaunchPlan({ url, monitor, browserPath, profileDir, screen }) {
  const exe = browserPath === undefined ? findBrowser() : browserPath;
  return {
    exe: exe || '',
    browserFound: Boolean(exe),
    args: buildLaunchArgs({ url, monitor, profileDir, screen }),
  };
}

function launchKioskOnMonitor(monitor, { url, profileDir, screen } = {}) {
  const plan = buildLaunchPlan({ url, monitor, profileDir, screen });
  if (!plan.exe) return Promise.reject(new Error('Chrome or Edge was not found on this PC.'));
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(plan.exe, plan.args, { detached: true, stdio: 'ignore', windowsHide: false });
    } catch (error) {
      reject(error);
      return;
    }
    child.once('error', reject);
    child.once('spawn', () => {
      child.unref();
      resolve({ browser: path.basename(plan.exe), args: plan.args });
    });
  });
}

module.exports = {
  AUTO_PROFILE,
  SCREEN_PATHS,
  normalizeScreen,
  detectMonitors,
  isSupported,
  normalizeMonitorList,
  publicMonitorList,
  findMonitorByNumber,
  selectKioskMonitor,
  matchAdminMonitor,
  buildLaunchArgs,
  buildLaunchPlan,
  launchKioskOnMonitor,
  findBrowser,
  defaultProfileDir,
};
