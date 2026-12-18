# Auth e permissões — Yuri Import

> **Última atualização:** 2026-12-18

RBAC/admin e auth de cliente **como implementados**. Precedência: código > memória.

## Changelog

| Data | O quê | Impacto | O que NÃO mudou |
|------|--------|---------|-----------------|
| 2026-12-18 | Segundo pedido pago só o admin principal libera | A vendedora de confiança continua marcando pago direto. A limitada continua só na pré-confirmação. `releaseLegitimate` no status e na aprovação vale só com `isPrimary`. PIX não aceita essa liberação | Papel `vendedora`, sessão e o 403 das rotas de preço, estoque e envio iguais. Sem filial |
| 2026-12-14 | Edição de pedido: e-mail, CPF e desconto só com admin principal | O vendedor limitado continua editando item, endereço e telefone. O corpo não muda desconto nem o destino da sobra | A vendedora segue sem a rota. O envio da sobra continua só com o principal |
| 2026-12-06 | Login do admin usa o mesmo `/api` do painel | `POST /api/admin/login` não segue mais `VITE_API_URL`. O verify só volta ao login no 401. Falha de rede ou 403 mostra a mensagem e mantém o token. O papel vendedora continua no verify. As chamadas do painel mandam cookie e Bearer. Um 401 só desloga se o verify também recusar | Sessão de 12 h, cookie, Bearer e senha PBKDF2 iguais |
| 2026-11-28 | Comprovante da pré-confirmação abre para qualquer login do admin | `GET .../payment-preconfirm/proof` não olha papel nem quem enviou. Sem sessão, 401 | Aprovar e recusar continuam só com o admin principal. O card da fila continua só para ele |
| 2026-11-28 | Widgets da vitrine respeitam a senha do site | `useStorefrontWidgetsAllowed` fica falso na tela “Acesso Restrito” e enquanto `site` ainda é desconhecido. Rota isenta e `ka_site_unlocked` continuam liberando na hora | Não é login de admin nem de cliente. `PaymentPasswordGate` segue separado |
| 2026-11-27 | Card Pré-confirmados só com admin principal | O painel não monta o card para a vendedora. A fila continua em `requirePrimaryAdmin` | Sessão, papel e o bloqueio 403 das rotas de preço, estoque e envio iguais |
| 2026-11-27 | Papel vendedora no login do admin | Conta própria, PBKDF2, desativar e trocar senha só o admin principal. Ela vê pedidos e o resumo financeiro. Pré-confirma pagamento. Preço, desconto, estoque, produto, cupom, configuração, usuário e envio respondem 403 | Sessão de 12 h, cookie e o admin primário iguais. Senha de baixa não foi aberta. Sem filial |
| 2026-11-23 | Crédito da Rota Shopee só com acesso global | `POST /api/admin/orders/:id/shopee-wallet-credit` exige `hasGlobalAccess`. O botão some para o admin de vendedor. Avisar o cliente e gravar o ID seguem o escopo do pedido | Sessão, senha de baixa e PIX iguais |
| 2026-11-17 | Menu esconde Conciliação, DRE, Despesas e Webhook do PIX de quem não é primário | `PRIMARY_ONLY_TABS` em `adminNav.ts`. O restante do que já era só primário continua | API de extrato, depósitos, DRE e despesas segue `requireAdminAuth`. Webhook PIX público não foi mexido |
| 2026-11-16 | Senha de baixa vale para Santa Catarina | Dar baixa agora desse pool pede a mesma senha de Motoboy/Minas. O espelho baixa `santa_catarina` só com o token | Foz Guaçu continua sem senha. Janela de 30 min igual |
| 2026-11-10 | Aba Entrar sem CPF | A tela `/login` pede só e-mail e senha. O pedido sem conta continua ligando pelo e-mail. CPF já gravado na conta continua valendo | API de login ainda aceita `document`. Aba Criar conta, pharma e o claim iguais |
| 2026-11-10 | Pedido de senha diz o que aconteceu | `POST /api/auth/forgot-password` devolve `sent`, `unknown_email`, `rate_limited`, `invalid_email`, `not_configured` ou `failed`. Sucesso só com `messageId` do Brevo. Log do e-mail ausente sai mascarado | Token SHA-256, 1 h, uso único, limite 3/e-mail e 8/IP, PBKDF2 e `set-password` iguais |
| 2026-11-10 | Cliente pede link de senha por e-mail | `POST /api/auth/forgot-password` responde sempre a mesma frase. `POST /api/auth/reset-password` troca a senha com o token. A tela `/redefinir-senha` cria a senha nova. O admin continua com `set-password` | Sessão, PBKDF2 e a senha de baixa iguais. PIX, estoque e Cell Tech iguais |
| 2026-11-08 | Senha admin, query e scripts | Login aceita SHA-256 antigo e PBKDF2 novo. Criar, trocar e semear senha grava PBKDF2. `?token=` de admin só com `ADMIN_ALLOW_QUERY_TOKEN=true`. Scripts exigem usuário e senha no ambiente | Sessão de 12 h, cookie e Bearer iguais. Cliente continua PBKDF2. O login não migra o hash antigo |
| 2026-10-28 | Baixa do espelho Motoboy/Minas sem senha | `POST /api/integrations/inventory/exit` aceita só o token. `GET .../exit-status` devolve `passwordRequired: false` | Dar baixa agora no Admin, hash da senha e token do snapshot iguais |
| 2026-10-19 | Aba Promoções e `/api/admin/flash-campaigns` só com `requirePrimaryAdmin` | Admin de vendedor não vê e não grava a oferta relâmpago | Cupons, produtos e a sessão iguais |
| 2026-10-15 | Lista negra compartilhada: pull por `LOSS_SYNC_TOKEN` (Bearer / `X-Api-Key`); webhook com `LOSS_SYNC_WEBHOOK_SECRET`; leitura da outra loja com `LOSS_PEER_TOKEN` | Sem token o snapshot responde 503. A cotação não usa sessão admin | Snapshot de estoque e cobertura Motoboy iguais |
| 2026-10-05 | Login da loja pharma: dois botões, **Não tenho conta** (cadastro) e **Esqueci minha senha** (WhatsApp com o e-mail) | O cliente não cai mais no cadastro quando só esqueceu a senha | Login/cadastro e `set-password` do admin iguais; sem reset por e-mail |
| 2026-09-18 | Carteira na aba Clientes: `POST /api/admin/customers/:id/store-credit` só admin primário (`hasGlobalAccess`); `GET /admin/customers` mostra saldo a qualquer admin autenticado | Ajustar/zerar na lista sem ir na aba Seguro | Impersonate/senha e aba Seguro iguais |
| 2026-09-10 | Janela da senha de baixa Motoboy/Minas: **30 min** | Uma senha cobre várias baixas no período | GET snapshot e token iguais |
| 2026-09-10 | Senha de baixa: modal no Dar baixa agora Motoboy/Minas; `POST /admin/integrations/inventory/unlock`; janela 10 min no espelho | Dá para digitar a senha no Admin | GET snapshot e token iguais |
| 2026-09-02 | Cadastro/login cliente: CPF opcional; pedidos guest ligam por e-mail **ou** CPF (`customer_users.document`) | Saldo da garantia 100% pode cair depois do cadastro | Sessão in-memory; senha PBKDF2 |
| 2026-09-02 | Carteira: `GET /api/me/store-credit`; ajuste `requirePrimaryAdmin`; sinistro admin `requireAdminAuth`; sinistro cliente no próprio pedido | Aba Seguro só primário | Afiliado e login iguais |
| 2026-08-29 | CRUD contas EnvioEcom extras: gravar/apagar `requirePrimaryAdmin`; listar `requireAdminAuth` | Vendedor escolhe API no card; só primário cadastra token | Login/sessão iguais |
| 2026-08-28 | Aba Admin **Biblioteca** fora de `PRIMARY_ONLY_TABS` | Todo admin vê as fichas | Chat `/api/chat/*` continua público |
| 2026-08-27 | Chat `/api/chat/*` público (sem Bearer / sem checkout token) | Login consegue perguntar | Auth admin/cliente iguais |
| 2026-08-26 | Sync Motoboy cobertura: pull autenticado por `MOTOBOY_SYNC_TOKEN` (Bearer / `X-Api-Key`); webhook outbound com `MOTOBOY_SYNC_WEBHOOK_SECRET` | Espelho externo lê/recebe cobertura | Portal token / admin sessions iguais |
| 2026-08-20 | Portal Motoboy: auth por `MOTOBOY_PORTAL_TOKEN` (query `k` / header `X-Motoboy-Token`); propostas aprovadas só por `requirePrimaryAdmin` | Motoboy sem login admin | Sessões admin/cliente iguais |
| 2026-08-12 | Admin pode redefinir senha de cliente (`POST /api/admin/customers/:id/set-password`) e ver/copiar a nova senha no painel | Suporte a login do cliente sem recuperar hash | Impersonate e listagem de clientes iguais |
| 2026-08-11 | Baseline auth | Orientação de escopos | Sem mudança de código |

