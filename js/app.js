import { store } from './store.js';
import { PROVIDERS } from './providers.js';
import { refreshQuotes, refreshFx, ensureFxHistory, rate, trail, unavailableReason, makeGet, proxiedUrl, preferredSource } from './quotes.js';
import { computePortfolio, neededCurrencies, openInstruments } from './portfolio.js';
import { parseFile, mergeImport, txKey } from './importers.js';
import { MARKETS, marketFromSymbol, marketOf, baseTicker, parseExchangeSymbol } from './markets.js';
import { fmtMoney, fmtNum, fmtPrice, fmtPct, fmtDate, fmtAge, esc, uid, normalizeProxy, setBaseCcy, baseCcy, ccySymbol } from './util.js';
import { refreshHistory, getHistory, clearHistory, seedHistory } from './history.js';
import { PERIODS, buildSeries, periodReturn, periodSlice, assetPeriodChange, assetSlice } from './series.js';
import { chartHtml, mountCharts } from './chart.js';
import { gaugeHtml, mountGauges } from './gauge.js';
import { refreshDividends, dividendProfile, portfolioDividends, qtyAt, SOURCE_NAME } from './dividends.js';
import { ocrImage, parseReceipt } from './receipt.js';
import { refreshIntraday, intradayPortfolio, assetIntraday, toGainPct, INTRA } from './intraday.js';

export const APP_VERSION = '2026-12-23 (25)';
const $app = document.getElementById('app');
const ui = {
  busy: false, lastRefresh: 0, showClosed: false, sort: 'value', pendingImport: null, filter: '',
  chartPeriod: '1y', assetPeriod: '1y', col: 'total', broker: '', histBusy: false,
};

const BASE_CCYS = [['EUR', 'Euro'], ['GBP', 'Libra esterlina'], ['USD', 'Dólar americano'], ['CHF', 'Franco suíço'], ['BRL', 'Real brasileiro'], ['CAD', 'Dólar canadiano'], ['AUD', 'Dólar australiano'], ['JPY', 'Iene'], ['SEK', 'Coroa sueca'], ['NOK', 'Coroa norueguesa'], ['DKK', 'Coroa dinamarquesa'], ['PLN', 'Zlóti']];
const KIND_LABEL = { stock: 'Ações e ETFs', crypto: 'Cripto', fx: 'Câmbios (base EUR)' };
const TYPE_LABEL = { STOCK: 'Ação', FUND: 'ETF/Fundo', CRYPTO: 'Cripto' };
const pnlClass = (v) => (v > 0 ? 'up' : v < 0 ? 'down' : '');
const HIDDEN = '•••••';

// Valores monetários da carteira (escondidos no modo privado). Preços de mercado continuam visíveis.
const hidden = () => !!store.settings.hideValues;
const money = (v, ccy = baseCcy()) => (hidden() ? HIDDEN : fmtMoney(v, ccy));
const qtyFmt = (v) => (hidden() ? HIDDEN : fmtNum(v, 8));

function toast(msg, ms = 3000) {
  const t = document.getElementById('toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toast.t);
  toast.t = setTimeout(() => t.classList.remove('show'), ms);
}

// Transações filtradas pela corretora escolhida (as "carteiras" do Delta).
const brokerOf = (t) => t.broker || 'Sem corretora';
// Filtro por classe de ativo: vazio = tudo; senão só as classes escolhidas (cumulativas).
const TYPE_FILTERS = [['FUND', 'ETFs'], ['STOCK', 'Ações'], ['CRYPTO', 'Cripto']];
const typeOf = (t) => store.data.instruments[t.symbol]?.type || 'STOCK';
function viewData() {
  const types = ui.types || [];
  if (!ui.broker && !types.length) return store.data;
  return { ...store.data, transactions: store.data.transactions.filter((t) => (!ui.broker || brokerOf(t) === ui.broker) && (!types.length || types.includes(typeOf(t)))) };
}
function filterBar(brokers) {
  const types = ui.types || [];
  return `<div class="bar">
    ${brokers.length > 1 ? `<select data-act="broker" style="width:auto"><option value="">Todas as corretoras</option>${brokers.map((b) => `<option ${ui.broker === b ? 'selected' : ''}>${esc(b)}</option>`).join('')}</select>` : ''}
    <div class="seg" role="group" aria-label="Classes de ativos">${TYPE_FILTERS.map(([k, l]) => {
      const on = types.includes(k);
      return `<button type="button" data-act="type-filter" data-t="${k}" aria-pressed="${on}" class="${on ? 'on' : ''}">${l}</button>`;
    }).join('')}</div>
    ${types.length ? '<button type="button" class="icon" data-act="type-clear" title="Mostrar tudo">✕ tudo</button>' : ''}
  </div>`;
}
function firstDates(data) {
  const f = {};
  for (const t of data.transactions) { const d = t.date.slice(0, 10); if (!f[t.symbol] || d < f[t.symbol]) f[t.symbol] = d; }
  return f;
}
const watchInstruments = () => (store.data.watchlist || []).map((s) => store.data.instruments[s]).filter(Boolean);

// ---------------------------------------------------------------- atualização de cotações

async function refreshAll(force = false) {
  if (ui.busy) return;
  ui.busy = true; render();
  try {
    const insts = [...openInstruments(store.data), ...watchInstruments()];
    await refreshQuotes(insts, { force });
    const ccys = [...new Set([...neededCurrencies(store.data, store.cache.quotes), store.settings.baseCcy].filter((c) => c && c !== 'EUR'))];
    await refreshFx(ccys, { force });
    const fd = firstDates(store.data);
    if (store.data.transactions.length) {
      const first = Object.values(fd).sort()[0];
      await ensureFxHistory(ccys, first < '2000' ? '2000-01-01' : addDaysIso(first, -10));
    }
    ui.lastRefresh = Date.now();
    ui.busy = false; render();
    // intradiário do último mês: posições abertas e ativos com movimentos no mês
    const monthAgo = new Date(Date.now() - 35 * 86400000).toISOString();
    const recent = store.data.transactions.filter((t) => t.date >= monthAgo).map((t) => store.data.instruments[t.symbol]);
    await refreshIntraday([...new Set([...openInstruments(store.data), ...recent, ...watchInstruments()])].filter(Boolean), { force });
    render();
    // histórico (mais lento): todos os ativos com transações + lista de observação
    ui.histBusy = true; render();
    const histInsts = [...new Set([...store.data.transactions.map((t) => t.symbol), ...(store.data.watchlist || [])])]
      .map((s) => store.data.instruments[s]).filter(Boolean);
    await refreshHistory(histInsts, fd);
    render();
    // dividendos (1× por dia): ações e ETFs com transações + lista de observação
    await refreshDividends(histInsts.filter((i) => i.type !== 'CRYPTO'), { force });
  } catch (e) {
    toast('Erro ao atualizar: ' + e.message);
  } finally {
    ui.busy = false; ui.histBusy = false; render();
  }
}
const addDaysIso = (d, n) => new Date(Date.parse(d + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10);

setInterval(() => {
  if (document.visibilityState !== 'visible') return;
  if (Date.now() - ui.lastRefresh > store.settings.refreshMin * 60000) refreshAll();
}, 30000);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && Date.now() - ui.lastRefresh > store.settings.refreshMin * 60000) refreshAll();
});

// ---------------------------------------------------------------- componentes

function periodChips(act, current, keys = PERIODS.filter((p) => p.key !== '1d').map((p) => p.key)) {
  return `<div class="chips">${keys.map((k) => {
    const p = PERIODS.find((x) => x.key === k);
    return `<button data-act="${act}" data-p="${k}" class="${current === k ? 'on' : ''}">${p.short}</button>`;
  }).join('')}</div>`;
}

const fmtTime = (t) => new Date(t).toLocaleTimeString('pt-PT', { hour: '2-digit', minute: '2-digit' });
const fmtDateTime = (t) => new Date(t).toLocaleString('pt-PT', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });

const fmtWeekday = (t) => new Date(t).toLocaleDateString('pt-PT', { weekday: 'short', day: '2-digit' });
const fmtDayMonth = (t) => new Date(t).toLocaleDateString('pt-PT', { day: '2-digit', month: '2-digit' });
const intraAxis = (key) => ({ fmtX: key === '24h' ? fmtTime : key === 'wtd' ? fmtWeekday : fmtDayMonth, fmtTip: fmtDateTime });

// Transações dentro do período do gráfico -> marcadores (um por ponto do eixo X).
// days: datas 'YYYY-MM-DD' (diário) ou instantes em ms (intradiário).
function txEvents(days, txs, { showSym = false } = {}) {
  if (!days?.length || !txs.length) return [];
  const intra = typeof days[0] === 'number';
  const key = (t) => (intra ? Date.parse(t.date) : t.date.slice(0, 10));
  const first = days[0], last = days[days.length - 1];
  const byI = new Map();
  for (const t of txs) {
    const k = key(t);
    // a transação tem de estar dentro do período visível
    if (k < first || (intra ? k > Date.now() : k > last)) continue;
    let i = days.findIndex((d) => d >= k);
    if (i < 0) i = days.length - 1;
    if (!byI.has(i)) byI.set(i, []);
    byI.get(i).push(t);
  }
  return [...byI].map(([i, list]) => {
    const kinds = new Set(list.map((t) => (t.type === 'SELL' ? 'sell' : 'buy')));
    return {
      i, kind: kinds.size > 1 ? 'mixed' : [...kinds][0],
      lines: list.sort((a, b) => a.date.localeCompare(b.date)).map((t) => ({
        kind: t.type === 'SELL' ? 'sell' : 'buy',
        text: `${t.type === 'SELL' ? 'Venda' : 'Compra'} ${fmtDate(t.date)}` + (hidden()
          ? (showSym ? `: ${t.symbol}` : '')
          : `: ${fmtNum(t.qty, 8)}${showSym ? ' ' + t.symbol : ''} @ ${fmtPrice(t.total / t.qty, t.ccy)}`),
      })),
    };
  });
}

// Série do gráfico da carteira: intradiária (24h, semana, mês) quando há dados, senão diária.
function portfolioSeries(S, data, totals, key) {
  if (INTRA[key]) {
    const I = intradayPortfolio(data, key, { quotes: store.cache.quotes, liveValueEUR: totals.missingQuotes ? null : totals.valueEUR, costFx: store.settings.costFx });
    if (I.loaded) return { ...I, intra: true };
    if (key === '24h') return null;
  }
  return S ? { ...S, intra: false } : null;
}

function portfolioChart(S, data, totals) {
  const pct = hidden();
  const key = ui.chartPeriod;
  const P = portfolioSeries(S, data, totals, key);
  if (!P) return `<p class="small muted">${ui.busy || ui.histBusy ? 'A carregar cotações intradiárias…' : 'Sem cotações intradiárias (as ações precisam do proxy ou da chave Twelve Data).'}</p>`;
  let sl, x = {};
  if (P.intra) {
    sl = { days: P.days, invested: P.invested, value: pct ? toGainPct(P) : P.value };
    x = intraAxis(key);
  } else {
    sl = periodSlice(P, key, pct);
  }
  const fmtGain = (g) => fmtPct(g);
  const spec = pct
    ? { series: [{ name: 'Ganho do período', values: sl.value, role: 'main' }], fmt: (v) => fmtPct(v), fmtAxis: (v) => fmtPct(v), baseline: 0 }
    : {
      series: [{ name: 'Valor', values: sl.value, role: 'main' }, { name: 'Investido', values: sl.invested, role: 'ref' }],
      fmt: (v) => fmtMoney(v, baseCcy(), 0), fmtAxis: (v) => compactEur(v),
      gainPct: (i) => (sl.invested[i] > 0 ? sl.value[i] / sl.invested[i] - 1 : null), fmtGain, gainLabel: 'valorização',
    };
  return chartHtml({ days: sl.days, signed: true, title: 'Valor da carteira', events: txEvents(sl.days, data.transactions, { showSym: true }), ...x, ...spec });
}

