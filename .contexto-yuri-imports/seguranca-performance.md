# Segurança e performance — Yuri Import

> **Última atualização:** 2026-12-18

Controles de segurança/performance **no código** (`artifacts/api-server/src/app.ts` e afins).

## Changelog

| Data | O quê | Impacto | O que NÃO mudou |
|------|--------|---------|-----------------|
| 2026-12-18 | Catálogo recusa anabolizante, porta estranha e excesso de pedido | Nome comercial e abreviação (Anavar, Testo, T.E., Blend hormonal e as substâncias) saem do `/catalogo` e do PDF. NAT64, 6to4, `::a.b.c.d` e `fec0::/10` com IPv4 interno não baixam foto. Só portas 80 e 443. A logo cabe nos mesmos 45 segundos. 90 listas e 15 PDFs por IP a cada 10 minutos. O admin só grava imagem http(s) pública ou data URL do upload | Imagem já salva não é reescrita. PIX, senha de baixa e o `GET /api/products` iguais. Sem escrita no banco |
| 2026-12-18 | PDF do catálogo não puxa foto interna nem gera dois ao mesmo tempo | `GET /api/catalogo` e `GET /api/catalogo/pdf` exigem a vitrine aberta (401 `SITE_LOCKED`). Foto só de URL http(s) pública. Cada foto tem teto de tamanho e de tempo. Uma montagem por vez; a segunda escolha diferente responde 429. O arquivo fica em cache privado por 10 minutos | PIX, senha de baixa e o `GET /api/products` iguais. Sem escrita no banco |
| 2026-12-14 | Sobra da edição não segue e-mail ou CPF do corpo | O destino é o cliente gravado, congelado quando a sobra nasce. Vendedor limitado não grava e-mail, CPF nem desconto por essa rota. Nenhum caminho automático credita a sobra | PIX antigo, compra de esgotado, expiração de reserva e a senha de baixa iguais. Sem n8n |
| 2026-12-06 | Bump rejeitado avisa a linha do carrinho | Sem oferta ativa, o `PRICE_CHANGED` leva `lineKey` e `bumpLine`. O retry manda o catálogo | Webhook de PIX, senha de baixa e a reserva da página iguais |
| 2026-12-06 | Preço PIX do bump não vem do cartão | O carrinho recalcula a linha com a oferta, a tabela e o pacote guardados. Sem a tabela, a quantidade do bump não muda. O sync do cartão não substitui a oferta | Webhook de PIX, senha de baixa, cupom e compra de esgotado iguais |
| 2026-12-06 | Excedente do bump pede confirmação do total | Se a linha passa do pacote, `PRICE_CHANGED` devolve a parte da oferta e a parte na tabela. O pedido não grava até o cliente mandar esses preços. O carrinho separa as duas partes | Webhook de PIX, senha de baixa, cupom e compra de esgotado iguais |
| 2026-12-06 | Log da troca de depósito não leva cliente nem senha | `[inventory-pool]` mostra o id do pedido, os dois pools e o nome do erro. A falha aborta a transação | PIX, senha de baixa e CORS iguais |
| 2026-12-06 | Reserva da página não usa o IP do ingress | O teto de 3 por IP usa o visitante provado por `x-storefront-proxy-secret`. Sem essa prova, não reserva. Pedido pago ainda sem baixa não entra nesse teto | O limite de POST continua. A senha de baixa igual |
| 2026-12-06 | `POST /api/orders` não sai do limite por Origin | Origin permitida, ausente ou forjada entra no mesmo balde (40 / 10 min) e exige `x-checkout-token`. O checkout da loja já manda esse header. Sessão conferida continua fora | Webhook, PIX callback e Z-API continuam fora. A senha de baixa igual |
| 2026-12-06 | Estoque da página pública só devolve totais | `GET /api/products/:id/page-stock` manda `available` e `reserved`. Sem nome, pedido ou documento. `Cache-Control: no-store`. A loja trancada continua 401 | Senha de baixa, PIX e CORS iguais |
| 2026-12-06 | Checkout não grava preço nem quantidade de bump enviados pelo cliente | `isBump` deixa de pular a checagem em `POST /api/orders` e `POST /api/checkout/pix`. O desconto tem teto da oferta. Excedente e linha repetida pagam o catálogo. 0,01 e negativo do cliente não entram no pedido | Webhook de PIX, senha de baixa, cupom e compra de esgotado iguais |
| 2026-12-04 | Consulta de CEP do motoboy não acumula no mapa | `sharedFetches` sai quando o fetch termina, no busy e no aborto. Cache de rota e de geo-distance para em 5.000. HTTP 403 da rota cai na faixa de CEP por 60 s | PIX, senha de baixa e CORS iguais |
| 2026-12-04 | Pico de CEP do motoboy não derruba a cotação | Até 500 fetches de AwesomeAPI/BrasilAPI, com dedupe pela URL. O teto de 5 continua só no ViaCEP e no Nominatim. Timeout da origem fica 60 s no cache dela, sem null longo e sem entrar no cache do cliente | PIX, senha de baixa e CORS iguais |
| 2026-12-04 | Lookup de motoboy tem teto por IP e por consulta externa | 40 leituras por IP a cada 10 min, 429 em português, sem token de checkout. 5 geocodificações ao mesmo tempo. Fila do Nominatim com 5 esperando ou 3 s. Cache de 5.000 e “sem resultado” por 1 h. CEP dentro do texto do log sai mascarado | PIX, senha de baixa e CORS iguais |
| 2026-12-04 | Log do CEP do Motoboy não leva token | `[MotoboyGeocode]` mostra fonte, CEP `09895-***`, status, timeout ou erro e duração. `AWESOMEAPI_KEY` fica só no header `x-api-key` e não entra no log nem no repositório. Falha definitiva fica 5 min na memória do processo; timeout e HTTP 5xx não gravam. Nominatim no máximo 1 req/s | PIX, senha de baixa e CORS iguais |
| 2026-11-28 | Comprovante novo exige `PAYMENT_PROOF_SECRET` | 32 caracteres aleatórios ou mais, depois do trim. Sem ela, se for curta, ou se for igual à chave do R2, o upload do arquivo responde erro e o pedido não muda. O aviso no boot não mostra o valor. `CLOUDFLARE_R2_SECRET_ACCESS_KEY` só decifra comprovante já gravado com essa chave | Cifra continua SHA-256. PDF, permissão de ver, rate limit e retenção iguais |
| 2026-11-28 | Comprovante da pré-confirmação não fica público | Tipo e tamanho são conferidos pelos bytes. O arquivo vai cifrado para `uploads/payment-proofs/` no R2, ou cifrado na própria fila se o R2 falhar. A lista não devolve o arquivo. Qualquer login do admin abre. `Cache-Control: private, no-store` | CORS e a senha de baixa iguais. Aprovar continua só com o admin principal |
| 2026-11-28 | Cookie da senha relê o hash se a gravação falhar | Se outra passagem já gravou o scrypt, o cookie usa esse valor. Se a releitura também falhar, usa o texto que conferiu e não responde 500 | Sem IP em claro |
| 2026-11-28 | Senha certa não vira 500 se o hash não gravar | O cookie sai com a impressão do valor atual e o log avisa. `RL_UNVERIFIED_MAX` só aceita dígitos. No modo off o sample `[client-ip]` traz o hash da chave do limite de senha | Sem IP em claro. O prazo de 7 dias para ligar `true` continua |
| 2026-11-28 | Boot diz se o limite novo está ligado | `CLIENT_IP_ENFORCE` só aceita `true`. Valor estranho fica off e gera aviso. `RL_UNVERIFIED_MAX` corta em 1000. Os dois saem no log da subida e o sample `[client-ip]` repete on ou off | Prazo para ligar: até 7 dias depois do deploy |
| 2026-11-28 | Limite novo nasce desligado | `CLIENT_IP_ENFORCE` vazio usa o primeiro IP de `x-forwarded-for` e os tetos da rota. O log `[client-ip]` continua com `source` e HMAC. `RL_UNVERIFIED_MAX` (padrão 5) só vale com a env ligada e não é cortado pelo teto da rota. Texto puro só é recusado se a passagem gravou | Sem fallback novo. Webhook de PIX continua fora do balde |
| 2026-11-28 | Rehash não pisa senha nova | O UPDATE da senha legada exige a chave e o valor lido. Quem espera o grant do checkout fica com o token daquele POST | O cookie usa o hash que ficou gravado. Sem fallback em `X-Forwarded-For` |
| 2026-11-28 | Limite sem prova da Vercel fica mais baixo | A rota `/api` leva dest e o segredo no mesmo item. O visitante é `x-real-ip` ou o último salto de `x-forwarded-for`. O balde `direct-unverified` aceita 5 por janela. Webhook de PIX, Z-API e frete não entram nele. O log `[client-ip]` leva `source` e um HMAC de 12 caracteres | Texto puro volta a ser recusado depois da conversão. A varredura de 60s continua. O contador segue na memória do processo |
| 2026-11-28 | Cookie da senha morre na troca e o limite usa req.ip | O token carrega a impressão do hash. Senha legada vira scrypt na subida. Catálogo por id exige cookie ou token do checkout. `trust proxy` é 1 no App Platform. O contador do limite fica na memória do processo | Checkout, PIX e a senha de baixa iguais. `SITE_ACCESS_COOKIE_SECRET` é outro segredo, mínimo 32. Sem ele a vitrine com senha não abre; o checkout segue com `CHECKOUT_TOKEN_SECRET` |
| 2026-11-28 | Senha do site vira cookie httpOnly e a vitrine falha fechada | `GET /api/products` sem ids responde 401 enquanto a senha vale. Checkout pede `?ids=`. Senha nova é scrypt; texto puro legado regrava no acerto. `POST /api/verify-password` tem limite. Falha do `GET /api/is-protected` devolve `site: true` | PIX, webhook, compra de esgotado e a senha de baixa iguais. Pagamento, KYC, motoboy e admin continuam sem a senha do site |
| 2026-11-28 | Senha do site não sai no GET e a tela não libera só no relógio do celular | `GET /api/is-protected` devolve `site`, `payment` e `release`. A senha fica no POST de verificação. Ao zerar, a tela pergunta de novo. Widgets não montam antes dessa resposta | Falha da consulta ainda abre a vitrine. Senha de baixa, PIX antigo e checkout token iguais |
| 2026-11-28 | Aviso de backup só para o celular do dono | `BACKUP_ALERT_PHONE` (DDI 55, sem hífen). O número não está no git. Id de grupo não chama a Z-API. Falha da Z-API fica no log, sem token. O texto tira `mysql://` e URL da instância | CORS, checkout token e a senha de baixa iguais. Nenhum aviso novo em grupo de cliente |
| 2026-11-27 | Card do painel não baixa o comprovante | `GET` com `includeProof=0` não seleciona `proof_url` e a resposta leva `proofUrl: null`. A aba Pré-confirmações continua com o arquivo | CORS e a senha de baixa iguais |
| 2026-11-27 | Miniatura da pré-confirmação não leva base64 | O card recebe só URL http(s) curta. `data:` e texto longo viram foto vazia. O log da listagem continua sem corpo | Comprovante da aba, CORS e a senha de baixa iguais |
| 2026-11-27 | Log da vendedora sem senha nem token | `admin_audit_log` é só inclusão. Senha, token, cookie, PIX e hash saem como `[REDACTED]`. Sem rota de editar ou apagar | CORS, firewall e a senha de baixa iguais. Nenhum WhatsApp novo na pré-confirmação |
| 2026-11-26 | CORS aceita `compras-yu.com` | Cadastro e checkout em `https://www.compras-yu.com` e `https://compras-yu.com` entram na allowlist. Os hosts anteriores continuam | `SECURITY_ORIGIN_ENFORCE` e o token do checkout iguais |
| 2026-11-21 | Log da filmagem não leva telefone nem token | Sucesso e falha do agendamento usam o número do pedido. Telefone, se aparecer numa mensagem de erro, fica só com os 4 finais | O token do atendimento e o da Z-API iguais |
| 2026-11-21 | CORS aceita `imports-py.com` | Cadastro e checkout no domínio novo entram na allowlist. Os hosts anteriores continuam | `SECURITY_ORIGIN_ENFORCE` e o token do checkout iguais |
| 2026-11-19 | Conexão da Cell Tech não mostra a instância Z-API | `zapiConfigured` é só sim ou não. O log de instância ausente não leva ID nem token | O token do Gestão Click, o checkout token e a fila (só os 4 últimos dígitos) iguais |
| 2026-11-19 | CORS aceita `yuri-imports-py.com` | Checkout no domínio novo entra na allowlist junto com KA e o host antigo | `SECURITY_ORIGIN_ENFORCE` e o token do checkout iguais |
| 2026-11-17 | Token da Z-API não entra no log nem na fila | O erro gravado tira URL da instância e trechos longos. A fila mostra só os 4 últimos dígitos. A entrada continua exigindo o token do atendimento | O checkout token e o token do Gestão Click iguais |
| 2026-11-17 | Status da Cell Tech não leva o token | `GET /api/admin/cell-tech/connection` e `GET /api/admin/cell-tech/situations` exigem admin principal (`requirePrimaryAdmin`). A resposta mostra no máximo os 4 últimos caracteres. A chave `cell_tech_connection_status` não entra em `PUBLIC_KEYS` | O GET de settings da Cell Tech e o checkout token iguais |
| 2026-11-12 | Moderação de grupo usa o token do atendimento | `POST /api/whatsapp/groups/inbound` e o grupo que chega no webhook já existente exigem o mesmo token. Sem checkout token. Nasce desligada | O limite do atendimento 1:1 e o checkout token iguais |
| 2026-11-10 | Limite do link de senha deixa de usar o IP do proxy | A chave é `X-Real-IP`, senão o primeiro de `X-Forwarded-For`. O log diz se estourou e-mail ou IP | O `Map` continua em memória. 3/hora no e-mail e 8/hora no IP iguais |
| 2026-11-10 | Pedido de senha informa se a conta existe | O dono pediu a confirmação real. `sent` só com `messageId`. E-mail ausente, limite, e-mail inválido e falha de envio têm frases diferentes. O log mascara o e-mail | Hash do token, limite 3/8, PBKDF2 e checkout token iguais. Sem token nem senha no log |
| 2026-11-10 | Pedido de senha não diz se o e-mail existe | A resposta, o status e o tempo mínimo são os mesmos. O banco guarda só o hash. Log sem token e sem senha. Limite em memória por e-mail e por IP | Checkout token e a senha de admin iguais. A rota de redefinição informa link inválido ou expirado |
| 2026-11-08 | Cobrança PIX nova não usa a rota antiga sem segredo | A transação gravada pelo servidor não confirma em `/webhook/raffle-pix` nem no callback aberto de cobrança avulsa. Linha antiga, sem marca, continua | Checkout token e PBKDF2 iguais. Valor do aviso ainda não barra. Sem rotação de segredo |
| 2026-11-08 | Webhook PIX recusa UNPAID e NOT_OK | O formato antigo de status pago continua. Corpo cru, código PIX e URL com `whsec` saem do log. `/webhook/raffle-pix` não passou a exigir gateway | Checkout token, PBKDF2 e a origem oficial de `POST /api/orders` iguais. Sem rotação de segredo. Valor do aviso ainda não barra |
| 2026-11-08 | Checkout, senha admin e baixa de estoque | Header `Authorization` inválido não pula token nem limite. Checkout token só assina com `CHECKOUT_TOKEN_SECRET` de pelo menos 32 caracteres; sem isso a emissão e o write protegido respondem 503. `?token=` de admin fica desligado salvo `ADMIN_ALLOW_QUERY_TOKEN=true`. Senha nova de admin usa PBKDF2; SHA-256 antigo ainda entra. Baixa não grava senha embutida. Scripts de admin exigem `ADMIN_USERNAME` e `ADMIN_PASSWORD` | `POST /api/orders` com origem oficial continua sem token. Sessões já abertas continuam. WhatsApp `?token=` é outro controle. Hash antigo no banco não é reescrito sozinho |
| 2026-11-07 | Status do PIX da rifa não passa na consulta por telefone | `GET /api/raffles/reservations/:id/status` devolve só `reserved`, `paid` ou `expired`. Sem checkout token e fora do limite de 25 leituras | A consulta por telefone/CPF continua com token e com o limite |
| 2026-11-04 | Tokens do Gestão Click só na aba Cell Tech | `GET /api/admin/cell-tech/settings` devolve o token mascarado. A chave não entra em `PUBLIC_KEYS` nem no GET público de settings. Só admin principal | Checkout token e os webhooks da loja iguais |
| 2026-11-01 | Gasto da segunda conta exige `META_ADS_SHARE_TOKEN` | `GET /api/integrations/meta-ads/spend` aceita Bearer ou `X-Api-Key`, mínimo 16. A resposta não leva o token da Meta nem o id inteiro | A conta da loja e o checkout token iguais |
| 2026-11-01 | Token da conta de anúncio fica só na variável `META_ADS_ACCESS_TOKEN` | `GET /api/admin/meta-ads` devolve a conta mascarada. O log tira `access_token=` | Checkout token e o pixel do afiliado iguais |
| 2026-10-10 | `POST /api/whatsapp/support/inbound` não é barrado pelo CORS | A Z-API manda `Origin` e a loja respondia 500 antes da rota. A senha do atendimento continua obrigatória | Demais rotas seguem na allowlist |
| 2026-10-10 | `POST /api/whatsapp/support/inbound` exige token (`n8n_whatsapp_support_token` ou `N8N_WHATSAPP_SUPPORT_TOKEN`, mínimo 8) | Busca de pedido por número ou CPF no WhatsApp não fica aberta. 20 mensagens / 10 min por telefone | Checkout token e a lista de writes públicos iguais. O token não vai em `PUBLIC_KEYS` |
| 2026-09-17 | Admin fila: `GET /api/admin/shipping-queue` devolve todas as alocações ativas; o FE parou o N+1 por pedido pago (poll 20 s) | Menos carga no Railway; fallback em lote de 8 se a rota nova ainda não existir | Slot/prazo iguais; GET `/:orderId` permanece |
| 2026-09-11 | Admin: busca de pedidos/clientes fora do estado do pai; poll visitantes 5 s em `AdminLiveVisitorStats`; `startTransition` no refresh silencioso (~20 s) | Digitação tem prioridade sobre re-render pesado | Filtro local igual; SSE e GET de período iguais |
| 2026-08-30 | `POST /api/admin/products/export-backup` exporta só `ids` (admin primário, máx. 500) | Backup parcial sem baixar o catálogo todo | GET sem ids = catálogo inteiro; restore igual |
| 2026-08-30 | Restore de produtos ignora `deleteMissing`; API não apaga linhas de `products` nesse POST | Backup curto não apaga o catálogo | CRUD/DELETE individual iguais |
| 2026-08-27 | Chat `/api/chat/ask` sempre ligado (ficha local); OpenAI só se houver chave | Bolha no login sem env OpenAI | Writes de pedido/PIX/KYC iguais |
| 2026-08-11 | Baseline segurança/perf | Checklist operacional | Sem mudança de código |

