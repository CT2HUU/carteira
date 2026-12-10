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

// ---------------------------------------------------------------- CryptoCompare

const cryptocompare = {
  id: 'cryptocompare', name: 'CryptoCompare', kinds: ['crypto'], needsKey: false, optionalKey: true, cors: 'yes',
  keyUrl: 'https://www.cryptocompare.com/cryptopian/api-keys',
  notes: 'Sem chave (opcional para limites mais altos). Cotações e histórico diário longo de cripto.',
  supports: (i) => isCrypto(i),
  keyParam: (ctx) => (ctx.key ? `&api_key=${encodeURIComponent(ctx.key)}` : ''),
  async fetchQuotes(insts, ctx) {
    const syms = insts.map((i) => i.overrides?.cryptocompare || i.symbol);
    const d = await json(await ctx.get(`https://min-api.cryptocompare.com/data/pricemultifull?fsyms=${syms.join(',')}&tsyms=EUR${this.keyParam(ctx)}`, { cors: this.cors }));
    if (d.Response === 'Error') throw new Error(d.Message || 'erro');
    const out = new Map();
    insts.forEach((inst, k) => {
      const r = d.RAW?.[syms[k]]?.EUR;
      if (r?.PRICE) out.set(inst.symbol, quote(r.PRICE, 'EUR', { prev: r.OPEN24HOUR, time: r.LASTUPDATE ? r.LASTUPDATE * 1000 : Date.now() }));
    });
    if (!out.size) throw new Error('sem dados');
    return out;
  },
};

// ---------------------------------------------------------------- Histórico diário
// fetchHistory(inst, fromDate 'YYYY-MM-DD', ctx) -> { dates: [...], closes: [...], ccy }

const toDay = (ms) => new Date(ms).toISOString().slice(0, 10);
const unix = (day) => Math.floor(Date.parse(day + 'T00:00:00Z') / 1000);

function series(rows, ccy) {
  // rows: [[day, close]] em qualquer ordem -> ordenado, sem duplicados, normalizado
  const m = new Map();
  for (const [d, c] of rows) if (c != null && isFinite(c) && c > 0) m.set(d, Number(c));
  const dates = [...m.keys()].sort();
  const factor = normalizeCurrency(1, ccy || 'EUR');
  if (!dates.length) throw new Error('sem histórico');
  return { dates, closes: dates.map((d) => m.get(d) * factor.price), ccy: factor.ccy };
}

yahoo.fetchHistory = async function (inst, from, ctx) {
  const sym = isCrypto(inst) ? (inst.overrides?.yahoo || inst.symbol + '-EUR') : stockSymbol(inst, 'yahoo');
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?period1=${unix(from)}&period2=${Math.floor(Date.now() / 1000)}&interval=1d&events=div,split`;
  const d = await json(await ctx.get(url, { cors: this.cors }));
  const r = d?.chart?.result?.[0];
  if (!r?.timestamp) throw new Error(d?.chart?.error?.description || 'sem histórico');
  const off = r.meta.gmtoffset || 0;
  const closes = r.indicators.quote[0].close;
  return series(r.timestamp.map((t, k) => [toDay((t + off) * 1000), closes[k]]), r.meta.currency);
};

twelvedata.fetchHistory = async function (inst, from, ctx) {
  let params;
  if (isCrypto(inst)) params = `symbol=${encodeURIComponent(inst.symbol + '/EUR')}`;
  else {
    const s = stockSymbol(inst, 'twelvedata');
    params = `symbol=${encodeURIComponent(s.symbol)}` + (s.exchange ? `&exchange=${encodeURIComponent(s.exchange)}` : '');
  }
  const d = await json(await ctx.get(`https://api.twelvedata.com/time_series?${params}&interval=1day&start_date=${from}&outputsize=5000&apikey=${ctx.key}`, { cors: this.cors }));
  if (d.status === 'error') throw new Error(d.message || 'erro');
  const ccy = d.meta?.currency || (isCrypto(inst) ? 'EUR' : MARKETS[marketOf(inst)].ccy);
  return series((d.values || []).map((v) => [v.datetime.slice(0, 10), Number(v.close)]), ccy);
};

