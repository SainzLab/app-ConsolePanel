'use strict';

/**
 * Proxmox Out-of-Band Micro-Panel
 * - Autentikasi berbasis sesi (in-memory) + Backend SVG CAPTCHA + Rate Limiter
 * - Audit log sesi terstruktur ke stdout (terminal / docker logs)
 * - REST proxy ke Proxmox VE API (kredensial tidak pernah dikirim ke browser)
 * - WebSocket bridge noVNC  <->  Proxmox vncwebsocket
 * - Tanpa database, tanpa background polling ke Proxmox API
 */

require('dotenv').config({ quiet: true });

const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const express = require('express');
const cors = require('cors');
const cookieParser = require('cookie-parser');
const svgCaptcha = require('svg-captcha');
const { WebSocketServer, WebSocket } = require('ws');

// ---------------------------------------------------------------------------
// Konfigurasi
// ---------------------------------------------------------------------------
const PORT = parseInt(process.env.PORT, 10) || 3000;
const PVE_HOST = (process.env.PVE_HOST || '').trim().replace(/\/+$/, '');
const PVE_TOKEN_ID = (process.env.PVE_TOKEN_ID || '').trim();
const PVE_TOKEN_SECRET = (process.env.PVE_TOKEN_SECRET || '').trim();
const PVE_VERIFY_SSL = String(process.env.PVE_VERIFY_SSL || 'false').toLowerCase() === 'true';
const ALLOWED_IPS = (process.env.ALLOWED_IPS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

const AUTH_USERNAME = (process.env.AUTH_USERNAME || 'admin').trim();
const AUTH_PASSWORD = process.env.AUTH_PASSWORD || '';
const SESSION_TTL_HOURS = Math.max(0.1, parseFloat(process.env.SESSION_TTL_HOURS) || 12);
const SESSION_TTL_MS = Math.round(SESSION_TTL_HOURS * 60 * 60 * 1000);
const COOKIE_SECURE = String(process.env.COOKIE_SECURE || 'false').toLowerCase() === 'true';
const DIRECT_CONSOLE_ALLOWLIST = (process.env.DIRECT_CONSOLE_ALLOWLIST || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

const SESSION_COOKIE = 'pve_console_sid';
const CAPTCHA_COOKIE = 'pve_captcha_id';
const CAPTCHA_TTL_MS = 3 * 60 * 1000; // 3 menit
const RATE_LIMIT_MAX = 5;
const RATE_LIMIT_WINDOW_MS = 5 * 60 * 1000; // 5 menit

// ---------------------------------------------------------------------------
// Audit Logger Terstruktur (stdout)
// ---------------------------------------------------------------------------
function shortSid(sid) {
  return sid ? String(sid).slice(0, 8) : '-';
}

function compactUa(ua) {
  if (!ua) return '-';
  return String(ua).replace(/[\r\n"]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
}

function auditLog(level, event, fields = {}) {
  const ts = new Date().toISOString();
  const pairs = Object.entries(fields)
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => {
      const s = String(v).replace(/[\r\n]/g, ' ');
      return /\s/.test(s) ? `${k}="${s.replace(/"/g, "'")}"` : `${k}=${s}`;
    })
    .join(' ');
  console.log(`[${ts}] [${level}] [${event}]${pairs ? ` ${pairs}` : ''}`);
}

if (!PVE_HOST || !PVE_TOKEN_ID || !PVE_TOKEN_SECRET) {
  auditLog('WARN', 'CONFIG_INCOMPLETE', { detail: 'PVE_HOST/PVE_TOKEN_ID/PVE_TOKEN_SECRET belum diset di .env' });
}
if (!AUTH_PASSWORD) {
  auditLog('WARN', 'CONFIG_INCOMPLETE', { detail: 'AUTH_PASSWORD belum diset di .env; semua login akan ditolak' });
}

let PVE_URL;
try {
  PVE_URL = new URL(PVE_HOST || 'https://127.0.0.1:8006');
} catch (e) {
  auditLog('ERROR', 'CONFIG_INVALID', { detail: `PVE_HOST tidak valid: ${PVE_HOST}` });
  process.exit(1);
}
const PVE_IS_HTTPS = PVE_URL.protocol === 'https:';
const PVE_HOST_NO_PROTOCOL = PVE_URL.host;
const PVE_AUTH_HEADER = `PVEAPIToken=${PVE_TOKEN_ID}=${PVE_TOKEN_SECRET}`;

// Agent HTTP(S) dengan dukungan self-signed certificate
const pveAgent = PVE_IS_HTTPS
  ? new https.Agent({ rejectUnauthorized: PVE_VERIFY_SSL, keepAlive: false })
  : new http.Agent({ keepAlive: false });

const POWER_ACTIONS = new Set(['start', 'shutdown', 'reboot', 'stop']);
const GUEST_TYPES = new Set(['qemu', 'lxc']);
const NODE_RE = /^[a-zA-Z0-9](?:[a-zA-Z0-9.-]{0,62})$/;
const VMID_RE = /^\d{1,9}$/;

// Per-VM / per-LXC Direct Console allowlist (key: `${node}/${type}/${vmid}`)
const directConsoleAllowed = new Set();
const directGuestSockets = new Map(); // target -> Set<cleanupFn>

function guestKey(node, type, vmid) {
  return `${node}/${type}/${vmid}`;
}

function isDirectConsoleAllowed(node, type, vmid) {
  return directConsoleAllowed.has(guestKey(node, type, vmid));
}

function revokeDirectGuestSockets(target) {
  const sockets = directGuestSockets.get(target);
  if (!sockets || sockets.size === 0) return 0;
  let closed = 0;
  for (const closeFn of Array.from(sockets)) {
    closed += 1;
    try { closeFn('direct-revoked', 4401, 'Direct console dinonaktifkan'); } catch (_) { /* noop */ }
  }
  directGuestSockets.delete(target);
  return closed;
}

for (const entry of DIRECT_CONSOLE_ALLOWLIST) {
  const parts = entry.split('/');
  if (parts.length === 3 && NODE_RE.test(parts[0]) && GUEST_TYPES.has(parts[1]) && VMID_RE.test(parts[2])) {
    directConsoleAllowed.add(guestKey(parts[0], parts[1], parts[2]));
  } else {
    auditLog('WARN', 'CONFIG_INVALID_ALLOWLIST', { entry });
  }
}

// ---------------------------------------------------------------------------
// In-Memory Stores: CAPTCHA, Session, Login Rate Limiter (Zero Polling)
// ---------------------------------------------------------------------------
const captchaStore = new Map(); // captchaId -> { text, expiresAt }
const sessionStore = new Map(); // sessionId -> { username, ip, userAgent, createdAt, expiresAt }
const loginRateStore = new Map(); // ip -> { count, resetAt }

function pruneStore(store, now = Date.now(), maxSize = 2000) {
  for (const [k, v] of store) {
    const exp = v.expiresAt || v.resetAt || 0;
    if (exp <= now) store.delete(k);
  }
  if (store.size > maxSize) {
    const excess = store.size - maxSize;
    let i = 0;
    for (const k of store.keys()) {
      store.delete(k);
      if (++i >= excess) break;
    }
  }
}

function sha256Buf(str) {
  return crypto.createHash('sha256').update(String(str), 'utf8').digest();
}

function timingSafeEqualStr(a, b) {
  return crypto.timingSafeEqual(sha256Buf(a), sha256Buf(b));
}

function parseCookieHeader(header) {
  const out = {};
  if (!header) return out;
  for (const part of String(header).split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (!key) continue;
    try {
      out[key] = decodeURIComponent(val);
    } catch (_) {
      out[key] = val;
    }
  }
  return out;
}

function getValidSession(sid, ip) {
  if (!sid || typeof sid !== 'string') return null;
  const sess = sessionStore.get(sid);
  if (!sess) return null;
  if (Date.now() > sess.expiresAt) {
    sessionStore.delete(sid);
    auditLog('WARN', 'AUTH_SESSION_EXPIRED', { sid: shortSid(sid), ip: normalizeIp(ip) || '-' });
    return null;
  }
  return { sid, ...sess };
}

function sessionCookieOptions(maxAge) {
  return {
    httpOnly: true,
    sameSite: 'lax',
    secure: COOKIE_SECURE,
    path: '/',
    ...(typeof maxAge === 'number' ? { maxAge } : {}),
  };
}

function checkRateLimit(ip) {
  const now = Date.now();
  const key = normalizeIp(ip) || 'unknown';
  const rec = loginRateStore.get(key);
  if (!rec) return { limited: false };
  if (rec.resetAt <= now) {
    loginRateStore.delete(key);
    return { limited: false };
  }
  if (rec.count >= RATE_LIMIT_MAX) {
    const retryAfterSec = Math.max(1, Math.ceil((rec.resetAt - now) / 1000));
    return { limited: true, retryAfterSec };
  }
  return { limited: false };
}

function recordFailedLogin(ip) {
  const now = Date.now();
  pruneStore(loginRateStore, now, 5000);
  const key = normalizeIp(ip) || 'unknown';
  const rec = loginRateStore.get(key);
  if (!rec || rec.resetAt <= now) {
    loginRateStore.set(key, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS });
  } else {
    rec.count += 1;
  }
}

function clearFailedLogin(ip) {
  const key = normalizeIp(ip) || 'unknown';
  loginRateStore.delete(key);
}

// ---------------------------------------------------------------------------
// Helper: IP whitelist (support IP tunggal & CIDR IPv4, IPv6 exact match)
// ---------------------------------------------------------------------------
function normalizeIp(ip) {
  if (!ip) return '';
  let v = String(ip).trim();
  if (v.startsWith('::ffff:') && v.includes('.')) v = v.substring(7);
  if (v === '::1') return '127.0.0.1';
  return v.toLowerCase();
}

function ipv4ToInt(ip) {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let n = 0;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const x = Number(p);
    if (x > 255) return null;
    n = (n * 256) + x;
  }
  return n >>> 0;
}

function ipMatchesRule(ip, rule) {
  const r = normalizeIp(rule);
  if (!r) return false;
  if (r.includes('/')) {
    const [base, bitsStr] = r.split('/');
    const bits = Number(bitsStr);
    const ipInt = ipv4ToInt(ip);
    const baseInt = ipv4ToInt(base);
    if (ipInt === null || baseInt === null || !(bits >= 0 && bits <= 32)) return false;
    if (bits === 0) return true;
    const mask = (0xffffffff << (32 - bits)) >>> 0;
    return ((ipInt & mask) >>> 0) === ((baseInt & mask) >>> 0);
  }
  return ip === r;
}

function isIpAllowed(rawIp) {
  if (ALLOWED_IPS.length === 0) return true;
  const ip = normalizeIp(rawIp);
  return ALLOWED_IPS.some((rule) => ipMatchesRule(ip, rule));
}

// Meniru perilaku `trust proxy = true` milik Express untuk request upgrade WebSocket
function clientIpFromUpgrade(req) {
  const xff = req.headers['x-forwarded-for'];
  if (xff) {
    const first = String(xff).split(',')[0].trim();
    if (first) return first;
  }
  return req.socket.remoteAddress;
}

// ---------------------------------------------------------------------------
// Helper: request ke Proxmox VE API
// ---------------------------------------------------------------------------
function pveRequest(method, apiPath, params) {
  return new Promise((resolve, reject) => {
    const body = params ? new URLSearchParams(params).toString() : '';
    const headers = {
      Authorization: PVE_AUTH_HEADER,
      Accept: 'application/json',
    };
    if (method !== 'GET' && method !== 'DELETE') {
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
      headers['Content-Length'] = Buffer.byteLength(body);
    }

    const lib = PVE_IS_HTTPS ? https : http;
    const req = lib.request(
      {
        protocol: PVE_URL.protocol,
        hostname: PVE_URL.hostname,
        port: PVE_URL.port || (PVE_IS_HTTPS ? 443 : 80),
        path: `/api2/json${apiPath}`,
        method,
        headers,
        agent: pveAgent,
        timeout: 15000,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try { json = raw ? JSON.parse(raw) : null; } catch (_) { /* bukan JSON */ }
          if (res.statusCode >= 200 && res.statusCode < 300) {
            resolve(json ? json.data : null);
          } else {
            const err = new Error(
              (json && (json.message || (json.errors && JSON.stringify(json.errors)))) ||
              res.statusMessage ||
              `Proxmox API error ${res.statusCode}`
            );
            err.status = res.statusCode;
            reject(err);
          }
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error('Timeout menghubungi Proxmox API')));
    req.on('error', (e) => reject(e));
    if (body && method !== 'GET') req.write(body);
    req.end();
  });
}

function validateGuest(req, res) {
  const { node, type, vmid } = req.params;
  if (!NODE_RE.test(node || '')) { res.status(400).json({ error: 'Nama node tidak valid' }); return false; }
  if (type === 'node') { res.status(403).json({ error: 'Akses console untuk node/host Proxmox dinonaktifkan' }); return false; }
  if (!GUEST_TYPES.has(type)) { res.status(400).json({ error: 'Tipe harus qemu atau lxc' }); return false; }
  if (!VMID_RE.test(vmid || '')) { res.status(400).json({ error: 'VMID tidak valid' }); return false; }
  return true;
}

function sendError(res, err) {
  const status = err.status && err.status >= 400 && err.status < 600 ? err.status : 502;
  // 401 dari Proxmox (token salah) dipetakan ke 502 agar tidak dikira auth panel
  const out = status === 401 ? 502 : status;
  auditLog('ERROR', 'PVE_API_ERROR', { status: out, detail: err.message || 'Proxmox API error' });
  res.status(out).json({ error: err.message || 'Proxmox API error' });
}

// ---------------------------------------------------------------------------
// Middleware Auth
// ---------------------------------------------------------------------------
function requireApiAuth(req, res, next) {
  const sid = req.cookies[SESSION_COOKIE];
  const session = getValidSession(sid, req.ip);
  if (!session) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  req.session = session;
  return next();
}

function requirePageAuth(req, res, next) {
  const sid = req.cookies[SESSION_COOKIE];
  const session = getValidSession(sid, req.ip);
  if (!session) {
    return res.redirect('/login');
  }
  req.session = session;
  return next();
}

function requireConsolePageAuth(req, res, next) {
  const sid = req.cookies[SESSION_COOKIE];
  const session = getValidSession(sid, req.ip);
  if (session) {
    req.session = session;
    return next();
  }
  const { node, type, vmid } = req.params;
  if (node && type && vmid && isDirectConsoleAllowed(node, type, vmid)) {
    req.session = { username: 'direct-guest', sid: null, direct: true };
    return next();
  }
  return sendErrorPage(res, 403);
}

function requireConsoleApiAuth(req, res, next) {
  const sid = req.cookies[SESSION_COOKIE];
  const session = getValidSession(sid, req.ip);
  if (session) {
    req.session = session;
    return next();
  }
  const { node, type, vmid } = req.params;
  if (node && type && vmid && isDirectConsoleAllowed(node, type, vmid)) {
    req.session = { username: 'direct-guest', sid: null, direct: true };
    return next();
  }
  return res.status(401).json({ error: 'Unauthorized' });
}

function requireConsoleAssetAuth(req, res, next) {
  const sid = req.cookies[SESSION_COOKIE];
  const session = getValidSession(sid, req.ip);
  if (session) {
    req.session = session;
    return next();
  }
  if (directConsoleAllowed.size > 0) {
    req.session = { username: 'direct-guest', sid: null, direct: true };
    return next();
  }
  return res.status(401).json({ error: 'Unauthorized' });
}

// ---------------------------------------------------------------------------
// Express app
// ---------------------------------------------------------------------------
const app = express();
app.set('trust proxy', true);
app.disable('x-powered-by');

// Health check (tidak menyentuh Proxmox API, dikecualikan dari whitelist & auth)
app.get('/healthz', (req, res) => res.type('text/plain').send('ok'));

// IP whitelist
app.use((req, res, next) => {
  if (isIpAllowed(req.ip)) return next();
  auditLog('WARN', 'IP_BLOCKED', { ip: normalizeIp(req.ip), method: req.method, path: req.originalUrl });
  res.status(403).type('text/plain').send('Forbidden');
});

app.use(cors({ origin: false }));
app.use(express.json({ limit: '16kb' }));
app.use(cookieParser());

const PUBLIC_DIR = path.join(__dirname, 'public');
const NOVNC_DIR = path.join(__dirname, 'node_modules', '@novnc', 'novnc');
const ERROR_TEMPLATE = fs.readFileSync(path.join(PUBLIC_DIR, 'error.html'), 'utf8');

const HTTP_STATUS_PAGES = {
  403: {
    code: '403',
    title: 'Forbidden',
    description:
      'Anda belum memiliki izin untuk membuka halaman ini. Hubungi administrator jika menurut Anda ini keliru.',
  },
  404: {
    code: '404',
    title: 'Not Found',
    description:
      'Halaman yang Anda cari tidak ditemukan. Tautannya mungkin sudah berubah, dipindahkan, atau tidak lagi tersedia.',
  },
};

function sendErrorPage(res, statusCode = 404) {
  const meta = HTTP_STATUS_PAGES[statusCode] || HTTP_STATUS_PAGES[404];
  const html = ERROR_TEMPLATE
    .replace(/\{\{CODE\}\}/g, meta.code)
    .replace(/\{\{TITLE\}\}/g, meta.title)
    .replace(/\{\{DESCRIPTION\}\}/g, meta.description);
  res.set('Cache-Control', 'no-store');
  return res.status(Number(meta.code)).type('html').send(html);
}

// Aset gambar publik (dibutuhkan oleh halaman login & dashboard)
app.use('/image', express.static(path.join(PUBLIC_DIR, 'image'), { maxAge: '7d', index: false }));

// ---- Auth Routes (publik) ------------------------------------------------
app.get('/login', (req, res) => {
  const session = getValidSession(req.cookies[SESSION_COOKIE], req.ip);
  if (session) return res.redirect('/');
  res.set('Cache-Control', 'no-store');
  return res.sendFile(path.join(PUBLIC_DIR, 'login.html'));
});

app.get('/api/auth/captcha', (req, res) => {
  const now = Date.now();
  pruneStore(captchaStore, now, 1000);

  // Hapus captcha sebelumnya milik browser ini jika ada
  const prevId = req.cookies[CAPTCHA_COOKIE];
  if (prevId) captchaStore.delete(prevId);

  const captcha = svgCaptcha.create({
    size: 5,
    ignoreChars: '0oO1lIi',
    noise: 3,
    color: true,
    background: '#18181b',
    width: 150,
    height: 46,
    fontSize: 42,
  });

  const captchaId = crypto.randomBytes(16).toString('hex');
  captchaStore.set(captchaId, {
    text: captcha.text.toLowerCase(),
    expiresAt: now + CAPTCHA_TTL_MS,
  });

  res.cookie(CAPTCHA_COOKIE, captchaId, {
    httpOnly: true,
    sameSite: 'lax',
    secure: COOKIE_SECURE,
    path: '/api/auth',
    maxAge: CAPTCHA_TTL_MS,
  });
  res.set('Cache-Control', 'no-store');
  res.json({ captchaId, svg: captcha.data });
});

app.post('/api/auth/login', (req, res) => {
  const clientIp = normalizeIp(req.ip) || '-';
  const username = typeof req.body?.username === 'string' ? req.body.username.trim() : '';
  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  const captchaInput = typeof req.body?.captcha === 'string' ? req.body.captcha.trim().toLowerCase() : '';
  const captchaId = req.cookies[CAPTCHA_COOKIE] || (typeof req.body?.captchaId === 'string' ? req.body.captchaId.trim() : '');

  // Rate limiter per IP
  const rl = checkRateLimit(clientIp);
  if (rl.limited) {
    auditLog('WARN', 'AUTH_LOGIN_FAILED', { user: username || '-', ip: clientIp, reason: 'RATE_LIMITED' });
    res.set('Retry-After', String(rl.retryAfterSec));
    return res.status(429).json({
      error: `Terlalu banyak percobaan gagal. Coba lagi dalam ${rl.retryAfterSec} detik.`,
      code: 'RATE_LIMITED',
    });
  }

  // Validasi CAPTCHA (one-time use: langsung hapus)
  const storedCaptcha = captchaId ? captchaStore.get(captchaId) : null;
  if (captchaId) captchaStore.delete(captchaId);
  res.clearCookie(CAPTCHA_COOKIE, { httpOnly: true, sameSite: 'lax', secure: COOKIE_SECURE, path: '/api/auth' });

  const now = Date.now();
  if (!storedCaptcha || storedCaptcha.expiresAt <= now) {
    recordFailedLogin(clientIp);
    auditLog('WARN', 'AUTH_LOGIN_FAILED', { user: username || '-', ip: clientIp, reason: 'CAPTCHA_EXPIRED' });
    return res.status(400).json({ error: 'CAPTCHA kedaluwarsa. Silakan masukkan kode baru.', code: 'CAPTCHA_EXPIRED' });
  }

  if (!captchaInput || !timingSafeEqualStr(captchaInput, storedCaptcha.text)) {
    recordFailedLogin(clientIp);
    auditLog('WARN', 'AUTH_LOGIN_FAILED', { user: username || '-', ip: clientIp, reason: 'INVALID_CAPTCHA' });
    return res.status(400).json({ error: 'Kode CAPTCHA salah.', code: 'INVALID_CAPTCHA' });
  }

  // Validasi kredensial menggunakan timingSafeEqual
  const userOk = Boolean(AUTH_USERNAME) && timingSafeEqualStr(username, AUTH_USERNAME);
  const passOk = Boolean(AUTH_PASSWORD) && timingSafeEqualStr(password, AUTH_PASSWORD);

  if (!userOk || !passOk) {
    recordFailedLogin(clientIp);
    auditLog('WARN', 'AUTH_LOGIN_FAILED', { user: username || '-', ip: clientIp, reason: 'INVALID_CREDENTIALS' });
    return res.status(401).json({ error: 'Username atau password salah.', code: 'INVALID_CREDENTIALS' });
  }

  // Login sukses: buat sesi baru
  clearFailedLogin(clientIp);
  pruneStore(sessionStore, now, 1000);

  const sid = crypto.randomBytes(32).toString('hex');
  const createdAt = now;
  const expiresAt = now + SESSION_TTL_MS;
  const userAgent = compactUa(req.headers['user-agent']);

  sessionStore.set(sid, {
    username: AUTH_USERNAME,
    ip: clientIp,
    userAgent,
    createdAt,
    expiresAt,
  });

  res.cookie(SESSION_COOKIE, sid, sessionCookieOptions(SESSION_TTL_MS));
  auditLog('INFO', 'AUTH_LOGIN_SUCCESS', {
    user: AUTH_USERNAME,
    ip: clientIp,
    sid: shortSid(sid),
    expiresAt: new Date(expiresAt).toISOString(),
    ua: userAgent,
  });

  return res.json({ ok: true });
});

app.post('/api/auth/logout', (req, res) => {
  const sid = req.cookies[SESSION_COOKIE];
  const clientIp = normalizeIp(req.ip) || '-';
  if (sid) {
    const sess = sessionStore.get(sid);
    sessionStore.delete(sid);
    if (sess) {
      auditLog('INFO', 'AUTH_LOGOUT', {
        user: sess.username,
        ip: clientIp,
        sid: shortSid(sid),
      });
    }
  }
  res.clearCookie(SESSION_COOKIE, sessionCookieOptions());
  return res.json({ ok: true });
});

app.get('/api/auth/me', requireApiAuth, (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({
    username: req.session.username,
    expiresAt: new Date(req.session.expiresAt).toISOString(),
  });
});

// ---- Protected Pages & Assets --------------------------------------------
app.get(['/', '/index.html'], requirePageAuth, (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
});

app.get('/console/:node/:type/:vmid', requireConsolePageAuth, (req, res) => {
  const { node, type, vmid } = req.params;
  if (type === 'node') {
    return sendErrorPage(res, 403);
  }
  if (!NODE_RE.test(node || '') || !GUEST_TYPES.has(type) || !VMID_RE.test(vmid || '')) {
    return sendErrorPage(res, 404);
  }
  res.set('Cache-Control', 'no-store');
  res.sendFile(path.join(PUBLIC_DIR, 'console.html'));
});

app.get('/console.html', requirePageAuth, (req, res) => {
  res.redirect('/');
});

// Aset noVNC & console.js boleh diakses jika ada minimal 1 Direct Console aktif; dashboard.js tetap wajib login
app.use('/vendor/novnc/core', requireConsoleAssetAuth, express.static(path.join(NOVNC_DIR, 'core'), { maxAge: '7d', index: false }));
app.use('/vendor/novnc/vendor', requireConsoleAssetAuth, express.static(path.join(NOVNC_DIR, 'vendor'), { maxAge: '7d', index: false }));
app.get('/js/console.js', requireConsoleAssetAuth, (req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'js', 'console.js'));
});
app.use('/js', requireApiAuth, express.static(path.join(PUBLIC_DIR, 'js'), { index: false }));