## CORS e headers

- CORS com allowlist de origens oficiais (`compras-yu.com`, `imports-py.com`, `yuri-imports-py.com`, Yury antigo, KA, Vercel + `CORS_ALLOWED_ORIGINS`). Exceção: `POST /api/whatsapp/support/inbound` aceita a origem da Z-API; a senha da rota é o controle.
- `credentials: true`; métodos REST padrão; `allowedHeaders`: `Content-Type`, `Authorization`.
- Headers: `X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`, `Permissions-Policy`.
- Body JSON/urlencoded até ~15mb (uploads/base64).

## Anti-clone / origem

- Writes públicos sensíveis: checagem origin/referer.
- `SECURITY_ORIGIN_ENFORCE=true` → bloqueia 403; caso contrário monitor/log.

## Rate limit e checkout token

- Rate limit **em memória** para POSTs públicos sensíveis (pedidos, checkout PIX, cobranças, suporte, KYC, rifa, etc.).
- Chat de compostos: limiter **próprio** em `routes/peptide-chat.ts` (20 / 10 min / IP); fora da lista de writes que exigem checkout token. Sem chave OpenAI o POST ainda responde (ficha local).
- Recuperação de senha: `POST /api/auth/forgot-password` e `POST /api/auth/reset-password` ficam fora do checkout token. O pedido tem limite próprio em memória (3/hora por e-mail, 8/hora por IP), num `Map` do processo. O IP é `X-Real-IP`, senão o primeiro de `X-Forwarded-For`, senão `req.ip`. `req.ip` com `trust proxy` 1, atrás da borda da Railway, era o IP do proxy (18.231 / 54.20 / 54.232) e misturava todos os clientes. O log do limite diz se estourou e-mail ou IP, com o e-mail mascarado. A resposta diz o resultado: enviado, e-mail sem conta, limite, e-mail inválido ou falha. Sucesso só com `messageId` do Brevo. O token cru não entra no banco nem no log.
- Atendimento WhatsApp: `POST /api/whatsapp/support/inbound` fica fora do checkout token. Exige o token do atendimento (mínimo 8 caracteres) na query ou no header `x-whatsapp-support-token`. 20 mensagens a cada 10 minutos por telefone. `POST /api/whatsapp/groups/inbound` usa o mesmo token e também fica fora do checkout token. A moderação nasce desligada.
- `GET /api/security/checkout-token` → HMAC. O segredo vem só de `CHECKOUT_TOKEN_SECRET`, com pelo menos 32 caracteres. Sem isso, a emissão e o write que exige token respondem 503. Não há segredo embutido.
- Writes exigem `x-checkout-token`. A exceção é Bearer de sessão de cliente ou de admin conferida no banco. `POST /api/orders` entra no token e no limite mesmo com Origin permitida, ausente ou forjada. Header `Authorization` inválido não entra na exceção e segue para o token e para o limite.
- `ADMIN_ALLOW_QUERY_TOKEN` nasce desligado. Cookie e Bearer continuam. `true` religa `?token=` só na sessão admin.
- Senha de admin nova: PBKDF2-SHA256, 120 mil iterações, comparação em tempo constante. Hash SHA-256 já gravado ainda autentica. Troca de senha e seed gravam PBKDF2. O login não reescreve o hash antigo.
- Baixa Motoboy/Minas: se não houver hash em `site_settings`, só `INVENTORY_EXIT_PASSWORD` semeia. Variável vazia não grava senha. Hash já gravado permanece até alguém definir outra senha.
- Troca de depósito do pedido: a falha aborta a transação. O log `[inventory-pool]` leva o id do pedido, o pool de origem, o pool de destino e o nome do erro. Não leva nome do cliente, documento, telefone nem senha.
- Senha do site: `GET /api/is-protected` não devolve `site_password` nem `payment_password`. `Cache-Control: no-store`. A decisão usa o relógio do servidor em America/Sao_Paulo. O desbloqueio é o cookie httpOnly `yury_site_unlock` (12 h), assinado com `SITE_ACCESS_COOKIE_SECRET` (mínimo 32). O token traz a impressão do hash; senha trocada ou removida invalida o cookie. Sem esse env a vitrine com senha não abre e o checkout continua, porque o token dos ids usa `CHECKOUT_TOKEN_SECRET`. Sem cookie, `GET /api/products`, `order-bumps` e a lista/detalhe de rifa respondem 401. O checkout manda `x-catalog-grant`, que só vale para os ids do carrinho. Senha nova tem no mínimo 10 caracteres e é gravada com scrypt. Texto puro é regravado na subida, na leitura da senha e de minuto em minuto. Depois que essa passagem alcança o banco, texto puro deixa de ser aceito. A varredura seguinte converte o que uma instância antiga gravar de novo. Se o banco não responder, o texto puro ainda entra, para não trancar o dono. Campo vazio no admin não apaga. `GET /api/admin/settings` só diz se a senha existe. `POST /api/verify-password` entra no limite. A chave não é `req.ip`: com `trust proxy` 1 esse valor é o IP do ingress da DigitalOcean. O visitante só conta quando `x-storefront-proxy-secret` confere com `STOREFRONT_PROXY_SECRET`. O IP é `x-real-ip` ou, se vier em lista, o último de `x-forwarded-for`. O primeiro IP não entra. Sem essa prova, senha, PIX do checkout e catalog-grant usam a chave `direct-unverified`, com teto de 5 na janela. Webhook de PIX antigo, callback, Z-API, SuperFrete e EnvioEcom não entram nesse balde e o limite da loja não responde 429. `do-connecting-ip` não é a chave. O log `[client-ip]` leva só `source` e um HMAC de 12 caracteres. Sem IP em claro. O contador fica na memória do processo: reinício zera e outra instância não compartilha. O PIX continua em 40 pedidos a cada 10 minutos por cliente. O grant do catálogo é 120 no mesmo intervalo, e o checkout reusa o token do mesmo carrinho. Se essa leitura falha, `site` e `payment` voltam `true`. A senha de baixa de estoque não usa esse hash.

