# BTC Cycle Desk — Push Backend

Backend do BTC Cycle Desk / BTC Cycle Intelligence. O serviço oferece endpoints de saúde, inscrições Web Push e o Trader Radar informativo da Hyperliquid.

## Monitor de IA — modo observador
- O dashboard publicado envia ao backend snapshots do motor oficial 3D para auditoria estatística, sem criar, vetar ou alterar sinais.
- O monitor deduplica eventos e mede o retorno direcional após 1, 3, 5 e 10 candles de 3 dias fechados.
- Endpoints: `POST /api/ai/observer/snapshot`, `GET /api/ai/observer/status` e `GET /api/ai/observer/audit/:symbol`.
- O estado é persistido em Upstash Redis via REST (`UPSTASH_REDIS_REST_URL` e `UPSTASH_REDIS_REST_TOKEN`). Na inicialização, snapshots existentes no disco local são migrados; nas reinicializações, os snapshots são restaurados antes de iniciar o monitor.
- O monitor é estatístico e determinístico nesta fase; não usa API generativa nem gera sinais de trading.

## Estado e segurança
- O monitor de mercado do servidor usa uma heurística legada com candles diários (EMA20/EMA50, RSI e volume). **Ela não é o motor oficial do dashboard e não deve ser usada como fonte dos sinais exibidos no app.**
- Alertas automáticos de compra/venda do monitor legado estão intencionalmente suprimidos para evitar divergência com o painel.
- A inscrição Web Push é recusada com HTTP 503 quando o envio VAPID não está configurado; endpoint e chaves da inscrição são validados e inscrições repetidas do mesmo endpoint são substituídas.
- O Trader Radar acompanha eventos observados na API pública da Hyperliquid. Isso não constitui recomendação de investimento nem representa o histórico completo de uma conta.
- O backend não executa ordens e não utiliza chaves de trading.

## Requisitos para ativar Web Push
1. Configure um par VAPID válido no Render (`VAPID_PUBLIC_KEY` e `VAPID_PRIVATE_KEY`) gerado localmente com `npx web-push generate-vapid-keys`.
2. Defina `VAPID_SUBJECT` com um endereço de contato real, por exemplo `mailto:contato@seudominio.com`.
3. Crie uma base Redis gratuita no Upstash e configure `UPSTASH_REDIS_REST_URL` e `UPSTASH_REDIS_REST_TOKEN` no Render. O backend valida a conexão e migra os snapshots locais para o Upstash antes de ativar o Web Push.
4. Teste `/health` e `/api/push/public-key`; em seguida configure a URL HTTPS do backend e a chave pública no dashboard e teste em um dispositivo real.
5. Só reative notificações de sinais do mercado quando o dashboard e o backend consumirem o mesmo contrato de sinal oficial, com autenticação, deduplicação e testes de integração.

**Não coloque `VAPID_PRIVATE_KEY`, `ADMIN_SECRET`, `UPSTASH_REDIS_REST_TOKEN` ou arquivos `.env` no GitHub nem no HTML do dashboard.** O serviço Render permanece no plano Free; Upstash Free tem limites mensais e de armazenamento que devem ser monitorados.

## Variáveis de ambiente
- `VAPID_PUBLIC_KEY` e `VAPID_PRIVATE_KEY`: par VAPID.
- `VAPID_SUBJECT`: endereço `mailto:` real ou subject válido suportado por Web Push.
- `ADMIN_SECRET`: segredo longo para endpoints administrativos.
- `ALLOWED_ORIGIN`: origem do dashboard publicado.
- `UPSTASH_REDIS_REST_URL` e `UPSTASH_REDIS_REST_TOKEN`: credenciais REST da base Upstash Redis. Nunca as publique no GitHub.
- `DATA_DIR`: diretório temporário local usado como cache/snapshot de trabalho; a cópia durável fica no Upstash.
- `POLL_MINUTES`: intervalo de monitoramento (mínimo 5 minutos).
- `PORT`: porta fornecida pelo host.

## Endpoints
- `GET /health`
- `GET /api/push/public-key`
- `POST /api/push/subscribe`
- `POST /api/push/unsubscribe`
- `GET /api/market/signal` (heurística legada; não sincronizada com o motor oficial do app)
- `POST /api/admin/notify` (requer `Authorization: Bearer <ADMIN_SECRET>`)
- `POST /api/admin/check-now` (requer `Authorization: Bearer <ADMIN_SECRET>`)

## iPhone
Web Push exige versão compatível de iOS/iPadOS e normalmente que o site seja adicionado à Tela de Início e aberto como web app. O usuário precisa conceder permissão. Teste a entrega real no dispositivo antes de considerar o recurso operacional.


## Asaas recurring billing

The billing module is isolated from the market-data and signal-engine routes.

### Endpoints

- \`POST /api/billing/checkout\`: creates a monthly recurring credit-card Checkout. Requires the signed-in Wix member access token in \`Authorization: Bearer <token>\`.
- \`GET /api/billing/status\`: returns the latest billing state for the signed-in Wix member.
- \`POST /api/webhooks/asaas\`: receives authenticated Asaas events.
- \`GET /api/admin/billing/orders\`: lists billing records; requires the existing \`ADMIN_SECRET\`.

### Required Render environment variables

- \`ASAAS_API_KEY\`: Asaas API key. Keep it in Render secrets; never place it in browser code.
- \`ASAAS_WEBHOOK_TOKEN\`: a dedicated random secret with at least 32 characters. This is not the Asaas API key.
- \`ASAAS_ENV\`: \`sandbox\` during tests; change to \`production\` only after approval and end-to-end validation.
- \`BTC_CYCLE_PUBLIC_URL\`: public presentation-site origin, normally \`https://www.bitcoinci.com.br\`.
- \`WIX_SITE_ID\`: the Wix Headless site ID used for member and transactional-email APIs.
- \`BTC_CYCLE_APP_URL\`: the published Headless app URL used in the post-signup access email.

The first 30 reserved/paid places use R$ 79.90 per month; subsequent places use R$ 99.90 per month. A pending Checkout reserves a place for 60 minutes. The Checkout is recurring by card; the Asaas recurring Checkout guide documents this flow with \`CREDIT_CARD\`.

A confirmed subscription/payment provisions or approves the Wix member and sends a transactional email with a direct link to the app. In the app, the subscriber uses the same checkout email and selects **Criar senha / Primeiro acesso** to request the secure Wix password-setup flow. Payment and subscription events are stored idempotently; event matching prefers exact checkout, subscription, payment, and customer identifiers. Overdue, refunded, chargeback, and inactive events are marked for access review.

Configure Asaas Webhooks to deliver Checkout, Subscription, and Payment events to:

\`https://btc-cycle-push-backend.onrender.com/api/webhooks/asaas\`

Use the dedicated \`ASAAS_WEBHOOK_TOKEN\` as the webhook \`authToken\`, and select sequential delivery where available. Test with Asaas Sandbox before enabling production charges.