// ---- Settings API (tetap wajib login) ------------------------------------
app.post('/api/settings/direct-console/revoke-all', requireApiAuth, (req, res) => {
  const targets = Array.from(directConsoleAllowed);
  directConsoleAllowed.clear();
  let closedSockets = 0;
  for (const t of targets) {
    closedSockets += revokeDirectGuestSockets(t);
  }
  auditLog('INFO', 'DIRECT_CONSOLE_REVOKED_ALL', {
    user: req.session.username,
    sid: shortSid(req.session.sid),
    ip: normalizeIp(req.ip) || '-',
    revoked: targets.length,
    closedSockets,
  });
  res.set('Cache-Control', 'no-store');
  return res.json({ ok: true, revoked: targets.length, closedSockets });
});

app.post('/api/settings/direct-console/:node/:type/:vmid', requireApiAuth, (req, res) => {
  if (!validateGuest(req, res)) return;
  if (typeof req.body?.enabled !== 'boolean') {
    return res.status(400).json({ error: 'Field enabled harus berupa boolean' });
  }
  const { node, type, vmid } = req.params;
  const target = guestKey(node, type, vmid);
  const enabled = req.body.enabled;
  let closedSockets = 0;

  if (enabled) {
    directConsoleAllowed.add(target);
  } else {
    directConsoleAllowed.delete(target);
    closedSockets = revokeDirectGuestSockets(target);
  }

  auditLog('INFO', 'DIRECT_CONSOLE_TOGGLED', {
    user: req.session.username,
    sid: shortSid(req.session.sid),
    ip: normalizeIp(req.ip) || '-',
    target,
    status: enabled ? 'ON' : 'OFF',
    ...(closedSockets > 0 ? { closedSockets } : {}),
  });
  res.set('Cache-Control', 'no-store');
  return res.json({ ok: true, target, enabled });
});

