// Reconhecer uma compra/venda a partir de uma captura de ecrã.
// O OCR (Tesseract) corre no próprio browser, com ficheiros servidos pela app: a imagem não sai do dispositivo.
// Depois, regras de leitura para Saxo, eToro, Kraken e um modo genérico extraem os campos.

import { CRYPTO_IDS, MARKETS, marketFromExchangeName } from './markets.js';

const BASE = new URL('../vendor/tesseract/', import.meta.url).href;
let workerPromise = null;

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = src; s.onload = resolve; s.onerror = () => reject(new Error('não consegui carregar o OCR'));
    document.head.appendChild(s);
  });
}

async function getWorker(onProgress) {
  if (!workerPromise) {
    workerPromise = (async () => {
      if (!window.Tesseract) await loadScript(BASE + 'tesseract.min.js');
      return window.Tesseract.createWorker(['por', 'eng'], 1, {
        workerPath: BASE + 'worker.min.js',
        corePath: BASE + 'core',
        langPath: BASE + 'lang',
        gzip: true,
        logger: (m) => onProgress?.(m),
      });
    })();
    workerPromise.catch(() => { workerPromise = null; });
  }
  return workerPromise;
}

// Prepara a imagem: tons de cinzento, inverte se o fundo for escuro, amplia ×2 (máx. 3000 px).
async function preprocess(file) {
  const bmp = await createImageBitmap(file);
  const scale = Math.min(2, 3000 / Math.max(bmp.width, bmp.height));
  const c = document.createElement('canvas');
  c.width = Math.round(bmp.width * scale); c.height = Math.round(bmp.height * scale);
  const g = c.getContext('2d');
  g.imageSmoothingQuality = 'high';
  g.drawImage(bmp, 0, 0, c.width, c.height);
  const img = g.getImageData(0, 0, c.width, c.height);
  const d = img.data;
  let sum = 0;
  for (let i = 0; i < d.length; i += 4) { const y = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2]; d[i] = d[i + 1] = d[i + 2] = y; sum += y; }
  if (sum / (d.length / 4) < 128) for (let i = 0; i < d.length; i += 4) d[i] = d[i + 1] = d[i + 2] = 255 - d[i];
  g.putImageData(img, 0, 0);
  return c;
}

export async function ocrImage(file, onProgress) {
  const canvas = await preprocess(file);
  const w = await getWorker(onProgress);
  const r = await w.recognize(canvas);
  return r.data.text;
}

// ---------------------------------------------------------------- leitura do texto

// "1,541.40" | "1.541,40" | "15 414,00" | "1541.4" -> número
export function parseNum(s) {
  if (s == null) return null;
  let t = String(s).replace(/[^\d.,\-−]/g, '').replace('−', '-');
  if (!/\d/.test(t)) return null;
  const lastDot = t.lastIndexOf('.'), lastComma = t.lastIndexOf(',');
  if (lastDot >= 0 && lastComma >= 0) {
    const dec = lastDot > lastComma ? '.' : ',';
    t = t.replace(new RegExp('\\' + (dec === '.' ? ',' : '.'), 'g'), '').replace(dec, '.');
  } else if (lastComma >= 0) {
    const after = t.length - lastComma - 1;
    t = (t.split(',').length > 2 || after === 3) && !/^-?0,/.test(t) ? t.replace(/,/g, '') : t.replace(',', '.');
  } else if (lastDot >= 0 && t.split('.').length > 2) t = t.replace(/\./g, '');
  const n = Number(t);
  return isFinite(n) ? n : null;
}

const MONTHS = {
  jan: 1, feb: 2, fev: 2, mar: 3, apr: 4, abr: 4, may: 5, mai: 5, jun: 6, jul: 7, aug: 8, ago: 8,
  sep: 9, set: 9, oct: 10, out: 10, nov: 11, dec: 12, dez: 12,
};
const NUM = String.raw`-?[\d][\d\s.,]*\d|\d`;
const CCY = String.raw`EUR|USD|GBP|GBX|CHF|USDT|€|\$|£`;
const ccyOf = (s) => ({ '€': 'EUR', $: 'USD', '£': 'GBP' }[s] || (s || '').toUpperCase() || null);

