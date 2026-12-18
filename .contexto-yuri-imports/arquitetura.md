# Arquitetura — Yuri Import

> **Última atualização:** 2026-12-18

Stack, pastas e deploy **como existem no código**. Precedência: código > memória > tipagens.

## Changelog

| Data | O quê | Impacto | O que NÃO mudou |
|------|--------|---------|-----------------|
| 2026-12-18 | Tabela `order_payment_proof_hashes` | Migration idempotente em `scripts/migrations/2026-12-18-comprovante-duplicado.sql`. Só cria a tabela. O código não aplica em produção. Sem ela, confirmar com imagem responde 503 e não muda o pedido | Sem coluna nova em `orders`. Sem `tenant_id`. PIX sem comprovante não depende da tabela |
| 2026-12-18 | `GET /api/catalogo` e `GET /api/catalogo/pdf` | A loja ganha `/catalogo`. O PDF usa `pdfkit` e miniatura com `sharp`. Cache na memória do processo (10 min, no máximo 3 arquivos) e uma geração por vez. Sem tabela nova | `GET /api/products` continua igual. Sem `tenant_id`. A senha do site continua na frente da página e da API |
| 2026-12-14 | Colunas `orders.surplus_credit_user_id`, `surplus_credit_email`, `surplus_credit_document` | Nascem na subida (`ADD COLUMN`, erro 1060 ignorado). Guardam o cliente da sobra na hora em que ela nasce | Sem backfill. `surplus_pending_return` continua a fila. Sem `tenant_id` |
| 2026-12-06 | `product_stock_reservations.client_ip` | O runtime cria a coluna e, se a tabela já existir, faz ALTER. O IP da reserva é `req.ip` | Sem `tenant_id`. PIX e a senha de baixa iguais |
| 2026-12-06 | Coluna `products.show_page_stock` e tabela `product_stock_reservations` | O runtime cria a tabela e, se ela já existir, adiciona `settled_quantity` e `held_until_debit`. Pago fica sem prazo até a baixa. Não baixa depósito | `show_stock_quantity` continua só a quantidade crua. Sem `tenant_id`. PIX e a senha de baixa iguais |
| 2026-11-28 | Comprovante da pré-confirmação no R2, sem coluna nova | `GET /api/admin/orders/:id/payment-preconfirm/proof`. O objeto fica em `uploads/payment-proofs/` de `clayton-assets`, cifrado. A referência continua em `order_payment_preconfirms.proof_url` | `orders.status` igual. Sem `tenant_id`. A URL pública das fotos de produto igual |
| 2026-11-28 | O `/api` da Vercel leva um segredo de borda | Os dois `vercel.json` mandam `/api` para a DigitalOcean na mesma rota que apaga e grava `x-storefront-proxy-secret`. O fallback da página continua no rewrite | Sem mudança de domínio. O DNS da loja segue na Cloudflare só como nameserver; o `www` aponta para a Vercel |
| 2026-11-28 | Senha do site com liberação por data | `lib/site-release.ts` decide `GET /api/is-protected`. Chaves `site_release_*` em `site_settings`, fora de `PUBLIC_KEYS`. Sem ALTER | Pedido, PIX e a senha de baixa iguais. Sem `tenant_id` |
| 2026-11-28 | Jobs de backup da mídia e do atraso | Scripts em `scripts/src/`. O painel do app `yuri-imports` é que cria o agendamento; o repo não tem spec `.do/` | A API e o dump `db-backup-r2` continuam como estavam. Sem tabela nova |
| 2026-11-28 | Manifest da loja usa os ícones 192 e 512 | `public/manifest.webmanifest` ligado no `index.html`. `favicon-32.png` tem fundo transparente. O Apple Touch (180) usa o verde `#166534`, sem canto branco | CSP, rewrite da Vercel e a logo do cabeçalho iguais. O `sw.js` continua só notificação |
| 2026-11-27 | O GET da fila aceita `includeProof=0` | O card não seleciona `proof_url`. A aba, sem o parâmetro, continua com o comprovante | Mesma rota. Sem coluna nova |
| 2026-11-27 | O GET da fila de pré-confirmação devolve data e miniaturas | `orderCreatedAt` e até 4 produtos. A imagem só entra se for URL http(s) de até 400 caracteres | Mesma rota. Sem coluna nova. Status do pedido igual |
| 2026-11-27 | Tabelas `admin_user_roles`, `order_payment_preconfirms` e `admin_audit_log` | SQL em `scripts/migrations/2026-11-27-vendedora-preconfirmacao-auditoria.sql`. Não roda sozinho. Sem as tabelas o login atual segue | `orders.status` não ganha coluna nem valor novo. Sem `tenant_id` e sem filial |
| 2026-11-26 | Loja no domínio `www.compras-yu.com` | O apex `compras-yu.com` redireciona para `www`. Os hosts antigos continuam na allowlist de CORS | API continua em `yuri-imports-9483v.ondigitalocean.app`. O rewrite `/api` da Vercel igual |
| 2026-11-24 | Colunas `whatsapp_group_custom_posts.active` e `target_chats` (+ runtime) | Aviso personalizado pode ficar desligado e guardar o público. O lembrete `seed-filmagem-abertura` entra uma vez na subida. Imagem e link vazios continuam nas colunas que já existiam | Sem tabela nova e sem `tenant_id`. PIX, estoque e senha de baixa iguais |
| 2026-11-23 | Colunas da Rota Shopee | `orders`: `shopee_route_requested_at`, `shopee_order_id` varchar(32), `shopee_route_review_reason`, `shopee_wallet_credited_at`, com índice no ID e na hora. `order_shipments.shopee_route_sent_at`. O runtime só adiciona. Carteira: tipo `shopee_route_credit` | Sem tabela nova e sem `tenant_id`. PIX e estoque iguais |
| 2026-11-21 | Loja no domínio `www.imports-py.com` | `yuri-imports-py.com` foi bloqueado. O apex e o `www` do domínio novo estão na Vercel | API continua em `yuri-imports-9483v.ondigitalocean.app` |
| 2026-11-20 | Coluna `orders.filmagem_whatsapp_due_at` (+ runtime) e índice | Marca o prazo do texto 1 da filmagem. Pedido antigo fica nulo. A fila `whatsapp_outbound_queue` usa o `next_attempt_at` que já existia. `kind=gif` guarda o MP4 na coluna `image` | Sem tabela nova. Pedido, PIX e as outras colunas de WhatsApp iguais. Sem `tenant_id` |
| 2026-11-19 | A fila do WhatsApp também esvazia `celltech` | O mesmo `whatsapp_outbound_queue` e o job de 30s. `instance` já é varchar(16). Sem coluna nova e sem token na tabela | Pedido, PIX e as sessões do atendimento iguais. Sem `tenant_id` |
| 2026-11-19 | Loja no domínio `yuri-imports-py.com` | DNS na Hostinger aponta para a Vercel. `www` é o host da loja; o apex redireciona. `yury-imports.com` não resolve | API continua em `yuri-imports-9483v.ondigitalocean.app`. O rewrite `/api` da Vercel igual |
| 2026-11-18 | Coluna `label_debit_waived` em `orders` e `order_shipments` | A fila Baixa de etiqueta marca quem saiu sem descontar saldo. Runtime adiciona a coluna na subida | `inventory_reserved` continua sendo a baixa de verdade |
| 2026-11-17 | Tabela `whatsapp_outbound_queue` (+ runtime) | Fila do WhatsApp da Z-API. Job `whatsapp-outbound-job.ts` na subida. Sem token na tabela | Pedido, PIX e as tabelas de sessão do atendimento iguais. Sem `tenant_id` |
| 2026-11-17 | Painel do admin acima do menu em todas as telas | Cards, filas de envio, Produtos mais vendidos e os portais de foto ficam fora da condição `inicio`/`orders`. O menu continua logo abaixo | Atalhos PIX, KYC, Tickets e Reenvios só no Início. Desenho do menu, grupos, rotas e o GET de pedidos (mesmo De/até) iguais |
| 2026-11-17 | Menu do admin abaixo do painel em Início e Pedidos | Em `Admin.tsx`, os cards (incluindo Produtos mais vendidos) fecham antes do `<div>` com `AdminGroupedNav` | Desenho horizontal, grupos e rotas iguais. Nas outras telas o menu continua no topo do conteúdo |
| 2026-11-17 | Menu do admin em cima do conteúdo | `AdminGroupedNav`: linha de grupos e, embaixo, as telas do grupo aberto. No celular a linha rola para o lado. Sem lateral e sem gaveta | Grupos, rotas `/admin/<grupo>/<tela>`, chaves de setting e admin primário iguais |
| 2026-11-17 | Status da Cell Tech em `site_settings` | Chave `cell_tech_connection_status`. Sem tabela nova. A memória do processo vale junto com essa chave. O envio direto pela Z-API também grava o último envio ao grupo | `cell_tech_alerts`, `cell_tech_situation_state`, pedido e PIX iguais |
| 2026-11-17 | Admin em grupos com URL `/admin/<grupo>/<item>` | Menu em `adminNav.ts` + `AdminGroupedNav`. `/admin` abre Pedidos. `/admin/fornecedores` redireciona | Chaves de setting, PIX, estoque e a senha de baixa iguais. `Admin.tsx` não foi fatiado |
| 2026-11-16 | Tabelas `inventory_santa_catarina_balances` / `inventory_santa_catarina_movements` (+ runtime) | Quarto pool de estoque (Santa Catarina). Chave `santa_catarina` cabe em `inventory_pool` varchar(16) | Loja, Motoboy e Minas iguais |
| 2026-11-13 | Front aponta `/api` para a DigitalOcean | Os dois `vercel.json` reescrevem para `https://yuri-imports-9483v.ondigitalocean.app/api/:path*`. O CSP troca o host Railway por esse e pelo R2 | Manutenção, PIX, esgotado e a moderação iguais |
| 2026-11-12 | Tabela `whatsapp_group_moderation_log` (+ runtime) | Guarda a mensagem moderada no grupo para poder desfazer. Chave é o id da mensagem | Campanha dos grupos, atendimento e pedido iguais. Sem `tenant_id` |
| 2026-11-11 | Tabela `order_delivery_corrections` e coluna `orders.client_data_corrected_at` (+ runtime) | Link público `/corrigir-entrega` para CPF, CEP e endereço. Vale 7 dias, só sem etiqueta. A loja ganha a página e o modal do admin | PIX, estoque e a senha de baixa iguais. Sem `tenant_id` |
| 2026-11-10 | Tabela `customer_password_resets` (+ runtime) | Guarda o hash do link de senha, a expiração e o uso. A loja ganha `/redefinir-senha` | `customer_users` e a senha do admin iguais. Sem `tenant_id` |
| 2026-11-10 | Tabela `cell_tech_situation_state` (+ runtime) | Guarda desde quando a OS está na situação atual, se o Gestão Click não manda a data | `cell_tech_alerts`, pedido, PIX e frete iguais. Sem `tenant_id` |
| 2026-11-10 | Colunas `whatsapp_support_sessions.nudge_count` e `last_nudge_at` (+ runtime) | Marcam o aviso do menu e a hora dele. Colunas novas, com padrão 0 e nulo | O passo, o pedido pendente e os avisos de pedido iguais |
| 2026-11-04 | Tabela `cell_tech_alerts` (+ runtime) e job `cell-tech-job.ts` | Marca aviso de OS já enviado. Sem essa tabela o ciclo não manda mensagem | Pedidos, PIX e frete iguais. Sem `tenant_id` |
| 2026-11-01 | Coluna `flash_campaigns.sort_order` (+ runtime) | `POST /api/admin/flash-campaigns/:id/show-first` põe a campanha na frente do card | Sem `tenant_id`. Chance e visita iguais |
| 2026-11-01 | `GET /api/integrations/meta-ads/spend` | Outro sistema lê o gasto de `META_ADS_SHARE_ACCOUNT_ID`. Sem tabela e sem lançamento na loja | O job da conta da loja igual |
| 2026-11-01 | Job `meta-ads-job.ts` na subida da API | Lê o gasto da conta de anúncio e grava em `marketing_expenses`. Sem tabela nova | Sem as variáveis, o job fica quieto |
| 2026-10-23 | Coluna `flash_campaign_items.always_show` (+ runtime) | Cada produto da oferta pode voltar em todo carregamento | Sem `tenant_id`. Visita e repetição dos outros produtos iguais |
| 2026-10-19 | Tabelas `flash_campaigns`, `flash_campaign_items`, `flash_visits`, `flash_reservations` (+ runtime) | Oferta relâmpago da loja inteira, sem `tenant_id` | Catálogo, cupom e `orders` iguais; a linha do pedido só ganha `flashOffer` no JSON |
| 2026-10-19 | Coluna `flash_campaigns.repeat_after_hours` (+ runtime) | 0 a 2160. Acima de zero, a visita libera depois de `created_at` + horas | Sem `tenant_id` |
| 2026-10-16 | Coluna `orders.filmagem_delivery_whatsapp_sent_at` (+ runtime) | Marca o lembrete da filmagem na saída para entrega | O aviso do pagamento igual |
| 2026-10-16 | Coluna `orders.filmagem_whatsapp_sent_at` (+ runtime) | Marca que o WhatsApp da filmagem já foi para o n8n | O aviso de pedido pago igual |
| 2026-10-16 | Tabela `admin_images` (+ runtime) | Aba Imagem guarda nome e URL https das fotos enviadas | Fotos de produto e dos grupos iguais |
| 2026-10-11 | Coluna `whatsapp_group_custom_posts.duration_days` (+ runtime) | Guarda por quantos dias o aviso avulso permanece | A rodada de produtos igual |
| 2026-10-11 | Colunas `schedule_mode`, `schedule_times` e `interval_hours` em `whatsapp_group_custom_posts` | O aviso avulso guarda vários horários ou o intervalo | A rodada de produtos igual |
| 2026-10-11 | Coluna `whatsapp_group_custom_posts.caption` (+ runtime) | Guarda o texto que sai junto com a foto do aviso avulso | A rodada de produtos igual |
| 2026-10-11 | Tabelas `whatsapp_group_custom_posts` e `whatsapp_group_send_log` (+ runtime) | Agenda imagem e link dos grupos e marca o que já foi enviado | Pedidos e o menu de atendimento iguais |
| 2026-10-11 | Tabela `whatsapp_support_examples` (+ runtime) | Guarda pergunta e resposta do atendimento, sem telefone | Sessão do menu e os avisos de pedido iguais |
| 2026-10-10 | Coluna `whatsapp_support_sessions.pending_order` (+ runtime) | Guarda o número do pedido enquanto o atendimento espera o CPF | O restante da sessão igual |
| 2026-10-10 | Tabela `whatsapp_support_sessions` (+ runtime) | Guarda o passo do menu de atendimento por telefone | Pedidos e os avisos de WhatsApp iguais |
| 2026-10-10 | Coluna `orders.out_for_delivery_whatsapp_keys` (+ runtime) | Guarda os pacotes que já receberam o WhatsApp de saiu para entrega | Demais colunas de `orders` iguais |
| 2026-10-10 | Coluna `orders.delivered_whatsapp_keys` (+ runtime) | Guarda os pacotes que já receberam o WhatsApp de entregue | Demais colunas de `orders` iguais |
| 2026-10-10 | Coluna `orders.posted_whatsapp_keys` (+ runtime) | Guarda os pacotes que já receberam o WhatsApp de postado | Demais colunas de `orders` iguais |
| 2026-10-10 | Coluna `orders.tracking_whatsapp_codes` (+ runtime) | Guarda os códigos de rastreio que já saíram no WhatsApp | Demais colunas de `orders` iguais |
| 2026-10-10 | Coluna `orders.paid_whatsapp_sent_at` (+ runtime) | Marca que o WhatsApp do pedido pago já foi para o n8n | Demais colunas de `orders` iguais |
| 2026-10-09 | Tabela `checkout_drafts` (+ runtime) | Rascunho do checkout para a Reportana retomar em `/checkout?draft=` | Pedido e PIX iguais; o rascunho não guarda cartão |
| 2026-10-06 | Tabela `customer_subscriptions` (+ runtime) | PIX da mensalidade de protocolos (R$ 19,90) e `period_end` | `orders` e `custom_charges` iguais |
| 2026-10-02 | Colunas `shipping_forecast_date` em `orders` e `order_shipments` (+ runtime) | `PATCH /api/admin/orders/:id/shipping-forecast` grava YYYY-MM-DD. No split, `packageId` aponta o pacote | `enviado`, baixa de estoque e `shipping_queue` iguais |
| 2026-10-02 | Tabela `carrier_loss_incidents` (+ runtime) | Extravio/roubo por transportadora e região, lido na cotação EnvioEcom | Checkout e cópia 48h iguais |
| 2026-10-02 | Coluna `sellers.display_name` (+ runtime) | Nome do vendedor separado do slug do link | `sellers.slug` continua a chave do link e do `sellerCode` |
| 2026-09-23 | Coluna `orders.store_credit_withheld_from_edit` (+ runtime) | Sobra de edição que o admin escolheu não mandar à carteira | `store_credit_from_edit` continua o que foi creditado; `paidAmount` continua o PIX |
| 2026-09-17 | Coluna `orders.aguardando_estoque` (+ runtime) + `PATCH /api/admin/orders/:id/aguardando-estoque` | Sub-aba Admin Pedidos aguardando estoque | Demais colunas de `orders` iguais |
| 2026-09-04 | Tabela `order_shipments` (+ runtime) — 1 pedido → N envios EnvioEcom | Pacote por pool (Minas/Motoboy/Foz) com barcode/PDF próprios | Colunas 1:1 em `orders` continuam para pedido sem split |
| 2026-09-03 | Tabelas `suppliers` / `supplier_purchases` / `supplier_purchase_items` | Compra com fornecedor na aba Despesas | Estoques e lançamento avulso iguais |
| 2026-09-03 | Coluna `orders.store_credit_from_edit` + ledger `order_edit_surplus` | Sobra de edição de pedido na carteira | `paidAmount` continua o PIX recebido |
| 2026-09-02 | Tabelas `customer_store_credits` / `customer_store_credit_ledger` + colunas de seguro no pedido | Carteira de saldo e snapshot do seguro | Afiliado e PIX iguais |
| 2026-08-31 | Tabela `order_activity` (+ runtime) para histórico do pedido no Admin | Eventos por `order_id` | Colunas de `orders` iguais |
| 2026-08-30 | Tabelas `inventory_minas_balances` / `inventory_minas_movements` | Terceiro pool de estoque (Minas) | Loja e Motoboy iguais |
| 2026-08-29 | `orders.envioecom_account_id` (+ runtime) para multi-conta EnvioEcom | Pedido sabe qual API gerou o envio | Demais colunas iguais |
| 2026-08-28 | Widget de compostos = menu produto→assunto (`/api/chat/guide`) | Sem chat aberto na loja | Stack/deploy iguais |
| 2026-08-26 | Deploy API Railway: repo Git **`wallandrade/barbearia`** / `main` (auto-deploy). Remote `oficialkaimports` é paralelo/legado | Redeploy do mesmo commit antigo não puxa whitelist Motoboy | Domínio `api.yury-imports.com` igual |
| 2026-08-19 | `support_tickets.problem_type` + `missing_products_json` | Cliente marca itens faltantes; admin reenvia só esses | Auth/deploy iguais |
| 2026-08-19 | `orders.parent_order_id` (+ runtime) para reenvio como pedido filho | Liga filho → pai no suporte | Stack/deploy iguais |
| 2026-08-18 | Rotas `bank-statement` + campos `bank_deposit_*` em `orders` | Conciliação extrato OFX no admin | Stack/deploy iguais |
| 2026-08-11 | Baseline arquitetural do monorepo | Orientação de stack/pastas | App intocado nesta missão |

