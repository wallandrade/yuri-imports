# Padrões de código — Yuri Import

> **Última atualização:** 2026-12-04

Convenções **observadas no repo** + anti-padrões + **manutenção da memória viva**.

## Changelog

| Data | O quê | Impacto | O que NÃO mudou |
|------|--------|---------|-----------------|
| 2026-12-04 | Lightbox do comprovante no `document.body` | `PreconfirmProofView` usa `createPortal`. A linha de Pré-confirmados troca `hover:brightness` por fundo. PDF não entra em `<img>`. Com a foto aberta, o foco fica no lightbox | Aprovar, recusar e o GET do arquivo iguais |
| 2026-12-01 | Vendedor do link não se apaga na home `/` | `resolveCheckoutSellerCode` em `utils.ts`. Carrinho, checkout, rodapé e logo usam o salvo quando a URL não tem slug | Rodízio da API, PIX e esgotado iguais |
| 2026-11-29 | Card de vendedor do admin quebra no celular | Abaixo de `md`: avatar e nome/código, depois WA e comissão, botões com `flex-wrap` dentro do card. No `md+` a coluna de texto fica à esquerda e os botões à direita | Copiar loja, pagamento, WhatsApp, comissão e apagar iguais. Rodízio da home não mora nesse card |
| 2026-11-28 | Card de envio do painel em duas linhas | Em `SendQueueCard` (Pedidos para Enviar, Envio Shopee e Motoboy), a miniatura fica com o número e o nome na primeira linha, com reticências. A data fica embaixo, na mesma faixa. Selos, valor e botões vão para a linha de baixo e quebram com `flex-wrap`. Pedido enviado e a seta quebram juntos. A lista de 320 px usa `overflow-x-hidden` junto com `overflow-y-auto` | Textos, Copiar TXT, seta, Pedido enviado, Cliente avisado e a cópia 48h iguais. Pré-confirmados igual |
| 2026-11-28 | Comprovante da pré-confirmação fora do base64 | `PreconfirmProofView` busca o arquivo com o token e mostra miniatura ou PDF. O card e a aba Pré-confirmações usam o mesmo componente | O desenho do card de envio e a cópia 48h iguais |
| 2026-11-28 | Sair do checkout não reaproveita a decisão aberta | `effectiveSiteProtected` só aceita a resposta da rota atual. Na espera, os widgets continuam desmontados | Checkout, admin, KYC e pagamento continuam isentos |
| 2026-11-28 | Anti-padrão: salvar a liberação do site em paralelo, ou montar widget irmão do gate | Desligar grava o interruptor primeiro. Ligar grava a data e a mensagem antes. O toggle não reidrata quando outra chave muda. Prova social, relâmpago e o chat ficam dentro do `SitePasswordGate` | Checkout, admin, KYC, PIX, motoboy, redefinir senha e corrigir entrega continuam isentos |
| 2026-11-27 | Card Pré-confirmados fora do `Admin.tsx` | `AdminPreconfirmQueueCard` reusa o desenho da fila de envio (miniatura, linha, selo, caixa de 320 px). O recarregar do card e da aba passa por `preconfirmReload` | `SendQueueCard` e a cópia 48h iguais |
| 2026-11-26 | Apex `compras-yu.com` na Rota Shopee | O POST desse botão no apex vai direto para `https://yuri-imports-9483v.ondigitalocean.app`. `www.compras-yu.com` continua no rewrite `/api` do mesmo host. Os apex antigos continuam na lista | `connect-src` igual. `PUBLIC_API_URL` igual |
| 2026-11-24 | `isProductUnavailable` ignora `isSoldOut` | O selo usa `isCatalogSoldOut`. A compra usa `isOrderProductBlocked` | Produto inativo continua fora. Baixa de estoque igual |
| 2026-11-23 | Apex não segue o 307 da Rota Shopee | Só o POST desse botão, em `yury-imports.com`, `imports-py.com` e `yuri-imports-py.com`, vai direto para `https://yuri-imports-9483v.ondigitalocean.app`. O resto do `/api` continua no mesmo host, com o cookie | `connect-src` igual. O link da Shopee não foi preenchido |
| 2026-11-17 | Painel do admin acima do menu em todas as telas | O bloco dos cards não depende mais de `tab === "inicio" \|\| tab === "orders"`. `AdminGroupedNav` continua depois de Produtos mais vendidos | Atalhos do Início, desenho horizontal, grupos e rotas iguais. Sem segundo GET de pedidos |
| 2026-11-17 | Menu do admin abaixo do painel em Início e Pedidos | `AdminGroupedNav` entra depois do bloco `inicio`/`orders`. Não subir o menu para cima dos cards | Desenho horizontal, grupos e rotas iguais. Outras telas: menu no topo do conteúdo |
| 2026-11-17 | Menu do admin em cima do conteúdo | `AdminGroupedNav` desenha grupos e telas em duas linhas horizontais, com rolagem no celular. Não voltar o lateral nem a gaveta. Não voltar a barra única de abas soltas | Grupos, rotas, chaves de setting e `primaryOnly` iguais |
| 2026-11-17 | Menu do admin sai de `adminNav.ts` | Nova tela entra no mapa (grupo, slug, ícone, `primaryOnly`). O visual fica em `AdminGroupedNav` | Conteúdo de cada painel e as chaves de setting iguais |
| 2026-11-08 | `pnpm run typecheck` emite as declarações com `tsc --build --force` e não versiona `*.tsbuildinfo` | Checkout limpo, sem `dist`, passa no typecheck e no build da raiz | Compra de produto esgotado igual. A API só recusa produto inativo |
| 2026-10-16 | Aba Imagem no admin principal | Painel separado `AdminImagesPanel`. Lista, copiar URL e tirar da lista | Biblioteca de peptídeos e o upload de produto iguais |
| 2026-10-03 | Página do produto em duas colunas a partir de `md` (768px) | Foto inteira (`object-contain`) à esquerda; compra à direita; descrição embaixo | Preço, variantes e carrinho iguais. Celular continua uma coluna |
| 2026-09-26 | Lupa na miniatura do painel (enviar e mais vendidos) | Prévia 128 px é `fixed` ao lado, medida no `mouseenter`; a lista de 320 px não corta. Lupa não recebe clique | Zoom grande e o hover da aba Pedidos iguais |
| 2026-09-26 | Foto do painel (enviar e mais vendidos) abre o mesmo zoom do pedido | Clique na miniatura amplia; no card de enviar não troca de aba. Sem foto, o quadrado cinza não abre | Zoom da lista de pedidos igual |
| 2026-09-26 | Card **Produtos mais vendidos** mostra a foto 32px | Casa o nome no catálogo (e na imagem gravada no item, se o cadastro não achar) | Ranking, faturamento e quantidade iguais |
| 2026-09-24 | Banner da home em `h-auto w-full`; upload **contain** grava a altura da arte (sem canvas 1920×480) | Arte inteira e na largura da tela; **cover** ainda força o retângulo | Logo e medidas recomendadas iguais |
| 2026-09-20 | Card cancelado: **Marcar Pago** e comprovante visíveis; EE/OCR/baixa continuam ocultos | Cliente que paga depois do cancelamento volta a ser marcado no card | PATCH de status e split iguais |
| 2026-09-18 | Dropdown Admin: `bg-white` + token `popover`; Copiar no celular é Sheet embaixo, não painel transparente | Card no iPhone deixa de misturar Copiar com os botões de baixo | Handlers e textos da cópia iguais |
| 2026-09-18 | Card Admin Pedidos: botões agrupados (pagamento / etiqueta / EE); **Gerenciar EE** e **Copiar** em menu; cancelado esconde Pago/EE/baixa | Card tipo #1327 deixa de virar tapete de chips | Handlers, split por pacote e cópia 48h iguais |
| 2026-09-17 | Extrair helper da cópia 48h **não** pode deixar `OrdersPanel` chamando função privada | `findOrderProductForShipmentItem` exportado — senão `ReferenceError` e tela `Algo deu errado` no pedido dividido | Matching id/nome igual |
| 2026-09-17 | Admin deixa de entrar no bundle da loja (`lazy`) | Falha no chunk do Admin não derruba Home/Meus pedidos | Rotas /admin iguais |
| 2026-09-17 | Cópia 48h split: `isExcludedFromShippingCopyList` em `shipping-copy-list.ts` (não no `Admin.tsx`) | Pedido Enviado com pacote parado continua na lista | Aguardando coleta no pacote igual |
| 2026-09-17 | Cópia 48h/Lista/Motoboy no Admin: `AdminOrdersCopyBar` no `AdminOrdersChargesSearchShell` (embaixo das sub-abas), não no card dashboard | Operação copia na aba Pedidos; Motoboy é 4ª pílula | Texto copiado e invariante 48h iguais |
| 2026-09-17 | Anti-padrão: handlers/state do card de pedido **não** existem no `OrdersPanel` — passam por props | Evita `ReferenceError` e tela `Algo deu errado` no Admin | Badge/botão de carteira iguais |
| 2026-09-11 | Anti-padrão: texto da busca de pedidos/clientes **não** vive no `Admin` pai | Digitar não redesenha o admin inteiro (cards, estoque, poll 5 s) | Filtro local igual; sem GET a cada tecla |
| 2026-09-10 | Anti-padrão: selo Estoque OK do card Admin não pode casar por nome “parecido” | Evita verde com SKU 0 e primo com saldo | Lista de compra / previsão de toast iguais |
| 2026-08-31 | Anti-padrão: changelog “Aguardando coleta não conta” **não** vale para a cópia 48h | Trava regressão da lista de envio | Testes/status EE iguais |
| 2026-08-13 | Anti-padrão: busca só dígitos no admin não deve misturar nº pedido com telefone via `includes` | Documenta prioridade de `orderNumber` exato | Restante dos padrões iguais |
| 2026-08-11 | Baseline de padrões + política de memória | Guia para agentes | Sem refactor de app |

