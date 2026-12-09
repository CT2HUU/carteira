import { store } from './store.js';
import { PROVIDERS } from './providers.js';
import { refreshQuotes, refreshFx, ensureFxHistory, rate, trail, unavailableReason, makeGet, proxiedUrl } from './quotes.js';
import { computePortfolio, neededCurrencies, openInstruments } from './portfolio.js';
import { parseFile, mergeImport, txKey } from './importers.js';
import { MARKETS, marketFromSymbol, marketOf, baseTicker } from './markets.js';
import { fmtMoney, fmtNum, fmtPrice, fmtPct, fmtDate, fmtAge, esc, uid } from './util.js';

const $app = document.getElementById('app');
const ui = { busy: false, lastRefresh: 0, showClosed: false, sort: 'value', pendingImport: null, filter: '' };

const KIND_LABEL = { stock: 'Ações e ETFs', crypto: 'Cripto', fx: 'Câmbios (base EUR)' };
const TYPE_LABEL = { STOCK: 'Ação', FUND: 'ETF/Fundo', CRYPTO: 'Cripto' };
const pnlClass = (v) => (v > 0 ? 'up' : v < 0 ? 'down' : '');

function toast(msg, ms = 3000) {
  const t = document.getElementById('toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toast.t);
  toast.t = setTimeout(() => t.classList.remove('show'), ms);
}

// ---------------------------------------------------------------- atualização de cotações

async function refreshAll(force = false) {
  if (ui.busy) return;
  ui.busy = true; render();
  try {
    const insts = openInstruments(store.data);
    await refreshQuotes(insts, { force });
    const ccys = neededCurrencies(store.data, store.cache.quotes);
    await refreshFx(ccys, { force });
    if (store.settings.costFx === 'historical' && store.data.transactions.length) {
      const first = store.data.transactions.reduce((m, t) => (t.date < m ? t.date : m), '9999').slice(0, 10);
      await ensureFxHistory(ccys, first);
    }
    ui.lastRefresh = Date.now();
  } catch (e) {
    toast('Erro ao atualizar: ' + e.message);
  } finally {
    ui.busy = false; render();
  }
}

setInterval(() => {
  if (document.visibilityState !== 'visible') return;
  if (Date.now() - ui.lastRefresh > store.settings.refreshMin * 60000) refreshAll();
}, 30000);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && Date.now() - ui.lastRefresh > store.settings.refreshMin * 60000) refreshAll();
});

// ---------------------------------------------------------------- vistas

