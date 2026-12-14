// Dividendos: histórico e pagamentos anunciados, com fallback entre fontes, e previsão
// dos próximos 12 meses a partir do histórico (marcada como estimativa).
//
// Fontes (pela ordem):
//   Nasdaq  (só EUA, via proxy): ex-date, data de pagamento e valor, incluindo os já anunciados.
//   EODHD   (precisa de chave):  ex-date, data de pagamento e valor.
//   Yahoo   (via proxy):         ex-date e valor (sem data de pagamento), todas as bolsas.
// Guardado em localStorage ("carteira.div.<símbolo>"), renovado 1× por dia.

import { store } from './store.js';
import { makeGet } from './quotes.js';
import { PROVIDERS } from './providers.js';
import { stockSymbol, marketOf, baseTicker, MARKETS } from './markets.js';
import { normalizeCurrency } from './util.js';

const PREFIX = 'carteira.div.';
const TTL = 24 * 3600 * 1000;
const mem = new Map();
const ls = typeof localStorage !== 'undefined' ? localStorage : null;
const DAY = 86400000;

export const today = () => new Date().toISOString().slice(0, 10);
const addDays = (d, n) => new Date(Date.parse(d + 'T00:00:00Z') + n * DAY).toISOString().slice(0, 10);
const daysBetween = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / DAY);
const median = (a) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[s.length >> 1] : null; };

export function getDividends(symbol) {
  if (mem.has(symbol)) return mem.get(symbol);
  let d = null;
  try { d = JSON.parse(ls?.getItem(PREFIX + symbol)); } catch { /* ignora */ }
  mem.set(symbol, d);
  return d;
}
function save(symbol, d) {
  mem.set(symbol, d);
  try { ls?.setItem(PREFIX + symbol, JSON.stringify(d)); } catch { /* cheio */ }
}

// ---------------------------------------------------------------- fontes

// "MM/DD/YYYY" -> "YYYY-MM-DD"
const usDate = (s) => { const m = /^(\d\d)\/(\d\d)\/(\d{4})$/.exec(String(s || '').trim()); return m ? `${m[3]}-${m[1]}-${m[2]}` : null; };
const num = (s) => { const n = Number(String(s ?? '').replace(/[^0-9.\-]/g, '')); return isFinite(n) && n > 0 ? n : null; };

function clean(events, ccy) {
  const m = new Map();
  for (const e of events) {
    if (!e.ex || !(e.amount > 0)) continue;
    const n = normalizeCurrency(e.amount, e.ccy || ccy);
    m.set(e.ex, { ex: e.ex, pay: e.pay || null, amount: +n.price.toFixed(6), ccy: n.ccy, declared: e.declared || null });
  }
  return [...m.values()].sort((a, b) => a.ex.localeCompare(b.ex));
}