function compactEur(v) {
  return new Intl.NumberFormat('pt-PT', { notation: 'compact', maximumFractionDigits: 1 }).format(v) + ' ' + ccySymbol();
}

function perfGrid(S, totals, I24) {
  return `<div class="perf">${PERIODS.map((p) => {
    let gain, pct, note = '';
    if (p.key === '1d') { gain = totals.dayEUR; pct = totals.dayPct; }
    else if (p.key === '24h') {
      if (!I24) return '';
      const g = toGainPct(I24); let fl = 0; for (let k = 1; k < I24.flow.length; k++) fl += I24.flow[k];
      gain = I24.value[I24.value.length - 1] - I24.value[0] - fl; pct = g[g.length - 1];
    }
    else if (S) { const r = periodReturn(S, p.key); gain = r.gain; pct = r.pct; if (r.partial) note = ' title="A carteira é mais recente do que este período: conta desde o início."'; }
    return `<div${note}><div class="label">${p.label}${note ? ' *' : ''}</div>
      <div class="v ${pnlClass(pct)}">${pct != null && isFinite(pct) ? fmtPct(pct) : '—'}</div>
      <div class="g ${pnlClass(gain)}">${gain != null && isFinite(gain) ? (hidden() ? '' : (gain > 0 ? '+' : '') + fmtMoney(gain)) : ''}</div></div>`;
  }).join('')}</div>`;
}

// Ganho da carteira num período (mesma conta da grelha de desempenho).
function portfolioGain(S, data, totals, key) {
  if (key === '1d') return { gain: totals.dayEUR, pct: totals.dayPct };
  if (key === '24h') {
    const I = portfolioSeries(null, data, totals, '24h');
    if (!I) return { gain: null, pct: null };
    const g = toGainPct(I); let fl = 0; for (let k = 1; k < I.flow.length; k++) fl += I.flow[k];
    return { gain: I.value[I.value.length - 1] - I.value[0] - fl, pct: g[g.length - 1] };
  }
  return S ? periodReturn(S, key) : { gain: null, pct: null };
}

const arrow = (v) => (v > 0 ? '↑ ' : v < 0 ? '↓ ' : '');
const okNum = (v) => v != null && isFinite(v);

// Meia-lua com a composição da carteira (como no Parqet).
function compositionGauge(S, data, holdings, totals) {
  const key = ui.chartPeriod;
  const per = PERIODS.find((p) => p.key === key);
  const open = holdings.filter((h) => !h.closed && h.valueEUR > 0).sort((a, b) => b.valueEUR - a.valueEUR);
  if (!open.length) return '';
  const g = portfolioGain(S, data, totals, key);
  const pctTxt = okNum(g.pct) ? arrow(g.pct) + fmtPct(g.pct) : '—';
  const total = hidden()
    ? { value: okNum(g.pct) ? fmtPct(g.pct) : '—', sub: '', label: `Ganho · ${per.label}` }
    : { value: fmtMoney(totals.valueEUR), sub: okNum(g.gain) ? `${g.gain > 0 ? '+' : ''}${fmtMoney(g.gain)}  ${pctTxt}` : pctTxt, subCls: pnlClass(g.pct), label: per.label };
  const items = open.map((h) => {
    const c = assetPeriodChange(h.symbol, key, h.quote);
    const w = h.valueEUR / totals.valueEUR;
    return {
      weight: w, label: h.inst.name || h.symbol, href: `#/ativo/${encodeURIComponent(h.symbol)}`,
      value: hidden() ? fmtPct(w).replace('+', '') : fmtMoney(h.valueEUR),
      w: hidden() ? 'da carteira' : fmtPct(w).replace('+', ''),
      sub: okNum(c) ? `${arrow(c)}${fmtPct(c)} ${per.short}` : '', subCls: pnlClass(c),
    };
  });
  const classes = new Set(open.map((h) => h.inst.type)).size;
  return gaugeHtml({
    total, items,
    foot: `${classes} ${classes === 1 ? 'classe de ativos' : 'classes de ativos'} • ${open.length} ${open.length === 1 ? 'posição' : 'posições'} • ${baseCcy()}`,
  });
}

// ---------------------------------------------------------------- dividendos

const MESES = ['jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez'];
const fmtShort = (d) => `${+d.slice(8, 10)} ${MESES[+d.slice(5, 7) - 1]}`;
const FREQ = { 12: 'Mensal', 4: 'Trimestral', 2: 'Semestral', 1: 'Anual' };
const divTag = (u) => (u.estimated ? '<span class="badge est" title="Estimativa a partir do histórico de pagamentos">estimado</span>' : '<span class="badge ok" title="Pagamento já anunciado pela empresa">anunciado</span>');
const divDateTitle = (u) => (u.payKnown ? `Pagamento ${fmtDate(u.pay)} · ex-dividendo ${fmtDate(u.ex)}` : u.pay ? `Pagamento previsto ${fmtDate(u.pay)} · ex-dividendo ${fmtDate(u.ex)}` : `Ex-dividendo ${fmtDate(u.ex)} (data de pagamento desconhecida)`);

function dividendCard(data, holdings, totals) {
  const D = portfolioDividends(data, holdings, rate);
  if (!D.upcoming.length && !D.received.length) return '';
  const n = D.upcoming[0];
  const yieldTxt = totals.valueEUR > 0 ? fmtPct(D.next12 / totals.valueEUR).replace('+', '') : '—';
  return `<a class="panel divcard" href="#/analise" title="Ver calendário de dividendos">
    <div><div class="label">Dividendos · próximos 12 meses</div>
      <div class="value">${hidden() ? yieldTxt : fmtMoney(D.next12)}</div>
      <div class="sub muted">${hidden() ? 'da carteira, brutos' : `${yieldTxt} da carteira · brutos`}</div></div>
    ${n ? `<div><div class="label">Próximo</div>
      <div class="value sm">${esc(n.symbol)} · ${fmtShort(n.date)}</div>
      <div class="sub muted">${fmtPrice(n.amount, n.ccy)}/ação${hidden() ? '' : ` × ${fmtNum(n.qty, 4)} = ${fmtMoney(n.eur)}`} ${divTag(n)}</div></div>` : ''}
    <span class="chev">›</span>
  </a>`;
}

// Valor + peso na carteira (com privacidade: só a percentagem).
function divTotal(eur, totals) {
  const pct = totals.valueEUR > 0 ? fmtPct(eur / totals.valueEUR).replace('+', '') : '—';
  return hidden()
    ? `<div class="value big">${pct}</div><div class="small muted">da carteira</div>`
    : `<div class="value big">${fmtMoney(eur)}</div><div class="small muted">corresponde a ${pct} da carteira</div>`;
}

function dividendCalendar(data, holdings, totals) {
  const D = portfolioDividends(data, holdings, rate);
  if (!D.upcoming.length && !D.received.length) {
    return `<h2>Dividendos</h2><p class="small muted">${ui.histBusy || ui.busy ? 'A carregar dividendos…' : 'Sem dividendos previstos para estes ativos (ETFs de acumulação e cripto não pagam). Os dados de dividendos precisam do proxy.'}</p>`;
  }
  const now = new Date();
  const months = Array.from({ length: 13 }, (_, k) => { const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + k, 1)); return d.toISOString().slice(0, 7); });
  const by = months.map((m) => {
    const items = D.upcoming.filter((u) => u.date.slice(0, 7) === m);
    const ann = items.filter((u) => !u.estimated).reduce((s, u) => s + (u.eur || 0), 0);
    const est = items.filter((u) => u.estimated).reduce((s, u) => s + (u.eur || 0), 0);
    return { m, items, ann, est };
  });
  const max = Math.max(...by.map((b) => b.ann + b.est), 0) || 1;
  const mLabel = (m) => MESES[+m.slice(5, 7) - 1];
  const bars = by.map((b) => {
    const tot = b.ann + b.est;
    const tip = `${mLabel(b.m)} ${b.m.slice(0, 4)}: ${hidden() ? '' : fmtMoney(tot) + ' · '}${b.items.map((u) => u.symbol + (u.estimated ? ' (est.)' : '')).join(', ') || 'sem pagamentos'}`;
    return `<div class="dcol" title="${esc(tip)}">
      <div class="dval hide-sm">${tot && !hidden() ? esc(compactEur(tot)) : ''}</div>
      <div class="dstack">
        ${b.est ? `<div class="dbar est" style="height:${((b.est / max) * 100).toFixed(1)}%"></div>` : ''}
        ${b.ann ? `<div class="dbar ann" style="height:${((b.ann / max) * 100).toFixed(1)}%"></div>` : ''}
      </div>
      <div class="dlab">${mLabel(b.m)}</div></div>`;
  }).join('');
  const rows = D.upcoming.map((u) => `<tr class="click" data-go="#/ativo/${encodeURIComponent(u.symbol)}">
      <td title="${esc(divDateTitle(u))}">${fmtDate(u.date)}<div class="small">${divTag(u)}${u.pay ? '' : ' <span class="muted">ex-div.</span>'}</div></td>
      <td class="sym">${esc(u.symbol)}<div class="name">${esc(u.name)}</div></td>
      <td class="num hide-sm">${fmtPrice(u.amount, u.ccy)}</td>
      <td class="num">${money(u.eur)}<div class="small muted">${hidden() ? fmtPrice(u.amount, u.ccy) + '/ação' : fmtNum(u.qty, 4) + ' × ' + fmtPrice(u.amount, u.ccy)}</div></td></tr>`).join('');
  return `<h2>Dividendos</h2>
    <div class="grid2">
      <div class="panel"><div class="label muted small">Previstos nos próximos 12 meses</div>${divTotal(D.next12, totals)}</div>
      <div class="panel"><div class="label muted small">Recebidos nos últimos 12 meses</div>${divTotal(D.last12, totals)}</div>
    </div>
    <div class="panel">
      <div class="legend"><span><i class="dkey ann"></i>Anunciado</span><span><i class="dkey est"></i>Estimado (pelo histórico)</span></div>
      <div class="dcal" role="img" aria-label="Dividendos previstos por mês">${bars}</div>
    </div>
    ${rows ? `<div class="table-wrap" style="margin-top:12px"><table><thead><tr><th>Data</th><th>Ativo</th><th class="num hide-sm">Por ação</th><th class="num">Total</th></tr></thead><tbody>${rows}</tbody></table></div>` : ''}
    <p class="small muted">Valores brutos, antes de impostos, convertidos ao câmbio atual. Datas de pagamento de ações dos EUA vêm da Nasdaq; nas outras bolsas usa-se a data ex-dividendo. As estimativas repetem o último dividendo na mesma época do ano.</p>`;
}