function viewPortfolio() {
  const { holdings, totals } = computePortfolio(store.data, { quotes: store.cache.quotes, rate, costFx: store.settings.costFx });
  if (!store.data.transactions.length) {
    return `<h1>Carteira</h1>
      <div class="note">Ainda não há transações. <a href="#/importar">Importa a exportação do Delta</a> (CSV ou XLSX) ou uma cópia de segurança, ou <a href="#/nova">adiciona uma transação</a>.</div>`;
  }
  const ttl = store.settings.refreshMin * 60000;
  let list = holdings.filter((h) => ui.showClosed || !h.closed);
  const sorters = {
    value: (a, b) => (b.valueEUR ?? -1) - (a.valueEUR ?? -1),
    pl: (a, b) => (b.plEUR ?? -Infinity) - (a.plEUR ?? -Infinity),
    plPct: (a, b) => (b.plPct ?? -Infinity) - (a.plPct ?? -Infinity),
    day: (a, b) => (b.dayPct ?? -Infinity) - (a.dayPct ?? -Infinity),
    symbol: (a, b) => a.symbol.localeCompare(b.symbol),
  };
  list = list.sort(sorters[ui.sort] || sorters.value);
  const closedCount = holdings.filter((h) => h.closed).length;
  const fxInfo = store.cache.fx ? Object.entries(store.cache.fx.rates).map(([c, r]) => `EUR/${c} ${fmtNum(r, 4)}`).join(' · ') : '';

  const rows = list.map((h) => {
    const q = h.quote;
    const stale = q && Date.now() - q.fetchedAt > ttl * 3;
    const ccy = h.inst.currency;
    return `<tr class="click" data-go="#/ativo/${encodeURIComponent(h.symbol)}">
      <td><div class="sym">${esc(h.symbol)}${q ? `<span class="badge hide-sm${stale ? ' stale' : ''}" title="Fonte: ${esc(PROVIDERS[q.source]?.name || q.source)} · cotação de ${new Date(q.time).toLocaleString('pt-PT')}">${esc(PROVIDERS[q.source]?.name || q.source)}</span>` : (h.closed ? '<span class="badge">fechada</span>' : '<span class="badge err">sem cotação</span>')}</div>
        <div class="name">${esc(h.inst.name)}</div>
        <div class="small only-sm">${h.priceLocal != null ? fmtPrice(h.priceLocal, ccy) : ''} <span class="${pnlClass(h.dayPct)}">${h.dayPct != null ? fmtPct(h.dayPct) : ''}</span></div></td>
      <td class="num hide-sm">${fmtNum(h.qty, 8)}</td>
      <td class="num hide-sm">${h.priceLocal != null ? fmtPrice(h.priceLocal, ccy) : '—'}<div class="small ${pnlClass(h.dayPct)}">${h.dayPct != null ? fmtPct(h.dayPct) : ''}</div></td>
      <td class="num hide-sm">${h.avgLocal != null ? fmtPrice(h.avgLocal, ccy) : '—'}</td>
      <td class="num">${h.closed ? '—' : fmtMoney(h.valueEUR)}<div class="small muted hide-sm">${ccy !== 'EUR' && h.valueLocal != null ? fmtMoney(h.valueLocal, ccy) : ''}</div></td>
      <td class="num ${pnlClass(h.closed ? h.realizedEUR : h.plEUR)}">${h.closed ? fmtMoney(h.realizedEUR) + '<div class="small">realizado</div>' : `${fmtMoney(h.plEUR)}<div class="small">${fmtPct(h.plPct)}</div>`}</td>
      <td class="num hide-sm">${h.weight != null ? `${fmtPct(h.weight).replace('+', '')}<span class="weight"><i style="width:${(h.weight * 100).toFixed(1)}%"></i></span>` : ''}</td>
    </tr>`;
  }).join('');

  return `<h1>Carteira</h1>
    <div class="cards">
      <div class="card"><div class="label">Valor atual</div><div class="value">${fmtMoney(totals.valueEUR)}</div><div class="sub muted">${holdings.filter((h) => !h.closed).length} posições</div></div>
      <div class="card"><div class="label">Investido</div><div class="value">${fmtMoney(totals.costEUR)}</div><div class="sub muted">comissões ${fmtMoney(totals.feesEUR)}</div></div>
      <div class="card"><div class="label">Ganho/perda</div><div class="value ${pnlClass(totals.plEUR)}">${fmtMoney(totals.plEUR)}</div><div class="sub ${pnlClass(totals.plEUR)}">${fmtPct(totals.plPct)}</div></div>
      <div class="card"><div class="label">Hoje</div><div class="value ${pnlClass(totals.dayEUR)}">${fmtMoney(totals.dayEUR)}</div><div class="sub ${pnlClass(totals.dayEUR)}">${fmtPct(totals.dayPct)}</div></div>
    </div>
    ${totals.missingQuotes ? `<div class="note warn">${totals.missingQuotes} posição(ões) sem cotação, por isso não entram nos totais. Vê <a href="#/fontes">Fontes</a> (precisas do proxy ou de uma chave para ações/ETFs).</div>` : ''}
    <div class="bar">
      <button class="primary" data-act="refresh" ${ui.busy ? 'disabled' : ''}>${ui.busy ? 'A atualizar…' : 'Atualizar'}</button>
      <span class="small muted">Atualizado ${fmtAge(ui.lastRefresh || Math.max(0, ...Object.values(store.cache.quotes).map((q) => q.fetchedAt)))}</span>
      <span class="grow"></span>
      <select data-act="sort" style="width:auto">
        ${[['value', 'Ordenar: valor'], ['pl', 'G/P €'], ['plPct', 'G/P %'], ['day', 'Hoje %'], ['symbol', 'Símbolo']].map(([v, l]) => `<option value="${v}" ${ui.sort === v ? 'selected' : ''}>${l}</option>`).join('')}
      </select>
      ${closedCount ? `<label class="small"><input type="checkbox" data-act="closed" ${ui.showClosed ? 'checked' : ''}> fechadas (${closedCount})</label>` : ''}
      <a class="btn" href="#/nova">+ Transação</a>
    </div>
    <div class="table-wrap"><table>
      <thead><tr><th>Ativo</th><th class="num hide-sm">Qtd</th><th class="num hide-sm">Preço</th><th class="num hide-sm">Preço médio</th><th class="num">Valor</th><th class="num">G/P</th><th class="num hide-sm">Peso</th></tr></thead>
      <tbody>${rows}</tbody>
    </table></div>
    <p class="small muted">Valores em EUR. Custo em EUR ${store.settings.costFx === 'historical' ? 'ao câmbio da data de cada compra (BCE)' : 'ao câmbio atual'}. ${esc(fxInfo)}${totals.realizedEUR ? ` · Realizado: ${fmtMoney(totals.realizedEUR)}` : ''}</p>`;
}