## Precedência

1. Código-fonte atual  
2. Memória viva (`.contexto-yuri-imports/`)  
3. Tipagens/gerados e suposições do agente  

Se memória ≠ código → seguir o código e **atualizar a memória na mesma tarefa**.

## Frontend (`artifacts/ka-imports`)

- React 19 + Vite; rotas com **Wouter**; estado de carrinho com **Zustand** (+ persist).
- Dados remotos: **TanStack Query** (client gerado em `lib/api-client-react` quando aplicável).
- UI: Tailwind 4 + componentes estilo Radix/shadcn em `src/components`.
- Páginas em `src/pages`; store em `src/store`; hooks/lib em `src/hooks`, `src/lib`.
- Detalhe do produto (`ProductDetail.tsx`): duas colunas a partir de `md` (768px), no tema padrão e na Farmácia Compacta. Foto com `object-contain` na esquerda; título, preço, variantes e botão na direita; descrição abaixo da grade. No tema compacto, não voltar a `max-w-lg` numa coluna só no computador. Não voltar o corte para `lg` (1024px).
- Busca Admin pedidos/cobranças: estado no filho (`AdminOrdersChargesSearchShell` + `AdminDebouncedSearchInput`); pai só manda `seedSearch` (`goToOrder`). Sub-abas + barra de copiar (`copyActions` / `AdminOrdersCopyBar`) no shell. Visitantes ao vivo: `AdminLiveVisitorStats` (poll 5 s fora do pai). Clientes/recorrentes: busca interna do painel. Aba **Imagem** (admin principal) é o painel `AdminImagesPanel`: envia a foto, lista e copia a URL. Não misturar com a aba Biblioteca. O menu do admin: grupos e URLs em `src/pages/admin/adminNav.ts`; o desenho (linha de grupos e linha das telas do grupo aberto, com rolagem horizontal no celular) fica em `AdminGroupedNav`. Em qualquer tela o menu fica abaixo dos cards e de Produtos mais vendidos. Os atalhos PIX, KYC, Tickets e Reenvios ficam só no Início. Não voltar o menu lateral, a gaveta, nem a barra única de abas soltas. Não subir o menu para cima do painel. Não esconder o painel fora de Início e Pedidos. O card **Pré-confirmados** fica em `AdminPreconfirmQueueCard` e só entra no painel com `isPrimary` e papel diferente de vendedora. O lightbox do comprovante (`PreconfirmProofView`) vai para o `document.body` com `createPortal`. A linha da fila não usa `hover:brightness`: o `filter` prende `position: fixed` e o `overflow` da lista corta a foto. PDF não entra em `<img>`. Com o lightbox aberto, `#root` fica `inert` e o Tab circula só no diálogo, para Enter não apertar Aprovar por baixo. Ícone do Lucide passa por `IconLucide`, que aceita o componente `forwardRef`.