export const DIV_SOURCES = {
  nasdaq: {
    name: 'Nasdaq', cors: 'no',
    supports: (inst) => inst.type !== 'CRYPTO' && marketOf(inst) === 'US',
    async fetch(inst, get) {
      const cls = inst.type === 'FUND' ? 'etf' : 'stocks';
      const sym = inst.overrides?.nasdaq || baseTicker(inst.symbol);
      const res = await get(`https://api.nasdaq.com/api/quote/${encodeURIComponent(sym)}/dividends?assetclass=${cls}`, { cors: 'no' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const d = await res.json();
      if (!d?.data) throw new Error(d?.status?.bCodeMessage?.[0]?.errorMessage || 'sem dados');
      const rows = d.data.dividends?.rows || [];
      return clean(rows.filter((r) => !r.type || /cash/i.test(r.type)).map((r) => ({
        ex: usDate(r.exOrEffDate), pay: usDate(r.paymentDate), amount: num(r.amount), ccy: r.currency || 'USD', declared: usDate(r.declarationDate),
      })), 'USD');
    },
  },
  eodhd: {
    name: 'EODHD', cors: 'yes', needsKey: true,
    supports: (inst) => inst.type !== 'CRYPTO' && stockSymbol(inst, 'eodhd') != null,
    async fetch(inst, get) {
      const key = store.settings.keys.eodhd;
      const from = addDays(today(), -6 * 366);
      const res = await get(`https://eodhd.com/api/div/${encodeURIComponent(stockSymbol(inst, 'eodhd'))}?from=${from}&fmt=json&api_token=${key}`, { cors: 'yes' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const d = await res.json();
      if (!Array.isArray(d)) throw new Error('sem dados');
      const M = MARKETS[marketOf(inst)];
      return clean(d.map((r) => ({ ex: r.date, pay: r.paymentDate || null, amount: Number(r.unadjustedValue ?? r.value), ccy: r.currency || (M.pence ? 'GBp' : M.ccy), declared: r.declarationDate || null })), M.ccy);
    },
  },
  yahoo: {
    name: 'Yahoo Finance', cors: 'no',
    supports: (inst) => inst.type !== 'CRYPTO',
    async fetch(inst, get) {
      const sym = stockSymbol(inst, 'yahoo');
      const res = await get(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?range=10y&interval=1mo&events=div`, { cors: 'no' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const d = await res.json();
      const r = d?.chart?.result?.[0];
      if (!r) throw new Error(d?.chart?.error?.description || 'sem dados');
      const ccy = r.meta?.currency || inst.currency;
      const off = r.meta?.gmtoffset || 0;
      return clean(Object.values(r.events?.dividends || {}).map((e) => ({ ex: new Date((e.date + off) * 1000).toISOString().slice(0, 10), amount: Number(e.amount), ccy })), ccy);
    },
  },
};

function sourcesFor(inst) {
  const s = store.settings;
  return Object.entries(DIV_SOURCES).filter(([id, p]) => {
    if (!p.supports(inst)) return false;
    if (p.cors === 'no' && !s.proxy) return false;
    if (p.needsKey && !s.keys[id]) return false;
    if (s.disabled?.[id]) return false;
    return true;
  });
}

// A primeira fonte com dados ganha; uma lista vazia (ex.: ETF de acumulação) também é resposta válida.
export async function refreshDividends(instruments, { force = false } = {}) {
  const list = instruments.filter((i) => i && i.type !== 'CRYPTO');
  const tasks = list.map((inst) => async () => {
    const cur = getDividends(inst.symbol);
    if (!force && cur && Date.now() - cur.fetchedAt < TTL) return;
    const get = makeGet();
    const errors = [];
    let events = null, source = null;
    for (const [id, p] of sourcesFor(inst)) {
      try {
        const ev = await p.fetch(inst, get);
        if (!events || (!events.length && ev.length)) { events = ev; source = id; }
        if (ev.length) break;
      } catch (e) { errors.push(`${p.name}: ${e.message}`); }
    }
    if (events) save(inst.symbol, { events, source, fetchedAt: Date.now(), errors });
    else if (cur) cur.errors = errors;
    else mem.set(inst.symbol, { events: [], source: null, fetchedAt: 0, errors, failed: true });
  });
  let i = 0;
  await Promise.all(Array.from({ length: 3 }, async () => { while (i < tasks.length) await tasks[i++](); }));
}

// ---------------------------------------------------------------- previsão

// Frequência e próximos pagamentos de um ativo (por ação). Não depende da quantidade.
export function dividendProfile(symbol, horizonDays = 365) {
  const d = getDividends(symbol);
  if (!d?.events?.length) return { events: [], upcoming: [], freq: null, ttm: 0, ccy: null, source: d?.source || null, errors: d?.errors || [] };
  const now = today();
  const ev = d.events;
  const ccy = ev[ev.length - 1].ccy;
  // pagamentos já anunciados: ex-date ou data de pagamento no futuro
  const announced = ev.filter((e) => e.ex >= now || (e.pay && e.pay >= now));
  const past = ev.filter((e) => e.ex < now);
  const recent = past.filter((e) => e.ex >= addDays(now, -3 * 366));
  const gaps = []; for (let k = 1; k < recent.length; k++) gaps.push(daysBetween(recent[k - 1].ex, recent[k].ex));
  const gap = median(gaps);
  const freq = !gap ? (recent.length === 1 ? 1 : null) : gap < 45 ? 12 : gap < 120 ? 4 : gap < 240 ? 2 : 1;
  const lags = ev.filter((e) => e.pay).map((e) => daysBetween(e.ex, e.pay)).filter((x) => x >= 0 && x < 120);
  const lag = median(lags);
  const ttm = past.filter((e) => e.ex >= addDays(now, -365)).reduce((s, e) => s + e.amount, 0);
  const upcoming = announced.map((e) => ({ ...e, date: e.pay || e.ex, estimated: false, payKnown: !!e.pay }));
  // estimativas: repete o padrão a partir do último pagamento conhecido
  const last = ev[ev.length - 1];
  const step = freq ? Math.round(365 / freq) : null;
  const alive = last && step && daysBetween(last.ex, now) < step * 1.6 + 30;
  if (alive) {
    // valor: o mais recente (dividendos regulares); se o histórico for irregular, a média dos últimos
    const lastN = recent.slice(-freq);
    const amt = lastN.length ? (Math.max(...lastN.map((e) => e.amount)) / Math.min(...lastN.map((e) => e.amount)) > 1.6 ? lastN.reduce((s, e) => s + e.amount, 0) / lastN.length : last.amount) : last.amount;
    // ancorar à mesma época do ano passado quando possível (datas mais realistas)
    const base = recent.length >= freq ? recent.slice(-freq) : [last];
    const horizon = addDays(now, horizonDays);
    for (let y = 1; y <= 3; y++) {
      for (const b of base) {
        const ex = addDays(b.ex, y * 365);
        if (ex < now || ex > horizon) continue;
        if (upcoming.some((u) => Math.abs(daysBetween(u.ex, ex)) < step / 2)) continue;
        const pay = lag != null ? addDays(ex, lag) : null;
        upcoming.push({ ex, pay, date: pay || ex, amount: amt, ccy, estimated: true, payKnown: false });
      }
    }
  }
  upcoming.sort((a, b) => a.date.localeCompare(b.date));
  return { events: ev, upcoming: upcoming.filter((u) => u.date <= addDays(now, horizonDays)), freq, ttm, ccy, lag, source: d.source, errors: d.errors || [] };
}

// Quantidade detida no fim do dia (transações com data <= day).
export function qtyAt(transactions, symbol, day) {
  let q = 0;
  for (const t of transactions) {
    if (t.symbol !== symbol || t.date.slice(0, 10) > day) continue;
    q += t.type === 'BUY' ? t.qty : t.type === 'SELL' ? -t.qty : 0;
  }
  return Math.max(0, q);
}

// Pagamentos previstos da carteira (próximos 12 meses) e recebidos (estimativa bruta).
// rate(ccy, date?) -> unidades por 1 EUR.
export function portfolioDividends(data, holdings, rate) {
  const now = today();
  const upcoming = [], received = [];
  for (const h of holdings) {
    if (h.inst.type === 'CRYPTO') continue;
    const P = dividendProfile(h.symbol);
    for (const u of P.upcoming) {
      // quem tem a ação no fim do dia anterior à ex-date recebe
      const qty = u.ex >= now ? h.qty : qtyAt(data.transactions, h.symbol, addDays(u.ex, -1));
      if (!(qty > 0)) continue;
      const r = rate(u.ccy);
      upcoming.push({ symbol: h.symbol, name: h.inst.name, ...u, qty, local: u.amount * qty, eur: r ? (u.amount * qty) / r : null });
    }
    for (const e of P.events) {
      if (e.ex >= now) continue;
      const qty = qtyAt(data.transactions, h.symbol, addDays(e.ex, -1));
      if (!(qty > 0)) continue;
      const r = rate(e.ccy, e.ex) || rate(e.ccy);
      received.push({ symbol: h.symbol, name: h.inst.name, ...e, date: e.pay || e.ex, qty, local: e.amount * qty, eur: r ? (e.amount * qty) / r : null });
    }
  }
  upcoming.sort((a, b) => a.date.localeCompare(b.date));
  received.sort((a, b) => b.date.localeCompare(a.date));
  const next12 = upcoming.reduce((s, u) => s + (u.eur || 0), 0);
  const last12 = received.filter((e) => e.date >= addDays(now, -365)).reduce((s, e) => s + (e.eur || 0), 0);
  return { upcoming, received, next12, last12 };
}

export const SOURCE_NAME = (id) => DIV_SOURCES[id]?.name || PROVIDERS[id]?.name || id || '—';
