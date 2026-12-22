// Importação: exportação do Delta (CSV ou XLSX) e cópias de segurança JSON da própria app.
// O XLSX é lido sem bibliotecas externas (zip + XML) com DecompressionStream.

import { marketFromExchangeName } from './markets.js';
import { hashId } from './util.js';

// ---------------------------------------------------------------- ZIP / XLSX

async function inflateRaw(bytes) {
  const ds = new DecompressionStream('deflate-raw');
  const stream = new Blob([bytes]).stream().pipeThrough(ds);
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

export async function unzip(buf) {
  const u8 = new Uint8Array(buf);
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  // Procura o "end of central directory".
  let eocd = -1;
  for (let i = u8.length - 22; i >= Math.max(0, u8.length - 65557); i--) {
    if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('ficheiro zip inválido');
  const count = dv.getUint16(eocd + 10, true);
  let off = dv.getUint32(eocd + 16, true);
  const files = {};
  const dec = new TextDecoder();
  for (let n = 0; n < count; n++) {
    if (dv.getUint32(off, true) !== 0x02014b50) break;
    const method = dv.getUint16(off + 10, true);
    const csize = dv.getUint32(off + 20, true);
    const nameLen = dv.getUint16(off + 28, true);
    const extraLen = dv.getUint16(off + 30, true);
    const commentLen = dv.getUint16(off + 32, true);
    const local = dv.getUint32(off + 42, true);
    const name = dec.decode(u8.subarray(off + 46, off + 46 + nameLen));
    const lName = dv.getUint16(local + 26, true);
    const lExtra = dv.getUint16(local + 28, true);
    const start = local + 30 + lName + lExtra;
    const data = u8.subarray(start, start + csize);
    files[name] = { method, data };
    off += 46 + nameLen + extraLen + commentLen;
  }
  return {
    names: Object.keys(files),
    async text(name) {
      const f = files[name];
      if (!f) return null;
      const raw = f.method === 0 ? f.data : await inflateRaw(f.data);
      return dec.decode(raw);
    },
  };
}

const decodeXml = (s) => s.replace(/&(lt|gt|amp|quot|apos|#\d+|#x[0-9a-f]+);/gi, (m, e) => {
  const map = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };
  if (map[e]) return map[e];
  return String.fromCodePoint(e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10));
});