## Site / payment password gate

- FE: `SitePasswordGate` / `PaymentPasswordGate` — barreira de acesso ao site ou ao link de pagamento, **não** é auth de admin nem de cliente.
- A senha não sai em `GET /api/is-protected`. Quem libera no horário é o servidor (`decideSiteProtection`). O visitante entra com o cookie httpOnly `yury_site_unlock`, não com `sessionStorage`. Sem cookie, a lista de produtos não sai.
- Prova social, promoção relâmpago e o chat de compostos só montam quando `shouldMountStorefrontWidgets` é verdadeiro (rota isenta, sessão `ka_site_unlocked`, ou `GET /api/is-protected` com `site: false`). Na espera e com `site: true` eles ficam desmontados, então o sorteio não grava a visita.
- Fora da senha do site: `/admin`, `/kyc`, `/motoboy`, `/checkout`, `/pix`, `/success`, `/pagamento`, `/payment-link`, `/redefinir-senha` e `/corrigir-entrega`.

## Admin

- Rotas: `artifacts/api-server/src/routes/admin-auth.ts`.
- Login `/api/admin/login` na mesma origem do painel (`BASE/api`, sem `VITE_API_URL`). Verify `/api/admin/verify`.
- O painel só manda de volta para `/admin/login` quando o verify responde 401. Rede fora ou outro status mostra o erro e deixa o token no `sessionStorage`. A ida de `/admin` para `/admin/vendas/pedidos` cancela o verify anterior para ele não apagar a sessão.
- `adminFetch` manda o cookie (`credentials: include`) junto com o Bearer. Se uma lista responder 401 e o verify ainda aceitar a sessão, o painel não desloga.
- Sessão persistida em `admin_sessions`; token no JSON + cookie httpOnly `admin_session`.
- Seed se `admin_users` vazio: `ADMIN_USERNAME`/`ADMIN_PASSWORD` (primário) e `ADMIN_USERNAME_2`/`ADMIN_PASSWORD_2` (secundário). O seed grava PBKDF2.
- Hash de senha admin: PBKDF2 nas senhas novas. SHA-256 + salt ainda valida o que já está no banco. Comparação em tempo constante. `?token=` só com `ADMIN_ALLOW_QUERY_TOKEN=true`.
- Middlewares: `requireAdminAuth`, `requirePrimaryAdmin` (mesmo arquivo de rotas/auth). `forbidSellerStaff` bloqueia a vendedora nas rotas de escrita de preço, desconto, estoque, produto, cupom, configuração, usuário e envio.
- Papel `vendedora` fica em `admin_user_roles` (migration). Sem a tabela, o login continua admin. Conta inativa não entra e a sessão cai.
- A vendedora enxerga a loja inteira nas rotas liberadas (não é filial). O restante do `/api/admin` responde 403 dentro do `requireAdminAuth`.
- O card **Pré-confirmados** do painel só é montado para o admin principal. A vendedora não vê. Aprovar e recusar continuam em `requirePrimaryAdmin`.