// ---- Protected API -------------------------------------------------------
app.get('/api/resources', requireApiAuth, async (req, res) => {
  try {
    const data = await pveRequest('GET', '/cluster/resources?type=vm');
    const list = (Array.isArray(data) ? data : [])
      .filter((r) => r && (r.type === 'qemu' || r.type === 'lxc'))
      .map((r) => ({
        vmid: r.vmid,
        name: r.name || `${r.type}-${r.vmid}`,
        node: r.node,
        type: r.type,
        status: r.status,
        maxcpu: r.maxcpu || 0,
        maxmem: r.maxmem || 0,
        uptime: r.uptime || 0,
        template: r.template ? 1 : 0,
        directConsole: isDirectConsoleAllowed(r.node, r.type, r.vmid),
      }))
      .sort((a, b) => a.vmid - b.vmid);
    res.json({ data: list });
  } catch (err) {
    sendError(res, err);
  }
});

app.get('/api/status/:node/:type/:vmid', requireConsoleApiAuth, async (req, res) => {
  if (!validateGuest(req, res)) return;
  const { node, type, vmid } = req.params;
  try {
    const d = await pveRequest('GET', `/nodes/${encodeURIComponent(node)}/${type}/${vmid}/status/current`);
    res.json({
      data: {
        vmid: Number(vmid),
        node,
        type,
        name: (d && d.name) || `${type}-${vmid}`,
        status: (d && d.status) || 'unknown',
        uptime: (d && d.uptime) || 0,
      },
    });
  } catch (err) {
    sendError(res, err);
  }
});

