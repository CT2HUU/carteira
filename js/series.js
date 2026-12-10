// Série diária do valor da carteira e desempenho por período.

import { getHistory, closeAt, addDays, today } from './history.js';
import { change24h } from './intraday.js';

export const PERIODS = [
  { key: '1d', label: 'Hoje', short: '1D' },
  { key: '24h', label: 'Últimas 24h', short: '24h' },
  { key: 'wtd', label: 'Esta semana', short: 'Sem.' },
  { key: 'mtd', label: 'Este mês', short: 'Mês' },
  { key: 'ytd', label: 'Este ano', short: 'YTD' },
  { key: '1y', label: '1 ano', short: '1A' },
  { key: '2y', label: '2 anos', short: '2A' },
  { key: '5y', label: '5 anos', short: '5A' },
  { key: 'all', label: 'Desde sempre', short: 'Tudo' },
];

// Último dia ANTES do período (o fecho de referência). null = desde o início.
export function periodBase(key, now = today()) {
  const d = new Date(now + 'T00:00:00Z');
  const iso = (x) => x.toISOString().slice(0, 10);
  switch (key) {
    case '1d': return addDays(now, -1);
    case 'wtd': { const dow = (d.getUTCDay() + 6) % 7; return addDays(now, -dow - 1); } // domingo anterior
    case 'mtd': return iso(new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 0)));
    case 'ytd': return `${d.getUTCFullYear() - 1}-12-31`;
    case '1y': return iso(new Date(Date.UTC(d.getUTCFullYear() - 1, d.getUTCMonth(), d.getUTCDate())));
    case '2y': return iso(new Date(Date.UTC(d.getUTCFullYear() - 2, d.getUTCMonth(), d.getUTCDate())));
    case '5y': return iso(new Date(Date.UTC(d.getUTCFullYear() - 5, d.getUTCMonth(), d.getUTCDate())));
    default: return null;
  }
}

// Preço do ativo num dia, na moeda indicada; usa o histórico e, sem ele, o último preço de transação.
function makePriceAt(data) {
  const txPrices = new Map();
  for (const tx of [...data.transactions].sort((a, b) => a.date.localeCompare(b.date))) {
    if (!txPrices.has(tx.symbol)) txPrices.set(tx.symbol, []);
    txPrices.get(tx.symbol).push([tx.date.slice(0, 10), tx.total / tx.qty, tx.ccy]);
  }
  return (sym, day) => {
    const h = getHistory(sym);
    const c = closeAt(h, day);
    if (c != null) return [c, h.ccy];
    const arr = txPrices.get(sym) || [];
    let last = null;
    for (const p of arr) { if (p[0] <= day) last = p; else break; }
    if (!last && h?.dates?.length) return [h.closes[0], h.ccy]; // antes do início do histórico
    return last ? [last[1], last[2]] : [null, null];
  };
}

export function buildSeries(data, { rate, liveValueEUR = null, costFx = 'historical' }) {
  const txs = [...data.transactions].sort((a, b) => a.date.localeCompare(b.date));
  if (!txs.length) return null;
  const first = txs[0].date.slice(0, 10);
  const end = today();
  const priceAt = makePriceAt(data);
  const qty = new Map();
  const cost = new Map();
  const days = [], value = [], invested = [], flow = [];
  let t = 0;
  for (let day = addDays(first, -1); day <= end; day = addDays(day, 1)) {
    let f = 0;
    while (t < txs.length && txs[t].date.slice(0, 10) <= day) {
      const tx = txs[t++];
      const r = (costFx === 'historical' ? rate(tx.ccy, day) : rate(tx.ccy)) || NaN;
      const rf = tx.fee ? ((costFx === 'historical' ? rate(tx.feeCcy || tx.ccy, day) : rate(tx.feeCcy || tx.ccy)) || NaN) : 1;
      const totalEUR = tx.total / r;
      const feeEUR = tx.fee ? tx.fee / rf : 0;
      const q = qty.get(tx.symbol) || 0;
      const c = cost.get(tx.symbol) || 0;
      if (tx.type === 'BUY') {
        qty.set(tx.symbol, q + tx.qty);
        cost.set(tx.symbol, c + totalEUR + feeEUR);
        f += totalEUR + feeEUR;
      } else {
        const frac = q > 0 ? Math.min(1, tx.qty / q) : 0;
        qty.set(tx.symbol, q - tx.qty);
        cost.set(tx.symbol, c * (1 - frac));
        f -= totalEUR - feeEUR;
      }
    }
    let v = 0, inv = 0;
    for (const [sym, q] of qty) {
      if (q <= 1e-9) continue;
      inv += cost.get(sym) || 0;
      const [p, ccy] = priceAt(sym, day);
      const r = p != null ? rate(ccy, day) : null;
      if (p != null && r) v += (q * p) / r;
    }
    days.push(day); value.push(v); invested.push(inv); flow.push(f);
  }
  if (liveValueEUR != null && liveValueEUR > 0) value[value.length - 1] = liveValueEUR;
  return { days, value, invested, flow };
}

