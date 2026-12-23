// Persistência local (localStorage). Nada sai do browser exceto os pedidos de cotações.
import { DEFAULT_ORDER } from './providers.js';
import { normalizeProxy } from './util.js';

const KEYS = { data: 'carteira.data.v1', settings: 'carteira.settings.v1', cache: 'carteira.cache.v1' };

const mem = new Map();
const ls = typeof localStorage !== 'undefined' ? localStorage : {
  getItem: (k) => (mem.has(k) ? mem.get(k) : null), setItem: (k, v) => mem.set(k, v), removeItem: (k) => mem.delete(k),
};

function load(key, def) {
  try { const v = JSON.parse(ls.getItem(key)); return v ? { ...def, ...v } : def; } catch { return def; }
}

const defaultSettings = () => ({
  proxy: '',               // ex.: https://carteira-proxy.<conta>.workers.dev/?url={url}
  keys: {},                // chaves de API por fonte
  order: structuredClone(DEFAULT_ORDER),
  disabled: {},            // { providerId: true }
  refreshMin: 5,           // atualização automática (minutos)
  costFx: 'historical',    // custo com câmbio da data da compra ('historical') ou atual ('current')
  baseCcy: 'EUR',          // moeda em que a carteira é apresentada
});

export const store = {
  data: load(KEYS.data, { transactions: [], instruments: {} }),
  settings: load(KEYS.settings, defaultSettings()),
  cache: load(KEYS.cache, { quotes: {}, fx: null, fxHist: null, health: {} }),
  listeners: new Set(),

  saveData() { ls.setItem(KEYS.data, JSON.stringify(this.data)); this.emit(); },
  saveSettings() { ls.setItem(KEYS.settings, JSON.stringify(this.settings)); this.emit(); },
  saveCache() {
    try { ls.setItem(KEYS.cache, JSON.stringify(this.cache)); } catch { /* cache cheia: ignora */ }
  },
  on(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); },
  emit() { for (const fn of this.listeners) fn(); },

  // Garante que novas fontes adicionadas em versões futuras aparecem na ordem.
  normalizeSettings() {
    const s = this.settings;
    const def = defaultSettings();
    for (const k of Object.keys(def)) if (s[k] == null) s[k] = def[k];
    s.proxy = normalizeProxy(s.proxy);
    for (const kind of Object.keys(DEFAULT_ORDER)) {
      const cur = (s.order[kind] || []).filter((id) => DEFAULT_ORDER[kind].includes(id));
      for (const id of DEFAULT_ORDER[kind]) if (!cur.includes(id)) cur.push(id);
      s.order[kind] = cur;
    }
  },

  resetAll() {
    for (const k of Object.values(KEYS)) ls.removeItem(k);
    this.data = { transactions: [], instruments: {} };
    this.settings = defaultSettings();
    this.cache = { quotes: {}, fx: null, fxHist: null, health: {} };
    this.emit();
  },

  backup(includeKeys = false) {
    const settings = { ...this.settings };
    if (!includeKeys) delete settings.keys;
    return { app: 'carteira', version: 1, exportedAt: new Date().toISOString(), ...this.data, settings };
  },
};
store.normalizeSettings();
