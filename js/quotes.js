// Motor de cotações com fallback automático entre fontes.
//
// Para cada tipo (ações/ETFs, cripto, câmbios) percorre as fontes pela ordem definida.
// Cada fonte recebe os instrumentos que ainda não têm cotação e que ela suporta; o que
// falhar passa para a fonte seguinte. Uma fonte que falha entra em "pausa" com recuo
// exponencial (1, 2, 4… até 60 min) para não atrasar as atualizações seguintes.

import { PROVIDERS } from './providers.js';
import { store } from './store.js';

const TIMEOUT_MS = 10000;
const FX_TTL_MS = 60 * 60 * 1000;

export class NoProxyError extends Error {
  constructor() { super('precisa de proxy'); this.name = 'NoProxyError'; }
}

async function fetchWithTimeout(url, opts = {}) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), opts.timeout || TIMEOUT_MS);
  try {
    return await fetch(url, { headers: opts.headers, signal: ctl.signal, cache: 'no-store' });
  } catch (e) {
    if (e.name === 'AbortError') throw new Error('tempo esgotado');
    throw new Error('bloqueado ou sem rede (CORS?)');
  } finally { clearTimeout(t); }
}

export function proxiedUrl(proxy, url) {
  return proxy.includes('{url}') ? proxy.replace('{url}', encodeURIComponent(url)) : proxy + encodeURIComponent(url);
}

export function makeGet(settings = store.settings) {
  return async function get(url, { cors = 'yes', headers } = {}) {
    const viaProxy = () => {
      if (!settings.proxy) throw new NoProxyError();
      return fetchWithTimeout(proxiedUrl(settings.proxy, url), { headers });
    };
    if (cors === 'no') return viaProxy();
    try {
      return await fetchWithTimeout(url, { headers });
    } catch (e) {
      if (cors === 'auto' && settings.proxy) return viaProxy();
      throw e;
    }
  };
}

// Porque é que uma fonte não pode ser usada agora (null = pode).
export function unavailableReason(p, settings = store.settings) {
  if (settings.disabled[p.id]) return 'desativada';
  if (p.needsKey && !settings.keys[p.id]) return 'sem chave';
  if (p.cors === 'no' && !settings.proxy) return 'precisa de proxy';
  return null;
}

function health(id) {
  return (store.cache.health[id] ||= { fails: 0 });
}
function markOk(id) {
  const h = health(id);
  h.fails = 0; h.until = 0; h.ok = Date.now(); h.msg = '';
}
function markFail(id, err) {
  const h = health(id);
  h.fails = (h.fails || 0) + 1;
  h.err = Date.now();
  h.msg = err.message;
  h.until = Date.now() + Math.min(60, 2 ** (h.fails - 1)) * 60000;
}
function cooling(id) {
  const h = store.cache.health[id];
  return h && h.until && h.until > Date.now();
}

// Diagnóstico da última atualização por instrumento: [{ provider, error }]
export const trail = new Map();

function ctxFor(p) {
  return { get: makeGet(), key: store.settings.keys[p.id] || '' };
}

// Fonte preferida de um ativo: a corretora onde ele está (ex.: cripto na Kraken -> cotações da Kraken).
export function preferredSource(inst) {
  if (inst.preferred && PROVIDERS[inst.preferred]) return inst.preferred;
  if (inst.type !== 'CRYPTO') return null;
  const where = `${inst.exchange || ''} ${inst.broker || ''}`.toLowerCase();
  return ['kraken', 'binance', 'coinbase'].find((id) => where.includes(id)) || null;
}

// Ordem de fontes para um ativo: a preferida primeiro, depois a ordem geral.
export function orderFor(kind, inst) {
  const pref = preferredSource(inst);
  const base = store.settings.order[kind];
  return pref && base.includes(pref) ? [pref, ...base.filter((id) => id !== pref)] : base;
}

async function runChain(kind, insts, force) {
  const done = new Set();
  for (const sym of insts.map((i) => i.symbol)) trail.set(sym, []);
  // 1.ª ronda: cada ativo na sua fonte preferida; 2.ª: a ordem geral para o que faltar.
  const prefs = [...new Set(insts.map(preferredSource).filter(Boolean))];
  const rounds = [...prefs.map((id) => [id, (i) => preferredSource(i) === id]), ...store.settings.order[kind].map((id) => [id, () => true])];
  for (const [id, wants] of rounds) {
    const p = PROVIDERS[id];
    if (!p || !p.kinds.includes(kind) || unavailableReason(p)) continue;
    if (cooling(id) && !force) continue;
    const batch = insts.filter((i) => !done.has(i.symbol) && wants(i) && p.supports(i));
    if (!batch.length) continue;
    try {
      const res = await p.fetchQuotes(batch, ctxFor(p));
      const now = Date.now();
      for (const [sym, q] of res) {
        store.cache.quotes[sym] = { ...q, source: id, fetchedAt: now };
        done.add(sym);
        trail.get(sym)?.push({ provider: id, ok: true });
      }
      for (const i of batch) if (!done.has(i.symbol)) trail.get(i.symbol)?.push({ provider: id, error: 'sem dados' });
      markOk(id);
    } catch (e) {
      markFail(id, e);
      for (const i of batch) trail.get(i.symbol)?.push({ provider: id, error: e.message });
    }
    if (done.size === insts.length) break;
  }
  return done;
}

