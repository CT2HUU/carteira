// Gráfico em meia-lua (estilo "gauge"): cada posição é um arco proporcional ao seu peso,
// da maior para a menor. Ao centro mostra o total; tocar num arco mostra essa posição.

import { esc } from './util.js';

// Rampa de cor ao longo do arco (da maior posição para a menor).
const STOPS = ['#2b7a95', '#5b62b3', '#6a4f9e', '#a1449e', '#cc3b8c', '#e8476a', '#f07a45', '#f5b20b'];
const W = 320, CX = 160, CY = 168, R = 148, T = 24, GAP = 1.6, MIN_SWEEP = 0.012;

function hex(c) { return [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16)); }
function mix(a, b, t) { const A = hex(a), B = hex(b); return '#' + A.map((v, i) => Math.round(v + (B[i] - v) * t).toString(16).padStart(2, '0')).join(''); }
export function rampColor(t) {
  const x = Math.min(1, Math.max(0, t)) * (STOPS.length - 1);
  const i = Math.min(STOPS.length - 2, Math.floor(x));
  return mix(STOPS[i], STOPS[i + 1], x - i);
}

function pt(r, a) { return `${(CX + r * Math.cos(a)).toFixed(2)} ${(CY + r * Math.sin(a)).toFixed(2)}`; }
function sector(a0, a1, r0, r1) {
  const large = a1 - a0 > Math.PI ? 1 : 0;
  return `M${pt(r1, a0)}A${r1} ${r1} 0 ${large} 1 ${pt(r1, a1)}L${pt(r0, a1)}A${r0} ${r0} 0 ${large} 0 ${pt(r0, a0)}Z`;
}

// spec: { total: {value, sub, subCls, label}, items: [{weight, label, value, sub, subCls, href}], foot }
// Os textos já vêm formatados (respeitam o modo privado).
export function gaugeHtml(spec) {
  const items = spec.items.filter((it) => it.weight > 0);
  const n = items.length;
  // ângulos: π (esquerda) → 2π (direita), passando pelo topo
  const sweeps = items.map((it) => Math.max(MIN_SWEEP, it.weight));
  const sum = sweeps.reduce((a, b) => a + b, 0) || 1;
  const gapA = n > 1 ? GAP / R : 0;
  const usable = Math.PI - gapA * (n - 1);
  let a = Math.PI;
  const paths = items.map((it, i) => {
    const s = (sweeps[i] / sum) * usable;
    const a0 = a, a1 = a + s;
    a = a1 + gapA;
    const color = rampColor(n > 1 ? i / (n - 1) : 0);
    return `<path class="gseg" data-i="${i}" tabindex="0" role="button" aria-label="${esc(`${it.label}: ${it.value}`)}" fill="${color}" d="${sector(a0, a1, R - T, R)}" data-a0="${a0}" data-a1="${a1}"></path>`;
  }).join('');
  const data = esc(JSON.stringify({ total: spec.total, items }));
  return `<div class="gauge" data-gauge="${data}">
    <div class="gwrap"><svg viewBox="0 0 ${W} ${CY + 2}" role="img" aria-label="${esc(spec.aria || 'Composição da carteira')}">${paths}</svg>
    <div class="gc" aria-live="polite">${centerHtml(spec.total)}</div></div>
    ${spec.foot ? `<div class="gfoot">${esc(spec.foot)}</div>` : ''}
  </div>`;
}

function centerHtml(c, isItem) {
  const label = isItem && c.href ? `<a class="glabel" href="${esc(c.href)}" title="Ver ativo">${esc(c.label)} ›</a>` : `<div class="glabel${isItem ? '' : ' muted'}">${esc(c.label || '')}</div>`;
  const sub = [c.w ? `<span class="muted">${esc(c.w)}</span>` : '', c.sub ? `<span class="${c.subCls || ''}">${esc(c.sub)}</span>` : ''].filter(Boolean).join(' · ');
  return isItem
    ? `<div class="gv">${esc(c.value)}</div>${label}${sub ? `<div class="gsub">${sub}</div>` : ''}`
    : `<div class="gv">${esc(c.value)}</div>${sub ? `<div class="gsub">${sub}</div>` : ''}${label}`;
}

export function mountGauges(root) {
  for (const g of root.querySelectorAll('[data-gauge]')) {
    let spec;
    try { spec = JSON.parse(g.dataset.gauge); } catch { continue; }
    const center = g.querySelector('.gc');
    const segs = [...g.querySelectorAll('.gseg')];
    let sel = -1;
    const show = (i) => {
      center.innerHTML = i < 0 ? centerHtml(spec.total) : centerHtml(spec.items[i], true);
      g.classList.toggle('has-sel', i >= 0);
      segs.forEach((p, k) => {
        const on = k === i;
        p.classList.toggle('on', on);
        const a0 = +p.dataset.a0, a1 = +p.dataset.a1;
        p.setAttribute('d', on ? sector(a0, a1, R - T - 2, R + 6) : sector(a0, a1, R - T, R));
      });
    };
    const pick = (i) => { sel = sel === i ? -1 : i; show(sel); };
    segs.forEach((p, i) => {
      p.addEventListener('click', (e) => { e.stopPropagation(); pick(i); });
      p.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick(i); } });
    });
    // tocar fora dos arcos (no centro) volta ao total
    g.addEventListener('click', (e) => { if (sel >= 0 && !e.target.closest('a')) { sel = -1; show(-1); } });
  }
}