function dividendSection(sym, inst, h, q) {
  if (inst.type === 'CRYPTO') return '';
  const P = dividendProfile(sym);
  const txs = store.data.transactions;
  if (!P.events.length) {
    const msg = P.errors?.length && !P.source ? `Não consegui obter dividendos: ${esc(P.errors.join(' · '))}` : P.source ? 'Não pagou dividendos nos últimos anos (por exemplo, um ETF de acumulação).' : (ui.histBusy || ui.busy ? 'A carregar dividendos…' : 'Ainda sem dados de dividendos. Carrega em Atualizar na Carteira (precisa do proxy).');
    return `<h2>Dividendos</h2><p class="small muted">${msg}</p>`;
  }
  const next = P.upcoming[0];
  const yld = q && P.ttm && q.ccy === P.ccy ? P.ttm / q.price : null;
  const qty = h && !h.closed ? h.qty : 0;
  const r = rate(P.ccy);
  const next12 = P.upcoming.reduce((s, u) => s + u.amount, 0) * qty;
  const past = P.events.filter((e) => e.ex < new Date().toISOString().slice(0, 10)).slice(-10).reverse();
  const row = (e, fut) => {
    const q0 = fut ? qty : qtyAt(txs, sym, new Date(Date.parse(e.ex) - 86400000).toISOString().slice(0, 10));
    return `<tr><td>${fmtDate(e.ex)}</td><td>${e.pay ? fmtDate(e.pay) + (fut && !e.payKnown ? ' <span class="muted small">(prev.)</span>' : '') : '—'}</td><td class="num">${fmtPrice(e.amount, e.ccy)}</td><td class="num">${q0 > 0 && r ? money((e.amount * q0) / (rate(e.ccy, e.ex) || r)) : '—'}</td><td>${fut ? divTag(e) : ''}</td></tr>`;
  };
  return `<h2>Dividendos</h2>
    <div class="cards">
      <div class="card"><div class="label">Próximo</div><div class="value">${next ? fmtShort(next.date) : '—'}</div><div class="sub muted">${next ? `${fmtPrice(next.amount, next.ccy)}/ação ${divTag(next)}` : 'nada previsto'}</div></div>
      <div class="card"><div class="label">Rendimento (12 meses)</div><div class="value">${yld ? fmtPct(yld).replace('+', '') : '—'}</div><div class="sub muted">${fmtPrice(P.ttm, P.ccy)}/ação por ano</div></div>
      <div class="card"><div class="label">Frequência</div><div class="value">${FREQ[P.freq] || '—'}</div><div class="sub muted">fonte: ${esc(SOURCE_NAME(P.source))}</div></div>
      ${qty ? `<div class="card"><div class="label">Para ti, 12 meses</div><div class="value">${money(r ? next12 / r : null)}</div><div class="sub muted">brutos, ${fmtNum(qty, 4)} ações</div></div>` : ''}
    </div>
    <div class="table-wrap" style="margin-top:12px"><table>
      <thead><tr><th>Ex-dividendo</th><th>Pagamento</th><th class="num">Por ação</th><th class="num">${qty || past.length ? 'Para ti (bruto)' : ''}</th><th></th></tr></thead>
      <tbody>${P.upcoming.map((u) => row(u, true)).join('')}${past.map((e) => row(e, false)).join('')}</tbody>
    </table></div>`;
}

// ---------------------------------------------------------------- vistas

function viewPortfolio() {
  if (!store.data.transactions.length) {
    return `<h1>Carteira</h1>
      <div class="note">Ainda não há transações. <a href="#/definicoes/importar">Importa a exportação do Delta</a> (CSV ou XLSX) ou uma cópia de segurança, ou <a href="#/nova">adiciona uma transação</a>.</div>
      <div class="panel"><strong>Só queres experimentar?</strong>
        <p class="small muted">Carrega uma carteira de demonstração (cerca de 33 000 €, com ações, ETFs e cripto) para veres como a app funciona. Podes apagá-la depois em Definições.</p>
        <button class="primary" data-act="load-demo">Carregar carteira de demonstração</button></div>`;
  }
  const data = viewData();
  const { holdings, totals } = computePortfolio(data, { quotes: store.cache.quotes, rate, costFx: store.settings.costFx });
  const S = buildSeries(data, { rate, liveValueEUR: totals.missingQuotes ? null : totals.valueEUR, costFx: store.settings.costFx });
  const ttl = store.settings.refreshMin * 60000;
  let list = holdings.filter((h) => ui.showClosed || !h.closed);
  const colVal = (h) => (ui.col === 'total' ? h.plPct : assetPeriodChange(h.symbol, ui.col, h.quote));
  const sorters = {
    value: (a, b) => (b.valueEUR ?? -1) - (a.valueEUR ?? -1),
    pl: (a, b) => (b.plEUR ?? -Infinity) - (a.plEUR ?? -Infinity),
    plPct: (a, b) => (colVal(b) ?? -Infinity) - (colVal(a) ?? -Infinity),
    day: (a, b) => (b.dayPct ?? -Infinity) - (a.dayPct ?? -Infinity),
    symbol: (a, b) => a.symbol.localeCompare(b.symbol),
  };
  list = list.sort(sorters[ui.sort] || sorters.value);
  const closedCount = holdings.filter((h) => h.closed).length;
  const brokers = [...new Set(store.data.transactions.map(brokerOf))].sort();
  const missingHist = holdings.filter((h) => !h.closed && !getHistory(h.symbol)?.dates?.length).map((h) => h.symbol);

  const rows = list.map((h) => {
    const q = h.quote;
    const stale = q && Date.now() - q.fetchedAt > ttl * 3;
    const ccy = h.inst.currency;
    let colHtml;
    if (h.closed) colHtml = `<span class="${pnlClass(h.realizedEUR)}">${money(h.realizedEUR)}</span><div class="small muted">realizado</div>`;
    else if (ui.col === 'total') colHtml = `<span class="${pnlClass(h.plEUR)}">${hidden() ? fmtPct(h.plPct) : money(h.plEUR)}</span><div class="small ${pnlClass(h.plEUR)}">${hidden() ? '' : fmtPct(h.plPct)}</div>`;
    else { const c = colVal(h); colHtml = `<span class="${pnlClass(c)}">${fmtPct(c)}</span>`; }
    return `<tr class="click" data-go="#/ativo/${encodeURIComponent(h.symbol)}">
      <td><div class="sym">${esc(h.symbol)}${q ? `<span class="badge hide-sm${stale ? ' stale' : ''}" title="Fonte: ${esc(PROVIDERS[q.source]?.name || q.source)} · cotação de ${new Date(q.time).toLocaleString('pt-PT')}">${esc(PROVIDERS[q.source]?.name || q.source)}</span>` : (h.closed ? '<span class="badge">fechada</span>' : '<span class="badge err">sem cotação</span>')}</div>
        <div class="name">${esc(h.inst.name)}</div>
        <div class="small only-sm">${h.priceLocal != null ? fmtPrice(h.priceLocal, ccy) : ''} <span class="${pnlClass(h.dayPct)}">${h.dayPct != null ? fmtPct(h.dayPct) : ''}</span></div></td>
      <td class="num hide-sm">${qtyFmt(h.qty)}</td>
      <td class="num hide-sm">${h.priceLocal != null ? fmtPrice(h.priceLocal, ccy) : '—'}<div class="small ${pnlClass(h.dayPct)}">${h.dayPct != null ? fmtPct(h.dayPct) : ''}</div></td>
      <td class="num hide-sm">${h.avgLocal != null ? fmtPrice(h.avgLocal, ccy) : '—'}</td>
      <td class="num">${h.closed ? '—' : money(h.valueEUR)}<div class="small muted hide-sm">${ccy !== baseCcy() && h.valueLocal != null && !hidden() ? fmtMoney(h.valueLocal, ccy) : ''}</div></td>
      <td class="num">${colHtml}</td>
      <td class="num hide-sm">${h.weight != null ? `${fmtPct(h.weight).replace('+', '')}<span class="weight"><i style="width:${(h.weight * 100).toFixed(1)}%"></i></span>` : ''}</td>
    </tr>`;
  }).join('');
  const colLabel = ui.col === 'total' ? 'G/P' : `Var. ${PERIODS.find((p) => p.key === ui.col).short}`;

  const filt = [ui.broker, ...(ui.types || []).map((t) => TYPE_FILTERS.find((x) => x[0] === t)[1])].filter(Boolean).join(' + ');
  return `<h1>Carteira${filt ? ` <span class="muted small">${esc(filt)}</span>` : ''}${store.data.demo ? ' <span class="badge" title="Carteira fictícia. Apaga-a em Definições → Geral → Apagar tudo.">demonstração</span>' : ''}</h1>
    ${filterBar(brokers)}
    ${totals.valueEUR > 0 ? `<div class="panel gauge-panel"><div class="bar" style="margin:0 0 4px"><span class="grow"></span>${periodChips('chart-period', ui.chartPeriod)}</div>${compositionGauge(S, data, holdings, totals)}</div>` : ''}
    <div class="cards">
      <div class="card"><div class="label">Valor atual</div><div class="value">${money(totals.valueEUR)}</div><div class="sub muted">${holdings.filter((h) => !h.closed).length} posições</div></div>
      <div class="card"><div class="label">Investido</div><div class="value">${money(totals.costEUR)}</div><div class="sub muted">comissões ${money(totals.feesEUR)}</div></div>
      <div class="card"><div class="label">Ganho/perda</div><div class="value ${pnlClass(totals.plEUR)}">${hidden() ? fmtPct(totals.plPct) : money(totals.plEUR)}</div><div class="sub ${pnlClass(totals.plEUR)}">${hidden() ? '' : fmtPct(totals.plPct)}</div></div>
      <div class="card"><div class="label">Hoje</div><div class="value ${pnlClass(totals.dayEUR)}">${hidden() ? fmtPct(totals.dayPct) : money(totals.dayEUR)}</div><div class="sub ${pnlClass(totals.dayEUR)}">${hidden() ? '' : fmtPct(totals.dayPct)}</div></div>
    </div>
    ${totals.missingQuotes ? `<div class="note warn">${totals.missingQuotes} posição(ões) sem cotação, por isso não entram nos totais. Vê <a href="#/definicoes/fontes">Definições → Fontes de dados</a> (precisas do proxy ou de uma chave para ações/ETFs).</div>` : ''}
    <div class="panel">
      <div class="bar" style="margin:0 0 8px"><strong>${hidden() ? 'Ganho no período' : 'Valor da carteira'}</strong><span class="grow"></span>${periodChips('chart-period', ui.chartPeriod)}</div>
      ${S ? portfolioChart(S, data, totals) : ''}
      ${perfGrid(S, totals, portfolioSeries(null, data, totals, '24h'))}
      ${missingHist.length ? `<p class="small muted">${ui.histBusy ? 'A carregar histórico…' : `Sem histórico para ${esc(missingHist.join(', '))}: o gráfico usa o preço de compra para esses ativos.`}</p>` : (ui.histBusy ? '<p class="small muted">A atualizar histórico…</p>' : '')}
    </div>
    <div class="bar">
      <button class="primary" data-act="refresh" ${ui.busy ? 'disabled' : ''}>${ui.busy ? 'A atualizar…' : 'Atualizar'}</button>
      <span class="small muted">Atualizado ${fmtAge(ui.lastRefresh || Math.max(0, ...Object.values(store.cache.quotes).map((q) => q.fetchedAt)))}</span>
      <span class="grow"></span>
      <select data-act="col" style="width:auto" title="Coluna de variação">
        <option value="total" ${ui.col === 'total' ? 'selected' : ''}>Mostrar: G/P total</option>
        ${PERIODS.map((p) => `<option value="${p.key}" ${ui.col === p.key ? 'selected' : ''}>Mostrar: variação ${p.label.toLowerCase()}</option>`).join('')}
      </select>
      <select data-act="sort" style="width:auto">
        ${[['value', 'Ordenar: valor'], ['pl', `Ordenar: G/P ${ccySymbol()}`], ['plPct', `Ordenar: ${colLabel} %`], ['day', 'Ordenar: hoje %'], ['symbol', 'Ordenar: símbolo']].map(([v, l]) => `<option value="${v}" ${ui.sort === v ? 'selected' : ''}>${l}</option>`).join('')}
      </select>
      ${closedCount ? `<label class="small"><input type="checkbox" data-act="closed" ${ui.showClosed ? 'checked' : ''}> fechadas (${closedCount})</label>` : ''}
      <a class="btn" href="#/nova">+ Transação</a>
    </div>
    <div class="table-wrap"><table>
      <thead><tr><th>Ativo</th><th class="num hide-sm">Qtd</th><th class="num hide-sm">Preço</th><th class="num hide-sm">Preço médio</th><th class="num">Valor</th><th class="num">${colLabel}</th><th class="num hide-sm">Peso</th></tr></thead>
      <tbody>${rows}</tbody>
    </table></div>
    <p class="small muted">Valores em ${baseCcy()}. Custo em ${baseCcy()} ${store.settings.costFx === 'historical' ? 'ao câmbio da data de cada compra (BCE)' : 'ao câmbio atual'}. Variação por período: ganho do período ÷ (valor no início + compras no período).${totals.realizedEUR && !hidden() ? ` Realizado: ${fmtMoney(totals.realizedEUR)}.` : ''}</p>
    ${totals.valueEUR > 0 ? dividendCard(data, holdings, totals) : ''}`;
}

