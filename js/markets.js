// Mercados suportados e conversão de símbolos para cada fonte de dados.
// O símbolo canónico da app segue o formato Yahoo/Delta: AAPL, BCP.LS, VOD.L, IWDA.AS, SXRV.DE.
// Para cripto o símbolo é só o ticker base: BTC, ETH, ADA...

export const MARKETS = {
  US: { name: 'EUA (NYSE/Nasdaq)', suffix: '', ccy: 'USD', stooq: '.us', av: '', td: null, eodhd: '.US', finnhub: true },
  LS: { name: 'Euronext Lisboa', suffix: '.LS', ccy: 'EUR', stooq: null, av: null, td: 'Euronext', eodhd: '.LS' },
  AS: { name: 'Euronext Amesterdão', suffix: '.AS', ccy: 'EUR', stooq: null, av: '.AMS', td: 'Euronext', eodhd: '.AS' },
  PA: { name: 'Euronext Paris', suffix: '.PA', ccy: 'EUR', stooq: '.fr', av: '.PAR', td: 'Euronext', eodhd: '.PA' },
  BR: { name: 'Euronext Bruxelas', suffix: '.BR', ccy: 'EUR', stooq: null, av: null, td: 'Euronext', eodhd: '.BR' },
  MI: { name: 'Borsa Italiana', suffix: '.MI', ccy: 'EUR', stooq: null, av: null, td: 'MTA', eodhd: '.MI' },
  MC: { name: 'Bolsa de Madrid', suffix: '.MC', ccy: 'EUR', stooq: null, av: null, td: 'BME', eodhd: '.MC' },
  DE: { name: 'Xetra', suffix: '.DE', ccy: 'EUR', stooq: '.de', av: '.DEX', td: 'XETR', eodhd: '.XETRA' },
  F: { name: 'Frankfurt', suffix: '.F', ccy: 'EUR', stooq: null, av: '.FRK', td: 'FSX', eodhd: '.F' },
  L: { name: 'Bolsa de Londres', suffix: '.L', ccy: 'GBP', stooq: '.uk', av: '.LON', td: 'LSE', eodhd: '.LSE', pence: true },
  SW: { name: 'SIX Suíça', suffix: '.SW', ccy: 'CHF', stooq: null, av: null, td: 'SIX', eodhd: '.SW' },
  CRYPTO: { name: 'Cripto', suffix: null, ccy: 'EUR' },
};

// Nomes de bolsas tal como aparecem na exportação do Delta (e variantes comuns).
const EXCHANGE_NAMES = [
  [/nasdaq|new york|nyse|amex|arca|bats|cboe|otc/i, 'US'],
  [/lisbo/i, 'LS'],
  [/amsterd/i, 'AS'],
  [/paris/i, 'PA'],
  [/brussel|bruxel/i, 'BR'],
  [/milan|italian/i, 'MI'],
  [/madrid/i, 'MC'],
  [/xetr|deutsche b|xet/i, 'DE'],
  [/frankfurt/i, 'F'],
  [/london|lse/i, 'L'],
  [/swiss|six/i, 'SW'],
  [/kraken|binance|coinbase|bitstamp|bitpanda|crypto|revolut/i, 'CRYPTO'],
];

export function marketFromExchangeName(name) {
  for (const [re, m] of EXCHANGE_NAMES) if (re.test(name || '')) return m;
  return null;
}

export function marketFromSymbol(symbol) {
  const m = /\.([A-Z]{1,2})$/.exec(symbol || '');
  if (!m) return 'US';
  const suf = '.' + m[1];
  for (const [k, v] of Object.entries(MARKETS)) if (v.suffix === suf) return k;
  return 'US';
}

export function baseTicker(symbol) {
  return (symbol || '').replace(/\.[A-Z]{1,2}$/, '');
}

export function marketOf(inst) {
  if (inst.type === 'CRYPTO') return 'CRYPTO';
  return inst.market || marketFromSymbol(inst.symbol);
}

