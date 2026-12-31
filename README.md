# SnyxLab — Site de venda + Painel Administrativo

Site estático (HTML/CSS/JS, sem build), pronto para hospedar fora do Muse
(Vercel): **landing premium de venda** na página inicial, **teste grátis**,
**checkout Pix manual** e **painel do admin** ligado às 11 tabelas do
Supabase **SnyxLvb** (`https://tsjbmhvxxcihfclagvwq.supabase.co`).

A página **não depende de imagens binárias**: logo e visual do hero são
SVG/CSS inline. A pasta `assets/` (logo/banner `.webp`) é só um bônus de
identidade e pode ficar fora do deploy sem quebrar nada.

## Arquivos

- `index.html` — landing (hero, recursos, planos, como funciona, FAQ, CTA),
  login/primeiro acesso e painel admin (Dashboard, Pedidos, Licenças,
  Pagamentos, Clientes, Planos, Cupons, Usuários, Dispositivos, Uso/Créditos,
  Auditoria, Configurações).
- `styles.css` — visual premium escuro azul-marinho, gradiente violeta→ciano,
  responsivo celular/PC.
- `app.js` — planos ao vivo, teste grátis, checkout, login Supabase Auth,
  sessão com refresh e todas as telas/ações do painel.
- `config.js` — URL pública e chave **publicável** do Supabase (já preenchida).
- `vercel.json` — deploy estático sem build + headers básicos.

## Deploy na Vercel (recomendado)

1. Importe o repositório `snyxstore/snyx-lovable-extension` na Vercel
   (Add New → Project → importar do GitHub).
2. Em **Root Directory**, selecione **`site`** — é onde está este site.
3. Framework Preset: **Other**. Build Command: vazio. Output Directory: `.`
   (o `vercel.json` já deixa isso pronto).
4. Clique em **Deploy**. O endereço sai algo como `snyxlab.vercel.app`
   (dá para trocar o nome do projeto e ligar domínio próprio depois).
5. No Supabase (Authentication → URL Configuration), coloque a URL pública
   do site em **Site URL** e nas **Redirect URLs**, para confirmação de
   e-mail e login funcionarem no domínio final.

Também funciona em qualquer hospedagem estática com HTTPS (Netlify,
Cloudflare Pages etc.): publique o conteúdo desta pasta. Não abra com
`file://`: o navegador pode bloquear as chamadas ao banco.

## Como o site fala com o banco

- A chave `sb_publishable_...` de `config.js` vai **só no header `apikey`**,
  nunca em `Authorization: Bearer` (isso retorna 401). `Authorization:
  Bearer` só leva o `access_token` da sessão do admin logado.
- **Nunca** coloque a chave `service_role`/secret neste site: ela ignora o
  RLS e daria acesso total ao banco para qualquer visitante. A proteção real
  é login (Supabase Auth) + RLS + RPC `is_admin()`.
- Pré-requisito no banco: migrations aplicadas com as 11 tabelas (RLS ligado),
  os 5 planos (incluindo `trial_3d`) e as RPCs `is_admin`,
  `admin_create_license`, `public_create_order`, `public_claim_trial`,
  `admin_confirm_order_payment`, `validate_license` e
  `consume_license_credit`.

## Fluxos

### Teste grátis (`trial_3d`, R$ 0, 3 dias, 10 créditos)

1. Visitante clica em **Começar teste grátis** e informa nome, e-mail e
   WhatsApp (opcional).
2. O site chama a RPC `public_claim_trial`, que cria cliente + licença +
   pedido pago de R$ 0 no banco e devolve a `license_key`.
3. A chave aparece **uma única vez**, com botão copiar (o banco guarda só o
   hash). É **1 teste por e-mail**: se já usou, o site avisa em português
   (`trial_already_used`) e sugere um plano pago.

### Checkout pago (Pix manual)

1. Visitante escolhe o plano e preenche nome, e-mail, WhatsApp (opcional) e
   cupom (opcional). A RPC `public_create_order` cria o pedido **pendente**
   e devolve número do pedido e totais.
