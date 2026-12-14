// Proxy CORS mínimo para a app Carteira (Cloudflare Workers, plano grátis).
// Só reencaminha pedidos GET para os anfitriões da lista abaixo e guarda as respostas 60 s.
//
// Uso: https://<o-teu-worker>.workers.dev/?url=<URL codificado>
//
// Variável opcional ALLOWED_ORIGINS (Settings → Variables): lista separada por vírgulas de
// origens autorizadas, ex.: "https://ct2huu.github.io". Se vazia, aceita qualquer origem.

const ALLOWED_HOSTS = new Set([
  'query1.finance.yahoo.com',
  'query2.finance.yahoo.com',
  'stooq.com',
  'api.kraken.com',
  'api.binance.com',
  'api.coingecko.com',
  'api.frankfurter.dev',
  'api.frankfurter.app',
  'api.nasdaq.com',
]);

const CACHE_SECONDS = 60;

export default {
  async fetch(request, env, ctx) {
    const origin = request.headers.get('Origin') || '';
    const allowed = (env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
    const okOrigin = !allowed.length || allowed.includes(origin);
    const cors = {
      'Access-Control-Allow-Origin': okOrigin ? origin || '*' : 'null',
      'Access-Control-Allow-Methods': 'GET, OPTIONS',
      'Access-Control-Allow-Headers': '*',
      'Access-Control-Max-Age': '86400',
      Vary: 'Origin',
    };
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (request.method !== 'GET') return new Response('Método não suportado', { status: 405, headers: cors });
    const target = new URL(request.url).searchParams.get('url');
    // Sem ?url= responde com um "estou vivo" (também aberto diretamente no browser, sem origem).
    if (!target) {
      return new Response(JSON.stringify({ ok: true, proxy: 'carteira', version: 4 }), { headers: { ...cors, 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json' } });
    }
    if (!okOrigin) return new Response('Origem não autorizada', { status: 403, headers: cors });

    let url;
    try { url = new URL(target); } catch { return new Response('URL inválido', { status: 400, headers: cors }); }
    if (url.protocol !== 'https:' || !ALLOWED_HOSTS.has(url.hostname)) {
      return new Response('Anfitrião não autorizado', { status: 403, headers: cors });
    }

    const cache = caches.default;
    const key = new Request(url.toString());
    let res = await cache.match(key);
    if (!res) {
      const get = (u) => fetch(u, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36',
          Accept: 'application/json,text/csv,text/plain,*/*',
          'Accept-Language': 'en-US,en;q=0.9',
          // a API da Nasdaq só responde a pedidos que parecem vir do site deles
          ...(new URL(u).hostname === 'api.nasdaq.com' ? { Origin: 'https://www.nasdaq.com', Referer: 'https://www.nasdaq.com/' } : {}),
        },
        cf: { cacheTtl: CACHE_SECONDS, cacheEverything: true },
      });
      let upstream = await get(url.toString());
      // O Yahoo tem dois servidores; se um recusar, tenta o outro.
      if (!upstream.ok && url.hostname === 'query1.finance.yahoo.com') {
        const alt = new URL(url); alt.hostname = 'query2.finance.yahoo.com';
        const r2 = await get(alt.toString());
        if (r2.ok) upstream = r2;
      }
      res = new Response(upstream.body, upstream);
      res.headers.set('Cache-Control', `public, max-age=${CACHE_SECONDS}`);
      res.headers.delete('Set-Cookie');
      if (upstream.ok) ctx.waitUntil(cache.put(key, res.clone()));
    }
    const out = new Response(res.body, res);
    for (const [k, v] of Object.entries(cors)) out.headers.set(k, v);
    return out;
  },
};
