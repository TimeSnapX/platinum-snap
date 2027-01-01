import { APP } from './config.js';

const API_BASE = 'https://timesnap-api.timesnapx.workers.dev';
const GRAMS_PER_TROY_OZ = 31.1035; // Used only to migrate legacy saved gram values to troy ounces.
const LS_VAULT = APP.repo + '.vault.v1';
const LS_RATE = APP.repo + (APP.kind === 'metal' ? '.rate.troy-oz.v2' : '.rate.v1');
const LS_FIAT = APP.repo + '.fiat.v1';
const LS_FX = APP.repo + '.fx.v1';

const FALLBACK_FX = { USD: 1, AUD: 1.54, EUR: 0.95, GBP: 0.79 };
const FIAT_SYMBOLS = { USD: '$', AUD: 'A$', EUR: '€', GBP: '£' };

let state = {
  tab: 'snap',
  fiat: localStorage.getItem(LS_FIAT) || 'AUD',
  fx: { ...FALLBACK_FX },
  rate: null,
  imageDataUrl: null,
  loading: false,
  error: null,
  result: null,
  savedCurrent: false,
  vault: [],
  deferredInstall: null,
};

const $ = (id) => document.getElementById(id);

function loadVault() {
  try {
    const raw = JSON.parse(localStorage.getItem(LS_VAULT) || '[]');
    state.vault = Array.isArray(raw) ? raw : [];
    if (APP.kind === 'metal') {
      let migrated = false;
      for (const item of state.vault) {
        if (item && typeof item.unitLabel === 'string' && item.unitLabel.startsWith('g ')) {
          item.unitAmount = Number(item.unitAmount) / GRAMS_PER_TROY_OZ;
          item.unitLabel = APP.unitLabel;
          migrated = true;
        }
      }
      if (migrated) saveVault();
    }
  } catch { state.vault = []; }
}
function saveVault() {
  try { localStorage.setItem(LS_VAULT, JSON.stringify(state.vault)); } catch {}
}

async function fetchWithTimeout(url, opts = {}, timeoutMs = 10000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, { ...opts, signal: ctrl.signal });
  } finally {
    clearTimeout(t);
  }
}

async function loadFx() {
  try {
    const cached = JSON.parse(localStorage.getItem(LS_FX) || 'null');
    if (cached && cached.rates && Date.now() - cached.at < 6 * 3600 * 1000) {
      state.fx = { ...FALLBACK_FX, ...cached.rates };
      return;
    }
  } catch {}
  try {
    const r = await fetchWithTimeout('https://open.er-api.com/v6/latest/USD', { cache: 'no-store' }, 8000);
    if (r.ok) {
      const d = await r.json();
      if (d && d.rates && d.rates.AUD) {
        state.fx = { USD: 1, AUD: d.rates.AUD, EUR: d.rates.EUR || 0.95, GBP: d.rates.GBP || 0.79 };
        try { localStorage.setItem(LS_FX, JSON.stringify({ rates: state.fx, at: Date.now() })); } catch {}
      }
    }
  } catch {}
}

function readCachedRate() {
  try {
    const c = JSON.parse(localStorage.getItem(LS_RATE) || 'null');
    if (c && typeof c.usdPerUnit === 'number' && c.usdPerUnit > 0) return c;
  } catch {}
  return null;
}
function writeCachedRate(rateObj) {
  try { localStorage.setItem(LS_RATE, JSON.stringify(rateObj)); } catch {}
}

