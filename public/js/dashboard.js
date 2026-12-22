/* Dashboard - Console Panel
 * Semua request ke backend dilakukan on-demand (load halaman / tombol Refresh / Start).
 * Tidak ada polling periodik.
 */
(function () {
  'use strict';

  const state = {
    items: [],
    query: '',
    type: 'all',
    loading: false,
  };

  const $ = (id) => document.getElementById(id);
  const els = {
    grid: $('grid'),
    search: $('search'),
    refresh: $('refreshBtn'),
    refreshIcon: $('refreshIcon'),
    refreshLabel: $('refreshLabel'),
    topLoadingBar: $('topLoadingBar'),
    logout: $('logoutBtn'),
    loading: $('loading'),
    errorBox: $('errorBox'),
    errorMsg: $('errorMsg'),
    empty: $('empty'),
    sumTotal: $('sumTotal'),
    sumRunning: $('sumRunning'),
    sumStopped: $('sumStopped'),
    sumDirectWrap: $('sumDirectWrap'),
    sumDirect: $('sumDirect'),
    revokeAllDirectBtn: $('revokeAllDirectBtn'),
    lastUpdated: $('lastUpdated'),
    modal: $('modal'),
    modalTitle: $('modalTitle'),
    modalText: $('modalText'),
    modalOk: $('modalOk'),
    modalCancel: $('modalCancel'),
    toasts: $('toasts'),
  };

  function icons() {
    if (window.lucide && typeof window.lucide.createIcons === 'function') {
      window.lucide.createIcons();
    }
  }

  function escapeHtml(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatBytes(bytes) {
    if (!bytes) return '-';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let i = 0;
    let v = bytes;
    while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
    return `${v.toFixed(v >= 10 || i === 0 ? 0 : 1)} ${units[i]}`;
  }

  function formatUptime(sec) {
    if (!sec) return '-';
    const d = Math.floor(sec / 86400);
    const h = Math.floor((sec % 86400) / 3600);
    const m = Math.floor((sec % 3600) / 60);
    if (d > 0) return `${d}d ${h}h`;
    if (h > 0) return `${h}h ${m}m`;
    return `${m}m`;
  }

  function toast(message, kind) {
    const colors = {
      success: 'border-emerald-800/70 text-emerald-300',
      error: 'border-red-800/70 text-red-300',
      info: 'border-zinc-700 text-zinc-200',
    };
    const iconName = { success: 'check-circle-2', error: 'alert-circle', info: 'info' }[kind || 'info'];
    const el = document.createElement('div');
    el.className = `pointer-events-auto max-w-sm flex items-start gap-2 rounded-lg border bg-[#18181b] px-3 py-2 text-sm shadow-xl transition-all duration-300 opacity-0 translate-y-2 ${colors[kind || 'info']}`;
    el.innerHTML = `<i data-lucide="${iconName}" class="w-4 h-4 shrink-0 mt-0.5"></i><span class="break-words">${escapeHtml(message)}</span>`;
    els.toasts.appendChild(el);
    icons();
    requestAnimationFrame(() => el.classList.remove('opacity-0', 'translate-y-2'));
    setTimeout(() => {
      el.classList.add('opacity-0', 'translate-y-2');
      setTimeout(() => el.remove(), 300);
    }, 4500);
  }

  async function api(method, url) {
    const res = await fetch(url, {
      method,
      headers: { Accept: 'application/json' },
      cache: 'no-store',
    });
    if (res.status === 401) {
      window.location.href = '/login';
      throw new Error('Sesi berakhir, mengarahkan ke halaman login...');
    }
    let body = null;
    try { body = await res.json(); } catch (_) { /* non-json */ }
    if (!res.ok) {
      throw new Error((body && body.error) || `HTTP ${res.status}`);
    }
    return body ? body.data : null;
  }

  function confirmModal({ title, text, okText }) {
    return new Promise((resolve) => {
      els.modalTitle.textContent = title;
      els.modalText.textContent = text;
      els.modalOk.textContent = okText || 'OK';
      els.modal.classList.remove('hidden');
      els.modal.classList.add('flex');

      const close = (val) => {
        els.modal.classList.add('hidden');
        els.modal.classList.remove('flex');
        els.modalOk.removeEventListener('click', onOk);
        els.modalCancel.removeEventListener('click', onCancel);
        els.modal.removeEventListener('click', onBackdrop);
        document.removeEventListener('keydown', onKey);
        resolve(val);
      };
      const onOk = () => close(true);
      const onCancel = () => close(false);
      const onBackdrop = (e) => { if (e.target === els.modal) close(false); };
      const onKey = (e) => { if (e.key === 'Escape') close(false); };

      els.modalOk.addEventListener('click', onOk);
      els.modalCancel.addEventListener('click', onCancel);
      els.modal.addEventListener('click', onBackdrop);
      document.addEventListener('keydown', onKey);
      els.modalOk.focus();
    });
  }

  function filtered() {
    const q = state.query.trim().toLowerCase();
    return state.items.filter((it) => {
      if (state.type !== 'all' && it.type !== state.type) return false;
      if (!q) return true;
      return (
        String(it.name).toLowerCase().includes(q) ||
        String(it.vmid).includes(q) ||
        String(it.node).toLowerCase().includes(q)
      );
    });
  }

  function cardHtml(it) {
    const isNode = it.type === 'node';
    const running = it.status === 'running' || it.status === 'online';
    const typeBadge = isNode
      ? '<span class="px-1.5 py-0.5 rounded text-[10px] font-bold tracking-wide bg-amber-500/15 text-amber-400 border border-amber-500/30">HOST</span>'
      : it.type === 'qemu'
        ? '<span class="px-1.5 py-0.5 rounded text-[10px] font-bold tracking-wide bg-sky-500/10 text-sky-400 border border-sky-500/20">VM</span>'
        : '<span class="px-1.5 py-0.5 rounded text-[10px] font-bold tracking-wide bg-violet-500/10 text-violet-400 border border-violet-500/20">LXC</span>';
    const tpl = it.template
      ? '<span class="px-1.5 py-0.5 rounded text-[10px] font-bold bg-zinc-800 text-zinc-400 border border-zinc-700">TEMPLATE</span>'
      : '';
    const dot = running
      ? '<span class="relative flex w-2.5 h-2.5"><span class="absolute inline-flex w-full h-full rounded-full bg-emerald-400 opacity-60 animate-ping"></span><span class="relative inline-flex w-2.5 h-2.5 rounded-full bg-emerald-500"></span></span>'
      : '<span class="inline-flex w-2.5 h-2.5 rounded-full bg-zinc-600"></span>';

    const startBtn = !running && !it.template && !isNode
      ? `<button data-action="start" data-node="${escapeHtml(it.node)}" data-type="${it.type}" data-vmid="${it.vmid}" data-name="${escapeHtml(it.name)}"
            class="start-btn h-9 sm:h-8 px-3 inline-flex items-center gap-1.5 rounded-md border border-emerald-800/60 text-emerald-400 text-xs font-medium hover:bg-emerald-500/10 active:scale-95 transition">
            <i data-lucide="play" class="w-3.5 h-3.5"></i>
         </button>`
      : '';

    const directOn = Boolean(it.directConsole);
    const directToggle = it.template
      ? '<span></span>'
      : `<button type="button" role="switch" aria-checked="${directOn}"
            data-node="${escapeHtml(it.node)}" data-type="${it.type}" data-vmid="${it.vmid}" data-name="${escapeHtml(it.name)}"
            title="${directOn ? 'Direct Console aktif (bisa diakses tanpa login)' : 'Aktifkan Direct Console tanpa login'}"
            class="direct-toggle-btn min-h-[36px] sm:min-h-[32px] py-1 pr-1 inline-flex items-center gap-1.5 text-xs sm:text-[11px] font-medium ${directOn ? 'text-emerald-400' : 'text-zinc-500 hover:text-zinc-300'} disabled:opacity-50 disabled:cursor-wait transition">
            <span class="relative inline-flex h-5 w-9 sm:h-4 sm:w-7 shrink-0 items-center rounded-full ${directOn ? 'bg-emerald-500' : 'bg-zinc-700'} transition-colors">
              <span class="inline-block h-3.5 w-3.5 sm:h-3 sm:w-3 rounded-full bg-white shadow transition-transform ${directOn ? 'translate-x-[18px] sm:translate-x-3.5' : 'translate-x-0.5'}"></span>
            </span>
            <span>Direct</span>
         </button>`;

    const copyBtn = it.template
      ? ''
      : `<button type="button" data-node="${escapeHtml(it.node)}" data-type="${it.type}" data-vmid="${it.vmid}" data-name="${escapeHtml(it.name)}"
            title="${directOn ? 'Salin link Direct Console (tanpa login)' : 'Salin link console'}"
            class="copy-url-btn h-9 w-9 sm:h-8 sm:w-8 inline-flex items-center justify-center rounded-md border ${directOn ? 'border-emerald-500/50 text-emerald-400 bg-emerald-500/5 hover:bg-emerald-500/15 hover:text-emerald-300' : 'border-zinc-700 text-zinc-300 hover:bg-zinc-800 hover:text-white'} active:scale-95 transition">
            <i data-lucide="link-2" class="w-4 h-4 sm:w-3.5 sm:h-3.5"></i>
         </button>`;

    const consoleBtn = it.template
      ? ''
      : `<button type="button" data-node="${escapeHtml(it.node)}" data-type="${it.type}" data-vmid="${it.vmid}" data-name="${escapeHtml(it.name)}"
            class="console-btn h-9 sm:h-8 px-3 inline-flex items-center gap-1.5 rounded-md bg-orange-500 hover:bg-orange-400 active:scale-95 text-white text-xs font-semibold transition">
            <i data-lucide="${isNode ? 'terminal' : 'monitor'}" class="w-3.5 h-3.5"></i>${isNode ? 'Shell' : 'Console'}
         </button>`;

    const subtitleHtml = isNode
      ? `<span class="text-zinc-400">Proxmox Host</span> · <span class="${running ? 'text-emerald-400' : 'text-zinc-500'}">${escapeHtml(it.status)}</span>`
      : `<span class="text-zinc-400">#${it.vmid}</span> · ${escapeHtml(it.node)} · <span class="${running ? 'text-emerald-400' : 'text-zinc-500'}">${escapeHtml(it.status)}</span>`;

    return `
      <div class="group rounded-xl border ${isNode ? 'border-amber-500/25' : 'border-[#27272a]'} bg-[#18181b] hover:border-zinc-700 transition p-4 flex flex-col gap-3">
        <div class="flex items-start justify-between gap-2">
          <div class="min-w-0">
            <div class="flex items-center gap-2">
              ${dot}
              <h3 class="text-white font-medium truncate" title="${escapeHtml(it.name)}">${escapeHtml(it.name)}</h3>
            </div>
            <p class="mt-1 text-xs font-mono text-zinc-500">
              ${subtitleHtml}
            </p>
          </div>
          <div class="flex items-center gap-1 shrink-0">${tpl}${typeBadge}</div>
        </div>
        <div class="grid grid-cols-3 gap-2 text-[11px] font-mono text-zinc-500">
          <div class="flex items-center gap-1"><i data-lucide="cpu" class="w-3.5 h-3.5"></i>${it.maxcpu || '-'} ${isNode ? 'CPU' : 'vCPU'}</div>
          <div class="flex items-center gap-1"><i data-lucide="memory-stick" class="w-3.5 h-3.5"></i>${formatBytes(it.maxmem)}</div>
          <div class="flex items-center gap-1"><i data-lucide="clock" class="w-3.5 h-3.5"></i>${running ? formatUptime(it.uptime) : '-'}</div>
        </div>
        <div class="flex items-center justify-between gap-2 pt-3 border-t border-[#27272a]/70 mt-auto">
          <div>${directToggle}</div>
          <div class="flex items-center gap-2">${startBtn}${copyBtn}${consoleBtn}</div>
        </div>
      </div>`;
  }

  function render() {
    const list = filtered();
    const running = state.items.filter((i) => i.status === 'running' || i.status === 'online').length;
    const directCount = state.items.filter((i) => i.directConsole && !i.template).length;
    els.sumTotal.textContent = state.items.length;
    els.sumRunning.textContent = running;
    els.sumStopped.textContent = state.items.length - running;
    if (els.sumDirectWrap && els.sumDirect) {
      els.sumDirect.textContent = directCount;
      els.sumDirectWrap.classList.toggle('hidden', directCount === 0);
      els.sumDirectWrap.classList.toggle('inline-flex', directCount > 0);
    }

    els.grid.innerHTML = list.map(cardHtml).join('');
    const showEmpty = !state.loading && els.errorBox.classList.contains('hidden') && list.length === 0;
    els.empty.classList.toggle('hidden', !showEmpty);
    icons();
  }

  async function load(manual = false) {
    if (state.loading) return;
    state.loading = true;
    const startedAt = Date.now();

    els.refresh.disabled = true;
    els.refresh.classList.add('cursor-wait', 'border-orange-500/60', 'text-orange-400', 'bg-orange-500/5');
    els.refresh.classList.remove('border-zinc-700', 'text-zinc-200');
    if (els.refreshIcon) els.refreshIcon.classList.add('animate-spin');
    if (els.refreshLabel) els.refreshLabel.textContent = 'Memuat...';
    if (els.topLoadingBar) els.topLoadingBar.classList.remove('hidden');

    els.errorBox.classList.add('hidden');
    if (state.items.length === 0) {
      els.loading.classList.remove('hidden');
    } else {
      els.grid.classList.add('opacity-50', 'pointer-events-none');
    }
    els.empty.classList.add('hidden');

    let ok = false;
    try {
      state.items = (await api('GET', '/api/resources')) || [];
      els.lastUpdated.textContent = `Diperbarui ${new Date().toLocaleTimeString()}`;
      ok = true;
    } catch (err) {
      els.errorMsg.textContent = err.message;
      els.errorBox.classList.remove('hidden');
    } finally {
      if (manual) {
        const elapsed = Date.now() - startedAt;
        if (elapsed < 350) {
          await new Promise((r) => setTimeout(r, 350 - elapsed));
        }
      }
      state.loading = false;
      els.loading.classList.add('hidden');
      els.grid.classList.remove('opacity-50', 'pointer-events-none');
      if (els.topLoadingBar) els.topLoadingBar.classList.add('hidden');
      if (els.refreshIcon) els.refreshIcon.classList.remove('animate-spin');
      if (els.refreshLabel) els.refreshLabel.textContent = 'Refresh';
      els.refresh.disabled = false;
      els.refresh.classList.remove('cursor-wait', 'border-orange-500/60', 'text-orange-400', 'bg-orange-500/5');
      els.refresh.classList.add('border-zinc-700', 'text-zinc-200');
      render();
      if (manual && ok) {
        toast('Daftar VM & LXC diperbarui.', 'success');
      }
    }
  }

  async function startGuest(btn) {
    const { node, type, vmid, name } = btn.dataset;
    const ok = await confirmModal({
      title: `Start ${type === 'qemu' ? 'VM' : 'LXC'}`,
      text: `Nyalakan ${name} (#${vmid}) di node ${node}?`,
      okText: 'Start',
    });
    if (!ok) return;

    btn.disabled = true;
    btn.classList.add('opacity-60');
    try {
      await api('POST', `/api/power/${encodeURIComponent(node)}/${type}/${vmid}/start`);
      toast(`Perintah start dikirim ke ${name} (#${vmid}). Tekan Refresh untuk memperbarui status.`, 'success');
    } catch (err) {
      toast(`Gagal start ${name}: ${err.message}`, 'error');
    } finally {
      btn.disabled = false;
      btn.classList.remove('opacity-60');
    }
  }

  const openPopups = new Map();

  function openConsolePopup(node, type, vmid, name) {
    const url = `/console/${encodeURIComponent(node)}/${encodeURIComponent(type)}/${encodeURIComponent(vmid)}`;
    const isMobile = window.innerWidth < 768 || /Mobi|Android|iPhone|iPad/i.test(navigator.userAgent);
    if (isMobile) {
      window.location.href = url;
      return null;
    }

    const target = `console_${node}_${vmid}`;
    const existing = openPopups.get(target);
    if (existing && !existing.closed) {
      existing.focus();
      return existing;
    }

    const screenWidth = window.screen.availWidth || window.screen.width || 1280;
    const screenHeight = window.screen.availHeight || window.screen.height || 800;
    const screenLeft = window.screen.availLeft || 0;
    const screenTop = window.screen.availTop || 0;

    const width = Math.min(1100, Math.max(640, screenWidth - 40));
    const height = Math.min(720, Math.max(480, screenHeight - 60));
    const left = Math.max(screenLeft, Math.round(screenLeft + (screenWidth - width) / 2));
    const top = Math.max(screenTop, Math.round(screenTop + (screenHeight - height) / 2));

    const features = [
      'popup=yes',
      'noopener=no',
      'noreferrer=no',
      'resizable=yes',
      'scrollbars=no',
      `width=${width}`,
      `height=${height}`,
      `left=${left}`,
      `top=${top}`,
    ].join(',');

    const popup = window.open(url, target, features);
    if (!popup) {
      toast(`Popup untuk ${name || `#${vmid}`} diblokir browser. Izinkan popup untuk situs ini.`, 'error');
      return null;
    }

    openPopups.set(target, popup);
    popup.focus();
    return popup;
  }

  window.openConsolePopup = openConsolePopup;

  async function toggleGuestDirect(btn) {
    if (btn.disabled) return;
    const { node, type, vmid, name } = btn.dataset;
    const item = state.items.find((i) => String(i.node) === node && i.type === type && String(i.vmid) === vmid);
    const nextVal = !(item && item.directConsole);

    btn.disabled = true;
    try {
      const res = await fetch(`/api/settings/direct-console/${encodeURIComponent(node)}/${encodeURIComponent(type)}/${encodeURIComponent(vmid)}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        cache: 'no-store',
        body: JSON.stringify({ enabled: nextVal }),
      });
      if (res.status === 401) {
        window.location.href = '/login';
        return;
      }
      let body = null;
      try { body = await res.json(); } catch (_) { /* noop */ }
      if (!res.ok) {
        throw new Error((body && body.error) || `HTTP ${res.status}`);
      }
      const enabled = Boolean(body && body.enabled);
      if (item) item.directConsole = enabled;
      render();
      const label = type === 'node' ? `Host ${name}` : `${name} (#${vmid})`;
      if (enabled) {
        toast(`Direct Console ON untuk ${label}`, 'success');
      } else {
        toast(`Direct Console OFF untuk ${label}`, 'info');
      }
    } catch (err) {
      btn.disabled = false;
      toast(`Gagal mengubah Direct Console ${name}: ${err.message}`, 'error');
    }
  }

  async function revokeAllDirect() {
    if (!els.revokeAllDirectBtn || els.revokeAllDirectBtn.disabled) return;
    els.revokeAllDirectBtn.disabled = true;
    try {
      const res = await fetch('/api/settings/direct-console/revoke-all', {
        method: 'POST',
        headers: { Accept: 'application/json' },
        cache: 'no-store',
      });
      if (res.status === 401) {
        window.location.href = '/login';
        return;
      }
      let body = null;
      try { body = await res.json(); } catch (_) { /* noop */ }
      if (!res.ok) {
        throw new Error((body && body.error) || `HTTP ${res.status}`);
      }
      state.items.forEach((i) => { i.directConsole = false; });
      render();
      toast('Semua akses Direct Console dimatikan.', 'info');
    } catch (err) {
      toast(`Gagal mematikan semua Direct Console: ${err.message}`, 'error');
    } finally {
      els.revokeAllDirectBtn.disabled = false;
    }
  }

  async function copyConsoleUrl(node, type, vmid, name) {
    const url = `${window.location.origin}/console/${encodeURIComponent(node)}/${encodeURIComponent(type)}/${encodeURIComponent(vmid)}`;
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(url);
      } else {
        const ta = document.createElement('textarea');
        ta.value = url;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        ta.remove();
      }
      toast(`Link console ${name || `#${vmid}`} disalin: ${url}`, 'success');
    } catch (err) {
      toast(`Gagal menyalin link: ${err.message}`, 'error');
    }
  }

  els.search.addEventListener('input', (e) => {
    state.query = e.target.value;
    render();
  });

  document.querySelectorAll('.type-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.type = btn.dataset.type;
      document.querySelectorAll('.type-btn').forEach((b) => {
        const active = b === btn;
        b.classList.toggle('bg-zinc-800', active);
        b.classList.toggle('text-white', active);
        b.classList.toggle('text-zinc-400', !active);
      });
      render();
    });
  });

  els.refresh.addEventListener('click', () => load(true));

  if (els.revokeAllDirectBtn) {
    els.revokeAllDirectBtn.addEventListener('click', revokeAllDirect);
  }

  if (els.logout) {
    els.logout.addEventListener('click', async () => {
      els.logout.disabled = true;
      try {
        await fetch('/api/auth/logout', { method: 'POST', cache: 'no-store' });
      } catch (_) { /* abaikan */ }
      window.location.href = '/login';
    });
  }

  els.grid.addEventListener('click', (e) => {
    const directBtn = e.target.closest('.direct-toggle-btn');
    if (directBtn) {
      toggleGuestDirect(directBtn);
      return;
    }
    const startBtn = e.target.closest('.start-btn');
    if (startBtn) {
      startGuest(startBtn);
      return;
    }
    const copyBtn = e.target.closest('.copy-url-btn');
    if (copyBtn) {
      const { node, type, vmid, name } = copyBtn.dataset;
      copyConsoleUrl(node, type, vmid, name);
      return;
    }
    const consoleBtn = e.target.closest('.console-btn');
    if (consoleBtn) {
      const { node, type, vmid, name } = consoleBtn.dataset;
      openConsolePopup(node, type, vmid, name);
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === '/' && document.activeElement !== els.search) {
      e.preventDefault();
      els.search.focus();
    }
  });

  icons();
  load();
})();