export async function refreshQuotes(instruments, { force = false } = {}) {
  const ttl = store.settings.refreshMin * 60000;
  const now = Date.now();
  const due = instruments.filter((i) => {
    const q = store.cache.quotes[i.symbol];
    return force || !q || now - q.fetchedAt > ttl * 0.9;
  });
  const stocks = due.filter((i) => i.type !== 'CRYPTO');
  const crypto = due.filter((i) => i.type === 'CRYPTO');
  await Promise.all([stocks.length && runChain('stock', stocks, force), crypto.length && runChain('crypto', crypto, force)]);
  store.saveCache();
}

// ---------------------------------------------------------------- Câmbios (base EUR)

export async function refreshFx(ccys, { force = false } = {}) {
  ccys = [...new Set(ccys)].filter((c) => c && c !== 'EUR');
  const cur = store.cache.fx;
  if (!force && cur && Date.now() - cur.fetchedAt < FX_TTL_MS && ccys.every((c) => cur.rates[c])) return cur;
  const rates = {};
  const sources = {};
  for (const id of store.settings.order.fx) {
    const p = PROVIDERS[id];
    if (!p?.fetchFx || unavailableReason(p) || (cooling(id) && !force)) continue;
    const missing = ccys.filter((c) => !rates[c]);
    if (!missing.length) break;
    try {
      const r = await p.fetchFx(missing, ctxFor(p));
      for (const c of missing) if (r[c] > 0) { rates[c] = Number(r[c]); sources[c] = id; }
      markOk(id);
    } catch (e) { markFail(id, e); }
  }
  // Mantém taxas antigas para moedas que nenhuma fonte devolveu.
  for (const c of ccys) if (!rates[c] && cur?.rates?.[c]) { rates[c] = cur.rates[c]; sources[c] = (cur.sources?.[c] || '?') + ' (antiga)'; }
  store.cache.fx = { rates, sources, fetchedAt: Date.now() };
  store.saveCache();
  return store.cache.fx;
}

export async function ensureFxHistory(ccys, fromDate) {
  ccys = [...new Set(ccys)].filter((c) => c && c !== 'EUR').sort();
  if (!ccys.length || !fromDate) return;
  const h = store.cache.fxHist;
  const fresh = h && Date.now() - h.fetchedAt < 12 * 3600 * 1000;
  if (fresh && h.from <= fromDate && ccys.every((c) => h.ccys.includes(c))) return;
  const p = PROVIDERS.frankfurter;
  if (unavailableReason(p)) return;
  try {
    const rates = await p.history(ccys, fromDate, ctxFor(p));
    store.cache.fxHist = { from: fromDate, ccys, rates, dates: Object.keys(rates).sort(), fetchedAt: Date.now() };
    store.saveCache();
  } catch (e) { markFail(p.id, e); }
}

// Unidades de `ccy` por 1 unidade da moeda da carteira (EUR por omissão), numa data ou atual.
// Todos os cálculos passam por aqui, por isso mudar a moeda da carteira muda tudo de uma vez.
export function rate(ccy, date) {
  const base = store.settings.baseCcy || 'EUR';
  if (!ccy || ccy === base) return 1;
  const rc = rateEur(ccy, date);
  if (base === 'EUR') return rc;
  const rb = rateEur(base, date);
  return rc && rb ? rc / rb : null;
}

// Unidades de `ccy` por 1 EUR (as fontes de câmbios dão tudo em base EUR).
function rateEur(ccy, date) {
  if (!ccy || ccy === 'EUR') return 1;
  if (date) {
    const h = store.cache.fxHist;
    if (h?.dates?.length && h.ccys.includes(ccy)) {
      // pesquisa binária da última data <= date (fins de semana/feriados)
      let lo = 0, hi = h.dates.length - 1, best = -1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (h.dates[mid] <= date) { best = mid; lo = mid + 1; } else hi = mid - 1;
      }
      const r = best >= 0 ? h.rates[h.dates[best]]?.[ccy] : null;
      if (r) return r;
    }
  }
  return store.cache.fx?.rates?.[ccy] ?? null;
}
