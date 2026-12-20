// Gráfico de linhas em SVG, sem dependências: marca o mínimo e o máximo do período e
// mostra uma linha vertical com tooltip ao passar o dedo/rato.

import { fmtDate } from './util.js';

const charts = new Map();
let seq = 0;
const NS = 'http://www.w3.org/2000/svg';

// spec: { days: [...], series: [{ name, values, role: 'main'|'ref' }], fmt: (v) => string, fmtAxis?, minmax: true, hideAxis?: bool }
export function chartHtml(spec, height = 240) {
  const id = 'ch' + ++seq;
  charts.set(id, spec);
  const evKeys = spec.events?.length
    ? [...new Set(spec.events.map((e) => e.kind))].map((k) => `<span><i class="evkey ${k}"></i>${k === 'sell' ? 'Venda' : k === 'mixed' ? 'Compra e venda' : 'Compra'}</span>`).join('')
    : '';
  const legend = spec.series.length > 1 || evKeys
    ? `<div class="legend">${spec.series.length > 1 ? spec.series.map((s) => `<span><i class="key ${s.role}${spec.signed && s.role === 'main' ? ' signed' : ''}"></i>${s.name}</span>`).join('') : ''}${evKeys}</div>`
    : '';
  return `${legend}<div class="chart" data-chart="${id}" style="height:${height}px"></div>`;
}

export function mountCharts(root) {
  for (const el of root.querySelectorAll('[data-chart]')) {
    const spec = charts.get(el.dataset.chart);
    if (spec) draw(el, spec);
  }
  if (charts.size > 50) charts.clear();
}

function el(tag, attrs = {}, parent) {
  const e = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  if (parent) parent.appendChild(e);
  return e;
}

function niceTicks(min, max, n = 4) {
  const span = max - min || Math.abs(max) || 1;
  const step0 = span / n;
  const mag = 10 ** Math.floor(Math.log10(step0));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= step0) || step0;
  const out = [];
  for (let v = Math.ceil(min / step) * step; v <= max + 1e-9; v += step) out.push(+v.toFixed(10));
  return out;
}