function viewInstrument(sym) {
  const inst = store.data.instruments[sym];
  if (!inst) return `<p>Ativo não encontrado. <a href="#/">Voltar</a></p>`;
  const { holdings } = computePortfolio(store.data, { quotes: store.cache.quotes, rate, costFx: store.settings.costFx });
  const h = holdings.find((x) => x.symbol === sym);
  const q = store.cache.quotes[sym];
  const t = trail.get(sym) || [];
  const txs = store.data.transactions.filter((x) => x.symbol === sym).sort((a, b) => b.date.localeCompare(a.date));
  const ovKeys = inst.type === 'CRYPTO' ? ['coingecko', 'kraken', 'binance', 'coinbase', 'yahoo'] : ['yahoo', 'twelvedata', 'eodhd', 'alphavantage', 'finnhub', 'stooq'];
  return `<p><a href="#/">← Carteira</a></p>
    <h1>${esc(sym)} <span class="muted small">${esc(inst.name)}</span></h1>
    <div class="cards">
      <div class="card"><div class="label">Quantidade</div><div class="value">${fmtNum(h?.qty, 8)}</div><div class="sub muted">preço médio ${fmtPrice(h?.avgLocal, inst.currency)}</div></div>
      <div class="card"><div class="label">Cotação</div><div class="value">${q ? fmtPrice(q.price, q.ccy) : '—'}</div><div class="sub muted">${q ? `${esc(PROVIDERS[q.source]?.name || q.source)} · ${new Date(q.time).toLocaleString('pt-PT')}` : 'sem cotação'}</div></div>
      <div class="card"><div class="label">Valor</div><div class="value">${fmtMoney(h?.valueEUR)}</div><div class="sub muted">custo ${fmtMoney(h?.costEUR)}</div></div>
      <div class="card"><div class="label">Ganho/perda</div><div class="value ${pnlClass(h?.plEUR)}">${fmtMoney(h?.plEUR)}</div><div class="sub ${pnlClass(h?.plEUR)}">${fmtPct(h?.plPct)}${h?.realizedEUR ? ` · realizado ${fmtMoney(h.realizedEUR)}` : ''}</div></div>
    </div>
    ${t.length ? `<p class="small muted">Última tentativa: ${t.map((x) => `${esc(PROVIDERS[x.provider]?.name)} ${x.ok ? '✓' : '✗ ' + esc(x.error)}`).join(' → ')}</p>` : ''}
    <h2>Dados do ativo</h2>
    <form class="form" data-form="instrument" data-sym="${esc(sym)}">
      <label class="full">Nome<input name="name" value="${esc(inst.name)}"></label>
      <label>Classe<select name="type">${Object.entries(TYPE_LABEL).map(([k, v]) => `<option value="${k}" ${inst.type === k ? 'selected' : ''}>${v}</option>`).join('')}</select></label>
      ${inst.type !== 'CRYPTO' ? `<label>Mercado<select name="market">${Object.entries(MARKETS).filter(([k]) => k !== 'CRYPTO').map(([k, v]) => `<option value="${k}" ${marketOf(inst) === k ? 'selected' : ''}>${v.name}</option>`).join('')}</select></label>` : ''}
      <label>Moeda<input name="currency" value="${esc(inst.currency)}" maxlength="3"></label>
      <div class="full small muted">Símbolo noutras fontes (deixa vazio para automático):</div>
      ${ovKeys.map((k) => `<label>${esc(PROVIDERS[k].name)}<input name="ov_${k}" value="${esc(inst.overrides?.[k] || '')}" placeholder="auto"></label>`).join('')}
      <div class="full"><button class="primary">Guardar</button></div>
    </form>
    <h2>Transações</h2>
    ${txTable(txs)}`;
}