app.post('/api/console/:node/:type/:vmid/ticket', requireConsoleApiAuth, async (req, res) => {
  if (!validateGuest(req, res)) return;
  const { node, type, vmid } = req.params;
  try {
    const apiPath = `/nodes/${encodeURIComponent(node)}/${type}/${vmid}/vncproxy`;
    const d = await pveRequest('POST', apiPath, { websocket: 1 });
    if (!d || !d.port || !d.ticket) throw Object.assign(new Error('Respons VNC ticket tidak lengkap'), { status: 502 });
    res.set('Cache-Control', 'no-store');
    res.json({ data: { port: Number(d.port), ticket: d.ticket, node, type, vmid: Number(vmid) } });
  } catch (err) {
    sendError(res, err);
  }
});

app.post('/api/power/:node/:type/:vmid/:action', requireConsoleApiAuth, async (req, res) => {
  if (!validateGuest(req, res)) return;
  const { node, type, vmid, action } = req.params;
  if (!POWER_ACTIONS.has(action)) {
    return res.status(400).json({ error: 'Action harus salah satu dari: start, shutdown, reboot, stop' });
  }
  try {
    const upid = await pveRequest(
      'POST',
      `/nodes/${encodeURIComponent(node)}/${type}/${vmid}/status/${action}`,
      {}
    );
    auditLog('INFO', 'POWER_ACTION', {
      user: req.session.username,
      sid: req.session.sid ? shortSid(req.session.sid) : 'none',
      ip: normalizeIp(req.ip) || '-',
      target: `${node}/${type}/${vmid}`,
      action,
    });
    res.json({ data: { upid, action, node, type, vmid: Number(vmid) } });
  } catch (err) {
    sendError(res, err);
  }
});

