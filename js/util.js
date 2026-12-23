// Utilitários partilhados (sem dependências, funciona no browser e em Node).

export const LOCALE = 'pt-PT';

// Moeda em que a carteira é apresentada (Definições → Geral). Valores sem moeda indicada usam-na.
let BASE = 'EUR';
export function setBaseCcy(c) { BASE = (c || 'EUR').toUpperCase(); }
export const baseCcy = () => BASE;
export function ccySymbol(c = BASE) {
  return new Intl.NumberFormat(LOCALE, { style: 'currency', currency: c }).formatToParts(0).find((x) => x.type === 'currency')?.value || c;
}

export function fmtMoney(v, ccy = BASE, digits = 2) {
  if (v == null || !isFinite(v)) return '—';
  return new Intl.NumberFormat(LOCALE, {
    style: 'currency', currency: ccy, minimumFractionDigits: digits, maximumFractionDigits: digits,
  }).format(v);
}

export function fmtNum(v, max = 4) {
  if (v == null || !isFinite(v)) return '—';
  return new Intl.NumberFormat(LOCALE, { maximumFractionDigits: max }).format(v);
}

export function fmtPrice(v, ccy) {
  if (v == null || !isFinite(v)) return '—';
  const digits = Math.abs(v) < 1 ? 4 : 2;
  return fmtMoney(v, ccy, digits);
}

export function fmtPct(v) {
  if (v == null || !isFinite(v)) return '—';
  const s = new Intl.NumberFormat(LOCALE, { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(v * 100);
  return (v > 0 ? '+' : '') + s + '%';
}

export function fmtDate(iso) {
  if (!iso) return '—';
  return new Date(iso).toLocaleDateString(LOCALE, { year: 'numeric', month: '2-digit', day: '2-digit' });
}

export function fmtAge(ms) {
  if (!ms) return 'nunca';
  const s = Math.max(0, (Date.now() - ms) / 1000);
  if (s < 60) return 'agora';
  if (s < 3600) return `há ${Math.round(s / 60)} min`;
  if (s < 86400) return `há ${Math.round(s / 3600)} h`;
  return `há ${Math.round(s / 86400)} d`;
}

export function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// Hash curto e estável (FNV-1a) para ids de transações e deduplicação.
export function hashId(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
}

export function uid() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

export function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

// Algumas bolsas cotam em subunidades (ex.: LSE em pence). Converte para a moeda principal.
export function normalizeCurrency(price, ccy) {
  if (!ccy) return { price, ccy };
  if (ccy === 'GBp' || ccy === 'GBX' || ccy === 'GBx') return { price: price / 100, ccy: 'GBP' };
  if (ccy === 'ZAc' || ccy === 'ZAC') return { price: price / 100, ccy: 'ZAR' };
  if (ccy === 'ILA') return { price: price / 100, ccy: 'ILS' };
  return { price, ccy: ccy.toUpperCase() };
}

export function isoDay(d) {
  return new Date(d).toISOString().slice(0, 10);
}

// Aceita só o endereço do worker e completa com "?url={url}".
export function normalizeProxy(v) {
  v = (v || '').trim();
  if (!v) return '';
  if (!/^https?:\/\//i.test(v)) v = 'https://' + v;
  if (v.includes('{url}')) return v;
  if (/[?&]url=$/.test(v)) return v + '{url}';
  return v.replace(/\/+$/, '') + '/?url={url}';
}