2. O Pix é **manual e honesto**: o site não mostra chave Pix nem QR Code
   inventados. O cliente paga combinando com o administrador, informando o
   número do pedido.
3. No painel (**Pedidos** ou Dashboard), o admin clica em **Confirmar Pix**.
   O site gera uma chave forte no navegador e chama
   `admin_confirm_order_payment`, que registra o pagamento, cria a licença
   (só o hash) e marca o pedido como pago. A chave aparece **uma única vez**
   para copiar e enviar ao cliente.
4. Pedido pendente também pode ser **cancelado** pelo admin.

### Login admin

- **Área do admin → Entrar** com e-mail/senha do Supabase Auth. O painel só
  abre se a RPC `is_admin()` retornar `true`.
- **Primeiro acesso** cria conta nova, que nasce como **cliente**
  (`profiles.role = 'customer'`) de propósito: ninguém vira admin só se
  cadastrando. Para promover a primeira conta, rode no SQL Editor do Supabase:

  ```sql
  update public.profiles set role = 'admin' where email = 'seu-email@exemplo.com';
  ```

- Depois disso, outros usuários são promovidos/rebaixados na tela
  **Usuários** do painel.

## Painel conectado às 11 tabelas

- `profiles` — usuários, promover a admin / rebaixar (com confirmação).
- `plans` — CRUD de planos, ativar/desativar (a loja mostra só os ativos;
  créditos `null` = ilimitados no período).
- `customers` — CRUD de clientes e atalho para gerar licença.
- `coupons` — CRUD de cupons (percentual ou valor fixo), ativar/desativar.
- `licenses` — criar (chave gerada no navegador, mostrada uma vez),
  bloquear, reativar e renovar (dias/créditos).
- `license_activations` — dispositivos ativados, revogar dispositivo.
- `orders` — pedidos da loja/teste, confirmar Pix manual, cancelar pendentes.
- `payments` — pagamentos registrados.
- `usage_events` — uso de créditos por licença.
- `audit_logs` — trilha de auditoria (somente leitura).
- `app_settings` — configurações chave/valor em JSON (criar, editar, excluir).

Todas as telas têm busca e filtro de status onde faz sentido. O Dashboard
resume receita, pedidos pendentes, licenças ativas/vencendo, clientes,
ticket médio, receita por plano e atividade recente.

## Segurança

- Loja pública usa só a chave publicável, sem login: o RLS libera ler planos
  ativos e chamar `public_create_order`/`public_claim_trial`; nada além disso.
- Chave de licença (paga) é gerada no navegador com `crypto.getRandomValues`
  (formato `SNYX-XXXXX-XXXXX-XXXXX-XXXXX`), enviada uma vez para a RPC (que
  guarda só o SHA-256) e mostrada uma única vez. Fechar o modal apaga a chave
  da tela. A chave do teste é gerada no banco e também só aparece uma vez.
- Senha fica só no Supabase Auth; o site não grava senha.
- Nenhum token de cliente (GitHub, Discord, IA) é pedido, exibido ou salvo.
  Não guarde segredos em `app_settings`.
- Todo dado vindo do banco é escapado (`esc()`) antes de ir para a tela.

## Pendências reais

- **Gateway Pix automático**: ainda não existe. Hoje o Pix é confirmado
  manualmente pelo admin. Para automatizar (QR Code, webhook, baixa
  automática), contratar um gateway (ex.: Mercado Pago, Asaas, Efí) na conta
  do dono e ligar via Edge Function/webhook — nunca com chave secreta no site.
- **Domínio próprio**: opcional, ligar na Vercel (Settings → Domains) e
  atualizar Site URL/Redirects no Supabase Auth.
- **E-mail de confirmação**: se o Supabase Auth estiver com confirmação de
  e-mail ligada, contas novas confirmam antes do primeiro login.
- Status usados pelo painel: licenças `active/blocked/expired/revoked`,
  pedidos `pending/paid/cancelled/refunded/expired`, pagamentos
  `pending/paid/failed/refunded/cancelled`, cupons `percent/fixed`.