- Card da lista de vendedores (`SellersPanel` em `Admin.tsx`): no celular (abaixo de `md`) o card é coluna. Primeiro avatar + nome/código (e os links da loja e do pagamento). Depois o WA e a comissão. Os botões Loja, Pgto, WhatsApp, Comissão e a lixeira ficam numa faixa com `flex-wrap`, `min-w-0` e sem `shrink-0`. Nada fica por cima do telefone nem sai do card. A partir de `md` o bloco de texto fica à esquerda e os botões à direita, como no computador. Não voltar os botões para a mesma linha flex do nome no celular.
- Card de envio do painel (`SendQueueCard` em `Admin.tsx`): a linha do pedido é em duas faixas. A de cima é a miniatura mais `#número · nome` (trunca com reticências) e a data logo abaixo. A de baixo é selo, valor e botões, com `flex-wrap`. **Pedido enviado** e a seta ficam no mesmo grupo e quebram juntos. A caixa de 320 px tem `overflow-x-hidden` e `overflow-y-auto`. Vale para Pedidos para Enviar, Envio Shopee e Motoboy. Não voltar selo, valor ou botão para a mesma linha do nome: o texto fica atrás e a lista ganha rolagem horizontal.
- Card da aba Pedidos: `OrdersPanel` é componente **separado** — state/handlers do pai (`storeCreditApplying`, `applyCustomerStoreCredit`, etc.) entram por **props**. Referência solta no filho vira `ReferenceError` e tela `Algo deu errado`. Helpers extraídos para `shipping-copy-list.ts` precisam **continuar exportados** se o card split ainda os chama (`findOrderProductForShipmentItem`). Menus do card (`Gerenciar EE`, `Copiar`) ficam em `AdminOrderCardActionMenus.tsx` — não reespalhar Etiqueta EE / Sync / Desvincular / Cancelar EE nem os três Copiar no wrap. **Copiar** no celular abre folha branca embaixo (`Sheet`); no desktop é dropdown opaco. Pedido **cancelado** esconde EnvioEcom, Vincular, etiqueta OCR, baixa e abater saldo; **Marcar Pago** e comprovante ficam. WhatsApp / copiar / detalhes / PDF já vinculado continuam.
- Lazy routes / chunks manuais no Vite quando já existirem — preservar o padrão local.
- Nome do package e tags SW (`ka-imports-admin`) são legado; UI fala **Yury**.