## Visão geral

Monorepo **pnpm** + TypeScript sob `Clayton/` (repo git; remote `barbearia` / também `oficialkaimports`).

| Pacote | Path | Função |
|--------|------|--------|
| API | `artifacts/api-server` | Express 5, rotas `/api/*` |
| Frontend loja/admin | `artifacts/ka-imports` | React 19 + Vite 7 (**nome legado** do package) |
| Mockup sandbox | `artifacts/mockup-sandbox` | Sandbox Vite separado |
| DB | `lib/db` | Drizzle + MySQL (`mysql2`) |
| OpenAPI | `lib/api-spec` | Spec + Orval |
| Zod gerado | `lib/api-zod` | Schemas gerados |
| Client React Query | `lib/api-client-react` | Client gerado |
| Scripts | `scripts` | seeds, patches, smoke tests |

Workspace: `pnpm-workspace.yaml` (`artifacts/*`, `lib/*`, `scripts`).

## Stack (evidência)

- **FE:** React 19.1, Vite 7, Tailwind 4, Wouter, Zustand, TanStack Query, Framer Motion — `artifacts/ka-imports/package.json`, catalog no `pnpm-workspace.yaml`. `SitePasswordGate` bloqueia a vitrine. Prova social, relâmpago e o chat de compostos são filhos do gate e só montam com `shouldMountStorefrontWidgets`.
- **Admin:** rotas Wouter `/admin`, `/admin/:group` e `/admin/:group/:item` renderizam `pages/Admin.tsx`. O mapa (grupo, slug, aba, `primaryOnly`) está em `pages/admin/adminNav.ts`. O menu visual é `components/admin/AdminGroupedNav.tsx` (linha de grupos e linha das telas do grupo aberto; no celular as linhas rolam para o lado). Em qualquer tela ele fica abaixo dos cards do painel, depois de Produtos mais vendidos. Os atalhos PIX, KYC, Tickets e Reenvios continuam só no Início. Não voltar o menu lateral nem a gaveta. Não subir o menu para cima dos cards. Não esconder o painel fora de Início e Pedidos. `/admin` cai em Pedidos (`/admin/vendas/pedidos`). `/admin/fornecedores` vai para `/admin/catalogo/fornecedores`.
- **BE:** Express `^5` — `artifacts/api-server/package.json`; entry `src/index.ts`, app `src/app.ts`, rotas `src/routes/`. A senha do site é decidida em `lib/site-release.ts` e lida em `GET /api/is-protected` (`routes/settings.ts`).
- **DB:** **MySQL** — `drizzle.config.ts` (`dialect: "mysql"`), `lib/db/src/index.ts` (`drizzle-orm/mysql2`), schemas com `mysqlTable`.
- **Validação:** Zod (incl. `zod/v4` em schemas DB); muita validação manual nas rotas.
- **Codegen:** Orval a partir de `lib/api-spec/openapi.yaml`.