eodhd.fetchHistory = async function (inst, from, ctx) {
  const d = await json(await ctx.get(`https://eodhd.com/api/eod/${encodeURIComponent(stockSymbol(inst, 'eodhd'))}?from=${from}&api_token=${ctx.key}&fmt=json`, { cors: this.cors }));
  if (!Array.isArray(d)) throw new Error('sem histórico');
  const M = MARKETS[marketOf(inst)];
  return series(d.map((r) => [r.date, r.close]), M.pence ? 'GBp' : M.ccy);
};

alphavantage.fetchHistory = async function (inst, from, ctx) {
  const d = await json(await ctx.get(`https://www.alphavantage.co/query?function=TIME_SERIES_DAILY&outputsize=compact&symbol=${encodeURIComponent(stockSymbol(inst, 'alphavantage'))}&apikey=${ctx.key}`, { cors: this.cors }));
  const ts = d['Time Series (Daily)'];
  if (!ts) throw new Error(d.Note || d.Information || 'sem histórico');
  const M = MARKETS[marketOf(inst)];
  return series(Object.entries(ts).map(([day, v]) => [day, Number(v['4. close'])]), M.pence ? 'GBp' : M.ccy);
};

stooq.fetchHistory = async function (inst, from, ctx) {
  const res = await ctx.get(`https://stooq.com/q/d/l/?s=${encodeURIComponent(stockSymbol(inst, 'stooq'))}&i=d&d1=${from.replace(/-/g, '')}&apikey=${ctx.key}`, { cors: this.cors });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const lines = (await res.text()).trim().split(/\r?\n/).slice(1);
  const M = MARKETS[marketOf(inst)];
  return series(lines.map((l) => { const c = l.split(','); return [c[0], Number(c[4])]; }), M.pence ? 'GBp' : M.ccy);
};

coingecko.fetchHistory = async function (inst, from, ctx) {
  const id = cryptoId(inst, 'coingecko');
  if (!id) throw new Error('id desconhecido');
  const key = ctx.key ? `&x_cg_demo_api_key=${encodeURIComponent(ctx.key)}` : '';
  // A API pública só dá 365 dias.
  const d = await json(await ctx.get(`https://api.coingecko.com/api/v3/coins/${id}/market_chart?vs_currency=eur&days=365&interval=daily${key}`, { cors: this.cors }));
  return series((d.prices || []).map(([t, p]) => [toDay(t), p]), 'EUR');
};

kraken.fetchHistory = async function (inst, from, ctx) {
  const base = cryptoId(inst, 'kraken') || inst.symbol;
  const d = await json(await ctx.get(`https://api.kraken.com/0/public/OHLC?pair=${base}EUR&interval=1440&since=${unix(from)}`, { cors: this.cors }));
  if (d.error?.length) throw new Error(d.error[0]);
  const rows = Object.entries(d.result || {}).find(([k]) => k !== 'last')?.[1] || [];
  return series(rows.map((r) => [toDay(r[0] * 1000), Number(r[4])]), 'EUR');
};

binance.fetchHistory = async function (inst, from, ctx) {
  const base = inst.overrides?.binance || inst.symbol;
  for (const [q, ccy] of [['EUR', 'EUR'], ['USDT', 'USD']]) {
    const rows = [];
    let start = unix(from) * 1000;
    for (let page = 0; page < 6; page++) {
      const res = await ctx.get(`https://api.binance.com/api/v3/klines?symbol=${base}${q}&interval=1d&startTime=${start}&limit=1000`, { cors: this.cors });
      if (res.status === 400) break;
      const d = await json(res);
      rows.push(...d.map((k) => [toDay(k[0]), Number(k[4])]));
      if (d.length < 1000) break;
      start = d[d.length - 1][0] + 86400000;
    }
    if (rows.length) return series(rows, ccy);
  }
  throw new Error('par inexistente');
};

