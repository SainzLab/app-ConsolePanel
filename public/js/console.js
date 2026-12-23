import RFB from '/vendor/novnc/core/rfb.js';

const parts = window.location.pathname.split('/').filter(Boolean);
const NODE = decodeURIComponent(parts[1] || '');
const TYPE = parts[2] || '';
const VMID = parts[3] || '';
const IS_QEMU = TYPE === 'qemu';
const API_BASE = `${encodeURIComponent(NODE)}/${TYPE}/${VMID}`;

const $ = (id) => document.getElementById(id);
const els = {
  title: $('consoleTitle'),
  subtitle: $('consoleSubtitle'),
  screen: $('screen'),
  pill: $('statusPill'),
  dot: $('statusDot'),
  statusText: $('statusText'),
  mobileStatusBadge: $('mobileStatusBadge'),
  mobileStatusDot: $('mobileStatusDot'),
  btnShutdown: $('btnShutdown'),
  btnReboot: $('btnReboot'),
  btnStop: $('btnStop'),
  btnPaste: $('btnPaste'),
  btnCAD: $('btnCAD'),
  btnReconnect: $('btnReconnect'),
  btnClose: $('btnClose'),
  btnMobileMenu: $('btnMobileMenu'),
  mobileMenu: $('mobileMenu'),
  mBtnZoom: $('mBtnZoom'),
  mZoomLabel: $('mZoomLabel'),
  mBtnReconnect: $('mBtnReconnect'),
  mBtnCAD: $('mBtnCAD'),
  mBtnShutdown: $('mBtnShutdown'),
  mBtnReboot: $('mBtnReboot'),
  mBtnStop: $('mBtnStop'),
  mobileKeysBar: $('mobileKeysBar'),
  mobileKbdBridge: $('mobileKbdBridge'),
  mkKeyboard: $('mkKeyboard'),
  mkCtrl: $('mkCtrl'),
  mkAlt: $('mkAlt'),
  pasteModal: $('pasteModal'),
  pasteClose: $('pasteClose'),
  pasteReadClip: $('pasteReadClip'),
  pasteInput: $('pasteInput'),
  pasteCount: $('pasteCount'),
  pasteNewlineWarn: $('pasteNewlineWarn'),
  pasteProgress: $('pasteProgress'),
  pasteProgressText: $('pasteProgressText'),
  pasteCancel: $('pasteCancel'),
  pasteStop: $('pasteStop'),
  pasteSend: $('pasteSend'),
  overlay: $('overlay'),
  overlayIconWrap: $('overlayIconWrap'),
  overlayTitle: $('overlayTitle'),
  overlayText: $('overlayText'),
  overlayActions: $('overlayActions'),
  overlayStart: $('overlayStart'),
  overlayReconnect: $('overlayReconnect'),
  modal: $('modal'),
  modalIconWrap: $('modalIconWrap'),
  modalTitle: $('modalTitle'),
  modalText: $('modalText'),
  modalOk: $('modalOk'),
  modalCancel: $('modalCancel'),
  toasts: $('toasts'),
};

let rfb = null;
let guestName = `${TYPE}-${VMID}`;
let connecting = false;
let leaving = false;
let connectSeq = 0;
let connectionState = 'connecting';
let isPasting = false;
let pasteAborted = false;
let zoomModeFit = true;
let stickyCtrl = false;
let stickyAlt = false;
const intentionallyClosed = new WeakSet();

function icons() {
  if (window.lucide && typeof window.lucide.createIcons === 'function') {
    window.lucide.createIcons();
  }
}

function setIcon(wrap, name, cls) {
  wrap.innerHTML = `<i data-lucide="${name}" class="${cls}"></i>`;
  icons();
}

function escapeHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function show(el, displayClass, visible) {
  el.classList.toggle('hidden', !visible);
  el.classList.toggle(displayClass, visible);
}