function draw(host, spec) {
  host.innerHTML = '';
  const W = host.clientWidth || 600, H = host.clientHeight || 240;
  const n = spec.days.length;
  if (n < 2) { host.innerHTML = '<p class="muted small">Sem histórico suficiente para este período.</p>'; return; }
  const m = { l: 6, r: spec.hideAxis ? 8 : 64, t: 26, b: 22 };
  const all = spec.series.flatMap((s) => s.values).filter((v) => v != null && isFinite(v));
  if (spec.signed && spec.baseline != null) all.push(spec.baseline);
  const fx = spec.fmtX || fmtDate;
  const ftip = spec.fmtTip || fx;
  let lo = Math.min(...all), hi = Math.max(...all);
  const pad = (hi - lo) * 0.14 || Math.abs(hi) * 0.05 || 1;
  lo -= pad; hi += pad;
  const x = (i) => m.l + (i / (n - 1)) * (W - m.l - m.r);
  const y = (v) => m.t + (1 - (v - lo) / (hi - lo)) * (H - m.t - m.b);

  const svg = el('svg', { width: W, height: H, viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': spec.title || 'Gráfico' }, host);

  // grelha e eixo Y (à direita)
  for (const t of niceTicks(lo, hi)) {
    el('line', { x1: m.l, x2: W - m.r, y1: y(t), y2: y(t), class: 'grid' }, svg);
    if (!spec.hideAxis) {
      const tx = el('text', { x: W - m.r + 6, y: y(t) + 4, class: 'axis' }, svg);
      tx.textContent = (spec.fmtAxis || spec.fmt)(t);
    }
  }
  // eixo X: 4 datas
  const nx = W < 520 ? 3 : 4;
  const xt = Array.from({ length: nx }, (_, k) => Math.round((k * (n - 1)) / (nx - 1)));
  xt.forEach((i, k) => {
    const tx = el('text', { x: x(i), y: H - 6, class: 'axis', 'text-anchor': k === 0 ? 'start' : k === nx - 1 ? 'end' : 'middle' }, svg);
    tx.textContent = fx(spec.days[i]);
  });

  // série principal colorida: verde acima da referência (investido ou 0%), vermelho abaixo
  const mainS = spec.series.find((s) => s.role === 'main') || spec.series[0];
  const refS = spec.series.find((s) => s.role === 'ref');
  const refAt = (i) => (refS ? refS.values[i] : spec.baseline ?? 0);
  const sign = (i) => Math.sign((mainS.values[i] ?? 0) - (refAt(i) ?? 0));
  if (spec.signed) {
    if (spec.baseline != null && !refS) el('line', { x1: m.l, x2: W - m.r, y1: y(spec.baseline), y2: y(spec.baseline), class: 'zero' }, svg);
    if (refS) drawLine(refS.values, 'line ref');
    // divide a linha em troços do mesmo sinal, com o ponto exato de cruzamento
    const runs = [];
    let cur = null;
    const push = (sg, px, pv, pr) => {
      if (!cur || cur.sg !== sg) { const last = cur?.pts[cur.pts.length - 1]; cur = { sg, pts: last ? [last] : [] }; runs.push(cur); }
      cur.pts.push([px, pv, pr]);
    };
    for (let i = 0; i < n; i++) {
      const v = mainS.values[i], r = refAt(i);
      if (v == null || r == null) continue;
      if (i > 0 && cur) {
        const v0 = mainS.values[i - 1], r0 = refAt(i - 1);
        const d0 = v0 - r0, d1 = v - r;
        if (d0 * d1 < 0) {
          const t = d0 / (d0 - d1);
          const px = x(i - 1) + t * (x(i) - x(i - 1)), pv = v0 + t * (v - v0), pr = r0 + t * (r - r0);
          cur.pts.push([px, pv, pr]);
          cur = { sg: Math.sign(d1), pts: [[px, pv, pr]] }; runs.push(cur);
        }
      }
      push(cur ? (Math.sign(v - r) || cur.sg) : (Math.sign(v - r) || 1), x(i), v, r);
    }
    for (const run of runs) {
      const cls = run.sg < 0 ? 'down' : 'up';
      const top = run.pts.map(([px, pv]) => `${px.toFixed(1)},${y(pv).toFixed(1)}`);
      const bottom = run.pts.slice().reverse().map(([px, , pr]) => `${px.toFixed(1)},${y(pr).toFixed(1)}`);
      el('path', { d: `M${top.join('L')}L${bottom.join('L')}Z`, class: 'band ' + cls }, svg);
      el('path', { d: `M${top.join('L')}`, class: 'line main ' + cls }, svg);
    }
  }
  function drawLine(values, cls) {
    let d = '';
    values.forEach((v, i) => { if (v != null && isFinite(v)) d += (d ? 'L' : 'M') + x(i).toFixed(1) + ',' + y(v).toFixed(1); });
    el('path', { d, class: cls }, svg);
    return d;
  }

  // linhas (modo simples)
  if (!spec.signed) spec.series.forEach((s) => {
    let d = '';
    s.values.forEach((v, i) => { if (v != null && isFinite(v)) d += (d ? 'L' : 'M') + x(i).toFixed(1) + ',' + y(v).toFixed(1); });
    if (s.role === 'main') {
      el('path', { d: `${d}L${x(n - 1).toFixed(1)},${H - m.b}L${x(0).toFixed(1)},${H - m.b}Z`, class: 'area' }, svg);
    }
    el('path', { d, class: 'line ' + s.role }, svg);
  });

  // mínimo e máximo da série principal
  const main = spec.series.find((s) => s.role === 'main') || spec.series[0];
  if (spec.minmax !== false) {
    let iMin = -1, iMax = -1;
    main.values.forEach((v, i) => {
      if (v == null || !isFinite(v)) return;
      if (iMin < 0 || v < main.values[iMin]) iMin = i;
      if (iMax < 0 || v > main.values[iMax]) iMax = i;
    });
    for (const [i, kind] of [[iMax, 'Máx'], [iMin, 'Mín']]) {
      if (i < 0) continue;
      const cx = x(i), cy = y(main.values[i]);
      el('circle', { cx, cy, r: 4.5, class: 'mm ' + (spec.signed ? (sign(i) < 0 ? 'down' : 'up') : '') }, svg);
      const anchor = cx < W * 0.2 ? 'start' : cx > (W - m.r) * 0.8 ? 'end' : 'middle';
      const below = cy + 18, above = cy - 10;
      const ty = kind === 'Máx' ? (above >= 12 ? above : below) : (below <= H - m.b - 2 ? below : above);
      const t = el('text', { x: cx, y: ty, 'text-anchor': anchor, class: 'mmlabel' }, svg);
      const a = el('tspan', { class: 'strong' }, t);
      a.textContent = `${kind} ${spec.fmt(main.values[i])}`;
      const b = el('tspan', { class: 'muted' }, t);
      b.textContent = `  ${fx(spec.days[i])}`;
    }
  }

  // transações no período: um marcador por dia/ponto, sobre a linha principal
  const evs = (spec.events || []).filter((e) => e.i >= 0 && e.i < n && main.values[e.i] != null);
  const evMarks = evs.map((e) => el('circle', { cx: x(e.i), cy: y(main.values[e.i]), r: 5, class: 'ev ' + e.kind }, svg));

  // interação: linha vertical + tooltip
  const cross = el('line', { y1: m.t - 6, y2: H - m.b, class: 'cross', visibility: 'hidden' }, svg);
  const dots = spec.series.map((s) => el('circle', { r: 4, class: 'dot ' + s.role, visibility: 'hidden' }, svg));
  const tip = document.createElement('div');
  tip.className = 'tip';
  host.appendChild(tip);
  const overlay = el('rect', { x: m.l, y: 0, width: W - m.l - m.r, height: H, fill: 'transparent' }, svg);
  const show = (evt) => {
    const r = svg.getBoundingClientRect();
    const px = evt.clientX - r.left;
    let i = Math.max(0, Math.min(n - 1, Math.round(((px - m.l) / (W - m.l - m.r)) * (n - 1))));
    // perto de um marcador de transação: agarra-se a ele
    let ev = null, best = evt.pointerType === 'touch' ? 16 : 10;
    for (const e of evs) { const d = Math.abs(x(e.i) - px); if (d <= best) { best = d; ev = e; } }
    if (ev) i = ev.i;
    evMarks.forEach((c, k) => c.classList.toggle('on', evs[k] === ev));
    const cx = x(i);
    cross.setAttribute('x1', cx); cross.setAttribute('x2', cx); cross.setAttribute('visibility', 'visible');
    spec.series.forEach((s, k) => {
      const v = s.values[i];
      if (v == null) { dots[k].setAttribute('visibility', 'hidden'); return; }
      dots[k].setAttribute('cx', cx); dots[k].setAttribute('cy', y(v)); dots[k].setAttribute('visibility', 'visible');
      if (spec.signed && s.role === 'main') dots[k].setAttribute('class', 'dot main ' + (sign(i) < 0 ? 'down' : 'up'));
    });
    tip.replaceChildren();
    const dEl = document.createElement('div'); dEl.className = 'muted'; dEl.textContent = ftip(spec.days[i]); tip.appendChild(dEl);
    spec.series.forEach((s) => {
      const row = document.createElement('div');
      const key = document.createElement('i'); key.className = 'key ' + s.role + (spec.signed && s.role === 'main' ? ' signed' : '');
      const val = document.createElement('strong'); val.textContent = spec.fmt(s.values[i]);
      if (spec.signed && s.role === 'main' && !refS) val.className = sign(i) < 0 ? 'down' : sign(i) > 0 ? 'up' : '';
      const nm = document.createElement('span'); nm.className = 'muted'; nm.textContent = spec.series.length > 1 ? ' ' + s.name : '';
      row.append(key, val, nm);
      tip.appendChild(row);
    });
    const g = spec.gainPct?.(i);
    if (g != null && isFinite(g)) {
      const row = document.createElement('div');
      const val = document.createElement('strong');
      val.className = g > 0 ? 'up' : g < 0 ? 'down' : '';
      val.textContent = (spec.fmtGain || String)(g);
      const nm = document.createElement('span'); nm.className = 'muted'; nm.textContent = ' ' + (spec.gainLabel || 'Ganho');
      row.append(val, nm);
      tip.appendChild(row);
    }
    if (ev) {
      for (const line of ev.lines) {
        const row = document.createElement('div');
        row.className = 'evrow';
        const key = document.createElement('i'); key.className = 'evkey ' + line.kind;
        const t = document.createElement('span'); t.textContent = line.text;
        row.append(key, t);
        tip.appendChild(row);
      }
    }
    tip.style.display = 'block';
    const tw = tip.offsetWidth;
    tip.style.left = Math.min(W - tw - 4, Math.max(4, cx + (cx > W / 2 ? -tw - 12 : 12))) + 'px';
    tip.style.top = '4px';
  };
  const hide = () => { evMarks.forEach((c) => c.classList.remove('on')); cross.setAttribute('visibility', 'hidden'); dots.forEach((d) => d.setAttribute('visibility', 'hidden')); tip.style.display = 'none'; };
  overlay.addEventListener('pointermove', show);
  overlay.addEventListener('pointerdown', show);
  overlay.addEventListener('pointerleave', hide);
}

// Redesenha ao mudar o tamanho da janela.
let rt;
if (typeof window !== 'undefined') {
  window.addEventListener('resize', () => { clearTimeout(rt); rt = setTimeout(() => mountCharts(document), 150); });
}