cryptocompare.fetchHistory = async function (inst, from, ctx) {
  const sym = inst.overrides?.cryptocompare || inst.symbol;
  const rows = [];
  let toTs = Math.floor(Date.now() / 1000);
  const fromTs = unix(from);
  for (let page = 0; page < 4 && toTs > fromTs; page++) {
    const d = await json(await ctx.get(`https://min-api.cryptocompare.com/data/v2/histoday?fsym=${sym}&tsym=EUR&limit=2000&toTs=${toTs}${this.keyParam(ctx)}`, { cors: this.cors }));
    if (d.Response === 'Error') throw new Error(d.Message || 'erro');
    const arr = d.Data?.Data || [];
    if (!arr.length) break;
    rows.push(...arr.filter((r) => r.close > 0).map((r) => [toDay(r.time * 1000), r.close]));
    toTs = arr[0].time - 86400;
  }
  return series(rows, 'EUR');
};

// ---------------------------------------------------------------- Intradiário (último mês)
// fetchIntraday(inst, ctx) -> { times: [ms...], closes: [...], ccy }
// Barras de 15 min pelo menos nos últimos 7 dias e de 15 min ou 1 h no resto do mês.

function intra(rows, ccy) {
  const f = normalizeCurrency(1, ccy || 'EUR');
  const m = new Map();
  for (const [t, c] of rows) if (t && c != null && isFinite(c) && c > 0) m.set(t, Number(c));
  const times = [...m.keys()].sort((a, b) => a - b);
  if (!times.length) throw new Error('sem dados intradiários');
  return { times, closes: times.map((t) => m.get(t) * f.price), ccy: f.ccy };
}
// Junta barras finas (recentes) com barras grossas (mais antigas).
const mergeRows = (fine, coarse) => {
  const first = fine.length ? Math.min(...fine.map((r) => r[0])) : Infinity;
  return [...coarse.filter((r) => r[0] < first), ...fine];
};