app.use('/api', requireApiAuth, (req, res) => res.status(404).json({ error: 'Not found' }));

app.use((req, res) => sendErrorPage(res, 404));

// Error handler umum
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  auditLog('ERROR', 'EXPRESS_ERROR', { detail: err.message || 'Internal server error' });
  res.status(500).json({ error: 'Internal server error' });
});

// ---------------------------------------------------------------------------
// HTTP server + WebSocket bridge
// ---------------------------------------------------------------------------
const server = http.createServer(app);
const wss = new WebSocketServer({
  noServer: true,
  perMessageDeflate: false,
  maxPayload: 64 * 1024 * 1024,
  // noVNC meminta subprotocol "binary"
  handleProtocols: (protocols) => (protocols.has('binary') ? 'binary' : false),
});

const WS_PATH_RE = /^\/ws\/console\/([^/]+)\/([^/]+)\/([^/]+)\/?$/;
let activeSessions = 0;

function rejectUpgrade(socket, code, message) {
  try {
    socket.write(`HTTP/1.1 ${code} ${message}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  } catch (_) { /* abaikan */ }
  socket.destroy();
}

function safeCloseCode(code) {
  // Kode 1005/1006/1015 tidak boleh dikirim secara eksplisit
  if (typeof code !== 'number') return 1000;
  if (code === 1000 || (code >= 1001 && code <= 1014 && ![1004, 1005, 1006].includes(code))) return code;
  if (code >= 3000 && code <= 4999) return code;
  return 1000;
}

function safeReason(reason) {
  const s = Buffer.isBuffer(reason) ? reason.toString('utf8') : String(reason || '');
  // Batas reason close frame = 123 byte
  return Buffer.from(s).subarray(0, 120).toString('utf8');
}

server.on('upgrade', (req, socket, head) => {
  let url;
  try {
    url = new URL(req.url, 'http://localhost');
  } catch (_) {
    return rejectUpgrade(socket, 400, 'Bad Request');
  }

  const m = WS_PATH_RE.exec(url.pathname);
  if (!m) return rejectUpgrade(socket, 404, 'Not Found');

  const clientIp = normalizeIp(clientIpFromUpgrade(req)) || '-';
  if (!isIpAllowed(clientIp)) {
    auditLog('WARN', 'IP_BLOCKED', { ip: clientIp, method: 'WS', path: url.pathname });
    return rejectUpgrade(socket, 403, 'Forbidden');
  }

  const node = decodeURIComponent(m[1]);
  const type = decodeURIComponent(m[2]);
  const vmid = decodeURIComponent(m[3]);
  const target = `${node}/${type}/${vmid}`;

  // Validasi sesi dari cookie pada handshake WebSocket (bypass hanya jika target diizinkan Direct Console)
  const cookies = parseCookieHeader(req.headers.cookie);
  let session = getValidSession(cookies[SESSION_COOKIE], clientIp);
  if (!session) {
    if (isDirectConsoleAllowed(node, type, vmid)) {
      session = { username: 'direct-guest', sid: null, direct: true };
    } else {
      auditLog('WARN', 'WS_AUTH_REJECTED', { ip: clientIp, target });
      return rejectUpgrade(socket, 401, 'Unauthorized');
    }
  }

  const port = url.searchParams.get('port') || '';
  const vncticket = url.searchParams.get('vncticket') || '';

  if (type === 'node') {
    auditLog('WARN', 'WS_NODE_CONSOLE_BLOCKED', { ip: clientIp, target });
    return rejectUpgrade(socket, 403, 'Forbidden');
  }

  if (!NODE_RE.test(node) || !GUEST_TYPES.has(type) || !VMID_RE.test(vmid) ||
      !/^\d{1,5}$/.test(port) || !vncticket) {
    return rejectUpgrade(socket, 400, 'Bad Request');
  }

  wss.handleUpgrade(req, socket, head, (browserWs) => {
    bridge(browserWs, { node, type, vmid, port, vncticket, clientIp, session });
  });
});

function bridge(browserWs, { node, type, vmid, port, vncticket, clientIp, session }) {
  const target = `${node}/${type}/${vmid}`;
  const sidShort = session.sid ? shortSid(session.sid) : 'none';
  const wsProto = PVE_IS_HTTPS ? 'wss' : 'ws';
  const wsPath = `/api2/json/nodes/${encodeURIComponent(node)}/${type}/${vmid}/vncwebsocket`;
  const upstreamUrl =
    `${wsProto}://${PVE_HOST_NO_PROTOCOL}${wsPath}?port=${port}&vncticket=${encodeURIComponent(vncticket)}`;

  activeSessions += 1;
  auditLog('INFO', 'CONSOLE_SESSION_OPEN', {
    user: session.username,
    sid: sidShort,
    ip: clientIp,
    target,
    active: activeSessions,
  });

  const pveWs = new WebSocket(upstreamUrl, ['binary'], {
    headers: { Authorization: PVE_AUTH_HEADER },
    rejectUnauthorized: PVE_VERIFY_SSL,
    perMessageDeflate: false,
    handshakeTimeout: 15000,
    maxPayload: 64 * 1024 * 1024,
  });

  const pending = []; // frame dari browser sebelum upstream siap
  let cleanedUp = false;
  let keepAlive = null;
  let browserAlive = true;

  const cleanup = (origin, code, reason) => {
    if (cleanedUp) return;
    cleanedUp = true;
    if (session.direct) {
      const set = directGuestSockets.get(target);
      if (set) {
        set.delete(cleanup);
        if (set.size === 0) directGuestSockets.delete(target);
      }
    }
    if (keepAlive) { clearInterval(keepAlive); keepAlive = null; }
    pending.length = 0;
    const c = safeCloseCode(code);
    const r = safeReason(reason);

    for (const ws of [pveWs, browserWs]) {
      try {
        if (ws.readyState === WebSocket.OPEN) {
          ws.close(c, r);
          // Jika handshake close tidak selesai, paksa terminate
          setTimeout(() => { try { ws.terminate(); } catch (_) { /* noop */ } }, 2000).unref();
        } else if (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.CLOSING) {
          ws.terminate();
        }
      } catch (_) {
        try { ws.terminate(); } catch (__) { /* noop */ }
      }
    }
    activeSessions = Math.max(0, activeSessions - 1);
    auditLog('INFO', 'CONSOLE_SESSION_CLOSE', {
      user: session.username,
      sid: sidShort,
      ip: clientIp,
      target,
      origin,
      code: code ?? '-',
      active: activeSessions,
    });
  };

  // Simpan referensi socket direct-guest agar bisa langsung diputus saat Direct Console dimatikan
  if (session.direct) {
    let set = directGuestSockets.get(target);
    if (!set) {
      set = new Set();
      directGuestSockets.set(target, set);
    }
    set.add(cleanup);
  }

  // ---- Browser -> Proxmox
  browserWs.on('message', (data, isBinary) => {
    if (pveWs.readyState === WebSocket.OPEN) {
      pveWs.send(data, { binary: isBinary });
    } else if (pveWs.readyState === WebSocket.CONNECTING) {
      pending.push([data, isBinary]);
    }
  });
  browserWs.on('close', (code, reason) => cleanup('browser', code, reason));
  browserWs.on('error', (err) => {
    auditLog('ERROR', 'WS_BROWSER_ERROR', { user: session.username, sid: sidShort, target, detail: err.message });
    cleanup('browser-error', 1011, 'browser error');
  });
  browserWs.on('pong', () => { browserAlive = true; });

  // ---- Proxmox -> Browser
  pveWs.on('open', () => {
    while (pending.length) {
      const [d, b] = pending.shift();
      pveWs.send(d, { binary: b });
    }
  });
  pveWs.on('message', (data, isBinary) => {
    if (browserWs.readyState === WebSocket.OPEN) {
      browserWs.send(data, { binary: isBinary });
    }
  });
  pveWs.on('unexpected-response', (req, res) => {
    auditLog('ERROR', 'WS_UPSTREAM_REJECTED', { user: session.username, sid: sidShort, target, status: res.statusCode });
    cleanup('proxmox-http', 4502, `Proxmox menolak koneksi: HTTP ${res.statusCode}`);
    try { req.destroy(); } catch (_) { /* noop */ }
  });
  pveWs.on('close', (code, reason) => cleanup('proxmox', code, reason));
  pveWs.on('error', (err) => {
    auditLog('ERROR', 'WS_UPSTREAM_ERROR', { user: session.username, sid: sidShort, target, detail: err.message });
    cleanup('proxmox-error', 4502, 'Proxmox connection error');
  });

  // Keepalive per-sesi ke browser (HANYA selama sesi aktif, tidak menyentuh Proxmox API).
  // Mendeteksi koneksi half-open agar tidak ada zombie connection ke Proxmox.
  keepAlive = setInterval(() => {
    if (!browserAlive) {
      cleanup('browser-timeout', 1001, 'timeout');
      return;
    }
    browserAlive = false;
    try { browserWs.ping(); } catch (_) { cleanup('browser-ping-error', 1011, 'ping error'); }
  }, 30000);
}

// ---------------------------------------------------------------------------
// Start & graceful shutdown
// ---------------------------------------------------------------------------
server.listen(PORT, () => {
  auditLog('INFO', 'SERVER_START', {
    port: PORT,
    proxmox: PVE_URL.origin,
    verifySsl: PVE_VERIFY_SSL,
    sessionTtlHours: SESSION_TTL_HOURS,
    cookieSecure: COOKIE_SECURE,
    directConsoleCount: directConsoleAllowed.size,
    ipWhitelist: ALLOWED_IPS.length ? ALLOWED_IPS.join(',') : 'disabled',
  });
});

function shutdown(signal) {
  auditLog('INFO', 'SERVER_SHUTDOWN', { signal });
  for (const client of wss.clients) {
    try { client.close(1001, 'server shutdown'); } catch (_) { /* noop */ }
  }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
