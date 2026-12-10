# Proxy de cotações (opcional)

O browser não deixa uma página chamar diretamente o Yahoo Finance nem o Stooq, porque essas
APIs não enviam cabeçalhos CORS. Este proxy minúsculo corre grátis no Cloudflare Workers
(100 000 pedidos/dia no plano grátis; a app faz umas dezenas por atualização) e só reencaminha
pedidos para uma lista fechada de anfitriões de cotações.

Sem proxy a app funciona na mesma para cripto e câmbios. Para ações e ETFs usa então só as
fontes com chave (Twelve Data, EODHD, Finnhub, Alpha Vantage), que cobrem menos bolsas.

## Instalar pelo painel (5 minutos, sem instalar nada)

1. Cria conta grátis em <https://dash.cloudflare.com/sign-up>.
2. No menu da esquerda: **Compute (Workers) → Workers & Pages → Create → Start with Hello World!**
   Dá-lhe o nome `carteira-proxy` e carrega em **Deploy**.
3. Carrega em **Edit code**. Apaga tudo o que lá está, cola o conteúdo de [`proxy.js`](proxy.js)
   e carrega em **Deploy** (canto superior direito). Isto é o passo mais importante: se ficar o
   código "Hello World", o proxy não funciona.
4. (Opcional, recomendado) **Settings → Variables and Secrets → Add**: tipo *Text*, nome
   `ALLOWED_ORIGINS`, valor `https://ct2huu.github.io` (sem barra no fim) → **Deploy**.
   Assim só a tua app pode usar o proxy.
   O aviso *"Update your Wrangler configuration with these changes to keep deployments in sync"*
   é só para quem publica pela linha de comandos: **podes ignorá-lo**.
5. Copia o endereço do worker, que aparece na página do worker em **Domains & Routes** ou por
   cima do código, do tipo `https://carteira-proxy.<a-tua-conta>.workers.dev`.
   Para confirmar, abre esse endereço no browser: deve mostrar `{"ok":true,"proxy":"carteira",...}`.
6. Na app, em **Fontes → Proxy**, cola só esse endereço e carrega em **Testar proxy**.
   A app acrescenta sozinha o `/?url={url}`.

### Se o teste falhar

- *"ainda tem o código de exemplo Hello World"*: repete o passo 3 e não te esqueças do **Deploy**.
- *"não respondeu como o proxy"*: o endereço copiado não é o do worker (por exemplo, é o
  endereço do painel `dash.cloudflare.com`), ou o código é de uma versão antiga.
- *"não consegui contactar"*: confirma o `ALLOWED_ORIGINS` (exatamente `https://ct2huu.github.io`)
  ou apaga essa variável para testar.
- *"o Yahoo recusou o pedido"*: o proxy está bem, mas o Yahoo está a bloquear pedidos vindos da
  Cloudflare. A app usa automaticamente as outras fontes.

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
