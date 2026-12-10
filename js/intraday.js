// Cotações intradiárias (barras de 15 min) para o período "últimas 24 h", com fallback entre fontes.
// Guardadas só em memória durante 10 minutos.

import { PROVIDERS } from './providers.js';
import { store } from './store.js';
import { makeGet, orderFor, unavailableReason, rate } from './quotes.js';

const TTL = 10 * 60000;
const STEP = 15 * 60000;
const DAY = 24 * 3600000;
const mem = new Map();

export const getIntraday = (sym) => mem.get(sym) || null;

export async function refreshIntraday(instruments, { force = false } = {}) {
  const tasks = instruments.map((inst) => async () => {
    const cur = mem.get(inst.symbol);
    if (!force && cur && Date.now() - cur.fetchedAt < TTL) return;
    const kind = inst.type === 'CRYPTO' ? 'crypto' : 'stock';
    const errors = [];
    for (const id of orderFor(kind, inst)) {
      const p = PROVIDERS[id];
      if (!p?.fetchIntraday || unavailableReason(p) || !p.supports(inst)) continue;
      try {
        const h = await p.fetchIntraday(inst, { get: makeGet(), key: store.settings.keys[id] || '' });
        mem.set(inst.symbol, { ...h, source: id, fetchedAt: Date.now() });
        return;
      } catch (e) { errors.push(`${p.name}: ${e.message}`); }
    }
    mem.set(inst.symbol, { times: [], closes: [], errors, fetchedAt: Date.now() });
  });
  let i = 0;
  await Promise.all(Array.from({ length: 4 }, async () => { while (i < tasks.length) await tasks[i++](); }));
}

function priceAt(h, t) {
  if (!h?.times?.length) return null;
  if (t < h.times[0]) return h.closes[0];
  let lo = 0, hi = h.times.length - 1, best = 0;
  while (lo <= hi) { const mid = (lo + hi) >> 1; if (h.times[mid] <= t) { best = mid; lo = mid + 1; } else hi = mid - 1; }
  return h.closes[best];
}

function grid() {
  const now = Date.now();
  const start = Math.ceil((now - DAY) / STEP) * STEP;
  const times = [now - DAY];
  for (let t = start; t < now; t += STEP) if (t > times[0]) times.push(t);
  times.push(now);
  return times;
}

// Valor da carteira nas últimas 24 h (quantidades atuais, câmbio atual).
export function intradayPortfolio(holdings, totals) {
  const open = holdings.filter((h) => !h.closed);
  const times = grid();
  const value = times.map(() => 0);
  let missing = 0;
  for (const h of open) {
    const ih = getIntraday(h.symbol);
    const q = h.quote;
    const has = ih?.times?.length;
    if (!has) missing++;
    const ccy = has ? ih.ccy : q?.ccy;
    const r = rate(ccy);
    if (!r) continue;
    times.forEach((t, k) => {
      const p = has ? priceAt(ih, t) : q?.price;
      if (p != null) value[k] += (h.qty * p) / r;
    });
  }
  if (!totals.missingQuotes && totals.valueEUR > 0) value[value.length - 1] = totals.valueEUR;
  return { days: times, value, invested: times.map(() => totals.costEUR), missing, loaded: open.some((h) => getIntraday(h.symbol)) };
}

export function assetIntraday(sym, quote) {
  const ih = getIntraday(sym);
  if (!ih?.times?.length) return null;
  const times = grid();
  const value = times.map((t) => priceAt(ih, t));
  if (quote && quote.ccy === ih.ccy) value[value.length - 1] = quote.price;
  return { days: times, value, ccy: ih.ccy };
}

export function change24h(sym, quote) {
  const s = assetIntraday(sym, quote);
  if (!s) return null;
  return s.value[s.value.length - 1] / s.value[0] - 1;
}