function hbars(rows) {
  const max = Math.max(...rows.map((r) => r[1]), 0) || 1;
  return rows.map(([label, v, extra]) => `<div class="hbar"><span title="${esc(label)}">${esc(label)}</span><div class="track"><div class="fill" style="width:${((v / max) * 100).toFixed(1)}%"></div></div><span class="num">${extra}</span></div>`).join('');
}

function viewAnalysis() {
  const data = viewData();
  if (!data.transactions.length) return `<h1>Análise</h1>${filterBar([...new Set(store.data.transactions.map(brokerOf))].sort())}<p class="muted">Sem transações com estes filtros.</p>`;
  const { holdings, totals } = computePortfolio(data, { quotes: store.cache.quotes, rate, costFx: store.settings.costFx });
  const open = holdings.filter((h) => !h.closed && h.valueEUR != null);
  const group = (fn) => {
    const m = new Map();
    for (const h of open) m.set(fn(h), (m.get(fn(h)) || 0) + h.valueEUR);
    return [...m].sort((a, b) => b[1] - a[1]).map(([k, v]) => [k, v, fmtPct(v / totals.valueEUR).replace('+', '')]);
  };
  const byType = group((h) => TYPE_LABEL[h.inst.type] || h.inst.type);
  const byCcy = group((h) => h.inst.currency);
  const byMarket = group((h) => MARKETS[marketOf(h.inst)]?.name || '?');
  const byAsset = open.sort((a, b) => b.valueEUR - a.valueEUR).slice(0, 10).map((h) => [h.symbol, h.valueEUR, fmtPct(h.weight).replace('+', '')]);
  const movers = open.filter((h) => h.dayPct != null).sort((a, b) => b.dayPct - a.dayPct);
  const best = open.filter((h) => h.plPct != null).sort((a, b) => b.plPct - a.plPct);
  const moverRow = (h, v, eur) => `<tr class="click" data-go="#/ativo/${encodeURIComponent(h.symbol)}"><td class="sym">${esc(h.symbol)}<div class="name">${esc(h.inst.name)}</div></td><td class="num ${pnlClass(v)}">${fmtPct(v)}${!hidden() && eur != null && isFinite(eur) ? `<div class="small">${eur > 0 ? '+' : ''}${fmtMoney(eur)}</div>` : ''}</td></tr>`;
  // comissões por ano e corretora
  const feesYear = new Map(), feesBroker = new Map();
  for (const t of data.transactions) {
    if (!t.fee) continue;
    const r = rate(t.feeCcy || t.ccy, t.date.slice(0, 10)) || rate(t.feeCcy || t.ccy);
    const eur = r ? t.fee / r : 0;
    feesYear.set(t.date.slice(0, 4), (feesYear.get(t.date.slice(0, 4)) || 0) + eur);
    feesBroker.set(brokerOf(t), (feesBroker.get(brokerOf(t)) || 0) + eur);
  }
  const tradesYear = new Map();
  for (const t of data.transactions) tradesYear.set(t.date.slice(0, 4), (tradesYear.get(t.date.slice(0, 4)) || 0) + 1);
  const valueLabel = (rows) => rows.map(([k, v, pct]) => [k, v, hidden() ? pct : `${pct}`]);

  return `<h1>Análise</h1>
    ${filterBar([...new Set(store.data.transactions.map(brokerOf))].sort())}
    <div class="grid2">
      <div class="panel"><strong>Por classe</strong>${hbars(valueLabel(byType))}</div>
      <div class="panel"><strong>Por moeda</strong>${hbars(valueLabel(byCcy))}</div>
      <div class="panel"><strong>Por mercado</strong>${hbars(valueLabel(byMarket))}</div>
      <div class="panel"><strong>Maiores posições</strong>${hbars(valueLabel(byAsset))}</div>
    </div>
    <h2>Destaques</h2>
    <div class="grid2 fixed2">
      <div><table><thead><tr><th>Subidas hoje</th><th class="num">Hoje</th></tr></thead><tbody>${movers.slice(0, 5).map((h) => moverRow(h, h.dayPct, h.dayEUR)).join('')}</tbody></table></div>
      <div><table><thead><tr><th>Descidas hoje</th><th class="num">Hoje</th></tr></thead><tbody>${movers.slice(-5).reverse().map((h) => moverRow(h, h.dayPct, h.dayEUR)).join('')}</tbody></table></div>
      <div><table><thead><tr><th>Melhores posições</th><th class="num">G/P</th></tr></thead><tbody>${best.slice(0, 5).map((h) => moverRow(h, h.plPct, h.plEUR)).join('')}</tbody></table></div>
      <div><table><thead><tr><th>Piores posições</th><th class="num">G/P</th></tr></thead><tbody>${best.slice(-5).reverse().map((h) => moverRow(h, h.plPct, h.plEUR)).join('')}</tbody></table></div>
    </div>
    ${dividendCalendar(data, holdings, totals)}
    <h2>Comissões e atividade</h2>
    <div class="grid2">
      <div class="panel"><strong>Comissões por ano</strong>${hbars([...feesYear].sort().map(([y, v]) => [y, v, money(v)]))}</div>
      <div class="panel"><strong>Comissões por corretora</strong>${hbars([...feesBroker].sort((a, b) => b[1] - a[1]).map(([k, v]) => [k, v, money(v)]))}</div>
      <div class="panel"><strong>Transações por ano</strong>${hbars([...tradesYear].sort().map(([y, v]) => [y, v, String(v)]))}</div>
      <div class="panel"><strong>Resumo</strong>
        <p class="small">Investido: <strong>${money(totals.costEUR)}</strong><br>Ganho não realizado: <strong class="${pnlClass(totals.plEUR)}">${hidden() ? fmtPct(totals.plPct) : money(totals.plEUR)}</strong><br>Ganho realizado: <strong>${money(totals.realizedEUR)}</strong><br>Comissões totais: <strong>${money(totals.feesEUR)}</strong></p></div>
    </div>`;
}

function viewWatchlist() {
  const list = watchInstruments();
  const rows = list.map((i) => {
    const q = store.cache.quotes[i.symbol];
    const ch = (k) => assetPeriodChange(i.symbol, k, q);
    return `<tr class="click" data-go="#/ativo/${encodeURIComponent(i.symbol)}">
      <td><div class="sym">${esc(i.symbol)}</div><div class="name">${esc(i.name)}</div></td>
      <td class="num">${q ? fmtPrice(q.price, q.ccy) : '—'}</td>
      ${['1d', 'mtd', 'ytd', '1y'].map((k, n) => `<td class="num ${pnlClass(ch(k))} ${n > 1 ? 'hide-sm' : ''}">${fmtPct(ch(k))}</td>`).join('')}
      <td class="num"><button class="icon danger" data-act="unwatch" data-sym="${esc(i.symbol)}" title="Remover">✕</button></td></tr>`;
  }).join('');
  return `<h1>Observar</h1>
    <p class="muted small">Ativos que queres seguir sem os teres na carteira. Sem limite.</p>
    <form class="form" data-form="watch">
      <label>Símbolo<input name="symbol" placeholder="ex.: NVDA, ASML.AS, SOL" required autocapitalize="characters"></label>
      <label>Classe<select name="itype">${Object.entries(TYPE_LABEL).map(([k, v]) => `<option value="${k}">${v}</option>`).join('')}</select></label>
      <label>Mercado<select name="market">${Object.entries(MARKETS).map(([k, v]) => `<option value="${k}">${v.name}</option>`).join('')}</select></label>
      <label>Nome<input name="name" placeholder="opcional"></label>
      <div class="full"><button class="primary">Adicionar</button></div>
    </form>
    ${list.length ? `<div class="table-wrap" style="margin-top:12px"><table><thead><tr><th>Ativo</th><th class="num">Preço</th><th class="num">Hoje</th><th class="num">Mês</th><th class="num hide-sm">Ano</th><th class="num hide-sm">1 ano</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>` : ''}`;
}

function viewInstrument(sym) {
  const inst = store.data.instruments[sym];
  if (!inst) return `<p>Ativo não encontrado. <a href="#/">Voltar</a></p>`;
  const { holdings } = computePortfolio(store.data, { quotes: store.cache.quotes, rate, costFx: store.settings.costFx });
  const h = holdings.find((x) => x.symbol === sym);
  const q = store.cache.quotes[sym];
  const t = trail.get(sym) || [];
  const txs = store.data.transactions.filter((x) => x.symbol === sym).sort((a, b) => b.date.localeCompare(a.date));
  const hist = getHistory(sym);
  const ovKeys = inst.type === 'CRYPTO' ? ['coingecko', 'cryptocompare', 'kraken', 'binance', 'coinbase', 'yahoo'] : ['yahoo', 'twelvedata', 'eodhd', 'alphavantage', 'finnhub', 'stooq'];
  const isIntra = !!INTRA[ui.assetPeriod];
  const si = isIntra ? assetIntraday(sym, q, ui.assetPeriod) : null;
  const sl = si || (ui.assetPeriod === '24h' ? null : assetSlice(sym, ui.assetPeriod, q));
  const inWatch = (store.data.watchlist || []).includes(sym);
  return `<p><a href="#/">← Carteira</a></p>
    <h1>${esc(sym)} <span class="muted small">${esc(inst.name)}</span></h1>
    <div class="cards">
      <div class="card"><div class="label">Cotação</div><div class="value">${q ? fmtPrice(q.price, q.ccy) : '—'}</div><div class="sub ${pnlClass(h?.dayPct ?? (q?.prev ? q.price / q.prev - 1 : null))}">${q?.prev ? fmtPct(q.price / q.prev - 1) + ' hoje' : ''}</div></div>
      ${h && h.txCount ? `
      <div class="card"><div class="label">Quantidade</div><div class="value">${qtyFmt(h.qty)}</div><div class="sub muted">preço médio ${fmtPrice(h.avgLocal, inst.currency)}</div></div>
      <div class="card"><div class="label">Valor</div><div class="value">${money(h.valueEUR)}</div><div class="sub muted">custo ${money(h.costEUR)}</div></div>
      <div class="card"><div class="label">Ganho/perda</div><div class="value ${pnlClass(h.plEUR)}">${hidden() ? fmtPct(h.plPct) : money(h.plEUR)}</div><div class="sub ${pnlClass(h.plEUR)}">${hidden() ? '' : fmtPct(h.plPct)}${h.realizedEUR && !hidden() ? ` · realizado ${fmtMoney(h.realizedEUR)}` : ''}</div></div>` : ''}
    </div>
    <div class="panel">
      <div class="bar" style="margin:0 0 8px"><strong>Preço</strong><span class="grow"></span>${periodChips('asset-period', ui.assetPeriod)}</div>
      ${sl ? chartHtml({ days: sl.days, signed: true, baseline: sl.value[0], series: [{ name: 'Preço', values: sl.value, role: 'main' }], fmt: (v) => fmtPrice(v, sl.ccy), gainPct: (i) => sl.value[i] / sl.value[0] - 1, fmtGain: fmtPct, gainLabel: 'no período', title: 'Preço de ' + sym, events: txEvents(sl.days, txs), ...(si ? intraAxis(ui.assetPeriod) : {}) }) : `<p class="small muted">${ui.histBusy ? 'A carregar histórico…' : 'Sem histórico disponível' + (hist?.errors?.length ? ': ' + esc(hist.errors.join(' · ')) : '.')}</p>`}
      <div class="perf">${PERIODS.map((p) => { const c = assetPeriodChange(sym, p.key, q); return `<div><div class="label">${p.label}</div><div class="v ${pnlClass(c)}">${fmtPct(c)}</div></div>`; }).join('')}</div>
      ${hist?.source ? `<p class="small muted">Histórico: ${esc(PROVIDERS[hist.source]?.name || hist.source)}, desde ${fmtDate(hist.dates[0])}${hist.partial ? ' (parcial)' : ''}.</p>` : ''}
    </div>
    ${t.length ? `<p class="small muted">Última cotação: ${t.map((x) => `${esc(PROVIDERS[x.provider]?.name)} ${x.ok ? '✓' : '✗ ' + esc(x.error)}`).join(' → ')}</p>` : ''}
    <div class="bar"><button data-act="${inWatch ? 'unwatch' : 'watch'}" data-sym="${esc(sym)}">${inWatch ? '★ Na lista de observação' : '☆ Observar'}</button></div>
    ${dividendSection(sym, inst, h, q)}
    ${txs.length ? `<h2>Transações</h2>${txTable(txs)}` : ''}
    <h2>Dados do ativo</h2>
    <form class="form" data-form="instrument" data-sym="${esc(sym)}">
      <label class="full">Nome<input name="name" value="${esc(inst.name)}"></label>
      <label>Classe<select name="type">${Object.entries(TYPE_LABEL).map(([k, v]) => `<option value="${k}" ${inst.type === k ? 'selected' : ''}>${v}</option>`).join('')}</select></label>
      ${inst.type !== 'CRYPTO' ? `<label>Mercado<select name="market">${Object.entries(MARKETS).filter(([k]) => k !== 'CRYPTO').map(([k, v]) => `<option value="${k}" ${marketOf(inst) === k ? 'selected' : ''}>${v.name}</option>`).join('')}</select></label>` : ''}
      <label>Moeda<input name="currency" value="${esc(inst.currency)}" maxlength="3"></label>
      <label>Fonte preferida<select name="preferred"><option value="">${preferredSource({ ...inst, preferred: '' }) ? 'Automática (' + esc(PROVIDERS[preferredSource({ ...inst, preferred: '' })].name) + ')' : 'Automática (ordem geral)'}</option>${ovKeys.map((k) => `<option value="${k}" ${inst.preferred === k ? 'selected' : ''}>${esc(PROVIDERS[k].name)}</option>`).join('')}</select></label>
      <div class="full small muted">Símbolo noutras fontes (deixa vazio para automático):</div>
      ${ovKeys.map((k) => `<label>${esc(PROVIDERS[k].name)}<input name="ov_${k}" value="${esc(inst.overrides?.[k] || '')}" placeholder="auto"></label>`).join('')}
      <div class="full"><button class="primary">Guardar</button></div>
    </form>`;
}