### Escopo

- `isPrimary === true` → acesso global.
- Admin não primário → precisa de seller vinculado via env `ADMIN_SELLER_SCOPE_MAP` (JSON `{"usuario":"seller-slug"}`). Sem vínculo → erro pedindo configuração do mapa.
- Gestão de usuários admin (criar, promoção `isPrimary`, senha): rotas sob `/api/admin/users*` com `requirePrimaryAdmin` onde aplicável.
- Troca de vendedor de um pedido: `PATCH /api/admin/orders/:id/seller` = `requirePrimaryAdmin`. O card mostra **Trocar vendedor** só com `isPrimary`.
- Crédito da Rota Shopee: `POST /api/admin/orders/:id/shopee-wallet-credit` exige `hasGlobalAccess`. O card mostra **Lançar crédito na carteira** só com `isPrimary`. Avisar o cliente e salvar o ID usam o escopo do vendedor.
- Contas extras EnvioEcom: `POST/PUT/DELETE /api/admin/envioecom/accounts` = `requirePrimaryAdmin`; `GET` = qualquer admin autenticado (seletor no card).
- **Não** há multi-tenant por `tenant_id`; isolamento = `sellerCode` + escopo.
- Aba **Biblioteca** (fichas de compostos): todos os admins autenticados; não está em `PRIMARY_ONLY_TABS`. API das fichas continua pública (`/api/chat/*`).
- Aba **Promoções** (oferta relâmpago): `PRIMARY_ONLY_TABS`. `GET/POST/PATCH/DELETE /api/admin/flash-campaigns` = `requirePrimaryAdmin`.
- Aba **Seguro**: `PRIMARY_ONLY_TABS`. `GET/POST /api/admin/store-credits*` = `requirePrimaryAdmin`. `POST /api/admin/orders/:id/insurance-claim` = `requireAdminAuth`.
- Aba **Clientes**: listagem `GET /api/admin/customers` = `requireAdminAuth`. Ajuste de carteira `POST /api/admin/customers/:id/store-credit` = admin primário (`hasGlobalAccess`), igual senha/impersonate.
- Menu: `primaryOnly` no `adminNav.ts` esconde a tela para quem não é primário e o efeito manda de volta para Pedidos. Além do que a barra antiga já escondia, Conciliação (Extrato e Depósitos), DRE, Despesas e Webhook do PIX agora também ficam só no menu do primário. As rotas `GET/POST /api/admin/bank-statement/*`, `GET /api/admin/bank-deposits`, `GET /api/admin/financial-dre` e `/api/admin/expenses` continuam `requireAdminAuth`. O POST público `/api/webhook/pix` não tem sessão admin.