// Índice do último dia <= base (ou -1 se a carteira ainda não existia).
function baseIndex(S, base) {
  if (!base || base < S.days[0]) return -1;
  let lo = 0, hi = S.days.length - 1, best = -1;
  while (lo <= hi) { const mid = (lo + hi) >> 1; if (S.days[mid] <= base) { best = mid; lo = mid + 1; } else hi = mid - 1; }
  return best;
}

// Ganho do período = valor final − valor inicial − entradas líquidas (compras − vendas).
// Percentagem = ganho / (valor inicial + compras no período)  (retorno simples, comparável ao G/P do Delta).
export function periodReturn(S, key) {
  const i0 = baseIndex(S, periodBase(key));
  const V0 = i0 >= 0 ? S.value[i0] : 0;
  let flows = 0, inflows = 0;
  for (let k = i0 + 1; k < S.days.length; k++) { flows += S.flow[k]; if (S.flow[k] > 0) inflows += S.flow[k]; }
  const V1 = S.value[S.value.length - 1];
  const gain = V1 - V0 - flows;
  const denom = V0 + inflows;
  return { gain, pct: denom > 0 ? gain / denom : null, start: i0 >= 0 ? S.days[i0] : S.days[0], partial: i0 < 0 && key !== 'all' };
}

// Fatia da série para o gráfico. pct=true devolve o ganho acumulado em % (modo privado).
export function periodSlice(S, key, pct = false) {
  const i0 = Math.max(0, baseIndex(S, periodBase(key)));
  const out = { days: S.days.slice(i0), value: [], invested: S.invested.slice(i0) };
  if (!pct) { out.value = S.value.slice(i0); return out; }
  const V0 = S.value[i0];
  let flows = 0, inflows = 0;
  for (let k = i0; k < S.days.length; k++) {
    if (k > i0) { flows += S.flow[k]; if (S.flow[k] > 0) inflows += S.flow[k]; }
    const denom = V0 + inflows;
    out.value.push(denom > 0 ? (S.value[k] - V0 - flows) / denom : 0);
  }
  return out;
}

// Variação de preço de um ativo no período (para a lista e para a página do ativo).
export function assetPeriodChange(sym, key, quote) {
  if (key === '1d') return quote?.prev ? quote.price / quote.prev - 1 : null;
  if (key === '24h') return change24h(sym, quote);
  const h = getHistory(sym);
  if (!h?.dates?.length) return null;
  const base = key === 'all' ? h.dates[0] : periodBase(key);
  const c0 = closeAt(h, base) ?? (key === 'all' ? h.closes[0] : null);
  if (!c0) return null;
  const c1 = quote && quote.ccy === h.ccy ? quote.price : h.closes[h.closes.length - 1];
  return c1 / c0 - 1;
}

export function assetSlice(sym, key, quote) {
  const h = getHistory(sym);
  if (!h?.dates?.length) return null;
  const base = key === 'all' || key === '1d' ? null : periodBase(key);
  let i0 = 0;
  if (base) { while (i0 < h.dates.length - 1 && h.dates[i0 + 1] <= base) i0++; }
  const days = h.dates.slice(i0), value = h.closes.slice(i0);
  const now = today();
  if (quote && quote.ccy === h.ccy) {
    if (days[days.length - 1] === now) value[value.length - 1] = quote.price;
    else { days.push(now); value.push(quote.price); }
  }
  return { days, value, ccy: h.ccy };
}