function txTable(txs) {
  if (!txs.length) return '<p class="muted">Sem transações.</p>';
  return `<div class="table-wrap"><table>
    <thead><tr><th>Data</th><th>Ativo</th><th class="hide-sm">Tipo</th><th class="num">Qtd</th><th class="num hide-sm">Preço</th><th class="num">Total</th><th class="num hide-sm">Comissão</th><th></th></tr></thead>
    <tbody>${txs.map((t) => `<tr>
      <td>${fmtDate(t.date)}</td>
      <td><a href="#/ativo/${encodeURIComponent(t.symbol)}" class="sym">${esc(t.symbol)}</a>${t.type === 'SELL' ? ' <span class="down small only-sm">venda</span>' : ''}${t.broker ? `<div class="name">${esc(t.broker)}</div>` : ''}</td>
      <td class="hide-sm">${t.type === 'BUY' ? 'Compra' : '<span class="down">Venda</span>'}</td>
      <td class="num">${qtyFmt(t.qty)}</td>
      <td class="num hide-sm">${fmtPrice(t.total / t.qty, t.ccy)}</td>
      <td class="num">${money(t.total, t.ccy)}</td>
      <td class="num hide-sm">${t.fee ? fmtMoney(t.fee, t.feeCcy || t.ccy) : ''}</td>
      <td class="num nowrap"><a class="btn icon" href="#/nova/${encodeURIComponent(t.id)}" title="Editar">✎</a> <button class="icon danger" data-act="deltx" data-id="${esc(t.id)}" title="Apagar">✕</button></td>
    </tr>`).join('')}</tbody></table></div>`;
}

function viewTransactions() {
  const f = ui.filter.trim().toUpperCase();
  const txs = store.data.transactions.filter((t) => !f || t.symbol.includes(f) || (t.broker || '').toUpperCase().includes(f))
    .sort((a, b) => b.date.localeCompare(a.date));
  return `<h1>Transações <span class="muted small">${store.data.transactions.length}</span></h1>
    <div class="bar"><input data-act="filter" placeholder="Filtrar por símbolo ou corretora" value="${esc(ui.filter)}" style="max-width:320px"><span class="grow"></span><a class="btn" href="#/definicoes/importar">📷 Ler captura de ecrã</a><a class="btn" href="#/nova">+ Transação</a></div>
    ${txTable(txs)}`;
}

// Transação/ativo pré-preenchidos a partir do que foi lido numa captura de ecrã.
function draftToTx(d) {
  let symbol = (d.symbol || '').toUpperCase();
  const market = d.market || (symbol ? marketFromSymbol(symbol) : 'US');
  if (symbol && market !== 'CRYPTO' && !/\.[A-Z]{1,2}$/.test(symbol) && MARKETS[market]?.suffix) symbol += MARKETS[market].suffix;
  const qty = d.qty ?? null, price = d.price ?? null;
  const tx = {
    type: d.type || 'BUY', date: d.date || new Date().toISOString(), symbol, qty,
    total: qty != null && price != null ? qty * price : null, price, ccy: d.ccy || MARKETS[market]?.ccy || 'EUR',
    fee: d.fee || 0, feeCcy: d.feeCcy && d.feeCcy !== d.ccy ? d.feeCcy : '', broker: d.broker || '', notes: '',
  };
  const known = store.data.instruments[symbol];
  const inst = known || { symbol, type: d.itype || 'STOCK', market, name: d.name || '' };
  return { tx, inst };
}

function viewTxForm(id) {
  const tx0 = id ? store.data.transactions.find((t) => t.id === id) : null;
  const draft = !id && ui.draft ? draftToTx(ui.draft) : null;
  const tx = tx0 || draft?.tx || null;
  const inst = tx0 ? store.data.instruments[tx0.symbol] : draft?.inst || null;
  const unitPrice = tx ? (tx.price ?? (tx.qty ? tx.total / tx.qty : null)) : null;
  const now = new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  const local = tx ? new Date(new Date(tx.date).getTime() - new Date(tx.date).getTimezoneOffset() * 60000).toISOString().slice(0, 16) : now;
  const syms = Object.keys(store.data.instruments).sort();
  return `<p><a href="#/transacoes">← Transações</a></p>
    <h1>${tx0 ? 'Editar transação' : draft ? 'Confirmar transação lida' : 'Nova transação'}</h1>
    ${draft ? `<div class="note${ui.draft.missing?.length ? ' warn' : ''}">
      <div style="display:flex;gap:12px;align-items:flex-start">
        ${ui.draft.image ? `<img src="${ui.draft.image}" alt="Captura de ecrã" style="max-height:160px;max-width:90px;border-radius:6px;border:1px solid var(--line)">` : ''}
        <div class="small">${ui.draft.missing?.length ? `Não consegui ler: <strong>${ui.draft.missing.map((k) => ({ symbol: 'símbolo', qty: 'quantidade', price: 'preço', date: 'data' }[k])).join(', ')}</strong>. Completa à mão.` : 'Confirma os campos antes de guardar.'}
          ${ui.draft.broker ? `<br>Corretora reconhecida: <strong>${esc(ui.draft.broker)}</strong>.` : ''}
          <details><summary>Texto lido</summary><pre style="white-space:pre-wrap;font-size:11px">${esc(ui.draft.text)}</pre></details>
          <button type="button" data-act="cancel-draft">Descartar</button></div></div></div>` : ''}
    <form class="form" data-form="tx" data-id="${esc(id || '')}">
      <label>Tipo<select name="type"><option value="BUY" ${tx?.type !== 'SELL' ? 'selected' : ''}>Compra</option><option value="SELL" ${tx?.type === 'SELL' ? 'selected' : ''}>Venda</option></select></label>
      <label>Data e hora<input type="datetime-local" name="date" value="${local}" required></label>
      <label>Símbolo<input name="symbol" list="syms" value="${esc(tx?.symbol || '')}" placeholder="ex.: SXRV.DE, AAPL, BTC" required autocapitalize="characters"></label>
      <datalist id="syms">${syms.map((s) => `<option value="${esc(s)}">${esc(store.data.instruments[s].name)}</option>`).join('')}</datalist>
      <label>Classe<select name="itype">${Object.entries(TYPE_LABEL).map(([k, v]) => `<option value="${k}" ${(inst?.type || 'STOCK') === k ? 'selected' : ''}>${v}</option>`).join('')}</select></label>
      <label>Mercado<select name="market">${Object.entries(MARKETS).map(([k, v]) => `<option value="${k}" ${(inst ? marketOf(inst) : 'US') === k ? 'selected' : ''}>${v.name}</option>`).join('')}</select></label>
      <label class="full">Nome<input name="name" value="${esc(inst?.name || '')}" placeholder="ex.: iShares NASDAQ 100 UCITS ETF (opcional)"></label>
      <label>Quantidade<input name="qty" type="number" step="any" min="0" value="${tx?.qty ?? ''}" required></label>
      <label>Preço unitário<input name="price" type="number" step="any" min="0" value="${unitPrice != null && isFinite(unitPrice) ? +unitPrice.toFixed(8) : ''}" required></label>
      <label>Moeda<input name="ccy" value="${esc(tx?.ccy || 'EUR')}" maxlength="3" required></label>
      <label>Comissão<input name="fee" type="number" step="any" min="0" value="${tx?.fee || ''}"></label>
      <label>Moeda da comissão<input name="feeCcy" value="${esc(tx?.feeCcy || '')}" maxlength="3" placeholder="igual"></label>
      <label>Corretora<input name="broker" value="${esc(tx?.broker || '')}" placeholder="ex.: Saxo"></label>
      <label class="full">Notas<input name="notes" value="${esc(tx?.notes || '')}"></label>
      <div class="full" data-total style="font-weight:600"></div>
      <div class="full bar" style="margin:0"><button class="primary">Guardar</button>${tx?.id && store.data.transactions.some((t) => t.id === tx.id) ? `<span class="grow"></span><button type="button" class="danger" data-act="deltx" data-id="${esc(tx.id)}" data-back="1">🗑 Apagar transação</button>` : ''}</div>
    </form>`;
}

const SETTINGS_TABS = [['geral', 'Geral'], ['importar', 'Importar e exportar'], ['fontes', 'Fontes de dados']];
function settingsTabs(cur) {
  return `<h1>Definições</h1><div class="chips" style="margin-bottom:14px">${SETTINGS_TABS.map(([k, l]) => `<a class="btn ${cur === k ? 'on' : ''}" href="#/definicoes/${k}">${l}</a>`).join('')}</div>`;
}