function toast(message, kind = 'info') {
  const colors = {
    success: 'border-emerald-800/70 text-emerald-300',
    error: 'border-red-800/70 text-red-300',
    warn: 'border-amber-800/70 text-amber-300',
    info: 'border-zinc-700 text-zinc-200',
  };
  const iconName = { success: 'check-circle-2', error: 'alert-circle', warn: 'alert-triangle', info: 'info' }[kind];
  const el = document.createElement('div');
  el.className = `pointer-events-auto max-w-sm flex items-start gap-2 rounded-lg border bg-[#18181b]/95 backdrop-blur px-3 py-2 text-sm shadow-xl transition-all duration-300 opacity-0 translate-y-2 ${colors[kind]}`;
  el.innerHTML = `<i data-lucide="${iconName}" class="w-4 h-4 shrink-0 mt-0.5"></i><span class="break-words">${escapeHtml(message)}</span>`;
  els.toasts.appendChild(el);
  icons();
  requestAnimationFrame(() => el.classList.remove('opacity-0', 'translate-y-2'));
  setTimeout(() => {
    el.classList.add('opacity-0', 'translate-y-2');
    setTimeout(() => el.remove(), 300);
  }, 5000);
}

async function api(method, url) {
  const res = await fetch(url, {
    method,
    headers: { Accept: 'application/json' },
    cache: 'no-store',
  });
  if (res.status === 401) {
    leaving = true;
    teardown();
    window.location.reload();
    throw new Error('Akses console tidak diizinkan atau sesi berakhir.');
  }
  let body = null;
  try { body = await res.json(); } catch (_) { /* non-json */ }
  if (!res.ok) throw new Error((body && body.error) || `HTTP ${res.status}`);
  return body ? body.data : null;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const PILL_BASE = 'hidden md:inline-flex h-7 px-3 items-center gap-1.5 rounded-full border text-xs font-bold';
const PILL = {
  connected: {
    pill: 'bg-white text-green-600 border-green-500',
    dot: 'bg-green-500',
    text: 'Connected',
  },
  connecting: {
    pill: 'bg-yellow-50 text-yellow-700 border-yellow-500',
    dot: 'bg-yellow-500 animate-pulse',
    text: 'Connecting...',
  },
  disconnected: {
    pill: 'bg-red-50 text-red-600 border-red-500',
    dot: 'bg-red-500',
    text: 'Disconnected',
  },
};

function setStatus(kind) {
  connectionState = kind;
  const s = PILL[kind];
  els.pill.className = `${PILL_BASE} ${s.pill}`;
  els.dot.className = `w-1.5 h-1.5 rounded-full ${s.dot}`;
  els.statusText.textContent = s.text;
  if (els.mobileStatusDot) els.mobileStatusDot.className = `w-2.5 h-2.5 rounded-full ${s.dot}`;
  if (els.mobileStatusBadge) els.mobileStatusBadge.title = s.text;
  const cadDisabled = !(IS_QEMU && kind === 'connected');
  els.btnCAD.disabled = cadDisabled;
  if (els.mBtnCAD) els.mBtnCAD.disabled = cadDisabled;
  if (els.btnPaste) els.btnPaste.disabled = kind !== 'connected';
  if (kind !== 'connected' && isPasting) {
    pasteAborted = true;
  }
}

function showOverlay({ icon, iconClass, title, text, actions = false, start = false }) {
  setIcon(els.overlayIconWrap, icon, iconClass);
  els.overlayTitle.textContent = title;
  els.overlayText.textContent = text || '';
  show(els.overlayActions, 'flex', actions);
  show(els.overlayStart, 'inline-flex', start);
  show(els.overlay, 'flex', true);
}

function hideOverlay() {
  show(els.overlay, 'flex', false);
}

function overlayConnecting(text) {
  showOverlay({
    icon: 'loader-2',
    iconClass: 'w-6 h-6 text-zinc-400 animate-spin',
    title: 'Menghubungkan ke console...',
    text,
  });
}

function overlayDisconnected(title, text, { start = false } = {}) {
  showOverlay({
    icon: start ? 'power' : 'unplug',
    iconClass: `w-6 h-6 ${start ? 'text-zinc-400' : 'text-red-400'}`,
    title,
    text,
    actions: true,
    start,
  });
}

const MODAL_VARIANTS = {
  danger: { wrap: 'bg-red-500/10 text-red-400', ok: 'bg-red-600 hover:bg-red-500' },
  warn: { wrap: 'bg-amber-500/10 text-amber-400', ok: 'bg-amber-600 hover:bg-amber-500' },
  success: { wrap: 'bg-emerald-500/10 text-emerald-400', ok: 'bg-emerald-600 hover:bg-emerald-500' },
};

function confirmModal({ icon, title, text, okText, variant = 'danger' }) {
  return new Promise((resolve) => {
    const v = MODAL_VARIANTS[variant];
    els.modalIconWrap.className = `w-9 h-9 rounded-lg flex items-center justify-center shrink-0 ${v.wrap}`;
    setIcon(els.modalIconWrap, icon, 'w-5 h-5');
    els.modalTitle.textContent = title;
    els.modalText.textContent = text;
    els.modalOk.textContent = okText;
    els.modalOk.className = `h-9 px-4 rounded-md text-sm text-white font-medium ${v.ok}`;
    show(els.modal, 'flex', true);

    const close = (val) => {
      show(els.modal, 'flex', false);
      els.modalOk.removeEventListener('click', onOk);
      els.modalCancel.removeEventListener('click', onCancel);
      els.modal.removeEventListener('click', onBackdrop);
      document.removeEventListener('keydown', onKey, true);
      if (rfb) rfb.focus();
      resolve(val);
    };
    const onOk = () => close(true);
    const onCancel = () => close(false);
    const onBackdrop = (e) => { if (e.target === els.modal) close(false); };
    const onKey = (e) => {
      if (e.key === 'Escape') { e.stopPropagation(); close(false); }
    };

    if (rfb) rfb.blur();
    els.modalOk.addEventListener('click', onOk);
    els.modalCancel.addEventListener('click', onCancel);
    els.modal.addEventListener('click', onBackdrop);
    document.addEventListener('keydown', onKey, true);
    els.modalCancel.focus();
  });
}

function teardown() {
  if (rfb) {
    const old = rfb;
    rfb = null;
    intentionallyClosed.add(old);
    try { old.disconnect(); } catch (_) { /* noop */ }
  }
}

async function loadGuestInfo() {
  try {
    const info = await api('GET', `/api/status/${API_BASE}`);
    guestName = info.name || guestName;
    els.subtitle.textContent = guestName;
    const roleLabel = `${IS_QEMU ? 'VPS' : 'LXC'} Console`;
    document.title = `${guestName} · ${roleLabel} · Sainzlab`;
    return info;
  } catch (err) {
    els.subtitle.textContent = `${TYPE}/${VMID} @ ${NODE}`;
    toast(`Gagal membaca status: ${err.message}`, 'error');
    return null;
  }
}

async function connect({ checkStatus = true } = {}) {
  if (connecting) return;
  connecting = true;
  const seq = ++connectSeq;

  teardown();
  setStatus('connecting');
  overlayConnecting('Meminta tiket VNC dari Proxmox');

  try {
    if (checkStatus) {
      const info = await loadGuestInfo();
      if (seq !== connectSeq) return;
      if (info && info.status !== 'running') {
        setStatus('disconnected');
        overlayDisconnected(
          `${IS_QEMU ? 'VM' : 'Container'} tidak berjalan`,
          `Status saat ini: ${info.status}. Nyalakan terlebih dahulu untuk membuka console.`,
          { start: true }
        );
        return;
      }
    }

    const t = await api('POST', `/api/console/${API_BASE}/ticket`);
    if (seq !== connectSeq) return;

    overlayConnecting('Membuka WebSocket ke Proxmox');

    const proto = window.location.protocol === 'https:' ? 'wss' : 'ws';
    const wsUrl =
      `${proto}://${window.location.host}/ws/console/${API_BASE}` +
      `?port=${encodeURIComponent(t.port)}&vncticket=${encodeURIComponent(t.ticket)}`;

    const instance = new RFB(els.screen, wsUrl, {
      credentials: { password: t.ticket },
      shared: true,
      wsProtocols: ['binary'],
    });
    instance.scaleViewport = zoomModeFit;
    instance.resizeSession = false;
    instance.clipViewport = !zoomModeFit;
    instance.dragViewport = !zoomModeFit;
    instance.showDotCursor = true;
    instance.focusOnClick = true;
    instance.background = '#000000';
    instance.qualityLevel = 6;
    instance.compressionLevel = 2;

    instance.addEventListener('connect', () => {
      if (instance !== rfb) return;
      setStatus('connected');
      hideOverlay();
      instance.focus();
    });

    instance.addEventListener('disconnect', (e) => {
      if (intentionallyClosed.has(instance) || instance !== rfb) return;
      const clean = e.detail && e.detail.clean;
      rfb = null;
      setStatus('disconnected');
      if (leaving) return;
      overlayDisconnected(
        'Koneksi console terputus',
        clean ? 'Sesi VNC ditutup oleh server.' : 'Koneksi ke Proxmox terputus secara tidak normal.'
      );
      if (!clean) toast('Koneksi console terputus.', 'error');
    });

    instance.addEventListener('credentialsrequired', () => {
      instance.sendCredentials({ password: t.ticket });
    });

    instance.addEventListener('securityfailure', (e) => {
      const reason = (e.detail && e.detail.reason) || 'Autentikasi VNC gagal';
      toast(`Security failure: ${reason}`, 'error');
    });

    rfb = instance;
  } catch (err) {
    if (seq !== connectSeq) return;
    setStatus('disconnected');
    overlayDisconnected('Gagal membuka console', err.message);
    toast(`Gagal konek: ${err.message}`, 'error');
  } finally {
    if (seq === connectSeq) connecting = false;
  }
}

function reconnect() {
  connecting = false;
  connect();
}

const POWER_META = {
  start: {
    icon: 'play', variant: 'success', okText: 'Start', title: 'Start',
    text: () => `Nyalakan ${guestName} (#${VMID})?`,
  },
  shutdown: {
    icon: 'power-off', variant: 'danger', okText: 'Shutdown', title: 'Shutdown',
    text: () => `Kirim sinyal shutdown (graceful/ACPI) ke ${guestName} (#${VMID})?`,
  },
  reboot: {
    icon: 'rotate-ccw', variant: 'warn', okText: 'Reboot', title: 'Reboot',
    text: () => `Reboot ${guestName} (#${VMID})? Sesi console bisa terputus sementara.`,
  },
  stop: {
    icon: 'zap', variant: 'danger', okText: 'Ya, Force stop', title: 'Force stop',
    text: () => `PERINGATAN: Force stop akan mematikan ${guestName} (#${VMID}) secara paksa seperti mencabut kabel listrik. Data yang belum tersimpan bisa hilang. Lanjutkan?`,
  },
};

const powerButtons = () => [els.btnShutdown, els.btnReboot, els.btnStop, els.overlayStart];

async function power(action) {
  const meta = POWER_META[action];
  const ok = await confirmModal({
    icon: meta.icon,
    title: `${meta.title} ${IS_QEMU ? 'VM' : 'LXC'}`,
    text: meta.text(),
    okText: meta.okText,
    variant: meta.variant,
  });
  if (!ok) return;

  powerButtons().forEach((b) => { b.disabled = true; b.classList.add('opacity-50'); });
  try {
    await api('POST', `/api/power/${API_BASE}/${action}`);
    toast(`Perintah ${meta.title.toLowerCase()} dikirim ke ${guestName}.`, 'success');

    if (action === 'start') {
      overlayConnecting(`Menunggu ${IS_QEMU ? 'VM' : 'container'} menyala...`);
      await sleep(3000);
      reconnect();
    } else if (action === 'reboot' && !IS_QEMU) {
      overlayConnecting('Menunggu container reboot...');
      await sleep(5000);
      reconnect();
    }
  } catch (err) {
    toast(`Gagal ${meta.title.toLowerCase()}: ${err.message}`, 'error');
  } finally {
    powerButtons().forEach((b) => { b.disabled = false; b.classList.remove('opacity-50'); });
  }
}

const KEYSYM_BACKSPACE = 0xFF08;
const KEYSYM_RETURN = 0xFF0D;
const KEYSYM_TAB = 0xFF09;
const KEYSYM_ESC = 0xFF1B;
const KEYSYM_SHIFT_L = 0xFFE1;
const KEYSYM_CTRL_L = 0xFFE3;
const KEYSYM_ALT_L = 0xFFE9;
const KEYSYM_LEFT = 0xFF51;
const KEYSYM_UP = 0xFF52;
const KEYSYM_RIGHT = 0xFF53;
const KEYSYM_DOWN = 0xFF54;
const SHIFT_CHARS = new Set('ABCDEFGHIJKLMNOPQRSTUVWXYZ~!@#$%^&*()_+{}|:"<>?');

function applyZoomMode() {
  if (rfb) {
    rfb.scaleViewport = zoomModeFit;
    rfb.clipViewport = !zoomModeFit;
    rfb.dragViewport = !zoomModeFit;
  }
  if (els.mZoomLabel) {
    els.mZoomLabel.textContent = zoomModeFit ? 'Fit' : '1:1';
  }
}

function toggleZoomMode() {
  zoomModeFit = !zoomModeFit;
  applyZoomMode();
  toast(zoomModeFit ? 'Mode Zoom: Fit (otomatis pas layar)' : 'Mode Zoom: 1:1 (geser layar untuk pan)', 'info');
}

function updateStickyModUi() {
  if (els.mkCtrl) {
    els.mkCtrl.setAttribute('aria-pressed', String(stickyCtrl));
    els.mkCtrl.classList.toggle('bg-orange-500', stickyCtrl);
    els.mkCtrl.classList.toggle('border-orange-400', stickyCtrl);
    els.mkCtrl.classList.toggle('text-white', stickyCtrl);
    els.mkCtrl.classList.toggle('bg-[#121214]', !stickyCtrl);
    els.mkCtrl.classList.toggle('border-zinc-700', !stickyCtrl);
    els.mkCtrl.classList.toggle('text-zinc-200', !stickyCtrl);
  }
  if (els.mkAlt) {
    els.mkAlt.setAttribute('aria-pressed', String(stickyAlt));
    els.mkAlt.classList.toggle('bg-orange-500', stickyAlt);
    els.mkAlt.classList.toggle('border-orange-400', stickyAlt);
    els.mkAlt.classList.toggle('text-white', stickyAlt);
    els.mkAlt.classList.toggle('bg-[#121214]', !stickyAlt);
    els.mkAlt.classList.toggle('border-zinc-700', !stickyAlt);
    els.mkAlt.classList.toggle('text-zinc-200', !stickyAlt);
  }
}

function releaseStickyMods() {
  if (stickyCtrl || stickyAlt) {
    stickyCtrl = false;
    stickyAlt = false;
    updateStickyModUi();
  }
}

function sendSingleKey(keysym, code = null, { useSticky = true } = {}) {
  if (!rfb || connectionState !== 'connected') {
    toast('Console belum terhubung.', 'warn');
    return;
  }
  const withCtrl = useSticky && stickyCtrl;
  const withAlt = useSticky && stickyAlt;

  if (withCtrl) rfb.sendKey(KEYSYM_CTRL_L, 'ControlLeft', true);
  if (withAlt) rfb.sendKey(KEYSYM_ALT_L, 'AltLeft', true);
  rfb.sendKey(keysym, code, true);
  rfb.sendKey(keysym, code, false);
  if (withAlt) rfb.sendKey(KEYSYM_ALT_L, 'AltLeft', false);
  if (withCtrl) rfb.sendKey(KEYSYM_CTRL_L, 'ControlLeft', false);

  if (withCtrl || withAlt) releaseStickyMods();
}

function sendTypedChar(ch) {
  if (!rfb || connectionState !== 'connected') return;
  const code = ch.charCodeAt(0);
  if (code < 0x20 || code > 0x7E) return;

  const withCtrl = stickyCtrl;
  const withAlt = stickyAlt;
  const needShift = !withCtrl && SHIFT_CHARS.has(ch);
  const sym = withCtrl ? ch.toLowerCase().charCodeAt(0) : code;

  if (withCtrl) rfb.sendKey(KEYSYM_CTRL_L, 'ControlLeft', true);
  if (withAlt) rfb.sendKey(KEYSYM_ALT_L, 'AltLeft', true);
  if (needShift) rfb.sendKey(KEYSYM_SHIFT_L, 'ShiftLeft', true);
  rfb.sendKey(sym, null, true);
  rfb.sendKey(sym, null, false);
  if (needShift) rfb.sendKey(KEYSYM_SHIFT_L, 'ShiftLeft', false);
  if (withAlt) rfb.sendKey(KEYSYM_ALT_L, 'AltLeft', false);
  if (withCtrl) rfb.sendKey(KEYSYM_CTRL_L, 'ControlLeft', false);

  if (withCtrl || withAlt) releaseStickyMods();
}

function handleMobileExtraKey(key) {
  if (!rfb || connectionState !== 'connected') {
    toast('Console belum terhubung.', 'warn');
    return;
  }
  switch (key) {
    case 'esc': sendSingleKey(KEYSYM_ESC, 'Escape'); break;
    case 'tab': sendSingleKey(KEYSYM_TAB, 'Tab'); break;
    case 'ctrl-c':
      rfb.sendKey(KEYSYM_CTRL_L, 'ControlLeft', true);
      rfb.sendKey('c'.charCodeAt(0), 'KeyC', true);
      rfb.sendKey('c'.charCodeAt(0), 'KeyC', false);
      rfb.sendKey(KEYSYM_CTRL_L, 'ControlLeft', false);
      releaseStickyMods();
      break;
    case 'left': sendSingleKey(KEYSYM_LEFT, 'ArrowLeft'); break;
    case 'up': sendSingleKey(KEYSYM_UP, 'ArrowUp'); break;
    case 'down': sendSingleKey(KEYSYM_DOWN, 'ArrowDown'); break;
    case 'right': sendSingleKey(KEYSYM_RIGHT, 'ArrowRight'); break;
    default: break;
  }
}

function setupVisualViewport() {
  const vv = window.visualViewport;
  if (!vv) return;
  const syncHeight = () => {
    document.body.style.height = `${Math.round(vv.height)}px`;
    window.scrollTo(0, 0);
  };
  vv.addEventListener('resize', syncHeight);
  vv.addEventListener('scroll', syncHeight);
  syncHeight();
}

function closeMobileMenu() {
  if (!els.mobileMenu || !els.btnMobileMenu) return;
  els.mobileMenu.classList.add('hidden');
  els.btnMobileMenu.setAttribute('aria-expanded', 'false');
}

function toggleMobileMenu() {
  if (!els.mobileMenu || !els.btnMobileMenu) return;
  const opening = els.mobileMenu.classList.contains('hidden');
  els.mobileMenu.classList.toggle('hidden', !opening);
  els.btnMobileMenu.setAttribute('aria-expanded', String(opening));
}

function updatePasteMeta() {
  const text = els.pasteInput.value;
  els.pasteCount.textContent = `(${text.length} karakter)`;
  const hasNewline = /[\r\n]/.test(text);
  show(els.pasteNewlineWarn, 'flex', hasNewline);
  els.pasteSend.disabled = isPasting || text.length === 0;
}

function setPastingUi(active) {
  isPasting = active;
  els.pasteInput.disabled = active;
  els.pasteReadClip.disabled = active;
  els.pasteSend.disabled = active || els.pasteInput.value.length === 0;
  els.pasteCancel.classList.toggle('hidden', active);
  show(els.pasteStop, 'inline-flex', active);
  show(els.pasteProgress, 'flex', active);
}

function openPasteModal() {
  if (connectionState !== 'connected' || !rfb) {
    toast('Console belum terhubung.', 'warn');
    return;
  }
  if (rfb) rfb.blur();
  updatePasteMeta();
  show(els.pasteModal, 'flex', true);
  setTimeout(() => els.pasteInput.focus(), 20);
}

function closePasteModal() {
  if (isPasting) {
    pasteAborted = true;
    return;
  }
  show(els.pasteModal, 'flex', false);
  if (rfb && connectionState === 'connected') rfb.focus();
}

async function readFromClipboard() {
  if (!navigator.clipboard || typeof navigator.clipboard.readText !== 'function') {
    toast('Browser tidak mendukung baca clipboard otomatis (gunakan Ctrl+V di kotak teks).', 'warn');
    els.pasteInput.focus();
    return;
  }
  try {
    const text = await navigator.clipboard.readText();
    if (!text) {
      toast('Clipboard kosong.', 'info');
    } else {
      els.pasteInput.value = text;
      updatePasteMeta();
      toast('Teks berhasil dibaca dari clipboard.', 'success');
    }
  } catch (_) {
    toast('Izin baca clipboard ditolak browser. Gunakan Ctrl+V di kotak teks.', 'warn');
  }
  els.pasteInput.focus();
}

async function sendTextToConsole(rawText) {
  if (isPasting) return;
  if (connectionState !== 'connected' || !rfb) {
    toast('Console tidak terhubung.', 'error');
    return;
  }

  const normalized = String(rawText || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (!normalized) return;

  pasteAborted = false;
  setPastingUi(true);

  const total = normalized.length;
  let sent = 0;
  let skipped = 0;
  let shiftHeld = false;

  try {
    for (let i = 0; i < total; i++) {
      if (pasteAborted || !rfb || connectionState !== 'connected') break;

      const ch = normalized[i];
      const code = ch.charCodeAt(0);
      els.pasteProgressText.textContent = `Mengetik... ${i + 1} / ${total} karakter`;

      if (ch === '\n') {
        rfb.sendKey(KEYSYM_RETURN, 'Enter', true);
        await sleep(8);
        rfb.sendKey(KEYSYM_RETURN, 'Enter', false);
        sent += 1;
      } else if (ch === '\t') {
        rfb.sendKey(KEYSYM_TAB, 'Tab', true);
        await sleep(8);
        rfb.sendKey(KEYSYM_TAB, 'Tab', false);
        sent += 1;
      } else if (code >= 0x20 && code <= 0x7E) {
        const needShift = SHIFT_CHARS.has(ch);
        if (needShift) {
          rfb.sendKey(KEYSYM_SHIFT_L, 'ShiftLeft', true);
          shiftHeld = true;
          await sleep(4);
        }
        rfb.sendKey(code, null, true);
        await sleep(8);
        rfb.sendKey(code, null, false);
        if (needShift) {
          await sleep(4);
          rfb.sendKey(KEYSYM_SHIFT_L, 'ShiftLeft', false);
          shiftHeld = false;
        }
        sent += 1;
      } else {
        skipped += 1;
      }

      if (i < total - 1) {
        await sleep(18);
      }
    }
  } finally {
    if (shiftHeld && rfb && connectionState === 'connected') {
      try { rfb.sendKey(KEYSYM_SHIFT_L, 'ShiftLeft', false); } catch (_) { /* noop */ }
    }
    const wasAborted = pasteAborted;
    pasteAborted = false;
    setPastingUi(false);

    if (wasAborted) {
      toast(`Pengiriman dihentikan (${sent}/${total} karakter terkirim).`, 'warn');
    } else {
      els.pasteInput.value = '';
      updatePasteMeta();
      show(els.pasteModal, 'flex', false);
      const extra = skipped > 0 ? ` (${skipped} non-ASCII dilewati)` : '';
      toast(`Berhasil mengirim ${sent} karakter ke console${extra}.`, 'success');
      if (rfb && connectionState === 'connected') rfb.focus();
    }
  }
}

async function sendCtrlAltDelConfirmed() {
  if (!rfb || !IS_QEMU || connectionState !== 'connected') return;
  const ok = await confirmModal({
    icon: 'keyboard',
    title: 'Kirim Ctrl+Alt+Del',
    text: `Kirim kombinasi Ctrl+Alt+Del ke ${guestName} (#${VMID})? Pada beberapa sistem operasi (seperti Linux), perintah ini dapat langsung me-reboot VM.`,
    okText: 'Kirim Ctrl+Alt+Del',
    variant: 'warn',
  });
  if (!ok || !rfb || connectionState !== 'connected') return;
  rfb.sendCtrlAltDel();
  toast('Ctrl+Alt+Del terkirim.', 'info');
  rfb.focus();
}

function init() {
  if (TYPE === 'node') {
    els.title.textContent = 'Console';
    els.subtitle.textContent = 'Akses dinonaktifkan';
    setStatus('disconnected');
    overlayDisconnected('Console host dinonaktifkan', 'Akses console/shell untuk node/host Proxmox dinonaktifkan demi keamanan.');
    return;
  }

  if (!['qemu', 'lxc'].includes(TYPE) || !/^\d+$/.test(VMID) || !NODE) {
    els.title.textContent = 'Console';
    els.subtitle.textContent = 'URL tidak valid';
    setStatus('disconnected');
    overlayDisconnected('URL console tidak valid', 'Format: /console/:node/:type(qemu|lxc)/:vmid');
    return;
  }

  els.title.textContent = IS_QEMU ? 'VPS Console' : 'LXC Console';
  els.subtitle.textContent = `${TYPE}/${VMID} @ ${NODE}`;
  if (!IS_QEMU) {
    els.btnCAD.classList.add('hidden');
    if (els.mBtnCAD) els.mBtnCAD.classList.add('hidden');
  }

  els.btnShutdown.addEventListener('click', () => power('shutdown'));
  els.btnReboot.addEventListener('click', () => power('reboot'));
  els.btnStop.addEventListener('click', () => power('stop'));
  els.overlayStart.addEventListener('click', () => power('start'));

  if (els.btnMobileMenu) {
    els.btnMobileMenu.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleMobileMenu();
    });
    document.addEventListener('click', (e) => {
      if (els.mobileMenu && !els.mobileMenu.classList.contains('hidden') && !els.mobileMenu.contains(e.target)) {
        closeMobileMenu();
      }
    });
  }
  if (els.mBtnZoom) els.mBtnZoom.addEventListener('click', () => { closeMobileMenu(); toggleZoomMode(); });
  if (els.mBtnReconnect) els.mBtnReconnect.addEventListener('click', () => { closeMobileMenu(); reconnect(); });
  if (els.mBtnCAD) els.mBtnCAD.addEventListener('click', () => {
    closeMobileMenu();
    sendCtrlAltDelConfirmed();
  });
  if (els.mBtnShutdown) els.mBtnShutdown.addEventListener('click', () => { closeMobileMenu(); power('shutdown'); });
  if (els.mBtnReboot) els.mBtnReboot.addEventListener('click', () => { closeMobileMenu(); power('reboot'); });
  if (els.mBtnStop) els.mBtnStop.addEventListener('click', () => { closeMobileMenu(); power('stop'); });

  if (els.mkKeyboard && els.mobileKbdBridge) {
    els.mkKeyboard.addEventListener('click', () => {
      if (!rfb || connectionState !== 'connected') {
        toast('Console belum terhubung.', 'warn');
        return;
      }
      els.mobileKbdBridge.value = '';
      els.mobileKbdBridge.focus({ preventScroll: true });
    });

    els.mobileKbdBridge.addEventListener('keydown', (e) => {
      if (!rfb || connectionState !== 'connected') return;
      if (e.key === 'Backspace') {
        e.preventDefault();
        sendSingleKey(KEYSYM_BACKSPACE, 'Backspace');
      } else if (e.key === 'Enter') {
        e.preventDefault();
        sendSingleKey(KEYSYM_RETURN, 'Enter');
      } else if (e.key === 'Tab') {
        e.preventDefault();
        sendSingleKey(KEYSYM_TAB, 'Tab');
      } else if (e.key === 'Escape') {
        e.preventDefault();
        sendSingleKey(KEYSYM_ESC, 'Escape');
      }
    });

    els.mobileKbdBridge.addEventListener('input', () => {
      const val = els.mobileKbdBridge.value;
      els.mobileKbdBridge.value = '';
      if (!val || !rfb || connectionState !== 'connected') return;
      for (const ch of val) {
        if (ch === '\n' || ch === '\r') {
          sendSingleKey(KEYSYM_RETURN, 'Enter');
        } else {
          sendTypedChar(ch);
        }
      }
    });
  }

  if (els.mobileKeysBar) {
    els.mobileKeysBar.addEventListener('click', (e) => {
      const modBtn = e.target.closest('.mk-mod');
      if (modBtn) {
        if (modBtn.dataset.mod === 'ctrl') stickyCtrl = !stickyCtrl;
        if (modBtn.dataset.mod === 'alt') stickyAlt = !stickyAlt;
        updateStickyModUi();
        return;
      }
      const keyBtn = e.target.closest('.mk-key');
      if (keyBtn) {
        handleMobileExtraKey(keyBtn.dataset.key);
      }
    });
  }

  setupVisualViewport();

  els.btnPaste.addEventListener('click', openPasteModal);
  els.pasteClose.addEventListener('click', closePasteModal);
  els.pasteCancel.addEventListener('click', closePasteModal);
  els.pasteStop.addEventListener('click', () => { pasteAborted = true; });
  els.pasteReadClip.addEventListener('click', readFromClipboard);
  els.pasteInput.addEventListener('input', updatePasteMeta);
  els.pasteSend.addEventListener('click', () => sendTextToConsole(els.pasteInput.value));
  els.pasteModal.addEventListener('click', (e) => {
    if (e.target === els.pasteModal && !isPasting) closePasteModal();
  });
  els.pasteInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      if (!isPasting && els.pasteInput.value.length > 0) {
        sendTextToConsole(els.pasteInput.value);
      }
    }
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !els.pasteModal.classList.contains('hidden')) {
      e.stopPropagation();
      closePasteModal();
    }
  }, true);

  els.btnCAD.addEventListener('click', sendCtrlAltDelConfirmed);

  els.btnReconnect.addEventListener('click', reconnect);
  els.overlayReconnect.addEventListener('click', reconnect);

  els.btnClose.addEventListener('click', () => {
    leaving = true;
    teardown();
    if (window.opener !== null) {
      window.close();
    } else {
      window.location.href = '/';
    }
  });

  window.addEventListener('pagehide', () => {
    leaving = true;
    teardown();
  });

  icons();
  setStatus('connecting');
  connect();
}

init();
