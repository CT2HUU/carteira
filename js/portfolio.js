// Cálculo de posições (método do custo médio) e valorização em EUR.

const EPS = 1e-9;

// rate(ccy, date?) -> unidades de ccy por 1 EUR (ver quotes.js)
export function computePortfolio(data, { quotes = {}, rate, costFx = 'historical' }) {
  const txs = [...data.transactions].sort((a, b) => a.date.localeCompare(b.date));
  const pos = new Map();

  for (const tx of txs) {
    const inst = data.instruments[tx.symbol] || { symbol: tx.symbol, name: tx.symbol, type: 'STOCK', currency: tx.ccy };
    let p = pos.get(tx.symbol);
    if (!p) {
      p = { inst, qty: 0, costLocal: 0, costEUR: 0, realizedEUR: 0, feesEUR: 0, txCount: 0, firstDate: tx.date, missingFx: false };
      pos.set(tx.symbol, p);
    }
    p.txCount++;
    const day = tx.date.slice(0, 10);
    const rTx = costFx === 'historical' ? rate(tx.ccy, day) : rate(tx.ccy);
    const rFee = tx.fee ? (costFx === 'historical' ? rate(tx.feeCcy || tx.ccy, day) : rate(tx.feeCcy || tx.ccy)) : 1;
    if (!rTx || !rFee) p.missingFx = true;
    const totalEUR = rTx ? tx.total / rTx : NaN;
    const feeEUR = tx.fee ? (rFee ? tx.fee / rFee : NaN) : 0;
    // comissão expressa na moeda do instrumento
    const feeLocal = !tx.fee ? 0 : (tx.feeCcy || tx.ccy) === tx.ccy ? tx.fee : feeEUR * (rTx || NaN);
    p.feesEUR += feeEUR;

    if (tx.type === 'BUY') {
      p.qty += tx.qty;
      p.costLocal += tx.total + feeLocal;
      p.costEUR += totalEUR + feeEUR;
    } else if (tx.type === 'SELL') {
      const frac = p.qty > EPS ? Math.min(1, tx.qty / p.qty) : 0;
      const removedEUR = p.costEUR * frac;
      p.costLocal -= p.costLocal * frac;
      p.costEUR -= removedEUR;
      p.realizedEUR += totalEUR - feeEUR - removedEUR;
      p.qty -= tx.qty;
      if (Math.abs(p.qty) < EPS) { p.qty = 0; p.costLocal = 0; p.costEUR = 0; }
    }
  }

  const holdings = [];
  const totals = { valueEUR: 0, costEUR: 0, plEUR: 0, dayEUR: 0, prevValueEUR: 0, realizedEUR: 0, feesEUR: 0, missingQuotes: 0 };

  for (const p of pos.values()) {
    totals.realizedEUR += p.realizedEUR;
    totals.feesEUR += p.feesEUR || 0;
    const ccy = p.inst.currency;
    const h = {
      ...p,
      symbol: p.inst.symbol,
      closed: p.qty <= EPS,
      avgLocal: p.qty > EPS ? p.costLocal / p.qty : null,
      quote: quotes[p.inst.symbol] || null,
      valueEUR: null, valueLocal: null, plEUR: null, plPct: null, plLocal: null, dayEUR: null, dayPct: null, priceLocal: null,
    };
    if (!h.closed) {
      const q = h.quote;
      const rq = q ? rate(q.ccy) : null;
      if (q && rq) {
        h.valueEUR = (p.qty * q.price) / rq;
        const rl = rate(ccy);
        h.priceLocal = q.ccy === ccy ? q.price : rl ? (q.price / rq) * rl : null;
        h.valueLocal = h.priceLocal != null ? p.qty * h.priceLocal : null;
        h.plEUR = h.valueEUR - p.costEUR;
        h.plPct = p.costEUR > 0 ? h.plEUR / p.costEUR : null;
        h.plLocal = h.valueLocal != null ? h.valueLocal - p.costLocal : null;
        if (q.prev) {
          h.dayEUR = (p.qty * (q.price - q.prev)) / rq;
          h.dayPct = q.price / q.prev - 1;
          totals.dayEUR += h.dayEUR;
          totals.prevValueEUR += (p.qty * q.prev) / rq;
        }
        totals.valueEUR += h.valueEUR;
        totals.costEUR += p.costEUR;
      } else {
        totals.missingQuotes++;
      }
    }
    holdings.push(h);
  }
  totals.plEUR = totals.valueEUR - totals.costEUR;
  totals.plPct = totals.costEUR > 0 ? totals.plEUR / totals.costEUR : null;
  totals.dayPct = totals.prevValueEUR > 0 ? totals.dayEUR / totals.prevValueEUR : null;
  for (const h of holdings) h.weight = h.valueEUR != null && totals.valueEUR > 0 ? h.valueEUR / totals.valueEUR : null;
  holdings.sort((a, b) => (b.valueEUR ?? -1) - (a.valueEUR ?? -1));
  return { holdings, totals };
}

// Moedas necessárias para valorizar a carteira.
export function neededCurrencies(data, quotes = {}) {
  const s = new Set();
  for (const tx of data.transactions) { s.add(tx.ccy); if (tx.feeCcy) s.add(tx.feeCcy); }
  for (const i of Object.values(data.instruments)) s.add(i.currency);
  for (const q of Object.values(quotes)) s.add(q.ccy);
  s.delete('EUR'); s.delete(undefined); s.delete(null); s.delete('');
  return [...s];
}

export function openInstruments(data) {
  const qty = new Map();
  for (const tx of data.transactions) qty.set(tx.symbol, (qty.get(tx.symbol) || 0) + (tx.type === 'SELL' ? -tx.qty : tx.qty));
  return [...qty].filter(([, q]) => q > EPS).map(([s]) => data.instruments[s]).filter(Boolean);
}