function viewGeneral() {
  const s = store.settings;
  return `${settingsTabs('geral')}
    <h2>Aspeto</h2>
    <div class="panel" style="margin-top:0">
      <div class="seg" role="radiogroup" aria-label="Aspeto">
        ${[['system', 'Sistema'], ['light', 'Claro'], ['dark', 'Escuro']].map(([v, l]) => `<button type="button" role="radio" aria-checked="${(s.theme || 'system') === v}" class="${(s.theme || 'system') === v ? 'on' : ''}" data-act="theme" data-v="${v}">${l}</button>`).join('')}
      </div>
      <p class="small muted" style="margin:8px 0 0">"Sistema" segue a definição do telemóvel ou do computador (modo claro/escuro).</p>
    </div>
    <h2>Privacidade</h2>
    <div class="form">
      <label>Valores<select data-set="hideValues">
        <option value="" ${!s.hideValues ? 'selected' : ''}>Mostrar valores</option>
        <option value="1" ${s.hideValues ? 'selected' : ''}>Modo privado (só percentagens)</option>
      </select></label>
      <label>Ao abrir a app<select data-set="hideOnOpen">
        <option value="hide" ${s.hideOnOpen !== 'last' ? 'selected' : ''}>Ocultar sempre os valores</option>
        <option value="last" ${s.hideOnOpen === 'last' ? 'selected' : ''}>Como estava da última vez</option>
      </select></label>
    </div>
    <h2>Cotações e cálculos</h2>
    <div class="form">
      <label>Moeda da carteira<select data-set="baseCcy">${BASE_CCYS.map(([c, n]) => `<option value="${c}" ${(s.baseCcy || 'EUR') === c ? 'selected' : ''}>${c} · ${n}</option>`).join('')}</select></label>
      <label>Atualizar a cada (minutos)<input type="number" min="1" max="120" data-set="refreshMin" value="${s.refreshMin}"></label>
      <label>Custo na moeda da carteira<select data-set="costFx"><option value="historical" ${s.costFx === 'historical' ? 'selected' : ''}>câmbio da data de compra</option><option value="current" ${s.costFx === 'current' ? 'selected' : ''}>câmbio atual</option></select></label>
    </div>
    <p class="small muted">A moeda da carteira é a usada nos totais, gráficos e dividendos. Os preços de cada ativo continuam na moeda da bolsa onde é negociado.</p>
    <p class="small muted">Os dados ficam só neste dispositivo. Para passar para outro, usa <a href="#/definicoes/importar">Importar e exportar</a>.</p>
    <p class="small muted">Versão da app: ${APP_VERSION}</p>`;
}

// Cotações, câmbios e histórico guardados no ficheiro da demonstração: a carteira aparece
// completa mesmo sem proxy. As fontes ao vivo substituem-nos quando responderem.
function seedSnapshot(snap) {
  if (!snap) return;
  const label = `Preço de ${fmtDate(snap.date)}`;
  for (const [sym, q] of Object.entries(snap.quotes || {})) {
    if (!store.cache.quotes[sym]) store.cache.quotes[sym] = { price: q.price, prev: q.prev || null, ccy: q.ccy, time: q.time, source: label, fetchedAt: q.time };
  }
  if (snap.fx) {
    const cur = store.cache.fx || { rates: {}, sources: {}, fetchedAt: 0 };
    for (const [c, r] of Object.entries(snap.fx)) if (!cur.rates[c]) { cur.rates[c] = r; cur.sources[c] = label; }
    store.cache.fx = cur;
  }
  for (const [sym, h] of Object.entries(snap.history || {})) seedHistory(sym, h);
  store.saveCache();
}

async function loadDemo() {
  if (store.data.transactions.length) { toast('Já tens transações. Abre a app numa janela privada para experimentar a demonstração.', 5000); return; }
  try {
    const res = await fetch('demo/carteira-demo.json', { cache: 'no-cache' });
    if (!res.ok || !/json/.test(res.headers.get('content-type') || '')) throw new Error(`o ficheiro da demonstração não está disponível (HTTP ${res.status})`);
    const imp = await parseFile('carteira-demo.json', await res.arrayBuffer());
    const r = mergeImport(store.data, imp);
    seedSnapshot(imp.snapshot);
    store.data.demo = true;
    store.settings.hideValues = false;
    store.settings.hideOnOpen = 'last';
    store.saveSettings();
    store.saveData();
    toast(`Carteira de demonstração carregada (${r.added} transações).`, 4000);
    location.hash = '#/';
    refreshAll(true);
  } catch (e) { toast('Não consegui carregar a demonstração: ' + e.message); }
}

function viewImport() {
  const p = ui.pendingImport;
  return `${settingsTabs('importar')}
    <div class="drop" data-drop>
      <p><strong>Arrasta para aqui</strong> uma captura de ecrã de uma compra ou venda, a exportação do Delta (CSV ou XLSX) ou uma cópia de segurança (JSON).</p>
      <p><label class="btn" style="display:inline-block">Escolher ficheiro<input type="file" data-act="file" accept=".csv,.xlsx,.json,.txt,image/*" hidden></label></p>
      <p class="small muted">Capturas de ecrã: a app lê o texto da imagem neste dispositivo (a imagem não é enviada para lado nenhum) e preenche a transação para confirmares. Funciona com Saxo, eToro, Kraken e a maioria das confirmações de ordens. Também podes colar uma imagem (Ctrl+V).</p>
      <p class="small muted">Transações repetidas são ignoradas, por isso podes importar a mesma exportação várias vezes.</p>
      ${ui.ocr ? `<p class="small"><strong>${esc(ui.ocr)}</strong></p>` : ''}
    </div>
    <div class="panel">
      <strong>Ou cola o texto da confirmação</strong>
      <p class="small muted" style="margin:4px 0 8px">Por exemplo, a notificação da Saxo "Comprou 21 SXRV:xetr Acções @ 1,389.00 comissão 24.27 EUR…".</p>
      <textarea data-receipt-text rows="4" placeholder="Cola aqui o texto"></textarea>
      <div class="bar" style="margin-bottom:0"><button class="primary" data-act="parse-text">Ler texto</button></div>
    </div>
    ${p ? `<div class="note">
      <strong>${esc(p.fileName)}</strong>: ${p.imp.transactions.length} transações, ${Object.keys(p.imp.instruments).length} ativos${p.imp.skipped.length ? `, ${p.imp.skipped.length} linhas ignoradas (${esc(p.imp.skipped.slice(0, 3).join('; '))}…)` : ''}.
      ${p.imp.replace?.length ? `<p class="warn"><strong>Correção:</strong> apaga as ${store.data.transactions.filter((t) => p.imp.replace.includes(t.symbol)).length} transações atuais de ${esc(p.imp.replace.join(', '))} e põe no lugar as ${p.imp.transactions.filter((t) => p.imp.replace.includes(t.symbol)).length} deste ficheiro. As outras transações não mudam.</p>` : ''}
      <div class="bar"><button class="primary" data-act="confirm-import">Importar</button><button data-act="cancel-import">Cancelar</button></div></div>` : ''}
    <h2>Carteira de demonstração</h2>
    <p class="muted small">Uma carteira fictícia de cerca de 33 000 € (ações, ETFs e cripto) para experimentar a app. ${store.data.transactions.length ? 'Como já tens transações, carregá-la aqui ia misturá-la com as tuas: abre a app numa janela privada para a experimentar à parte.' : ''}</p>
    <div class="bar"><button data-act="load-demo" ${store.data.transactions.length ? 'disabled' : ''}>Carregar demonstração</button><a class="btn" href="demo/carteira-demo.json" download="carteira-demo.json">Descarregar ficheiro</a></div>
    <h2>Cópia de segurança</h2>
    <p class="muted small">Os dados ficam só neste browser. Guarda uma cópia de vez em quando, ou para passar para outro dispositivo.</p>
    <div class="bar">
      <button data-act="export">Descarregar cópia (JSON)</button>
      <label class="small"><input type="checkbox" data-act="export-keys"> incluir chaves de API</label>
    </div>
    <h2>Apagar tudo</h2>
    <div class="bar"><button class="danger" data-act="reset">Apagar todos os dados deste dispositivo</button></div>`;
}

function providerStatus(p) {
  const why = unavailableReason(p);
  if (why) return `<span class="badge">${why}</span>`;
  const h = store.cache.health[p.id];
  if (!h) return '<span class="badge">por testar</span>';
  if (h.until && h.until > Date.now()) return `<span class="badge err" title="${esc(h.msg)}">em pausa até ${new Date(h.until).toLocaleTimeString('pt-PT', { hour: '2-digit', minute: '2-digit' })}: ${esc(h.msg)}</span>`;
  if (h.ok) return `<span class="badge ok">ok ${fmtAge(h.ok)}</span>`;
  return `<span class="badge err">${esc(h.msg || 'erro')}</span>`;
}

function viewSources() {
  const s = store.settings;
  const kinds = ['stock', 'crypto', 'fx'];
  return `${settingsTabs('fontes')}
    <p class="muted">Para cada tipo de ativo, a app tenta as fontes por esta ordem. Se uma falhar (ou não tiver o ativo), passa à seguinte; uma fonte que falha fica em pausa uns minutos.</p>
    <h2>Proxy (opcional, recomendado)</h2>
    <div class="form">
      <label class="full">URL do proxy<input data-set="proxy" value="${esc(s.proxy)}" placeholder="https://carteira-proxy.<a-tua-conta>.workers.dev"></label>
      <div class="full small muted">O browser bloqueia pedidos diretos ao Yahoo Finance e ao Stooq (CORS). Um proxy pequeno e grátis no Cloudflare resolve isso: instruções em <a href="https://github.com/CT2HUU/carteira/tree/main/worker" target="_blank" rel="noopener">worker/README.md</a>. Sem proxy, as ações/ETFs usam só as fontes com chave.</div>
      <div class="full"><button data-act="test-proxy" type="button">Testar proxy</button> <span data-proxy-result class="small"></span></div>
    </div>
    ${kinds.map((kind) => `<h2>${KIND_LABEL[kind]}</h2>
      ${s.order[kind].map((id, idx) => {
        const p = PROVIDERS[id];
        const off = !!s.disabled[id];
        return `<div class="prov ${off ? 'off' : ''}">
          <div class="order"><button class="icon" data-act="up" data-kind="${kind}" data-i="${idx}" ${idx === 0 ? 'disabled' : ''} title="Subir">↑</button><button class="icon" data-act="down" data-kind="${kind}" data-i="${idx}" ${idx === s.order[kind].length - 1 ? 'disabled' : ''} title="Descer">↓</button></div>
          <div><div class="title">${idx + 1}. ${esc(p.name)} ${providerStatus(p)}</div><div class="small muted">${esc(p.notes)}</div></div>
          <div style="text-align:right;white-space:nowrap"><label class="small"><input type="checkbox" data-act="toggle" data-id="${id}" ${off ? '' : 'checked'}> ativa</label><br><button class="icon small" data-act="test" data-id="${id}" data-kind="${kind}" type="button">Testar</button></div>
          ${p.needsKey || p.optionalKey ? `<div class="key"><input data-key="${id}" value="${esc(s.keys[id] || '')}" placeholder="Chave de API${p.optionalKey ? ' (opcional)' : ''}" autocomplete="off" spellcheck="false">${p.keyUrl ? ` <a class="small" href="${p.keyUrl}" target="_blank" rel="noopener">obter chave grátis</a>` : ''}</div>` : ''}
          <div class="key small" data-test-result="${id}-${kind}"></div>
        </div>`;
      }).join('')}`).join('')}
    <p class="small muted">As chaves ficam guardadas só neste browser e são enviadas apenas à respetiva fonte.</p>`;
}

// ---------------------------------------------------------------- router