// Procura uma data/hora no texto; devolve ISO (hora local) ou null.
export function findDate(text) {
  const time = (s) => {
    const m = /(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM|am|pm)?/.exec(s || '');
    if (!m) return [12, 0, 0];
    let h = +m[1];
    if (m[4]) { const pm = /pm/i.test(m[4]); if (pm && h < 12) h += 12; if (!pm && h === 12) h = 0; }
    return [h, +m[2], +(m[3] || 0)];
  };
  const pats = [
    // 25-Sep-2026 2:19:25 PM | 25 set 2026 | 25 de setembro de 2026
    [/(\d{1,2})[\s\-/.](?:de\s+)?([A-Za-zçÇ]{3,})\.?[\s\-/.](?:de\s+)?(\d{4})(.{0,16})/, (m) => [+m[3], MONTHS[m[2].slice(0, 3).toLowerCase()], +m[1], m[4]]],
    // Sep 25, 2026 10:00
    [/([A-Za-z]{3,})\.?\s+(\d{1,2}),?\s+(\d{4})(.{0,16})/, (m) => [+m[3], MONTHS[m[1].slice(0, 3).toLowerCase()], +m[2], m[4]]],
    // 2026-09-25 14:19
    [/(\d{4})-(\d{2})-(\d{2})[T\s]?(.{0,12})/, (m) => [+m[1], +m[2], +m[3], m[4]]],
    // 25/09/2026 14:19
    [/(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})(.{0,16})/, (m) => [+m[3], +m[2], +m[1], m[4]]],
  ];
  // Preferir linhas com palavras de abertura/execução
  const lines = text.split(/\n/);
  const pref = lines.filter((l) => /abert|open|exec|data|date|hora|time|filled|preench/i.test(l) && !/valor\b|value date|liquida/i.test(l));
  for (const src of [...pref, text]) {
    for (const [re, fn] of pats) {
      const m = re.exec(src);
      if (!m) continue;
      const [y, mo, d, rest] = fn(m);
      if (!mo || !d || y < 1990 || y > 2100) continue;
      const [h, mi, se] = time(rest);
      const dt = new Date(y, mo - 1, d, h, mi, se);
      if (!isNaN(dt)) return dt.toISOString();
    }
  }
  return null;
}

const EXCH_CODES = {
  xetr: 'DE', xetra: 'DE', xfra: 'F', xlon: 'L', lse: 'L', xams: 'AS', xlis: 'LS', xpar: 'PA', xbru: 'BR',
  xmil: 'MI', xmad: 'MC', xswx: 'SW', xnas: 'US', xnys: 'US', arcx: 'US', bats: 'US', nasdaq: 'US', nyse: 'US',
};

// Valor numa linha que tem um dos rótulos; devolve { n, ccy }.
function labeled(lines, labelRe, { skipRe } = {}) {
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (!labelRe.test(l) || (skipRe && skipRe.test(l))) continue;
    const after = l.replace(labelRe, '¦').split('¦').slice(1).join(' ') || lines[i + 1] || '';
    const m = new RegExp(`(${CCY})?\\s*(${NUM})\\s*(${CCY})?`).exec(after);
    if (m) return { n: parseNum(m[2]), ccy: ccyOf(m[1] || m[3]) };
  }
  return null;
}