yahoo.fetchIntraday = async function (inst, ctx) {
  const sym = isCrypto(inst) ? (inst.overrides?.yahoo || inst.symbol + '-EUR') : stockSymbol(inst, 'yahoo');
  const d = await json(await ctx.get(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?range=1mo&interval=15m`, { cors: this.cors }));
  const r = d?.chart?.result?.[0];
  if (!r?.timestamp) throw new Error('sem dados intradiários');
  const c = r.indicators.quote[0].close;
  return intra(r.timestamp.map((t, k) => [t * 1000, c[k]]), r.meta.currency);
};

twelvedata.fetchIntraday = async function (inst, ctx) {
  let params;
  if (isCrypto(inst)) params = `symbol=${encodeURIComponent(inst.symbol + '/EUR')}`;
  else {
    const s = stockSymbol(inst, 'twelvedata');
    params = `symbol=${encodeURIComponent(s.symbol)}` + (s.exchange ? `&exchange=${encodeURIComponent(s.exchange)}` : '');
  }
  const d = await json(await ctx.get(`https://api.twelvedata.com/time_series?${params}&interval=15min&outputsize=5000&timezone=UTC&apikey=${ctx.key}`, { cors: this.cors }));
  if (d.status === 'error') throw new Error(d.message || 'erro');
  const ccy = d.meta?.currency || (isCrypto(inst) ? 'EUR' : MARKETS[marketOf(inst)].ccy);
  return intra((d.values || []).map((v) => [Date.parse(v.datetime.replace(' ', 'T') + 'Z'), Number(v.close)]), ccy);
};

coingecko.fetchIntraday = async function (inst, ctx) {
  const id = cryptoId(inst, 'coingecko');
  if (!id) throw new Error('id desconhecido');
  const key = ctx.key ? `&x_cg_demo_api_key=${encodeURIComponent(ctx.key)}` : '';
  const get = async (days) => (await json(await ctx.get(`https://api.coingecko.com/api/v3/coins/${id}/market_chart?vs_currency=eur&days=${days}${key}`, { cors: this.cors }))).prices || [];
  // 1 dia: barras de 5 min; 30 dias: barras de 1 h
  const [fine, coarse] = await Promise.all([get(1), get(30).catch(() => [])]);
  return intra(mergeRows(fine, coarse), 'EUR');
};

cryptocompare.fetchIntraday = async function (inst, ctx) {
  const sym = inst.overrides?.cryptocompare || inst.symbol;
  const get = async (path) => {
    const d = await json(await ctx.get(`https://min-api.cryptocompare.com/data/v2/${path}&fsym=${sym}&tsym=EUR${this.keyParam(ctx)}`, { cors: this.cors }));
    if (d.Response === 'Error') throw new Error(d.Message || 'erro');
    return (d.Data?.Data || []).filter((r) => r.close > 0).map((r) => [r.time * 1000, r.close]);
  };
  const [fine, coarse] = await Promise.all([get('histominute?aggregate=15&limit=2000'), get('histohour?limit=800').catch(() => [])]);
  return intra(mergeRows(fine, coarse), 'EUR');
};

kraken.fetchIntraday = async function (inst, ctx) {
  const base = cryptoId(inst, 'kraken') || inst.symbol;
  const get = async (interval) => {
    const d = await json(await ctx.get(`https://api.kraken.com/0/public/OHLC?pair=${base}EUR&interval=${interval}`, { cors: this.cors }));
    if (d.error?.length) throw new Error(d.error[0]);
    const rows = Object.entries(d.result || {}).find(([k]) => k !== 'last')?.[1] || [];
    return rows.map((r) => [(r[0] + interval * 60) * 1000, Number(r[4])]);
  };
  // 720 barras: 15 min = 7,5 dias; 1 h = 30 dias
  const [fine, coarse] = await Promise.all([get(15), get(60).catch(() => [])]);
  return intra(mergeRows(fine, coarse), 'EUR');
};

binance.fetchIntraday = async function (inst, ctx) {
  const base = inst.overrides?.binance || inst.symbol;
  for (const [q, ccy] of [['EUR', 'EUR'], ['USDT', 'USD']]) {
    const res = await ctx.get(`https://api.binance.com/api/v3/klines?symbol=${base}${q}&interval=15m&limit=1000`, { cors: this.cors });
    if (res.status === 400) continue;
    const fine = (await json(res)).map((k) => [k[6] + 1, Number(k[4])]);
    let coarse = [];
    try {
      coarse = (await json(await ctx.get(`https://api.binance.com/api/v3/klines?symbol=${base}${q}&interval=1h&limit=800`, { cors: this.cors }))).map((k) => [k[6] + 1, Number(k[4])]);
    } catch { /* só barras finas */ }
    return intra(mergeRows(fine, coarse), ccy);
  }
  throw new Error('par inexistente');
};

export const PROVIDERS = { yahoo, twelvedata, alphavantage, finnhub, eodhd, stooq, coingecko, cryptocompare, kraken, binance, coinbase, frankfurter, erapi };

// Ordem por omissão (o utilizador pode reordenar nas definições).
export const DEFAULT_ORDER = {
  stock: ['yahoo', 'twelvedata', 'eodhd', 'finnhub', 'alphavantage', 'stooq'],
  crypto: ['coingecko', 'cryptocompare', 'kraken', 'binance', 'coinbase', 'yahoo', 'twelvedata'],
  fx: ['frankfurter', 'erapi', 'coinbase', 'yahoo', 'twelvedata', 'alphavantage'],
};