function colIndex(ref) {
  const letters = /^[A-Z]+/.exec(ref)[0];
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

export async function readXlsx(buf) {
  const zip = await unzip(buf);
  const ssXml = (await zip.text('xl/sharedStrings.xml')) || '';
  const shared = [...ssXml.matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) =>
    [...m[1].matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((t) => decodeXml(t[1])).join(''));
  const sheetName = zip.names.find((n) => /^xl\/worksheets\/sheet1\.xml$/.test(n)) || zip.names.find((n) => /^xl\/worksheets\/.*\.xml$/.test(n));
  if (!sheetName) throw new Error('folha não encontrada no XLSX');
  const xml = await zip.text(sheetName);
  const rows = [];
  for (const rm of xml.matchAll(/<row[^>]*>([\s\S]*?)<\/row>/g)) {
    const row = [];
    for (const cm of rm[1].matchAll(/<c ([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const attrs = cm[1];
      const ref = /r="([A-Z]+\d+)"/.exec(attrs)?.[1];
      const t = /t="(\w+)"/.exec(attrs)?.[1];
      const body = cm[2] || '';
      let v = /<v>([\s\S]*?)<\/v>/.exec(body)?.[1];
      if (t === 's') v = shared[Number(v)];
      else if (t === 'inlineStr') v = [...body.matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((x) => decodeXml(x[1])).join('');
      else if (v != null) v = decodeXml(v);
      row[ref ? colIndex(ref) : row.length] = v ?? '';
    }
    rows.push(Array.from(row, (x) => x ?? ''));
  }
  return rows;
}

// ---------------------------------------------------------------- CSV

export function parseCsv(text) {
  const rows = [];
  let row = [], field = '', q = false;
  const delim = detectDelimiter(text);
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else q = false; }
      else field += c;
    } else if (c === '"') q = true;
    else if (c === delim) { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field); rows.push(row); row = []; field = '';
    } else field += c;
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  return rows.filter((r) => r.some((x) => x !== ''));
}

function detectDelimiter(text) {
  const first = text.split(/\r?\n/, 1)[0];
  const counts = [',', ';', '\t'].map((d) => [d, first.split(d).length]);
  return counts.sort((a, b) => b[1] - a[1])[0][0];
}

// ---------------------------------------------------------------- Delta

const num = (v) => {
  if (v == null || v === '') return 0;
  if (typeof v === 'number') return v;
  return Number(String(v).replace(/\s/g, '').replace(/,(?=\d{1,8}$)/, '.')) || 0;
};

export function rowsToDelta(rows) {
  // A exportação XLSX do Delta guarda cada linha CSV inteira numa única célula.
  if (rows.length && rows[0].length === 1 && /^Date,/.test(rows[0][0])) {
    rows = parseCsv(rows.map((r) => r[0]).join('\n'));
  }
  const header = rows[0].map((h) => String(h).trim().toLowerCase());
  const col = (name) => header.indexOf(name);
  const C = {
    date: col('date'), way: col('way'), qty: col('base amount'), base: col('base currency (name)'), type: col('base type'),
    total: col('quote amount'), ccy: col('quote currency'), exchange: col('exchange'), fee: col('fee amount'),
    feeCcy: col('fee currency (name)'), broker: col('broker'), notes: col('notes'),
  };
  if (C.date < 0 || C.way < 0 || C.base < 0) throw new Error('não parece uma exportação do Delta (faltam colunas Date/Way/Base currency)');

  const transactions = [];
  const instruments = {};
  const skipped = [];
  rows.slice(1).forEach((r, k) => {
    const way = String(r[C.way] || '').toUpperCase();
    const baseRaw = String(r[C.base] || '');
    const m = /^(.+?)\s*\((.*)\)\s*$/.exec(baseRaw);
    const symbol = (m ? m[1] : baseRaw).trim().toUpperCase();
    const name = m ? m[2] : symbol;
    if (!['BUY', 'SELL'].includes(way)) { skipped.push(`linha ${k + 2}: ${way || '?'} ${symbol}`); return; }
    const type = String(r[C.type] || '').toUpperCase() === 'CRYPTO' ? 'CRYPTO' : String(r[C.type] || '').toUpperCase() === 'FUND' ? 'FUND' : 'STOCK';
    const ccy = String(r[C.ccy] || 'EUR').toUpperCase();
    const exchange = String(r[C.exchange] || '');
    const market = type === 'CRYPTO' ? 'CRYPTO' : marketFromExchangeName(exchange) || null;
    const date = new Date(r[C.date]).toISOString();
    const feeCcy = C.feeCcy >= 0 && r[C.feeCcy] ? String(r[C.feeCcy]).replace(/\s*\(.*\)$/, '').toUpperCase() : '';
    const tx = {
      date, type: way, symbol, qty: num(r[C.qty]), total: num(r[C.total]), ccy,
      fee: num(r[C.fee]), feeCcy: feeCcy || (num(r[C.fee]) ? ccy : ''),
      broker: (C.broker >= 0 && r[C.broker]) || (type === 'CRYPTO' ? exchange : ''),
      notes: (C.notes >= 0 && r[C.notes]) || '', source: 'delta',
    };
    tx.id = txKey(tx);
    transactions.push(tx);
    if (!instruments[symbol]) {
      instruments[symbol] = { symbol, name, type, exchange, market, currency: ccy, overrides: {} };
    }
  });
  return { transactions, instruments, skipped };
}

// Chave de deduplicação: a mesma operação importada duas vezes não é duplicada.
export function txKey(tx) {
  return hashId([tx.date.slice(0, 16), tx.type, tx.symbol, Number(tx.qty).toFixed(8), Number(tx.total).toFixed(4)].join('|'));
}

export async function parseFile(name, buf) {
  const u8 = new Uint8Array(buf);
  const isZip = u8[0] === 0x50 && u8[1] === 0x4b;
  if (isZip) return { kind: 'delta', ...rowsToDelta(await readXlsx(buf)) };
  const text = new TextDecoder().decode(u8).replace(/^﻿/, '');
  if (/^\s*\{/.test(text)) {
    const j = JSON.parse(text);
    if (j.app !== 'carteira' || !Array.isArray(j.transactions)) throw new Error('JSON não é uma cópia de segurança desta app');
    // replaceSymbols: as transações atuais destes ativos são substituídas pelas do ficheiro (correções).
    const replace = Array.isArray(j.replaceSymbols) ? j.replaceSymbols.map(String) : null;
    return { kind: 'backup', transactions: j.transactions, instruments: j.instruments || {}, settings: j.settings, replace, snapshot: j.snapshot || null, demo: !!j.demo, skipped: [] };
  }
  return { kind: 'delta', ...rowsToDelta(parseCsv(text)) };
}

// Junta o resultado de uma importação aos dados existentes. Devolve contagens.
export function mergeImport(data, imp) {
  let removed = 0;
  if (imp.replace?.length) {
    const before = data.transactions.length;
    data.transactions = data.transactions.filter((t) => !imp.replace.includes(t.symbol));
    removed = before - data.transactions.length;
  }
  const existing = new Set(data.transactions.map((t) => t.id));
  let added = 0, dup = 0, newInst = 0;
  for (const tx of imp.transactions) {
    if (!tx.id) tx.id = txKey(tx);
    if (existing.has(tx.id)) { dup++; continue; }
    existing.add(tx.id);
    data.transactions.push(tx);
    added++;
  }
  for (const [sym, inst] of Object.entries(imp.instruments)) {
    if (!data.instruments[sym]) { data.instruments[sym] = inst; newInst++; }
  }
  return { added, dup, newInst, removed, skipped: imp.skipped || [] };
}