async function fetchLiveRate() {
  if (APP.kind === 'metal') {
    try {
      const r = await fetchWithTimeout('https://api.gold-api.com/price/' + APP.metalCode, { cache: 'no-store' }, 8000);
      if (r.ok) {
        const d = await r.json();
        if (d && typeof d.price === 'number' && d.price > 0) {
          const usdPerOz = d.price; // Gold-API quotes USD per troy ounce.
          const out = { usdPerUnit: usdPerOz, usdPerAsset: d.price, status: 'live', source: 'Gold-API', updatedAt: Date.now() };
          writeCachedRate(out);
          return out;
        }
      }
    } catch {}
    try {
      const r = await fetchWithTimeout(API_BASE + '/api/quotes?set=commodities', { cache: 'no-store' }, 8000);
      if (r.ok) {
        const d = await r.json();
        const q = (d.quotes || []).find((x) => x.symbol === APP.yahooSymbol);
        if (q && typeof q.price === 'number' && q.price > 0) {
          const usdPerOz = q.price; // Yahoo Finance quotes USD per troy ounce.
          const out = { usdPerUnit: usdPerOz, usdPerAsset: q.price, status: 'live', source: 'Yahoo Finance', updatedAt: Date.now() };
          writeCachedRate(out);
          return out;
        }
      }
    } catch {}
    const cached = readCachedRate();
    if (cached) return { ...cached, status: 'cached' };
    const fallbackPerOz = APP.fallbackUsdPerOz;
    return { usdPerUnit: fallbackPerOz, usdPerAsset: APP.fallbackUsdPerOz, status: 'fallback', source: 'Reference fallback', updatedAt: Date.now() };
  } else {
    const mult = APP.multiplierFromAsset || 1;
    try {
      const r = await fetchWithTimeout(
        'https://api.coingecko.com/api/v3/simple/price?ids=' + encodeURIComponent(APP.cgId) + '&vs_currencies=usd',
        { cache: 'no-store' },
        8000
      );
      if (r.ok) {
        const d = await r.json();
        const p = d && d[APP.cgId] && d[APP.cgId].usd;
        if (typeof p === 'number' && p > 0) {
          const out = { usdPerUnit: p / mult, usdPerAsset: p, status: 'live', source: 'CoinGecko', updatedAt: Date.now() };
          writeCachedRate(out);
          return out;
        }
      }
    } catch {}
    try {
      const r = await fetchWithTimeout(
        'https://api.coinbase.com/v2/prices/' + encodeURIComponent(APP.coinbaseSymbol) + '-USD/spot',
        { cache: 'no-store' },
        8000
      );
      if (r.ok) {
        const d = await r.json();
        const p = Number(d && d.data && d.data.amount);
        if (Number.isFinite(p) && p > 0) {
          const out = { usdPerUnit: p / mult, usdPerAsset: p, status: 'live', source: 'Coinbase', updatedAt: Date.now() };
          writeCachedRate(out);
          return out;
        }
      }
    } catch {}
    const cached = readCachedRate();
    if (cached) return { ...cached, status: 'cached' };
    return {
      usdPerUnit: APP.fallbackUsdPerAsset / mult,
      usdPerAsset: APP.fallbackUsdPerAsset,
      status: 'fallback',
      source: 'Reference fallback',
      updatedAt: Date.now(),
    };
  }
}

function formatUnit(amount) {
  if (!Number.isFinite(amount) || amount <= 0) return '0 ' + APP.unitLabel;
  if (APP.decimals === 0) {
    return Math.round(amount).toLocaleString(undefined, { maximumFractionDigits: 0 }) + ' ' + APP.unitLabel;
  }
  const maxD = amount < 0.01 ? Math.max(APP.decimals, 6) : APP.decimals;
  return amount.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: maxD }) + ' ' + APP.unitLabel;
}

function formatFiat(usd, cur = state.fiat) {
  const rate = state.fx[cur] || 1;
  const sym = FIAT_SYMBOLS[cur] || '$';
  const val = usd * rate;
  return sym + val.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + ' ' + cur;
}

function usdToUnits(usd) {
  if (!state.rate || !state.rate.usdPerUnit) return 0;
  return usd / state.rate.usdPerUnit;
}

function downscaleImage(file, maxDim = 1400, quality = 0.85) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Could not read file'));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error('Invalid image file'));
      img.onload = () => {
        let { width, height } = img;
        if (width > maxDim || height > maxDim) {
          const scale = Math.min(maxDim / width, maxDim / height);
          width = Math.round(width * scale);
          height = Math.round(height * scale);
        }
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0, width, height);
        resolve(canvas.toDataURL('image/jpeg', quality));
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  });
}

async function analyzeCurrentImage() {
  if (!state.imageDataUrl) return;
  state.loading = true;
  state.error = null;
  state.result = null;
  state.savedCurrent = false;
  render();

  try {
    const r = await fetchWithTimeout(
      API_BASE + '/api/analyze-image',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ image: state.imageDataUrl }),
      },
      25000
    );
    const data = await r.json().catch(() => null);
    if (!r.ok) {
      throw new Error((data && data.error) || ('Valuation request failed (' + r.status + ')'));
    }
    const name = String((data && data.name) || '').trim();
    const usd = Number(data && data.usdValue);
    if (!name || name.toLowerCase() === 'unidentified object' || !Number.isFinite(usd) || usd <= 0) {
      throw new Error('Could not identify or price this object reliably. Try a clearer photo with good lighting.');
    }
    state.result = {
      name,
      usdValue: usd,
      description: String(data.description || ''),
      tags: Array.isArray(data.tags) ? data.tags.slice(0, 6) : [],
      valuationReasoning: data.valuationReasoning ? String(data.valuationReasoning) : '',
      sources: Array.isArray(data.sources) ? data.sources.slice(0, 4) : [],
    };
  } catch (err) {
    const msg = err && err.name === 'AbortError'
      ? 'Valuation timed out after 25 seconds. Please check your connection and try again.'
      : (err && err.message) || 'Valuation failed. Please try again.';
    state.error = msg;
  } finally {
    state.loading = false;
    render();
  }
}