function route() {
  const h = decodeURIComponent(location.hash.replace(/^#\/?/, ''));
  const [page, ...rest] = h.split('/');
  return { page: page || 'carteira', arg: rest.join('/') };
}

function render() {
  setBaseCcy(store.settings.baseCcy);
  const { page, arg } = route();
  const views = {
    carteira: viewPortfolio, transacoes: viewTransactions, importar: viewImport, fontes: viewSources,
    definicoes: () => (arg === 'importar' ? viewImport() : arg === 'fontes' ? viewSources() : viewGeneral()),
    analise: viewAnalysis, observar: viewWatchlist,
    ativo: () => viewInstrument(arg), nova: () => viewTxForm(arg),
  };
  // Não re-renderizar formulários enquanto o utilizador escreve.
  const active = document.activeElement;
  if (active && $app.contains(active) && active.matches('input:not([type=checkbox]),textarea') && ['fontes', 'nova', 'ativo', 'observar', 'definicoes'].includes(page) && $app.dataset.page === page + arg) {
    return;
  }
  $app.dataset.page = page + arg;
  $app.innerHTML = (views[page] || viewPortfolio)();
  document.querySelectorAll('[data-nav]').forEach((a) => a.classList.toggle('active', a.dataset.nav === (page === 'ativo' ? 'carteira' : page === 'nova' ? 'transacoes' : ['importar', 'fontes'].includes(page) ? 'definicoes' : page)));
  applyTheme();
  if (page === 'nova') updateTotalHint();
  mountCharts($app);
  mountGauges($app);
  const pb = document.getElementById('privacy');
  pb.setAttribute('aria-pressed', String(hidden()));
  pb.textContent = hidden() ? '🙈' : '👁';
}

function applyTheme() {
  const t = store.settings.theme;
  if (t === 'light' || t === 'dark') document.documentElement.dataset.theme = t;
  else delete document.documentElement.dataset.theme;
  const bg = getComputedStyle(document.documentElement).getPropertyValue('--panel').trim();
  document.querySelector('meta[name=theme-color]')?.setAttribute('content', bg || '#0d1117');
}
matchMedia('(prefers-color-scheme: light)').addEventListener('change', () => { applyTheme(); mountCharts($app); });

document.getElementById('privacy').addEventListener('click', () => {
  store.settings.hideValues = !store.settings.hideValues;
  store.saveSettings();
});

window.addEventListener('hashchange', () => { window.scrollTo(0, 0); $app.dataset.page = ''; render(); });

// ---------------------------------------------------------------- eventos

$app.addEventListener('click', async (e) => {
  const go = e.target.closest('[data-go]');
  if (go && !e.target.closest('a,button')) { location.hash = go.dataset.go; return; }
  const el = e.target.closest('[data-act]');
  if (!el || el.tagName === 'SELECT' || el.tagName === 'INPUT') return;
  const act = el.dataset.act;
  const s = store.settings;
  if (act === 'refresh') refreshAll(true);
  else if (act === 'parse-text') {
    const text = $app.querySelector('[data-receipt-text]')?.value || '';
    if (!text.trim()) { toast('Cola primeiro o texto.'); return; }
    ui.draft = { ...parseReceipt(text), text, image: null };
    location.hash = '#/nova';
  }
  else if (act === 'type-filter') {
    const set = new Set(ui.types || []);
    if (set.has(el.dataset.t)) set.delete(el.dataset.t); else set.add(el.dataset.t);
    ui.types = set.size === TYPE_FILTERS.length ? [] : [...set];
    render();
  } else if (act === 'type-clear') { ui.types = []; render(); }
  else if (act === 'theme') { s.theme = el.dataset.v; store.saveSettings(); }
  else if (act === 'chart-period') { ui.chartPeriod = el.dataset.p; render(); }
  else if (act === 'asset-period') { ui.assetPeriod = el.dataset.p; render(); }
  else if (act === 'watch' || act === 'unwatch') {
    const w = new Set(store.data.watchlist || []);
    if (act === 'watch') w.add(el.dataset.sym); else w.delete(el.dataset.sym);
    store.data.watchlist = [...w];
    store.saveData();
    if (act === 'watch') refreshAll();
  }
  else if (act === 'up' || act === 'down') {
    const arr = s.order[el.dataset.kind];
    const i = Number(el.dataset.i), j = act === 'up' ? i - 1 : i + 1;
    [arr[i], arr[j]] = [arr[j], arr[i]];
    store.saveSettings();
  } else if (act === 'test') testProvider(el.dataset.id, el.dataset.kind);
  else if (act === 'test-proxy') testProxy();
  else if (act === 'deltx') {
    if (!confirm('Apagar esta transação?')) return;
    store.data.transactions = store.data.transactions.filter((t) => t.id !== el.dataset.id);
    store.saveData();
    toast('Transação apagada.');
    if (el.dataset.back) location.hash = '#/transacoes';
  } else if (act === 'confirm-import') {
    const r = mergeImport(store.data, ui.pendingImport.imp);
    seedSnapshot(ui.pendingImport.imp.snapshot);
    if (ui.pendingImport.imp.demo) store.data.demo = true;
    if (ui.pendingImport.imp.settings && ui.pendingImport.kind === 'backup') {
      const keys = { ...s.keys, ...(ui.pendingImport.imp.settings.keys || {}) };
      Object.assign(s, ui.pendingImport.imp.settings, { keys });
      store.normalizeSettings();
      store.saveSettings();
    }
    ui.pendingImport = null;
    store.saveData();
    toast(`${r.removed ? `${r.removed} transações antigas substituídas. ` : ''}${r.added} transações importadas${r.dup ? `, ${r.dup} repetidas ignoradas` : ''}.`, 5000);
    location.hash = '#/';
    refreshAll(true);
  } else if (act === 'cancel-import') { ui.pendingImport = null; render(); }
  else if (act === 'load-demo') loadDemo();
  else if (act === 'cancel-draft') { ui.draft = null; location.hash = '#/definicoes/importar'; }
  else if (act === 'export') {
    const withKeys = $app.querySelector('[data-act=export-keys]')?.checked;
    const blob = new Blob([JSON.stringify(store.backup(withKeys), null, 1)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `carteira-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  } else if (act === 'reset') {
    if (!confirm('Apagar TODAS as transações, definições e chaves deste dispositivo? Faz primeiro uma cópia de segurança.')) return;
    store.resetAll();
    clearHistory();
    toast('Dados apagados.');
  }
});

$app.addEventListener('change', async (e) => {
  const el = e.target;
  const s = store.settings;
  if (el.dataset.act === 'sort') { ui.sort = el.value; render(); }
  else if (el.dataset.act === 'col') { ui.col = el.value; render(); }
  else if (el.dataset.act === 'broker') { ui.broker = el.value; render(); }
  else if (el.dataset.act === 'closed') { ui.showClosed = el.checked; render(); }
  else if (el.dataset.act === 'toggle') { if (el.checked) delete s.disabled[el.dataset.id]; else s.disabled[el.dataset.id] = true; store.saveSettings(); }
  else if (el.dataset.act === 'file' && el.files[0]) handleFile(el.files[0]);
  else if (el.dataset.key) { s.keys[el.dataset.key] = el.value.trim(); if (!s.keys[el.dataset.key]) delete s.keys[el.dataset.key]; delete store.cache.health[el.dataset.key]; store.saveSettings(); }
  else if (el.dataset.set) {
    const k = el.dataset.set;
    s[k] = k === 'refreshMin' ? Math.max(1, Number(el.value) || 5) : k === 'proxy' ? normalizeProxy(el.value) : k === 'hideValues' ? !!el.value : el.value.trim();
    if (k === 'proxy') el.value = s[k];
    if (k === 'baseCcy') { setBaseCcy(s[k]); setTimeout(() => refreshAll(), 0); }
    if (k === 'proxy') for (const p of Object.values(PROVIDERS)) if (p.cors !== 'yes') delete store.cache.health[p.id];
    store.saveSettings();
  }
});

// "VWRP:LON" -> VWRP.L, Bolsa de Londres, GBP (ao sair do campo do símbolo)
$app.addEventListener('change', (e) => {
  const el = e.target;
  if (el.name !== 'symbol' || !el.form) return;
  const px = parseExchangeSymbol(el.value);
  if (!px) return;
  el.value = px.symbol;
  const mk = el.form.querySelector('[name=market]');
  if (mk) mk.value = px.market;
  const it = el.form.querySelector('[name=itype]');
  if (it && it.value === 'CRYPTO') it.value = 'STOCK';
  const cc = el.form.querySelector('[name=ccy]');
  if (cc && !store.data.instruments[px.symbol]) cc.value = MARKETS[px.market].ccy;
  toast(`Convertido para ${px.symbol} (${MARKETS[px.market].name}).`);
});

$app.addEventListener('input', (e) => {
  if (e.target.dataset.act === 'filter') {
    ui.filter = e.target.value;
    const pos = e.target.selectionStart;
    $app.innerHTML = viewTransactions();
    const inp = $app.querySelector('[data-act=filter]');
    inp.focus(); inp.setSelectionRange(pos, pos);
  }
  if (e.target.form?.dataset.form === 'tx') {
    if (e.target.name === 'symbol') prefillFromSymbol(e.target.form);
    updateTotalHint();
  }
});

$app.addEventListener('submit', (e) => {
  e.preventDefault();
  const f = e.target;
  const fd = Object.fromEntries(new FormData(f));
  if (f.dataset.form === 'instrument') {
    const inst = store.data.instruments[f.dataset.sym];
    inst.name = fd.name.trim() || inst.symbol;
    inst.type = fd.type;
    if (fd.market) inst.market = fd.market;
    inst.currency = (fd.currency || 'EUR').toUpperCase();
    if (fd.preferred) inst.preferred = fd.preferred; else delete inst.preferred;
    inst.overrides = {};
    for (const [k, v] of Object.entries(fd)) if (k.startsWith('ov_') && v.trim()) inst.overrides[k.slice(3)] = v.trim();
    delete store.cache.quotes[inst.symbol];
    store.saveData();
    toast('Guardado.');
    refreshAll(true);
  } else if (f.dataset.form === 'tx') saveTx(f, fd);
  else if (f.dataset.form === 'watch') {
    const itype = fd.itype;
    let market = itype === 'CRYPTO' ? 'CRYPTO' : fd.market === 'CRYPTO' ? 'US' : fd.market;
    let symbol = fd.symbol.trim().toUpperCase();
    const px = itype !== 'CRYPTO' && parseExchangeSymbol(symbol);
    if (px) symbol = px.symbol;
    if (itype === 'CRYPTO') symbol = symbol.replace(/[-/](EUR|USD|USDT)$/, '');
    else if (/\.[A-Z]{1,2}$/.test(symbol)) market = marketFromSymbol(symbol);
    else if (MARKETS[market].suffix) symbol += MARKETS[market].suffix;
    if (!store.data.instruments[symbol]) {
      store.data.instruments[symbol] = { symbol, name: fd.name.trim() || baseTicker(symbol), type: itype, market, currency: MARKETS[market].ccy, exchange: MARKETS[market].name, overrides: {} };
    }
    store.data.watchlist = [...new Set([...(store.data.watchlist || []), symbol])];
    store.saveData();
    toast(`${symbol} adicionado.`);
    refreshAll();
  }
});

function prefillFromSymbol(form) {
  const sym = form.symbol.value.trim().toUpperCase();
  const inst = store.data.instruments[sym];
  if (inst) {
    form.itype.value = inst.type;
    form.market.value = marketOf(inst);
    form.name.value = inst.name;
    form.ccy.value = inst.currency;
  } else if (/\.[A-Z]{1,2}$/.test(sym)) {
    const m = marketFromSymbol(sym);
    form.market.value = m;
    form.ccy.value = MARKETS[m].ccy;
  }
}

function updateTotalHint() {
  const f = $app.querySelector('form[data-form=tx]');
  if (!f) return;
  const out = f.querySelector('[data-total]');
  const gross = Number(f.qty.value) * Number(f.price.value);
  if (!gross) { out.textContent = ''; return; }
  const ccy = (f.ccy.value || 'EUR').toUpperCase();
  const fee = Number(f.fee.value) || 0;
  const feeCcy = (f.feeCcy.value || ccy).toUpperCase();
  let sym = f.symbol.value.trim().toUpperCase() || 'ativo';
  const mk = f.itype.value === 'CRYPTO' ? 'CRYPTO' : f.market.value;
  if (sym !== 'ativo' && mk !== 'CRYPTO' && !/\.[A-Z]{1,2}$/.test(sym) && MARKETS[mk]?.suffix) sym += MARKETS[mk].suffix;
  const sell = f.type.value === 'SELL';
  const part = `${fmtMoney(gross, ccy)} de ${sym}`;
  let txt;
  if (!fee) txt = `Total ${sell ? 'recebido' : 'pago'}: ${fmtMoney(gross, ccy)}`;
  else if (feeCcy === ccy) {
    const total = sell ? gross - fee : gross + fee;
    txt = `Total ${sell ? 'recebido' : 'pago'}: ${fmtMoney(total, ccy)} = ${part} ${sell ? '−' : '+'} comissão ${fmtMoney(fee, ccy)}`;
  } else txt = `${part} ${sell ? '−' : '+'} comissão ${fmtMoney(fee, feeCcy)}`;
  out.textContent = txt;
}

function saveTx(f, fd) {
  const itype = fd.itype;
  let market = itype === 'CRYPTO' ? 'CRYPTO' : fd.market === 'CRYPTO' ? 'US' : fd.market;
  let symbol = fd.symbol.trim().toUpperCase();
  const px = itype !== 'CRYPTO' && parseExchangeSymbol(symbol);
  if (px) { symbol = px.symbol; market = px.market; }
  if (itype === 'CRYPTO') symbol = symbol.replace(/[-/](EUR|USD|USDT)$/, '');
  else if (!/\.[A-Z]{1,2}$/.test(symbol) && MARKETS[market].suffix) symbol += MARKETS[market].suffix;
  else if (/\.[A-Z]{1,2}$/.test(symbol)) market = marketFromSymbol(symbol);
  const qty = Number(fd.qty), price = Number(fd.price);
  if (!(qty > 0) || !(price >= 0)) { toast('Quantidade e preço inválidos.'); return; }
  const ccy = (fd.ccy || 'EUR').toUpperCase();
  const tx = {
    date: new Date(fd.date).toISOString(), type: fd.type, symbol, qty, total: +(qty * price).toFixed(8), ccy,
    fee: Number(fd.fee) || 0, feeCcy: Number(fd.fee) ? (fd.feeCcy || ccy).toUpperCase() : '',
    broker: fd.broker.trim(), notes: fd.notes.trim(), source: 'manual',
  };
  const id = f.dataset.id;
  if (id) {
    const old = store.data.transactions.find((t) => t.id === id);
    // mantém o total original se só mudou a apresentação do preço
    if (old && old.qty === qty && Math.abs(old.total / old.qty - price) < 1e-6) tx.total = old.total;
    Object.assign(old, tx, { id });
  } else {
    const dup = store.data.transactions.find((t) => t.symbol === tx.symbol && t.type === tx.type && Math.abs(t.qty - tx.qty) < 1e-9 && t.date.slice(0, 10) === tx.date.slice(0, 10));
    if (dup && !confirm(`Já existe uma ${tx.type === 'BUY' ? 'compra' : 'venda'} de ${tx.qty} ${tx.symbol} nesse dia. Guardar mesmo assim?`)) return;
    tx.id = txKey(tx) + uid().slice(-4);
    store.data.transactions.push(tx);
  }
  const inst = store.data.instruments[symbol];
  if (!inst) {
    store.data.instruments[symbol] = {
      symbol, name: fd.name.trim() || baseTicker(symbol), type: itype, market, currency: ccy, exchange: MARKETS[market].name, overrides: {},
    };
  } else {
    if (fd.name.trim()) inst.name = fd.name.trim();
    inst.type = itype;
    if (itype !== 'CRYPTO') inst.market = market;
  }
  ui.draft = null;
  store.saveData();
  toast('Transação guardada.');
  location.hash = '#/transacoes';
  refreshAll();
}

async function handleImage(file) {
  try {
    ui.ocr = 'A ler a imagem…'; render();
    const text = await ocrImage(file, (m) => {
      const msg = m.status === 'recognizing text' ? `A ler a imagem… ${Math.round(m.progress * 100)}%` : /load|initializ/.test(m.status) ? 'A preparar o leitor de texto (só demora da primeira vez)…' : ui.ocr;
      if (msg !== ui.ocr) { ui.ocr = msg; render(); }
    });
    const r = parseReceipt(text);
    ui.ocr = '';
    ui.draft = { ...r, text, image: URL.createObjectURL(file) };
    location.hash = '#/nova';
    render();
  } catch (e) {
    ui.ocr = '';
    render();
    toast('Não consegui ler a imagem: ' + e.message, 6000);
  }
}

async function handleFile(file) {
  if (file.type?.startsWith('image/')) return handleImage(file);
  try {
    const imp = await parseFile(file.name, await file.arrayBuffer());
    ui.pendingImport = { fileName: file.name, kind: imp.kind, imp };
    render();
  } catch (e) {
    toast('Não consegui ler o ficheiro: ' + e.message, 6000);
  }
}

document.addEventListener('paste', (e) => {
  const f = [...(e.clipboardData?.files || [])].find((x) => x.type.startsWith('image/'));
  if (f && ['definicoes', 'importar', 'nova', 'transacoes'].includes(route().page)) { e.preventDefault(); handleImage(f); }
});
$app.addEventListener('dragover', (e) => { const d = e.target.closest('[data-drop]'); if (d) { e.preventDefault(); d.classList.add('over'); } });
$app.addEventListener('dragleave', (e) => e.target.closest('[data-drop]')?.classList.remove('over'));
$app.addEventListener('drop', (e) => {
  const d = e.target.closest('[data-drop]');
  if (!d) return;
  e.preventDefault();
  d.classList.remove('over');
  if (e.dataTransfer.files[0]) handleFile(e.dataTransfer.files[0]);
});

// ---------------------------------------------------------------- testes de fontes

const SAMPLES = {
  stock: { symbol: 'AAPL', name: 'Apple', type: 'STOCK', market: 'US', currency: 'USD', overrides: {} },
  crypto: { symbol: 'BTC', name: 'Bitcoin', type: 'CRYPTO', market: 'CRYPTO', currency: 'EUR', overrides: {} },
};

async function testProvider(id, kind) {
  const p = PROVIDERS[id];
  const out = $app.querySelector(`[data-test-result="${id}-${kind}"]`);
  if (p.needsKey && !store.settings.keys[id]) { out.innerHTML = '<span class="warn">Falta a chave.</span>'; return; }
  if (p.cors === 'no' && !store.settings.proxy) { out.innerHTML = '<span class="warn">Esta fonte precisa do proxy.</span>'; return; }
  out.textContent = 'A testar…';
  const ctx = { get: makeGet(), key: store.settings.keys[id] || '' };
  try {
    if (kind === 'fx') {
      const r = await p.fetchFx(['USD', 'GBP'], ctx);
      out.innerHTML = `<span class="up">OK</span>: EUR/USD ${fmtNum(r.USD, 4)} · EUR/GBP ${fmtNum(r.GBP, 4)}`;
    } else {
      // testa com um ativo da carteira que a fonte suporte, ou com um exemplo
      const mine = openInstruments(store.data).filter((i) => (kind === 'crypto') === (i.type === 'CRYPTO') && p.supports(i));
      const sample = mine.find((i) => marketOf(i) !== 'US') || mine[0] || SAMPLES[kind];
      const r = await p.fetchQuotes([sample], ctx);
      const q = r.get(sample.symbol);
      if (!q) throw new Error(r.errors?.[0] || 'sem dados');
      out.innerHTML = `<span class="up">OK</span>: ${esc(sample.symbol)} ${fmtPrice(q.price, q.ccy)} (${new Date(q.time).toLocaleString('pt-PT')})`;
    }
    delete store.cache.health[id];
    store.saveCache();
  } catch (e) {
    out.innerHTML = `<span class="down">Falhou</span>: ${esc(e.message)}`;
  }
}

async function testProxy() {
  const out = $app.querySelector('[data-proxy-result]');
  const field = $app.querySelector('[data-set=proxy]');
  const proxy = normalizeProxy(field?.value || store.settings.proxy);
  if (!proxy) { out.textContent = 'Indica primeiro o endereço do worker.'; return; }
  if (proxy !== store.settings.proxy) { store.settings.proxy = proxy; store.saveSettings(); }
  out.textContent = 'A testar…';
  const say = (ok, msg) => { out.innerHTML = `<span class="${ok ? 'up' : 'down'}">${ok ? 'OK' : 'Falhou'}</span>: ${msg}`; };
  // 1) o endereço responde como o nosso worker?
  let base, ver = 0;
  try {
    base = new URL(proxy.replace('{url}', ''));
    base.search = '';
    const res = await fetch(base.toString(), { cache: 'no-store' });
    const txt = await res.text();
    let j = null;
    try { j = JSON.parse(txt); } catch { /* não é JSON */ }
    if (!j || j.proxy !== 'carteira') {
      const isHello = /hello world/i.test(txt);
      say(false, isHello
        ? 'o worker ainda tem o código de exemplo "Hello World". Em Cloudflare, abre o worker → Edit code, cola o proxy.js e carrega em Deploy.'
        : `o endereço ${esc(base.origin)} não respondeu como o proxy (HTTP ${res.status}). Confirma que copiaste o endereço do worker (termina em .workers.dev) e que colaste a versão mais recente do proxy.js. Resposta: <code>${esc(txt.slice(0, 120))}</code>`);
      return;
    }
    ver = j.version || 0;
  } catch (e) {
    say(false, `não consegui contactar ${esc(base?.origin || proxy)} (${esc(e.message)}). Se configuraste ALLOWED_ORIGINS, confirma que é exatamente ${esc(location.origin)}.`);
    return;
  }
  // 2) o worker consegue falar com o Yahoo?
  try {
    const res = await fetch(proxiedUrl(proxy, 'https://query1.finance.yahoo.com/v8/finance/chart/AAPL?range=1d&interval=1d'), { cache: 'no-store' });
    const txt = await res.text();
    let d = null;
    try { d = JSON.parse(txt); } catch { /* não é JSON */ }
    const pr = d?.chart?.result?.[0]?.meta?.regularMarketPrice;
    if (pr) say(true, `proxy a funcionar. Yahoo AAPL ${fmtPrice(pr, 'USD')}${ver < 4 ? '. Nota: há uma versão nova do proxy.js (datas de pagamento de dividendos da Nasdaq). Cola-a no worker e carrega em Deploy.' : ''}`);
    else say(false, `o proxy está a funcionar, mas o Yahoo recusou o pedido (HTTP ${res.status}). As ações passam para as outras fontes. Resposta: <code>${esc(txt.slice(0, 160))}</code>`);
  } catch (e) {
    say(false, esc(e.message));
  }
}

// ---------------------------------------------------------------- arranque

// Ao abrir, começa com os valores ocultos (a não ser que o utilizador prefira o último estado).
if (store.settings.hideOnOpen !== 'last' && !store.settings.hideValues) { store.settings.hideValues = true; store.saveSettings(); }
store.on(render);
render();
refreshAll();

if ('serviceWorker' in navigator && location.protocol === 'https:') {
  navigator.serviceWorker.register('sw.js').then((reg) => reg.update()).catch(() => {});
  // quando uma versão nova do service worker assume o controlo, recarrega uma vez
  let reloaded = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => { if (!reloaded && navigator.serviceWorker.controller) { reloaded = true; location.reload(); } });
}