### Divergências de docs antigos

- `replit.md` / `.replit` falam **PostgreSQL** → **falso hoje**; usar MySQL.
- Comentários/docs sobre **Google Sheets** como fonte de produtos → não há integração Sheets ativa encontrada; produtos vêm do DB (`routes/products.ts`).

## Banco (tabelas)

Schemas em `lib/db/src/schema/*.ts` (export em `index.ts`):

`orders`, `checkout_drafts`, `order_shipments`, `order_activity`, `carrier_loss_incidents`, `custom_charges`, `admin_users`, `admin_sessions`, `customer_users`, `customer_subscriptions`, `customer_store_credits`, `customer_store_credit_ledger`, `coupons`, `products`, `product_stock_reservations`, `product_cost_history`, `site_settings`, `sellers`, `shipping_options`, `order_bumps`, `kyc_documents`, `social_proof_settings`, `social_proof_fake_entries`, `affiliates`, `affiliate_referrals`, `affiliate_commissions`, `affiliate_credit_uses`, `raffles`, `raffle_reservations`, `raffle_results`, `raffle_promotions`, `support_tickets`, `reshipments`, `manual_reshipments`, `inventory_balances`, `inventory_movements`, `inventory_motoboy_balances`, `inventory_motoboy_movements`, `inventory_minas_balances`, `inventory_minas_movements`, `inventory_santa_catarina_balances`, `inventory_santa_catarina_movements`, `manual_return_items`, `marketing_expenses`, `suppliers`, `supplier_purchases`, `supplier_purchase_items`, `seller_commission_batches`, `motoboy_neighborhoods`, `motoboy_bookings`, `motoboy_cep_ranges`, `shipping_queue`, `admin_images`.