async function handleFile(file) {
  if (!file) return;
  try {
    state.imageDataUrl = await downscaleImage(file, 1400, 0.85);
    await analyzeCurrentImage();
  } catch (err) {
    state.error = (err && err.message) || 'Could not process that photo.';
    render();
  }
}

function saveCurrentToVault() {
  if (!state.result || state.result.usdValue <= 0 || state.savedCurrent) return;
  const units = usdToUnits(state.result.usdValue);
  state.vault.unshift({
    id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    at: Date.now(),
    name: state.result.name,
    usdValue: state.result.usdValue,
    unitAmount: units,
    unitLabel: APP.unitLabel,
    description: state.result.description,
    thumb: state.imageDataUrl,
  });
  if (state.vault.length > 40) state.vault = state.vault.slice(0, 40);
  saveVault();
  state.savedCurrent = true;
  render();
}

function deleteVaultItem(id) {
  state.vault = state.vault.filter((x) => x.id !== id);
  saveVault();
  render();
}

function exportVaultJson() {
  const blob = new Blob([JSON.stringify({ app: APP.name, exportedAt: new Date().toISOString(), items: state.vault }, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = APP.repo + '-vault-backup.json';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1500);
}

function esc(s) {
  return String(s || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function renderRateBar() {
  const dot = $('rate-dot');
  const txt = $('rate-text');
  if (!state.rate) {
    dot.className = 'dot';
    txt.textContent = 'Loading live ' + APP.rateUnitLabel + ' rate…';
    return;
  }
  dot.className = 'dot ' + state.rate.status;
  const priceDisplay = APP.kind === 'metal'
    ? '1 ' + APP.rateUnitLabel + ' = ' + formatFiat(state.rate.usdPerUnit, 'USD')
    : '1 ' + APP.rateUnitLabel + ' = ' + formatFiat(state.rate.usdPerAsset, 'USD');
  const label = state.rate.status === 'live' ? 'Live · ' + state.rate.source
    : state.rate.status === 'cached' ? 'Cached · ' + state.rate.source
    : 'Fallback rate';
  txt.textContent = priceDisplay + ' · ' + label;
}

function render() {
  renderRateBar();
  $('tab-snap').classList.toggle('active', state.tab === 'snap');
  $('tab-vault').classList.toggle('active', state.tab === 'vault');
  $('tab-vault').textContent = 'Vault (' + state.vault.length + ')';
  $('view-snap').classList.toggle('hidden', state.tab !== 'snap');
  $('view-vault').classList.toggle('hidden', state.tab !== 'vault');

  const prevWrap = $('preview-wrap');
  const prevImg = $('preview-img');
  if (state.imageDataUrl) {
    prevWrap.classList.remove('hidden');
    prevImg.src = state.imageDataUrl;
  } else {
    prevWrap.classList.add('hidden');
  }

  $('loading-card').classList.toggle('hidden', !state.loading);

  const errCard = $('error-card');
  if (state.error && !state.loading) {
    errCard.classList.remove('hidden');
    $('error-msg').textContent = state.error;
  } else {
    errCard.classList.add('hidden');
  }

  const resCard = $('result-card');
  if (state.result && !state.loading && !state.error) {
    resCard.classList.remove('hidden');
    const units = usdToUnits(state.result.usdValue);
    $('res-hero').textContent = formatUnit(units);
    const fiatStr = state.fiat === 'USD'
      ? formatFiat(state.result.usdValue, 'USD')
      : formatFiat(state.result.usdValue, state.fiat) + ' · ' + formatFiat(state.result.usdValue, 'USD');
    $('res-fiat').textContent = fiatStr;
    $('res-name').textContent = state.result.name;
    $('res-desc').textContent = state.result.description;
    const reasonEl = $('res-reasoning');
    if (state.result.valuationReasoning) {
      reasonEl.textContent = state.result.valuationReasoning;
      reasonEl.classList.remove('hidden');
    } else {
      reasonEl.classList.add('hidden');
    }
    $('res-tags').innerHTML = state.result.tags.map((t) => '<span class="tag">#' + esc(t) + '</span>').join('');
    const srcEl = $('res-sources');
    if (state.result.sources.length) {
      srcEl.innerHTML = 'Sources: ' + state.result.sources.map((s) => '<a href="' + esc(s.uri) + '" target="_blank" rel="noopener">' + esc(s.title || s.uri) + '</a>').join(' · ');
      srcEl.classList.remove('hidden');
    } else {
      srcEl.classList.add('hidden');
    }
    const saveBtn = $('btn-save-vault');
    saveBtn.disabled = state.savedCurrent;
    saveBtn.textContent = state.savedCurrent ? 'Saved to Vault ✓' : 'Save to Vault';
  } else {
    resCard.classList.add('hidden');
  }

  const totalUsd = state.vault.reduce((acc, x) => acc + (Number(x.usdValue) || 0), 0);
  $('vault-total-unit').textContent = formatUnit(usdToUnits(totalUsd));
  $('vault-total-fiat').textContent = formatFiat(totalUsd, state.fiat) + (state.fiat !== 'USD' ? ' · ' + formatFiat(totalUsd, 'USD') : '');
  const listEl = $('vault-list');
  if (!state.vault.length) {
    listEl.innerHTML = '<div class="card" style="text-align:center;color:var(--muted);">No saved snaps yet. Take a photo on the Snap tab to price it in ' + esc(APP.unitLong) + '.</div>';
  } else {
    listEl.innerHTML = state.vault.map((item) => {
      const u = usdToUnits(item.usdValue);
      const dt = new Date(item.at).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
      return '<div class="vault-item">' +
        '<img class="vault-thumb" src="' + esc(item.thumb) + '" alt="' + esc(item.name) + '" />' +
        '<div><div class="vault-name">' + esc(item.name) + '</div>' +
        '<div class="vault-unit">' + esc(formatUnit(u)) + '</div>' +
        '<div class="vault-meta">' + esc(formatFiat(item.usdValue, state.fiat)) + ' · ' + esc(dt) + '</div></div>' +
        '<button class="del-btn" data-del="' + esc(item.id) + '" aria-label="Delete">Remove</button>' +
      '</div>';
    }).join('');
    listEl.querySelectorAll('[data-del]').forEach((btn) => {
      btn.addEventListener('click', () => deleteVaultItem(btn.getAttribute('data-del')));
    });
  }
}

async function refreshRate() {
  state.rate = await fetchLiveRate();
  render();
}

function initEvents() {
  $('fiat-select').value = state.fiat;
  $('fiat-select').addEventListener('change', (e) => {
    state.fiat = e.target.value;
    try { localStorage.setItem(LS_FIAT, state.fiat); } catch {}
    render();
  });
  $('rate-refresh').addEventListener('click', refreshRate);
  $('tab-snap').addEventListener('click', () => { state.tab = 'snap'; render(); });
  $('tab-vault').addEventListener('click', () => { state.tab = 'vault'; render(); });

  $('btn-camera').addEventListener('click', () => $('input-camera').click());
  $('btn-upload').addEventListener('click', () => $('input-upload').click());
  $('input-camera').addEventListener('change', (e) => { handleFile(e.target.files[0]); e.target.value = ''; });
  $('input-upload').addEventListener('change', (e) => { handleFile(e.target.files[0]); e.target.value = ''; });

  const dz = $('dropzone');
  dz.addEventListener('dragover', (e) => { e.preventDefault(); dz.classList.add('dragover'); });
  dz.addEventListener('dragleave', () => dz.classList.remove('dragover'));
  dz.addEventListener('drop', (e) => {
    e.preventDefault();
    dz.classList.remove('dragover');
    if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0]) handleFile(e.dataTransfer.files[0]);
  });

  $('btn-retry').addEventListener('click', analyzeCurrentImage);
  $('btn-save-vault').addEventListener('click', saveCurrentToVault);
  $('btn-new-snap').addEventListener('click', () => {
    state.imageDataUrl = null;
    state.result = null;
    state.error = null;
    state.savedCurrent = false;
    render();
  });
  $('btn-export-vault').addEventListener('click', exportVaultJson);

  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    state.deferredInstall = e;
    $('btn-install').classList.remove('hidden');
  });
  const isStandalone = window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
  if (!isStandalone) $('btn-install').classList.remove('hidden');
  $('btn-install').addEventListener('click', async () => {
    if (state.deferredInstall) {
      state.deferredInstall.prompt();
      await state.deferredInstall.userChoice.catch(() => {});
      state.deferredInstall = null;
      $('btn-install').classList.add('hidden');
    } else {
      $('install-modal').classList.remove('hidden');
    }
  });
  $('close-install').addEventListener('click', () => $('install-modal').classList.add('hidden'));
  $('install-modal').addEventListener('click', (e) => { if (e.target.id === 'install-modal') $('install-modal').classList.add('hidden'); });
}

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js', { scope: './' }).catch(() => {});
  });
}

(async function boot() {
  loadVault();
  initEvents();
  render();
  await Promise.all([loadFx(), refreshRate()]);
})();
