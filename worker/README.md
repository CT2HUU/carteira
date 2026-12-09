# Proxy de cotações (opcional)

O browser não deixa uma página chamar diretamente o Yahoo Finance nem o Stooq, porque essas
APIs não enviam cabeçalhos CORS. Este proxy minúsculo corre grátis no Cloudflare Workers
(100 000 pedidos/dia no plano grátis; a app faz umas dezenas por atualização) e só reencaminha
pedidos para uma lista fechada de anfitriões de cotações.

Sem proxy a app funciona na mesma para cripto e câmbios. Para ações e ETFs usa então só as
fontes com chave (Twelve Data, EODHD, Finnhub, Alpha Vantage), que cobrem menos bolsas.

## Instalar pelo painel (5 minutos, sem instalar nada)

1. Cria conta grátis em <https://dash.cloudflare.com/sign-up>.
2. **Workers & Pages → Create → Create Worker** (pode ser "Start with Hello World").
   Dá-lhe o nome `carteira-proxy` e carrega em **Deploy**.
3. **Edit code**: apaga o conteúdo, cola o ficheiro [`proxy.js`](proxy.js) e carrega em **Deploy**.
4. (Recomendado) **Settings → Variables and Secrets → Add**: nome `ALLOWED_ORIGINS`,
   valor `https://ct2huu.github.io`. Assim só a tua app pode usar o proxy.
5. Copia o endereço do worker (ex.: `https://carteira-proxy.<conta>.workers.dev`).
6. Na app, em **Fontes → Proxy**, escreve `https://carteira-proxy.<conta>.workers.dev/?url={url}`
   e carrega em **Testar proxy**.

## Instalar pela linha de comandos

```sh
cd worker
npx wrangler login
npx wrangler deploy
```

## Notas

- O Yahoo às vezes limita pedidos vindos de servidores na cloud (HTTP 429). Quando isso
  acontece, a app passa automaticamente para a fonte seguinte da lista.
- Também podes usar outro proxy: o campo aceita qualquer URL com `{url}` no sítio do endereço
  codificado.