function txTable(txs) {
  if (!txs.length) return '<p class="muted">Sem transações.</p>';
  return `<div class="table-wrap"><table>
    <thead><tr><th>Data</th><th>Ativo</th><th>Tipo</th><th class="num">Qtd</th><th class="num hide-sm">Preço</th><th class="num">Total</th><th class="num hide-sm">Comissão</th><th></th></tr></thead>
    <tbody>${txs.map((t) => `<tr>
      <td>${fmtDate(t.date)}</td>
      <td><a href="#/ativo/${encodeURIComponent(t.symbol)}" class="sym">${esc(t.symbol)}</a>${t.broker ? `<div class="name">${esc(t.broker)}</div>` : ''}</td>
      <td>${t.type === 'BUY' ? 'Compra' : '<span class="down">Venda</span>'}</td>
      <td class="num">${fmtNum(t.qty, 8)}</td>
      <td class="num hide-sm">${fmtPrice(t.total / t.qty, t.ccy)}</td>
      <td class="num">${fmtMoney(t.total, t.ccy)}</td>
      <td class="num hide-sm">${t.fee ? fmtMoney(t.fee, t.feeCcy || t.ccy) : ''}</td>
      <td class="num"><a class="btn icon" href="#/nova/${encodeURIComponent(t.id)}" title="Editar">✎</a> <button class="icon danger" data-act="deltx" data-id="${esc(t.id)}" title="Apagar">✕</button></td>
    </tr>`).join('')}</tbody></table></div>`;
}

function viewTransactions() {
  const f = ui.filter.trim().toUpperCase();
  const txs = store.data.transactions.filter((t) => !f || t.symbol.includes(f) || (t.broker || '').toUpperCase().includes(f))
    .sort((a, b) => b.date.localeCompare(a.date));
  return `<h1>Transações <span class="muted small">${store.data.transactions.length}</span></h1>
    <div class="bar"><input data-act="filter" placeholder="Filtrar por símbolo ou corretora" value="${esc(ui.filter)}" style="max-width:320px"><span class="grow"></span><a class="btn" href="#/nova">+ Transação</a></div>
    ${txTable(txs)}`;
}

function viewTxForm(id) {
  const tx = id ? store.data.transactions.find((t) => t.id === id) : null;
  const inst = tx ? store.data.instruments[tx.symbol] : null;
  const now = new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  const local = tx ? new Date(new Date(tx.date).getTime() - new Date(tx.date).getTimezoneOffset() * 60000).toISOString().slice(0, 16) : now;
  const syms = Object.keys(store.data.instruments).sort();
  return `<p><a href="#/transacoes">← Transações</a></p>
    <h1>${tx ? 'Editar transação' : 'Nova transação'}</h1>
    <form class="form" data-form="tx" data-id="${esc(id || '')}">
      <label>Tipo<select name="type"><option value="BUY" ${tx?.type !== 'SELL' ? 'selected' : ''}>Compra</option><option value="SELL" ${tx?.type === 'SELL' ? 'selected' : ''}>Venda</option></select></label>
      <label>Data e hora<input type="datetime-local" name="date" value="${local}" required></label>
      <label>Símbolo<input name="symbol" list="syms" value="${esc(tx?.symbol || '')}" placeholder="ex.: SXRV.DE, AAPL, BTC" required autocapitalize="characters"></label>
      <datalist id="syms">${syms.map((s) => `<option value="${esc(s)}">${esc(store.data.instruments[s].name)}</option>`).join('')}</datalist>
      <label>Classe<select name="itype">${Object.entries(TYPE_LABEL).map(([k, v]) => `<option value="${k}" ${(inst?.type || 'STOCK') === k ? 'selected' : ''}>${v}</option>`).join('')}</select></label>
      <label>Mercado<select name="market">${Object.entries(MARKETS).map(([k, v]) => `<option value="${k}" ${(inst ? marketOf(inst) : 'US') === k ? 'selected' : ''}>${v.name}</option>`).join('')}</select></label>
      <label class="full">Nome<input name="name" value="${esc(inst?.name || '')}" placeholder="ex.: iShares NASDAQ 100 UCITS ETF (opcional)"></label>
      <label>Quantidade<input name="qty" type="number" step="any" min="0" value="${tx?.qty ?? ''}" required></label>
      <label>Preço unitário<input name="price" type="number" step="any" min="0" value="${tx ? +(tx.total / tx.qty).toFixed(8) : ''}" required></label>
      <label>Moeda<input name="ccy" value="${esc(tx?.ccy || 'EUR')}" maxlength="3" required></label>
      <label>Comissão<input name="fee" type="number" step="any" min="0" value="${tx?.fee || ''}"></label>
      <label>Moeda da comissão<input name="feeCcy" value="${esc(tx?.feeCcy || '')}" maxlength="3" placeholder="igual"></label>
      <label>Corretora<input name="broker" value="${esc(tx?.broker || '')}" placeholder="ex.: Saxo"></label>
      <label class="full">Notas<input name="notes" value="${esc(tx?.notes || '')}"></label>
      <div class="full small muted" data-total></div>
      <div class="full"><button class="primary">Guardar</button></div>
    </form>`;
}

