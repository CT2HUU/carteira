// Fontes de cotações. Cada fonte implementa:
//   id, name, kinds: ['stock'|'crypto'|'fx'], needsKey, keyUrl, cors ('yes' | 'no' | 'auto'), notes
//   supports(inst) -> bool
//   fetchQuotes(insts, ctx) -> Map(symbol -> { price, prev, ccy, time })   [kinds stock/crypto]
//   fetchFx(ccys, ctx) -> { USD: 1.08, GBP: 0.85, ... } (unidades por 1 EUR)  [kind fx]
//
// cors: 'yes'  -> o browser pode chamar diretamente.
//       'no'   -> só funciona através do proxy configurado (ver worker/).
//       'auto' -> tenta direto; se o browser bloquear, tenta pelo proxy.
//
// ctx.get(url, { cors, headers }) faz o pedido (com timeout) e devolve a Response.

import { stockSymbol, cryptoId, marketOf, MARKETS } from './markets.js';
import { normalizeCurrency } from './util.js';

const isCrypto = (i) => i.type === 'CRYPTO';
const isStock = (i) => i.type !== 'CRYPTO';

async function json(res) {
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

function quote(price, ccy, extra = {}) {
  const c = ccy || 'EUR';
  const n = normalizeCurrency(Number(price), c);
  const prev = extra.prev != null ? normalizeCurrency(Number(extra.prev), c).price : null;
  if (!isFinite(n.price) || n.price <= 0) throw new Error('preço inválido');
  return { price: n.price, ccy: n.ccy, prev: prev && isFinite(prev) && prev > 0 ? prev : null, time: extra.time || Date.now() };
}

// Corre fn sobre cada item com concorrência limitada; erros individuais não param os outros.
async function eachLimited(items, limit, fn) {
  const out = new Map();
  const errors = [];
  let i = 0;
  async function worker() {
    while (i < items.length) {
      const it = items[i++];
      try {
        const q = await fn(it);
        if (q) out.set(it.symbol, q);
      } catch (e) { errors.push(`${it.symbol}: ${e.message}`); }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  if (!out.size && errors.length) throw new Error(errors[0]);
  out.errors = errors;
  return out;
}

// ---------------------------------------------------------------- Ações / ETFs

const yahoo = {
  id: 'yahoo', name: 'Yahoo Finance', kinds: ['stock', 'crypto', 'fx'], needsKey: false, cors: 'no',
  notes: 'Cobre quase todas as bolsas (EUA, Lisboa, Londres, Amesterdão, Xetra…) e cripto. Sem chave, mas o browser bloqueia (CORS): precisa do proxy.',
  supports: () => true,
  async chart(sym, ctx) {
    const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?range=1d&interval=1d`;
    const d = await json(await ctx.get(url, { cors: this.cors }));
    const m = d?.chart?.result?.[0]?.meta;
    if (!m || m.regularMarketPrice == null) throw new Error(d?.chart?.error?.description || 'sem dados');
    return m;
  },
  async fetchQuotes(insts, ctx) {
    return eachLimited(insts, 4, async (inst) => {
      const sym = isCrypto(inst) ? `${inst.overrides?.yahoo || inst.symbol + '-EUR'}` : stockSymbol(inst, 'yahoo');
      const m = await this.chart(sym, ctx);
      return quote(m.regularMarketPrice, m.currency, {
        prev: m.chartPreviousClose ?? m.previousClose,
        time: m.regularMarketTime ? m.regularMarketTime * 1000 : Date.now(),
      });
    });
  },
  async fetchFx(ccys, ctx) {
    const out = {};
    await Promise.all(ccys.map(async (c) => {
      const m = await this.chart(`EUR${c}=X`, ctx);
      out[c] = Number(m.regularMarketPrice);
    }));
    return out;
  },
};

const twelvedata = {
  id: 'twelvedata', name: 'Twelve Data', kinds: ['stock', 'crypto', 'fx'], needsKey: true, cors: 'yes',
  keyUrl: 'https://twelvedata.com/register',
  notes: 'Chave grátis (800 pedidos/dia, 8/min). O plano grátis cobre bem EUA, forex e cripto; bolsas europeias podem exigir plano pago.',
  supports: () => true,
  async fetchQuotes(insts, ctx) {
    // 8 pedidos/minuto no plano grátis: limita a 8 instrumentos por atualização.
    return eachLimited(insts.slice(0, 8), 2, async (inst) => {
      let params;
      if (isCrypto(inst)) params = `symbol=${encodeURIComponent(inst.symbol + '/EUR')}`;
      else {
        const s = stockSymbol(inst, 'twelvedata');
        params = `symbol=${encodeURIComponent(s.symbol)}` + (s.exchange ? `&exchange=${encodeURIComponent(s.exchange)}` : '');
      }
      const d = await json(await ctx.get(`https://api.twelvedata.com/quote?${params}&apikey=${ctx.key}`, { cors: this.cors }));
      if (d.status === 'error' || d.code) throw new Error(d.message || 'erro');
      const ccy = d.currency || (isCrypto(inst) ? 'EUR' : MARKETS[marketOf(inst)].ccy);
      return quote(d.close, ccy, { prev: d.previous_close, time: d.last_quote_at ? d.last_quote_at * 1000 : (d.timestamp ? d.timestamp * 1000 : Date.now()) });
    });
  },
  async fetchFx(ccys, ctx) {
    const sym = ccys.map((c) => `EUR/${c}`).join(',');
    const d = await json(await ctx.get(`https://api.twelvedata.com/price?symbol=${encodeURIComponent(sym)}&apikey=${ctx.key}`, { cors: this.cors }));
    const out = {};
    if (ccys.length === 1) out[ccys[0]] = Number(d.price);
    else for (const c of ccys) if (d[`EUR/${c}`]?.price) out[c] = Number(d[`EUR/${c}`].price);
    return out;
  },
};

const alphavantage = {
  id: 'alphavantage', name: 'Alpha Vantage', kinds: ['stock', 'fx'], needsKey: true, cors: 'yes',
  keyUrl: 'https://www.alphavantage.co/support/#api-key',
  notes: 'Chave grátis, mas só 25 pedidos/dia. Cobre EUA, Londres (.LON), Xetra (.DEX), Paris, Amesterdão. Não cobre Lisboa.',
  supports: (i) => isStock(i) && stockSymbol(i, 'alphavantage') != null,
  async fetchQuotes(insts, ctx) {
    return eachLimited(insts, 1, async (inst) => {
      const sym = stockSymbol(inst, 'alphavantage');
      const d = await json(await ctx.get(`https://www.alphavantage.co/query?function=GLOBAL_QUOTE&symbol=${encodeURIComponent(sym)}&apikey=${ctx.key}`, { cors: this.cors }));
      const q = d['Global Quote'];
      if (!q || !q['05. price']) throw new Error(d.Note || d.Information || 'sem dados');
      const M = MARKETS[marketOf(inst)];
      const ccy = M.pence ? 'GBp' : M.ccy;
      return quote(q['05. price'], ccy, { prev: q['08. previous close'], time: Date.parse(q['07. latest trading day'] + 'T17:30:00Z') });
    });
  },
  async fetchFx(ccys, ctx) {
    const out = {};
    for (const c of ccys) {
      const d = await json(await ctx.get(`https://www.alphavantage.co/query?function=CURRENCY_EXCHANGE_RATE&from_currency=EUR&to_currency=${c}&apikey=${ctx.key}`, { cors: this.cors }));
      const r = d['Realtime Currency Exchange Rate']?.['5. Exchange Rate'];
      if (r) out[c] = Number(r);
    }
    return out;
  },
};

const finnhub = {
  id: 'finnhub', name: 'Finnhub', kinds: ['stock'], needsKey: true, cors: 'yes',
  keyUrl: 'https://finnhub.io/register',
  notes: 'Chave grátis (60 pedidos/min). O plano grátis só cobre ações/ETFs dos EUA.',
  supports: (i) => isStock(i) && stockSymbol(i, 'finnhub') != null,
  async fetchQuotes(insts, ctx) {
    return eachLimited(insts, 3, async (inst) => {
      const d = await json(await ctx.get(`https://finnhub.io/api/v1/quote?symbol=${encodeURIComponent(stockSymbol(inst, 'finnhub'))}&token=${ctx.key}`, { cors: this.cors }));
      if (!d.c) throw new Error('sem dados');
      return quote(d.c, 'USD', { prev: d.pc, time: d.t ? d.t * 1000 : Date.now() });
    });
  },
};

const eodhd = {
  id: 'eodhd', name: 'EODHD', kinds: ['stock'], needsKey: true, cors: 'yes',
  keyUrl: 'https://eodhd.com/register',
  notes: 'Chave grátis com 20 pedidos/dia. Cobre Lisboa, Londres, Xetra, Amesterdão e EUA (atraso de 15–20 min).',
  supports: (i) => isStock(i) && stockSymbol(i, 'eodhd') != null,
  async fetchQuotes(insts, ctx) {
    // O endpoint real-time aceita vários símbolos num só pedido (s=...).
    const syms = insts.map((i) => stockSymbol(i, 'eodhd'));
    const [first, ...rest] = syms;
    const url = `https://eodhd.com/api/real-time/${encodeURIComponent(first)}?api_token=${ctx.key}&fmt=json` + (rest.length ? `&s=${encodeURIComponent(rest.join(','))}` : '');
    let d = await json(await ctx.get(url, { cors: this.cors }));
    if (!Array.isArray(d)) d = [d];
    const out = new Map();
    for (const row of d) {
      const idx = syms.indexOf(row.code);
      if (idx < 0 || !(row.close > 0)) continue;
      const inst = insts[idx];
      const M = MARKETS[marketOf(inst)];
      out.set(inst.symbol, quote(row.close, M.pence ? 'GBp' : M.ccy, { prev: row.previousClose, time: row.timestamp * 1000 }));
    }
    if (!out.size) throw new Error('sem dados');
    return out;
  },
};

const stooq = {
  id: 'stooq', name: 'Stooq', kinds: ['stock'], needsKey: true, cors: 'no',
  keyUrl: 'https://stooq.com/',
  notes: 'Cobre EUA, Londres, Xetra, Paris. Desde 2026 pede chave (apikey) e o browser bloqueia (CORS): precisa do proxy.',
  supports: (i) => isStock(i) && stockSymbol(i, 'stooq') != null,
  async fetchQuotes(insts, ctx) {
    return eachLimited(insts, 3, async (inst) => {
      const s = stockSymbol(inst, 'stooq');
      const res = await ctx.get(`https://stooq.com/q/l/?s=${encodeURIComponent(s)}&f=sd2t2ohlc&h&e=csv&apikey=${ctx.key}`, { cors: this.cors });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const txt = await res.text();
      const lines = txt.trim().split(/\r?\n/);
      if (lines.length < 2) throw new Error('resposta inesperada');
      const [, date, time, , , , close] = lines[1].split(',');
      if (!close || close === 'N/D') throw new Error('sem dados');
      const M = MARKETS[marketOf(inst)];
      return quote(close, M.pence ? 'GBp' : M.ccy, { time: Date.parse(`${date}T${time || '17:30:00'}Z`) || Date.now() });
    });
  },
};

// ---------------------------------------------------------------- Cripto

const coingecko = {
  id: 'coingecko', name: 'CoinGecko', kinds: ['crypto'], needsKey: false, cors: 'yes', optionalKey: true,
  keyUrl: 'https://www.coingecko.com/en/api',
  notes: 'Sem chave (opcional: chave "Demo" grátis para limites mais altos). Funciona direto no browser.',
  supports: (i) => isCrypto(i) && cryptoId(i, 'coingecko') != null,
  async fetchQuotes(insts, ctx) {
    const ids = insts.map((i) => cryptoId(i, 'coingecko'));
    const key = ctx.key ? `&x_cg_demo_api_key=${encodeURIComponent(ctx.key)}` : '';
    const d = await json(await ctx.get(`https://api.coingecko.com/api/v3/simple/price?ids=${ids.join(',')}&vs_currencies=eur&include_24hr_change=true&include_last_updated_at=true${key}`, { cors: this.cors }));
    const out = new Map();
    insts.forEach((inst, k) => {
      const r = d[ids[k]];
      if (!r?.eur) return;
      const prev = r.eur_24h_change != null ? r.eur / (1 + r.eur_24h_change / 100) : null;
      out.set(inst.symbol, quote(r.eur, 'EUR', { prev, time: r.last_updated_at ? r.last_updated_at * 1000 : Date.now() }));
    });
    if (!out.size) throw new Error('sem dados');
    return out;
  },
};

const kraken = {
  id: 'kraken', name: 'Kraken', kinds: ['crypto'], needsKey: false, cors: 'auto',
  notes: 'API pública, sem chave. Se o browser bloquear, usa o proxy.',
  supports: (i) => isCrypto(i),
  async fetchQuotes(insts, ctx) {
    return eachLimited(insts, 3, async (inst) => {
      const base = cryptoId(inst, 'kraken') || inst.symbol;
      const d = await json(await ctx.get(`https://api.kraken.com/0/public/Ticker?pair=${base}EUR`, { cors: this.cors }));
      if (d.error?.length) throw new Error(d.error[0]);
      const r = Object.values(d.result || {})[0];
      if (!r) throw new Error('sem dados');
      return quote(r.c[0], 'EUR', { prev: r.o });
    });
  },
};

const binance = {
  id: 'binance', name: 'Binance', kinds: ['crypto'], needsKey: false, cors: 'yes',
  notes: 'API pública, sem chave. Usa o par em EUR; se não existir, usa USDT (≈ USD).',
  supports: (i) => isCrypto(i),
  async fetchQuotes(insts, ctx) {
    return eachLimited(insts, 3, async (inst) => {
      const base = inst.overrides?.binance || inst.symbol;
      for (const [quoteCcy, ccy] of [['EUR', 'EUR'], ['USDT', 'USD']]) {
        const res = await ctx.get(`https://api.binance.com/api/v3/ticker/24hr?symbol=${base}${quoteCcy}`, { cors: this.cors });
        if (res.status === 400) continue; // par inexistente
        const d = await json(res);
        return quote(d.lastPrice, ccy, { prev: d.openPrice, time: d.closeTime });
      }
      throw new Error('par inexistente');
    });
  },
};

const coinbase = {
  id: 'coinbase', name: 'Coinbase', kinds: ['crypto', 'fx'], needsKey: false, cors: 'yes',
  notes: 'API pública, sem chave. Também dá câmbios de moedas.',
  supports: (i) => isCrypto(i),
  async fetchQuotes(insts, ctx) {
    return eachLimited(insts, 3, async (inst) => {
      const base = inst.overrides?.coinbase || inst.symbol;
      const d = await json(await ctx.get(`https://api.coinbase.com/v2/prices/${base}-EUR/spot`, { cors: this.cors }));
      return quote(d?.data?.amount, 'EUR');
    });
  },
  async fetchFx(ccys, ctx) {
    const d = await json(await ctx.get('https://api.coinbase.com/v2/exchange-rates?currency=EUR', { cors: this.cors }));
    const out = {};
    for (const c of ccys) if (d?.data?.rates?.[c]) out[c] = Number(d.data.rates[c]);
    return out;
  },
};

// ---------------------------------------------------------------- Câmbios

const frankfurter = {
  id: 'frankfurter', name: 'Frankfurter (BCE)', kinds: ['fx'], needsKey: false, cors: 'yes',
  notes: 'Taxas de referência do BCE (1× por dia útil). Também fornece o histórico usado para o custo em EUR.',
  async fetchFx(ccys, ctx) {
    let d;
    try {
      d = await json(await ctx.get(`https://api.frankfurter.dev/v1/latest?base=EUR&symbols=${ccys.join(',')}`, { cors: this.cors }));
    } catch {
      d = await json(await ctx.get(`https://api.frankfurter.app/latest?from=EUR&to=${ccys.join(',')}`, { cors: this.cors }));
    }
    return d.rates || {};
  },
  // Série histórica: { 'YYYY-MM-DD': { USD: x, GBP: y } }
  async history(ccys, from, ctx) {
    const qs = `${from}..?base=EUR&symbols=${ccys.join(',')}`;
    let d;
    try {
      d = await json(await ctx.get(`https://api.frankfurter.dev/v1/${qs}`, { cors: this.cors }));
    } catch {
      d = await json(await ctx.get(`https://api.frankfurter.app/${from}..?from=EUR&to=${ccys.join(',')}`, { cors: this.cors }));
    }
    return d.rates || {};
  },
};

const erapi = {
  id: 'erapi', name: 'ExchangeRate-API (open)', kinds: ['fx'], needsKey: false, cors: 'yes',
  notes: 'Sem chave, atualizado 1× por dia.',
  async fetchFx(ccys, ctx) {
    const d = await json(await ctx.get('https://open.er-api.com/v6/latest/EUR', { cors: this.cors }));
    if (d.result !== 'success') throw new Error('erro');
    const out = {};
    for (const c of ccys) if (d.rates?.[c]) out[c] = d.rates[c];
    return out;
  },
};

export const PROVIDERS = { yahoo, twelvedata, alphavantage, finnhub, eodhd, stooq, coingecko, kraken, binance, coinbase, frankfurter, erapi };

// Ordem por omissão (o utilizador pode reordenar nas definições).
export const DEFAULT_ORDER = {
  stock: ['yahoo', 'twelvedata', 'eodhd', 'finnhub', 'alphavantage', 'stooq'],
  crypto: ['coingecko', 'kraken', 'binance', 'coinbase', 'yahoo', 'twelvedata'],
  fx: ['frankfurter', 'erapi', 'coinbase', 'yahoo', 'twelvedata', 'alphavantage'],
};