## Health

- `/`, `/health`, `/api/healthz` — `routes/health.ts`.

## Admin catálogo

- `POST /api/admin/products/restore-backup` **não apaga** produtos. `deleteMissing` no body é ignorado.
- `GET /api/admin/products/export-backup` = catálogo inteiro (query `ids` opcional). `POST` com `{ ids }` = só esses produtos (`requirePrimaryAdmin`).

## Gateway / reconciliação

- Não depender de polling APPCNPay (403 “polling bloqueado”).
- Status PIX/cobrança: BD local + webhook. O PIX da rifa segue igual: `GET /api/raffles/reservations/:id/status` só lê a reserva. A consulta por telefone (`/lookup`) continua com checkout token e limite de 25 leituras / 10 min.
- Job de reconciliação: expira pendentes antigos, sem consultar gateway.

## Performance (observado)

- Pool MySQL `connectionLimit: 10` — `lib/db/src/index.ts`.
- FE: React Query stale/gc, lazy routes, manual chunks Vite.
- Admin pedidos: texto da busca **não** fica no `Admin.tsx` pai (`AdminOrdersChargesSearchShell` + debounce 300 ms). Poll de visitantes ao vivo (5 s) em `AdminLiveVisitorStats`. Refresh silencioso de pedidos/cobranças usa `startTransition`. Fila de expedição: **um** `GET /api/admin/shipping-queue` (mapa `allocations`), não um GET por pedido pago.
- SSE com heartbeat; geo IP assíncrono.
- Geocode do Motoboy: acerto 24 h, falha definitiva 5 min, timeout e HTTP 5xx sem cache. Nominatim no máximo 1 requisição por segundo no processo.
- Docs de análise de performance na raiz são **históricos** — validar no código antes de seguir recomendações antigas.

## Incertezas

- TODO confirmar: se `x-checkout-token` deve entrar em `allowedHeaders` do CORS.
- TODO confirmar: limites de rate em produção vs necessidade de store Redis.
