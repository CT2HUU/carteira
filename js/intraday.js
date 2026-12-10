// Cotações intradiárias (último mês) para os gráficos de 24 h, semana (15 min) e mês (1 h),
// com fallback entre fontes. Guardadas só em memória durante 10 minutos.

import { PROVIDERS } from './providers.js';
import { store } from './store.js';
import { makeGet, orderFor, unavailableReason, rate } from './quotes.js';
import { getHistory, closeAt } from './history.js';

const TTL = 10 * 60000;
const MIN = 60000;
const DAY = 24 * 3600000;
const mem = new Map();

// Períodos com resolução intradiária e respetivo passo.
export const INTRA = { '24h': 15 * MIN, wtd: 15 * MIN, mtd: 60 * MIN };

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

const isoDay = (t) => { const d = new Date(t); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };

// Início do período (ms): 24 h atrás, segunda-feira 00:00 ou dia 1 às 00:00 (hora local).
export function periodStartMs(key) {
  const now = new Date();
  if (key === '24h') return now.getTime() - DAY;
  if (key === 'wtd') { const d = new Date(now.getFullYear(), now.getMonth(), now.getDate()); d.setDate(d.getDate() - ((d.getDay() + 6) % 7)); return d.getTime(); }
  if (key === 'mtd') return new Date(now.getFullYear(), now.getMonth(), 1).getTime();
  return null;
}

function grid(key) {
  const now = Date.now();
  const start = periodStartMs(key);
  const step = INTRA[key];
  const times = [start];
  for (let t = Math.ceil(start / step) * step; t < now; t += step) if (t > start) times.push(t);
  times.push(now);
  return times;
}

// Preço de um ativo no instante t: barra intradiária; antes dela, o fecho diário do dia anterior.
function priceAt(sym, t, quote) {
  const ih = getIntraday(sym);
  if (ih?.times?.length && t >= ih.times[0]) {
    let lo = 0, hi = ih.times.length - 1, best = 0;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (ih.times[mid] <= t) { best = mid; lo = mid + 1; } else hi = mid - 1; }
    return [ih.closes[best], ih.ccy];
  }
  const h = getHistory(sym);
  const c = closeAt(h, isoDay(t - DAY));
  if (c != null) return [c, h.ccy];
  if (ih?.times?.length) return [ih.closes[0], ih.ccy];
  return quote ? [quote.price, quote.ccy] : [null, null];
}

export function intradayLoaded(symbols) {
  return symbols.some((s) => getIntraday(s)?.times?.length);
}

// Valor da carteira no período, contando com compras e vendas feitas dentro dele.
export function intradayPortfolio(data, key, { quotes = {}, liveValueEUR = null, costFx = 'historical' } = {}) {
  const times = grid(key);
  const txs = [...data.transactions].sort((a, b) => a.date.localeCompare(b.date));
  const qty = new Map(), cost = new Map();
  let k = 0;
  const apply = (tx) => {
    const day = tx.date.slice(0, 10);
    const r = (costFx === 'historical' ? rate(tx.ccy, day) : rate(tx.ccy)) || NaN;
    const rf = tx.fee ? ((costFx === 'historical' ? rate(tx.feeCcy || tx.ccy, day) : rate(tx.feeCcy || tx.ccy)) || NaN) : 1;
    const totalEUR = tx.total / r, feeEUR = tx.fee ? tx.fee / rf : 0;
    const q = qty.get(tx.symbol) || 0, c = cost.get(tx.symbol) || 0;
    if (tx.type === 'BUY') { qty.set(tx.symbol, q + tx.qty); cost.set(tx.symbol, c + totalEUR + feeEUR); return totalEUR + feeEUR; }
    const frac = q > 0 ? Math.min(1, tx.qty / q) : 0;
    qty.set(tx.symbol, q - tx.qty); cost.set(tx.symbol, c * (1 - frac));
    return -(totalEUR - feeEUR);
  };
  while (k < txs.length && Date.parse(txs[k].date) <= times[0]) apply(txs[k++]);
  const value = [], invested = [], flow = [];
  const syms = new Set();
  for (const t of times) {
    let f = 0;
    while (k < txs.length && Date.parse(txs[k].date) <= t) f += apply(txs[k++]);
    let v = 0, inv = 0;
    for (const [sym, q] of qty) {
      if (q <= 1e-9) continue;
      syms.add(sym);
      inv += cost.get(sym) || 0;
      const [p, ccy] = priceAt(sym, t, quotes[sym]);
      const r = p != null ? rate(ccy, isoDay(t)) : null;
      if (p != null && r) v += (q * p) / r;
    }
    value.push(v); invested.push(inv); flow.push(f);
  }
  if (liveValueEUR > 0) value[value.length - 1] = liveValueEUR;
  return { days: times, value, invested, flow, loaded: intradayLoaded([...syms]) };
}

// Ganho acumulado em % (modo privado), igual ao dos períodos diários.
export function toGainPct(S) {
  const V0 = S.value[0];
  let flows = 0, inflows = 0;
  return S.value.map((v, i) => {
    if (i > 0) { flows += S.flow[i]; if (S.flow[i] > 0) inflows += S.flow[i]; }
    const d = V0 + inflows;
    return d > 0 ? (v - V0 - flows) / d : 0;
  });
}

export function assetIntraday(sym, quote, key = '24h') {
  const ih = getIntraday(sym);
  if (!ih?.times?.length) return null;
  const times = grid(key);
  const value = times.map((t) => priceAt(sym, t, quote)[0]);
  if (quote && quote.ccy === ih.ccy) value[value.length - 1] = quote.price;
  return { days: times, value, ccy: ih.ccy };
}

export function change24h(sym, quote) {
  const s = assetIntraday(sym, quote, '24h');
  if (!s || !s.value[0]) return null;
  return s.value[s.value.length - 1] / s.value[0] - 1;
}
