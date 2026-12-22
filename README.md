# Carteira

Carteira de investimentos pessoal, em português, que corre no browser (PWA). Substitui o
eToro Delta sem anúncios nem limite de instrumentos.

- **Os dados ficam só no teu dispositivo** (localStorage). Nada é enviado para servidores
  além dos pedidos de cotações. Faz cópias de segurança em *Importar → Descarregar cópia*.
- Importa a exportação do **Delta** (CSV ou XLSX) e cópias de segurança JSON; transações
  repetidas são ignoradas.
- Transações manuais (compras e vendas, comissões noutra moeda), custo médio, G/P em EUR
  com câmbio histórico do BCE, variação do dia, peso de cada posição.
- **Modo privado** (botão 👁): esconde todos os valores em euros e quantidades e mostra só percentagens.
- **Desempenho por período**: hoje, esta semana, este mês, este ano, 1, 2 e 5 anos e desde sempre,
  calculado a partir do histórico diário de cotações (ganho do período ÷ valor inicial + compras).
- **Gráficos** da carteira (valor vs. investido) e de cada ativo, com o mínimo e o máximo do período assinalados.
- **Análise**: distribuição por classe, moeda, mercado e posição; maiores subidas/descidas; melhores e
  piores posições; comissões por ano e corretora.
- **Observar**: lista de ativos para seguir sem limite. Filtro da carteira por corretora.
- **Ler captura de ecrã** de uma compra/venda (Saxo, eToro, Kraken e outras): o texto é lido no
  próprio browser com [Tesseract.js](https://github.com/naptha/tesseract.js) (incluído em `vendor/`,
  Apache-2.0) e a transação é preenchida para confirmares. A imagem não sai do dispositivo.
- **Definições**: tema escuro, claro ou do sistema; importar/exportar; fontes de dados.
- Instala-se como app no telemóvel (*Adicionar ao ecrã principal*) e abre offline com as
  últimas cotações.

## Fontes de cotações com fallback

Para cada tipo de ativo a app percorre uma lista de fontes por ordem (configurável em
*Fontes*). O que uma fonte não conseguir dar passa para a seguinte; uma fonte que falha fica
em pausa com recuo exponencial (1 → 60 min). Cada cotação mostra de que fonte veio.

| Tipo | Fontes (ordem por omissão) |
|---|---|
| Ações e ETFs | Yahoo Finance¹ → Twelve Data² → EODHD² → Finnhub² → Alpha Vantage² → Stooq¹² |
| Cripto | CoinGecko → Kraken → Binance → Coinbase → Yahoo¹ → Twelve Data² |
| Histórico de ações | Yahoo¹ → Twelve Data² → EODHD² (1 ano) → Alpha Vantage² (100 dias) → Stooq¹² |
| Histórico de cripto | CryptoCompare → Kraken (2 anos) → Binance → CoinGecko (1 ano) → Yahoo¹ |
| Câmbios (EUR) | Frankfurter/BCE → ExchangeRate-API → Coinbase → Yahoo¹ → Twelve Data² → Alpha Vantage² |

¹ Precisa do proxy (o browser bloqueia por CORS). ² Precisa de chave de API grátis.

Cobertura por bolsa (planos grátis, aproximada):

| | EUA | Lisboa | Londres | Amesterdão | Xetra |
|---|---|---|---|---|---|
| Yahoo (proxy) | ✓ | ✓ | ✓ | ✓ | ✓ |
| Twelve Data | ✓ | plano pago | plano pago | plano pago | plano pago |
| EODHD (20/dia) | ✓ | ✓ | ✓ | ✓ | ✓ |
| Finnhub | ✓ | | | | |
| Alpha Vantage (25/dia) | ✓ | | ✓ | ✓ | ✓ |
| Stooq (proxy + chave) | ✓ | | ✓ | | ✓ |

### Proxy

O Yahoo Finance é a fonte mais completa, mas não aceita pedidos diretos do browser. A pasta
[`worker/`](worker/) tem um proxy de ~60 linhas para o Cloudflare Workers (grátis), com lista
fechada de anfitriões. Instruções em [`worker/README.md`](worker/README.md).

## Carteira de demonstração

`demo/carteira-demo.json` é uma carteira fictícia de cerca de 33 000 € (a 22/12/2026) para quem quer
experimentar a app. Carrega-se com um toque no ecrã inicial (se a app estiver vazia) ou em
Definições → Importar, onde também se pode descarregar o ficheiro.

## Dividendos

| Fonte | O que dá | Requisitos |
|---|---|---|
| Nasdaq | ex-dividendo, data de pagamento e valor, incluindo os já anunciados (só EUA) | proxy (versão 4 ou mais recente do `worker/proxy.js`) |
| EODHD | ex-dividendo, data de pagamento e valor | chave grátis |
| Yahoo Finance | ex-dividendo e valor, todas as bolsas | proxy |

Os pagamentos futuros que ainda não foram anunciados são estimados a partir do histórico
(mesma época do ano, último valor) e aparecem marcados como "estimado". Valores brutos.

## Desenvolvimento

Sem dependências nem passo de build: HTML, CSS e módulos JavaScript.

```sh
npx http-server -c-1 .
```

Publicado com GitHub Pages a partir da raiz do ramo `main`.