## Auth (resumo)

- Admin: sessões em `admin_sessions` + cookie/token — `routes/admin-auth.ts`.
- Cliente: Bearer em memória — `middlewares/customer-auth.ts` / `routes/customer-auth.ts`.
- Detalhes: ver `auth-permissoes.md`.

## Integrações (resumo)

APPCNPay, DentPeg, webhooks, Cloudflare R2, Brevo, WhatsApp (links), SSE admin, OCR/OpenAI etiquetas, **biblioteca de compostos** (`/api/chat/guide/*`, menu clicável), ip-api.com, **EnvioEcom** (frete/etiqueta/rastreio), **OFX Inter** (conciliação depósito). Detalhes: `integracoes.md`.

## Deploy

- **API:** Railway + Nixpacks — serviço `@workspace/api-server` ligado a GitHub **`wallandrade/barbearia`** / branch **`main`** (auto-deploy on push). Start: `railway.json` + `nixpacks.toml`.
- **FE:** Vercel — `vercel.json` / `artifacts/ka-imports/vercel.json` mandam `/api/(.*)` para `https://yuri-imports-9483v.ondigitalocean.app/api/$1` na mesma rota que grava `x-storefront-proxy-secret`. O browser fala com o mesmo host da loja. O host da API resolve em IPs da Cloudflare da App Platform, e o ingress fica atrás disso. O `manifest.webmanifest` fica fora desse rewrite e aponta `/icon-192.png` e `/icon-512.png`. `favicon-32.png` é RGBA transparente; `apple-touch-icon.png` é RGB com fundo `#166534`.
- **Jobs de backup:** App Platform `yuri-imports`. Dump `db-backup-r2`, mídia `media-backup-r2`, vigilante `backup-watchdog`. YAML e envs em `docs/DB_BACKUP_R2.md` e `docs/MEDIA_BACKUP_R2.md`. Não há spec `.do/` aplicada pelo repo.
- Remote **`oficialkaimports`** existe em paralelo (histórico divergente); **não** é o source do Railway deste serviço.
- Anti-padrão: no Railway, **Redeploy** do deployment antigo (ex. frete grátis) sem puxar a `main` nova — a API fica sem settings novas (ex. `motoboy_eligible_product_ids` → 400 `INVALID_KEY`). Preferir deploy da `main` atual (push novo ou Deploy latest).

## Áreas caras / leitura seletiva

**Não abrir por padrão em toda tarefa:**

- `node_modules/`, `dist/`, `.pnpm-store/`
- `ka-imports-frontend-backup.zip`, zips / `attached_assets/`
- `artifacts/ka-imports/src/pages/Admin.tsx` (arquivo enorme — ler por busca/seção)
- Docs de análise longos na raiz (`PERFORMANCE_OPTIMIZATION_ANALYSIS.md`, `PRODUCT_CATALOG_ANALYSIS.md`, `*CATALOG*`, etc.) salvo se a tarefa for sobre aquele tema
- Pacotes gerados só se for mexer em codegen: `lib/api-zod`, `lib/api-client-react`, `*.tsbuildinfo`

## Incertezas

- Domínio público da loja: `www.compras-yu.com` (Vercel). O apex redireciona para `www`. `imports-py.com`, `yuri-imports-py.com` e `yury-imports.com` ficam só como hosts antigos.
- TODO confirmar: DentPeg em produção vs fallback experimental.
- TODO confirmar: Google Sheets removido de vez (parece sim).