// Identificadores de cripto nas várias fontes.
export const CRYPTO_IDS = {
  BTC: { coingecko: 'bitcoin', kraken: 'XBT' },
  ETH: { coingecko: 'ethereum' },
  ADA: { coingecko: 'cardano' },
  DOGE: { coingecko: 'dogecoin', kraken: 'XDG' },
  SOL: { coingecko: 'solana' },
  XRP: { coingecko: 'ripple' },
  DOT: { coingecko: 'polkadot' },
  LTC: { coingecko: 'litecoin' },
  LINK: { coingecko: 'chainlink' },
  MATIC: { coingecko: 'matic-network' },
  POL: { coingecko: 'polygon-ecosystem-token' },
  AVAX: { coingecko: 'avalanche-2' },
  ATOM: { coingecko: 'cosmos' },
  XLM: { coingecko: 'stellar' },
  BCH: { coingecko: 'bitcoin-cash' },
  USDT: { coingecko: 'tether' },
  USDC: { coingecko: 'usd-coin' },
  BNB: { coingecko: 'binancecoin' },
  TRX: { coingecko: 'tron' },
  SHIB: { coingecko: 'shiba-inu' },
};

export function cryptoId(inst, provider) {
  const o = inst.overrides?.[provider];
  if (o) return o;
  return CRYPTO_IDS[inst.symbol]?.[provider] ?? null;
}

// Símbolo para uma fonte de ações/ETFs. Devolve null se a fonte não cobre este mercado.
export function stockSymbol(inst, provider) {
  const o = inst.overrides?.[provider];
  if (o) return o;
  const mk = marketOf(inst);
  const M = MARKETS[mk];
  const base = baseTicker(inst.symbol);
  switch (provider) {
    case 'yahoo': return inst.symbol;
    case 'stooq': return M.stooq == null ? null : (base + M.stooq).toLowerCase();
    case 'alphavantage': return M.av == null ? null : base + M.av;
    case 'twelvedata': return { symbol: base, exchange: M.td };
    case 'finnhub': return M.finnhub ? base : null;
    case 'eodhd': return M.eodhd == null ? null : base + M.eodhd;
    default: return null;
  }
}

// Códigos de bolsa usados por corretoras e sites (Saxo "VWRP:xlon", Google "LON:VWRP", MIC, Bloomberg).
const EXCH_CODES = {
  L: ['LON', 'LSE', 'XLON', 'LN'], DE: ['ETR', 'XETR', 'XETRA', 'GY'], F: ['FRA', 'XFRA', 'GF'],
  AS: ['AMS', 'XAMS', 'EAM', 'NA'], PA: ['EPA', 'XPAR', 'PAR', 'FP'], LS: ['ELI', 'XLIS', 'LIS', 'PL'],
  BR: ['EBR', 'XBRU', 'BB'], MI: ['BIT', 'XMIL', 'MIL', 'IM'], MC: ['BME', 'XMAD', 'MCE', 'SM'],
  SW: ['SWX', 'XSWX', 'VTX', 'EBS', 'SIX', 'SW'],
  US: ['NASDAQ', 'NYSE', 'XNAS', 'XNYS', 'ARCA', 'ARCX', 'NYSEARCA', 'BATS', 'AMEX', 'NYSEAMERICAN', 'US'],
};
const CODE_TO_MARKET = Object.fromEntries(Object.entries(EXCH_CODES).flatMap(([m, cs]) => cs.map((c) => [c, m])));

// "VWRP:LON", "LON:VWRP", "VWRP:xlon" -> { symbol: 'VWRP.L', market: 'L' }. null se não for esse formato.
export function parseExchangeSymbol(input) {
  const m = /^\s*([A-Za-z0-9.\-]+)\s*:\s*([A-Za-z0-9.\-]+)\s*$/.exec(input || '');
  if (!m) return null;
  let [a, b] = [m[1].toUpperCase(), m[2].toUpperCase()];
  let market = CODE_TO_MARKET[b];
  let ticker = a;
  if (!market && CODE_TO_MARKET[a]) { market = CODE_TO_MARKET[a]; ticker = b; }
  if (!market) return null;
  ticker = ticker.replace(/\.[A-Z]{1,2}$/, '');
  return { symbol: ticker + (MARKETS[market].suffix || ''), market };
}