## Portal Motoboy (link secreto)

- Env API: `MOTOBOY_PORTAL_TOKEN` (obrigatório; sem ele o portal responde 503).
- FE: `/motoboy?k=<token>` (também header `X-Motoboy-Token`).
- Rotas públicas autenticadas pelo token: `GET/POST /api/motoboy-portal/*`.
- Aprovar/rejeitar: `POST /api/admin/motoboy-proposals/:id/approve|reject` com `requirePrimaryAdmin`.
- Propostas não alteram preços até aprovação.

## Sync cobertura Motoboy (espelho externo)

- Env API: `MOTOBOY_SYNC_TOKEN` (pull; sem ele → 503), `MOTOBOY_SYNC_WEBHOOK_URL`, `MOTOBOY_SYNC_WEBHOOK_SECRET` (push; sem URL = no-op).
- Pull: `GET /api/integrations/motoboy/coverage` com Bearer ou `X-Api-Key`.
- Não usa sessão admin nem `MOTOBOY_PORTAL_TOKEN`.

## Sync estoque Motoboy + Minas + Santa Catarina (espelho externo)

- Pull: `GET /api/integrations/inventory/snapshot` — Bearer ou `X-Api-Key` = `INVENTORY_SYNC_TOKEN` ou, se vazio, `MOTOBOY_SYNC_TOKEN`. Sem token → 503.
- Baixa: `POST /api/integrations/inventory/exit` — mesmo token, **sem senha**. Pool `motoboy`, `minas` ou `santa_catarina`. `GET .../exit-status` devolve `passwordRequired: false`. `POST .../unlock` continua; o exit não exige a janela.
- Admin Pedidos: Dar baixa agora Motoboy/Minas/Santa Catarina — mesma senha (modal). Foz sem senha.
- Admin: `GET /api/admin/integrations/inventory/exit-access` e `POST .../unlock` = `requireAdminAuth`. `PUT .../exit-password` = `requirePrimaryAdmin`. Hash, senha não volta no GET.
- Push: `INVENTORY_SYNC_WEBHOOK_URL` + `INVENTORY_SYNC_WEBHOOK_SECRET` (secret pode cair no da cobertura). Sem URL = no-op.
- Não usa sessão admin.