export function parseReceipt(text) {
  const t = text.replace(/\r/g, '');
  const lines = t.split('\n').map((l) => l.trim()).filter(Boolean);
  const out = { type: 'BUY', notes: [] };

  out.broker = /saxo/i.test(t) ? 'Saxo' : /kraken/i.test(t) ? 'Kraken' : /etoro/i.test(t) ? 'eToro' : /binance/i.test(t) ? 'Binance' : /revolut/i.test(t) ? 'Revolut' : '';
  if (/\b(venda|vend[ae]r|vendeu|vendid[oa]|sell|sold|short)\b/i.test(t)) out.type = 'SELL';
  if (/\b(compra|comprar|comprou|comprad[oa]|buy|bought|long)\b/i.test(t)) out.type = 'BUY';

  // Símbolo: "SXRV:xetr" (Saxo), "BTC/EUR" ou "BTC-EUR" (cripto), "AAPL.US", ou ticker em maiúsculas numa linha própria
  let m = /\b([A-Z0-9]{1,6}):([a-z]{3,6})\b/i.exec(t);
  if (m && EXCH_CODES[m[2].toLowerCase()]) {
    out.symbol = m[1].toUpperCase();
    out.market = EXCH_CODES[m[2].toLowerCase()];
    out.broker ||= 'Saxo'; // o formato TICKER:bolsa é o da Saxo
    const idx = lines.findIndex((l) => l.includes(m[0]));
    if (idx > 0 && !/confirma|transa|ordem|order|notifica/i.test(lines[idx - 1]) && !lines[idx - 1].includes('@')) out.name = lines[idx - 1].replace(/^[^A-Za-z0-9]+/, '').replace(/^(ETF|ETC|ETN|STK|ACT)\s+/, '').trim();
  }
  if (!out.symbol && (m = /\b([A-Z]{2,6})\s*[/-]\s*(EUR|USD|USDT|USDC)\b/.exec(t))) { out.symbol = m[1]; out.market = 'CRYPTO'; out.ccy = m[2] === 'EUR' ? 'EUR' : 'USD'; }
  if (!out.symbol) {
    for (const sym of Object.keys(CRYPTO_IDS)) {
      if (new RegExp(`\\b(${sym}|${CRYPTO_IDS[sym].coingecko})\\b`, 'i').test(t) && (out.broker === 'Kraken' || new RegExp(`\\b${sym}\\b`).test(t))) { out.symbol = sym; out.market = 'CRYPTO'; break; }
    }
  }
  if (!out.symbol && (m = /\b([A-Z]{1,5})(\.[A-Z]{1,2})?\b(?=\s*$)/m.exec(lines.slice(0, 6).join('\n')))) out.symbol = m[1] + (m[2] || '');
  if (!out.market) {
    const ml = lines.find((l) => /^(mercado|market|bolsa|exchange)\b/i.test(l));
    if (ml) out.market = marketFromExchangeName(ml);
  }

  // Notificação da Saxo: "Comprou 21 SXRV:xetr Acções @ 1,389.00"
  if ((m = new RegExp(`\\b(comprou|vendeu|bought|sold)\\s+(${NUM})\\s+[A-Z0-9]{1,6}:[a-z]{3,6}[^@©®]{0,40}[@©®]\\s*(${CCY})?\\s*(${NUM})`, 'i').exec(t))) {
    out.type = /vendeu|sold/i.test(m[1]) ? 'SELL' : 'BUY';
    out.qty = parseNum(m[2]); out.price = parseNum(m[4]);
  }
  // "Comprou 21 ..." sem preço reconhecido: procura o preço a seguir a um @
  if (out.qty == null && (m = new RegExp(`\\b(comprou|vendeu|bought|sold)\\s+(${NUM})\\b`, 'i').exec(t))) out.qty = parseNum(m[2]);
  if (out.qty != null && out.price == null && (m = new RegExp(`[@©®]\\s*(${CCY})?\\s*(${NUM})`).exec(t))) out.price = parseNum(m[2]);
  // Quantidade e preço: "10 @ 1,541.40" (Saxo) ou rótulos
  if (out.qty == null && (m = new RegExp(`(${NUM})\\s*@\\s*(${CCY})?\\s*(${NUM})`).exec(t))) {
    out.qty = parseNum(m[1]); out.price = parseNum(m[3]);
  }
  // "0.01234 BTC" (cripto, Kraken)
  if (out.qty == null && out.symbol && (m = new RegExp(`(${NUM})\\s*${out.symbol}\\b`).exec(t))) out.qty = parseNum(m[1]);
  out.qty ??= labeled(lines, /\b(quantidade|unidades|units|qty|quantity|volume|amount of|tamanho|size)\b/i)?.n;
  const price = labeled(lines, /\b(pre[çc]o de abertura|pre[çc]o m[ée]dio|pre[çc]o de execu[çc][ãa]o|open rate|avg\.? price|average price|execution price|pre[çc]o|price|rate|taxa de abertura)\b/i, { skipRe: /atual|current|actual|market price|cota[çc][ãa]o atual/i });
  if (out.price == null && price) { out.price = price.n; out.ccy ??= price.ccy; }

  const symRe = out.symbol ? new RegExp(`\\d\\s*${out.symbol}\\b`) : null;
  const total = labeled(lines, /\b(valor de mercado|market value|montante|amount|total|cost|custo|investido|invested)\b/i, { skipRe: { test: (l) => /fecho|close|g\/p|p\/l|lucro|profit/i.test(l) || (symRe && symRe.test(l)) } });
  if (total) { out.total = Math.abs(total.n); out.ccy ??= total.ccy; if (total.n < 0 && out.broker === 'Saxo') out.type = 'BUY'; }
  const fee = labeled(lines, /\b(comiss[ãa]o|comissao|commission|fee|fees|taxa|custos de transa[çc][ãa]o)\b/i, { skipRe: /taxa de abertura|exchange rate|taxa de c[âa]mbio/i });
  if (fee) { out.fee = Math.abs(fee.n); out.feeCcy = fee.ccy; }

  // O "total" das confirmações normalmente já inclui a comissão (ex.: Saxo "No total paga").
  const net = out.total != null ? (out.fee && (!out.feeCcy || out.feeCcy === out.ccy) ? (out.type === 'SELL' ? out.total + out.fee : out.total - out.fee) : out.total) : null;
  if (out.qty && !out.price && net) out.price = net / out.qty;
  if (!out.qty && out.price && net) out.qty = net / out.price;
  if (!out.ccy) { const c = new RegExp(`\\b(${CCY})\\b`).exec(t) || /[€$£]/.exec(t); out.ccy = ccyOf(c?.[1] || c?.[0]) || (out.market ? MARKETS[out.market]?.ccy : null) || 'EUR'; }
  out.feeCcy ??= out.ccy;
  out.date = findDate(t);
  out.itype = out.market === 'CRYPTO' ? 'CRYPTO' : /\b(etf|ucits|fund|fundo|ishares|vanguard|spdr|xtrackers|amundi|lyxor)\b/i.test(t) ? 'FUND' : 'STOCK';
  if (out.itype === 'CRYPTO') out.market = 'CRYPTO';

  out.missing = ['symbol', 'qty', 'price', 'date'].filter((k) => out[k] == null);
  return out;
}