function viewImport() {
  const p = ui.pendingImport;
  return `<h1>Importar e exportar</h1>
    <div class="drop" data-drop>
      <p><strong>Arrasta para aqui</strong> a exportação do Delta (CSV ou XLSX) ou uma cópia de segurança (JSON).</p>
      <p><label class="btn" style="display:inline-block">Escolher ficheiro<input type="file" data-act="file" accept=".csv,.xlsx,.json,.txt" hidden></label></p>
      <p class="small muted">Transações repetidas são ignoradas, por isso podes importar a mesma exportação várias vezes.</p>
    </div>
    ${p ? `<div class="note">
      <strong>${esc(p.fileName)}</strong>: ${p.imp.transactions.length} transações, ${Object.keys(p.imp.instruments).length} ativos${p.imp.skipped.length ? `, ${p.imp.skipped.length} linhas ignoradas (${esc(p.imp.skipped.slice(0, 3).join('; '))}…)` : ''}.
      <div class="bar"><button class="primary" data-act="confirm-import">Importar</button><button data-act="cancel-import">Cancelar</button></div></div>` : ''}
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
  return `<h1>Fontes de dados</h1>
    <p class="muted">Para cada tipo de ativo, a app tenta as fontes por esta ordem. Se uma falhar (ou não tiver o ativo), passa à seguinte; uma fonte que falha fica em pausa uns minutos.</p>
    <h2>Proxy (opcional, recomendado)</h2>
    <div class="form">
      <label class="full">URL do proxy<input data-set="proxy" value="${esc(s.proxy)}" placeholder="https://carteira-proxy.<a-tua-conta>.workers.dev/?url={url}"></label>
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
    <h2>Opções</h2>
    <div class="form">
      <label>Atualizar a cada (minutos)<input type="number" min="1" max="120" data-set="refreshMin" value="${s.refreshMin}"></label>
      <label>Custo em EUR<select data-set="costFx"><option value="historical" ${s.costFx === 'historical' ? 'selected' : ''}>câmbio da data de compra</option><option value="current" ${s.costFx === 'current' ? 'selected' : ''}>câmbio atual</option></select></label>
    </div>
    <p class="small muted">As chaves ficam guardadas só neste browser e são enviadas apenas à respetiva fonte.</p>`;
}

// ---------------------------------------------------------------- router

function route() {
  const h = decodeURIComponent(location.hash.replace(/^#\/?/, ''));
  const [page, ...rest] = h.split('/');
  return { page: page || 'carteira', arg: rest.join('/') };
}

function render() {
  const { page, arg } = route();
  const views = {
    carteira: viewPortfolio, transacoes: viewTransactions, importar: viewImport, fontes: viewSources,
    ativo: () => viewInstrument(arg), nova: () => viewTxForm(arg),
  };
  // Não re-renderizar formulários enquanto o utilizador escreve.
  const active = document.activeElement;
  if (active && $app.contains(active) && active.matches('input:not([type=checkbox]),textarea') && ['fontes', 'nova', 'ativo'].includes(page) && $app.dataset.page === page + arg) {
    return;
  }
  $app.dataset.page = page + arg;
  $app.innerHTML = (views[page] || viewPortfolio)();
  document.querySelectorAll('[data-nav]').forEach((a) => a.classList.toggle('active', a.dataset.nav === (page === 'ativo' ? 'carteira' : page === 'nova' ? 'transacoes' : page)));
  if (page === 'nova') updateTotalHint();
}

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
  } else if (act === 'confirm-import') {
    const r = mergeImport(store.data, ui.pendingImport.imp);
    if (ui.pendingImport.imp.settings && ui.pendingImport.kind === 'backup') {
      const keys = { ...s.keys, ...(ui.pendingImport.imp.settings.keys || {}) };
      Object.assign(s, ui.pendingImport.imp.settings, { keys });
      store.normalizeSettings();
      store.saveSettings();
    }
    ui.pendingImport = null;
    store.saveData();
    toast(`${r.added} transações importadas${r.dup ? `, ${r.dup} repetidas ignoradas` : ''}.`, 5000);
    location.hash = '#/';
    refreshAll(true);
  } else if (act === 'cancel-import') { ui.pendingImport = null; render(); }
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
    toast('Dados apagados.');
  }
});

$app.addEventListener('change', async (e) => {
  const el = e.target;
  const s = store.settings;
  if (el.dataset.act === 'sort') { ui.sort = el.value; render(); }
  else if (el.dataset.act === 'closed') { ui.showClosed = el.checked; render(); }
  else if (el.dataset.act === 'toggle') { if (el.checked) delete s.disabled[el.dataset.id]; else s.disabled[el.dataset.id] = true; store.saveSettings(); }
  else if (el.dataset.act === 'file' && el.files[0]) handleFile(el.files[0]);
  else if (el.dataset.key) { s.keys[el.dataset.key] = el.value.trim(); if (!s.keys[el.dataset.key]) delete s.keys[el.dataset.key]; delete store.cache.health[el.dataset.key]; store.saveSettings(); }
  else if (el.dataset.set) {
    const k = el.dataset.set;
    s[k] = k === 'refreshMin' ? Math.max(1, Number(el.value) || 5) : el.value.trim();
    if (k === 'proxy') for (const p of Object.values(PROVIDERS)) if (p.cors !== 'yes') delete store.cache.health[p.id];
    store.saveSettings();
  }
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
    inst.overrides = {};
    for (const [k, v] of Object.entries(fd)) if (k.startsWith('ov_') && v.trim()) inst.overrides[k.slice(3)] = v.trim();
    delete store.cache.quotes[inst.symbol];
    store.saveData();
    toast('Guardado.');
    refreshAll(true);
  } else if (f.dataset.form === 'tx') saveTx(f, fd);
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
  const total = Number(f.qty.value) * Number(f.price.value);
  f.querySelector('[data-total]').textContent = total ? `Total: ${fmtMoney(total, (f.ccy.value || 'EUR').toUpperCase())}${f.fee.value ? ` + comissão ${fmtMoney(Number(f.fee.value), (f.feeCcy.value || f.ccy.value || 'EUR').toUpperCase())}` : ''}` : '';
}

function saveTx(f, fd) {
  const itype = fd.itype;
  let market = itype === 'CRYPTO' ? 'CRYPTO' : fd.market === 'CRYPTO' ? 'US' : fd.market;
  let symbol = fd.symbol.trim().toUpperCase();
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
  store.saveData();
  toast('Transação guardada.');
  location.hash = '#/transacoes';
  refreshAll();
}

async function handleFile(file) {
  try {
    const imp = await parseFile(file.name, await file.arrayBuffer());
    ui.pendingImport = { fileName: file.name, kind: imp.kind, imp };
    render();
  } catch (e) {
    toast('Não consegui ler o ficheiro: ' + e.message, 6000);
  }
}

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
  const proxy = store.settings.proxy;
  if (!proxy) { out.textContent = 'Indica primeiro o URL.'; return; }
  out.textContent = 'A testar…';
  try {
    const res = await fetch(proxiedUrl(proxy, 'https://query1.finance.yahoo.com/v8/finance/chart/AAPL?range=1d&interval=1d'));
    const d = await res.json();
    const pr = d?.chart?.result?.[0]?.meta?.regularMarketPrice;
    out.innerHTML = pr ? `<span class="up">OK</span>: Yahoo AAPL ${fmtPrice(pr, 'USD')}` : `<span class="down">Resposta inesperada</span> (HTTP ${res.status})`;
  } catch (e) {
    out.innerHTML = `<span class="down">Falhou</span>: ${esc(e.message)}`;
  }
}

// ---------------------------------------------------------------- arranque

store.on(render);
render();
refreshAll();

if ('serviceWorker' in navigator && location.protocol === 'https:') {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}