## Backend (`artifacts/api-server`)

- Um arquivo de rota por domínio em `src/routes/`; agregação em `routes/index.ts`.
- Lógica compartilhada em `src/lib/`; middlewares em `src/middlewares/`.
- Respostas de erro costumam ser JSON `{ error, message }`; handler global em `app.ts`.
- Timezone de runtime: `America/Sao_Paulo` nos scripts start/dev.
- Preferir estender rotas/schemas existentes a inventar camadas novas (Nest, etc.).

## Banco / schema

- Drizzle + **MySQL** apenas (`mysqlTable`, `drizzle-orm/mysql2`).
- Schemas em `lib/db/src/schema/`; export barrel em `schema/index.ts`.
- **Não** introduzir Postgres/Prisma “por hábito”.
- Migrations/push: configs em `drizzle.config.ts` e `lib/db/drizzle.config.ts`.

## Codegen

- OpenAPI em `lib/api-spec/openapi.yaml` → Orval → `lib/api-zod` + `lib/api-client-react`.
- Ao mudar contrato público: atualizar spec e regenerar; não editar gerados à mão sem necessidade.

## Anti-padrões (não repetir)

- Assumir Postgres / Google Sheets porque `replit.md` diz — **código é MySQL + DB de produtos**.
- Inventar domínio “barbearia”, agendamento de salão, ou copiar termos de outro produto (ex. tenant_loja1 genérico) sem evidência.
- Tratar Service Worker como PWA offline completo — é **só notificação**.
- Polling no gateway APPCNPay para confirmar PIX — confirmação via **webhook** + status no BD.
- Ler `Admin.tsx` inteiro ou zips/backups em toda tarefa.
- Commit automático sem pedido explícito do humano.
- Inventar stack (Next/Nest/Prisma) sem evidência neste repo.
- Na busca de pedidos do admin, tratar query só-dígitos com `includes` em telefone/nº parcial **antes** de igualdade em `orderNumber` — priorizar número exato do pedido.
- Texto da busca de pedidos/cobranças/clientes **no estado do `Admin` pai** — cada tecla redesenha cards, estoque e o poll de visitantes. Usar shell + debounce 300 ms + `startTransition`; pai só `seedSearch`.
- Cópia 48h: **não** escrever que “Aguardando coleta não conta” — conta como etiqueta pronta (`isLabelReadyStatus`). Não meter aguardando coleta em `isInTransitStatus`. Ver invariante em `regras-negocio.md`.
- Ao extrair lógica do `Admin.tsx` para `lib/`, **exportar** o que o `OrdersPanel` ainda usa. Função privada no módulo extraído = `ReferenceError` na lista de pedidos.
- Selo **Estoque OK** no card Admin: **não** casar saldo por overlap de tokens / “nome inclui”. Usar `checkOrderItemsHaveStock` (ID + recadastro nome único), igual à baixa.
- Rota Shopee: **não** baixar estoque ao marcar `enviado`. **Não** gravar a hora se o WhatsApp recusar. **Não** tratar "oi", "meu pedido" ou comprovante como ID. **Não** trocar todo `fetch("/api")` do domínio sem www: o cookie da sessão fica no host da loja. Só o POST desse botão vai para `https://yuri-imports-9483v.ondigitalocean.app`.
- No card de pedido, `setOrders` e `deleteSetting` **não** existem dentro de `OrdersPanel` nem de `ConfiguracoesPanel`. Usar `onSetOrderPatched` e `onDelete`.
- Liberar a senha do site quando o relógio do celular chega em zero, sem `GET /api/is-protected`. A contagem pode andar na tela; quem entra sem senha é o servidor (`decideSiteProtection`). Não misturar com `payment_password` nem com `promo_countdown_*`. Não disparar os três saves da liberação em paralelo nem reidratar o interruptor no `useEffect` de `settings` inteiro. Não reler esse save com `GET /api/settings`: o mapa público não traz `site_release_*` nem `site_password`. Não gravar `site_release_enabled` = `1` antes da data nova. Desligar continua pelo `0`. `DELETE` sem `res.ok` não tira a chave da tela.
- Montar `SocialProofWidget`, `FlashOfferHost` ou o chat de compostos como irmão do `SitePasswordGate`. O modal fica por cima de “Acesso Restrito” e o `POST /api/flash-offers/draw` gasta a visita única antes da senha. Eles ficam dentro do gate. `shouldMountStorefrontWidgets` devolve falso enquanto `site` é `true` ou ainda `null`.
- No card Pré-confirmados, **não** usar `hover:brightness` nem outro `filter` na linha. O `filter` vira bloco de contenção e a lista com `overflow` corta o lightbox. A foto do comprovante abre com `createPortal` no `document.body`. PDF não usa `<img>`.
- No `SendQueueCard`, **não** colocar “Cliente avisado”, o valor, “Pedido enviado” ou a seta na mesma linha flex da miniatura e do nome. A segunda linha quebra com `flex-wrap`. `overflow-y-auto` sem `overflow-x-hidden` liga a rolagem horizontal.
- No card de vendedor do admin, **não** deixar Loja/Pgto/WhatsApp/Comissão em `flex` + `shrink-0` ao lado do WA no celular. O texto fica atrás e o botão sai do card.
- **Não** chamar `clearSellerContext()` só porque a rota é `/`. O rodízio é para quem não tem link nem vendedor salvo. `home-next` não roda se `getActiveSellerCode()` ainda vale. **Não** gravar com `setSellerContext` o `sellerCode` que a API devolveu no rodízio.

## Manutenção da memória viva (obrigatória)

**Objetivo:** contexto alinhado ao código, organizado, evitando repetir erros.

Após **qualquer mudança relevante** no código (feature, bugfix com regra nova, auth, integração, schema, deploy, padrão, anti-padrão descoberto), o agente deve **incrementar** os `.md` certos em `.contexto-yuri-imports/`:

1. Atualizar `> Última atualização:` (AAAA-MM-DD)
2. Nova linha no **Changelog** (data | o quê | impacto | o que NÃO mudou)
3. Ajustar o corpo com fatos do código
4. Anti-padrão novo → documentar aqui (ou no arquivo de domínio adequado)

**Exceção (não atualizar):** typo cosmético, formatação, comentário trivial, rename local sem efeito de contexto. Na resposta final declarar: `memória viva: sem update (sem impacto)`.

Nesta pasta vivem os fatos do produto; Cursor Rules mandam consultar e incrementar. Commits da memória: **só com pedido explícito**.