## Lista negra compartilhada (outra loja)

- Pull: `GET /api/integrations/loss-blacklist/snapshot` — Bearer ou `X-Api-Key` = `LOSS_SYNC_TOKEN`. Sem token → 503.
- Push: `LOSS_SYNC_WEBHOOK_URL` + `LOSS_SYNC_WEBHOOK_SECRET` (secret pode cair no da cobertura). Sem URL = no-op.
- Leitura da outra loja: `LOSS_PEER_SNAPSHOT_URL` + `LOSS_PEER_TOKEN`. Não usa sessão admin.
- O snapshot não leva nome, pedido, CEP nem rastreio.

## Cliente (customer)

- Registro/login: `routes/customer-auth.ts` + `middlewares/customer-auth.ts`. A API aceita **CPF opcional** (`document`) e grava em `customer_users.document`. A aba **Entrar** de `/login` não envia CPF. A aba **Criar conta** continua com o campo.
- Pedidos guest: `guestAccessToken` em `orders` (sem conta → sem senha). Ao cadastrar/entrar/abrir Meus pedidos ou carteira, liga `userId` se o **e-mail ou o CPF** da compra bater (`claimGuestOrdersForCustomer`).
- Sessão **em memória** via Bearer token (não tabela de sessão de cliente) — cai em restart/deploy.
- Senha cliente: **PBKDF2** + salt (hash irreversível) — **não** existe “mostrar senha original”.
- Recuperação: `POST /api/auth/forgot-password` (público) responde `{ ok, status, message }`. `sent` só quando o Brevo devolve `messageId`. Sem conta: `unknown_email`. Limite: `rate_limited` (3/hora por e-mail, 8/hora por IP). E-mail malformado: `invalid_email`. Sem chave/remetente: `not_configured`. Falha do Brevo: `failed`. O log do e-mail ausente sai mascarado (`an***@domínio`), sem token e sem senha. Se a conta existir, grava só o SHA-256 do token em `customer_password_resets` (1 h, uso único, invalida os anteriores). `POST /api/auth/reset-password` aplica PBKDF2 novo, o mesmo de `set-password`. A página é `/redefinir-senha`. O WhatsApp continua no diálogo.
- Loja pharma (`PharmaLoginDialog`): **Não tenho conta** abre o cadastro; **Esqueci minha senha** pede o e-mail e envia o link, e ainda tem o botão do WhatsApp. A redefinição pelo admin (`set-password`) continua.
- Admin primário: `POST /api/admin/customers/:id/set-password` gera ou define nova senha e devolve o plaintext **uma vez**; UI Admin aba Clientes → botão **Senha**.
- Admin primário: impersonate `POST /api/admin/customers/:id/impersonate`.
- Admin primário: carteira do cliente `POST /api/admin/customers/:id/store-credit` (`add` / `zero`); listagem já manda `storeCreditBalance`.
- Chat de compostos (`/api/chat/*`): **público** (login ainda sem sessão); sem Bearer. Rate limit na rota.
- Saldo da loja: `GET /api/me/store-credit` e `POST /api/me/orders/:id/insurance-claim` com `requireCustomerAuth` (só o próprio pedido).

## Checkout / anti-abuso (relacionado)

- Token HMAC de checkout: `GET /api/security/checkout-token`, header `x-checkout-token` em writes públicas sensíveis (`app.ts`).
- CORS `allowedHeaders` lista `Content-Type` e `Authorization` — TODO confirmar com humano se `x-checkout-token` precisa ser liberado explicitamente no CORS.

## Incertezas

- TODO confirmar com humano: mapa oficial de sellers para admins secundários em produção.
- TODO confirmar: persistir sessão de cliente no DB vs manter in-memory.
