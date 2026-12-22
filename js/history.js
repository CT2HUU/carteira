// Histórico diário de cotações, com o mesmo esquema de fallback das cotações.
// Cada ativo é guardado em localStorage ("carteira.hist.<símbolo>") e renovado 1× a cada 12 h.
// Uma fonte que só tem parte do período pedido (ex.: CoinGecko 365 dias) é guardada como
// reserva; continua-se a procurar uma fonte com o período completo.

import { PROVIDERS } from './providers.js';
import { store } from './store.js';
import { makeGet, orderFor, unavailableReason } from './quotes.js';

const PREFIX = 'carteira.hist.';
const TTL = 12 * 3600 * 1000;
const mem = new Map();
const ls = typeof localStorage !== 'undefined' ? localStorage : null;

export let histVersion = 0;

export function getHistory(symbol) {
  if (mem.has(symbol)) return mem.get(symbol);
  let h = null;
  try { h = JSON.parse(ls?.getItem(PREFIX + symbol)); } catch { /* ignora */ }
  if (h) h.closes = h.closes.map(Number);
  mem.set(symbol, h);
  return h;
}

function saveHistory(symbol, h) {
  mem.set(symbol, h);
  histVersion++;
  try { ls?.setItem(PREFIX + symbol, JSON.stringify(h)); } catch { /* armazenamento cheio */ }
}

// Histórico guardado num ficheiro (ex.: demonstração). Só preenche o que ainda não existe.
export function seedHistory(symbol, h) {
  const cur = getHistory(symbol);
  if (cur?.dates?.length) return;
  saveHistory(symbol, { ...h, source: h.source || 'demo', from: '1990-01-01', fetchedAt: Date.now(), partial: false });
}

export function clearHistory() {
  if (!ls) return;
  for (let i = ls.length - 1; i >= 0; i--) { const k = ls.key(i); if (k?.startsWith(PREFIX)) ls.removeItem(k); }
  mem.clear();
  histVersion++;
}

const addDays = (day, n) => new Date(Date.parse(day + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10);
export const today = () => new Date().toISOString().slice(0, 10);

// Data de início desejada: a primeira transação ou 5 anos atrás (o que for mais antigo).
export function wantedFrom(firstTxDate) {
  const fiveY = addDays(today(), -5 * 366 - 10);
  return firstTxDate && firstTxDate < fiveY ? addDays(firstTxDate, -10) : fiveY;
}

export async function refreshHistory(instruments, firstDates = {}, { force = false } = {}) {
  const tasks = instruments.map((inst) => async () => {
    const from = wantedFrom(firstDates[inst.symbol]);
    const cur = getHistory(inst.symbol);
    if (!force && cur && Date.now() - cur.fetchedAt < TTL && cur.from <= from) return;
    const kind = inst.type === 'CRYPTO' ? 'crypto' : 'stock';
    let best = null;
    const errors = [];
    for (const id of orderFor(kind, inst)) {
      const p = PROVIDERS[id];
      if (!p?.fetchHistory || unavailableReason(p) || !p.supports(inst)) continue;
      try {
        const h = await p.fetchHistory(inst, from, { get: makeGet(), key: store.settings.keys[id] || '' });
        h.source = id;
        const complete = h.dates[0] <= addDays(from, 15);
        if (!best || h.dates[0] < best.dates[0]) best = h;
        if (complete) break;
      } catch (e) { errors.push(`${p.name}: ${e.message}`); }
    }
    if (best) saveHistory(inst.symbol, { ...best, from, fetchedAt: Date.now(), partial: best.dates[0] > addDays(from, 15) });
    else if (cur) cur.errors = errors;
    else mem.set(inst.symbol, { dates: [], closes: [], errors, fetchedAt: 0, from });
  });
  // 3 em paralelo
  let i = 0;
  await Promise.all(Array.from({ length: 3 }, async () => { while (i < tasks.length) await tasks[i++](); }));
}

// Último fecho com data <= day (ou null).
export function closeAt(h, day) {
  if (!h?.dates?.length || day < h.dates[0]) return null;
  let lo = 0, hi = h.dates.length - 1, best = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (h.dates[mid] <= day) { best = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return h.closes[best];
}

export { addDays };
