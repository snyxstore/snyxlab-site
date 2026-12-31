"use strict";
/* SnyxLab — loja pública + painel administrativo (estático, sem build).
   Fala direto com o Supabase via REST:
   - Loja:  GET /rest/v1/plans (ativos), RPC public_create_order (checkout
     pago) e RPC public_claim_trial (teste grátis), sem login
   - Auth:  POST /auth/v1/token?grant_type=password | refresh_token, /auth/v1/signup
   - Dados: GET/POST/PATCH/DELETE /rest/v1/<tabela> nas 11 tabelas (RLS decide)
   - RPC:   is_admin, admin_create_license, admin_confirm_order_payment
   A chave publicável vai no header apikey; a sessão do admin vai no
   Authorization. Nenhuma chave secreta (service_role) é usada aqui e
   nenhuma senha é gravada fora do Supabase Auth. */

const CFG = window.SNYXLAB_CONFIG || {};
const SUPABASE_URL = String(CFG.SUPABASE_URL || "").replace(/\/+$/, "");
const PUBLISHABLE_KEY = String(CFG.SUPABASE_PUBLISHABLE_KEY || "").trim();
const CONFIGURED =
  /^https:\/\/.+\.supabase\.co$/.test(SUPABASE_URL) &&
  PUBLISHABLE_KEY.length > 20 &&
  !PUBLISHABLE_KEY.includes("COLE_AQUI");

const SESSION_KEY = "snyxlab_admin_session";

const state = {
  session: null, // { access_token, refresh_token, expires_at, user }
  view: "dashboard",
  publicPlans: [],
  data: {
    profiles: [], plans: [], customers: [], coupons: [], licenses: [],
    activations: [], orders: [], payments: [], usage: [], audit: [], settings: [],
  },
  loading: false,
};

/* ---------------- utilidades ---------------- */
const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

function esc(v) {
  return String(v ?? "")
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

const BRL = new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" });
function money(cents) {
  if (cents === null || cents === undefined || cents === "") return "—";
  return BRL.format(Number(cents) / 100);
}
function fmtDate(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleDateString("pt-BR", { day: "2-digit", month: "2-digit", year: "numeric" });
}
function fmtDateTime(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleString("pt-BR", {
    day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit",
  });
}
function daysUntil(iso) {
  if (!iso) return null;
  return Math.ceil((new Date(iso).getTime() - Date.now()) / 86400000);
}
function shortId(id) {
  return id ? String(id).slice(0, 8) + "…" : "—";
}

const STATUS_LABEL = {
  active: ["Ativa", "badge-green"],
  blocked: ["Bloqueada", "badge-red"],
  expired: ["Expirada", "badge-amber"],
  revoked: ["Revogada", "badge-gray"],
  paid: ["Pago", "badge-green"],
  approved: ["Aprovado", "badge-green"],
  completed: ["Concluído", "badge-green"],
  pending: ["Pendente", "badge-amber"],
  cancelled: ["Cancelado", "badge-gray"],
  canceled: ["Cancelado", "badge-gray"],
  refunded: ["Reembolsado", "badge-cyan"],
  failed: ["Falhou", "badge-red"],
};
function statusBadge(status) {
  const key = String(status || "").toLowerCase();
  const [label, cls] = STATUS_LABEL[key] || [status || "—", "badge-gray"];
  return `<span class="badge ${cls}">${esc(label)}</span>`;
}
const PAID_STATUSES = new Set(["paid", "approved", "completed"]);
const isPaid = (row) => PAID_STATUSES.has(String(row?.status || "").toLowerCase());

function toast(msg, kind = "ok") {
  const el = document.createElement("div");
  el.className = "toast" + (kind === "error" ? " toast-error" : " toast-ok");
  el.textContent = msg;
  $("#toasts").appendChild(el);
  setTimeout(() => el.remove(), kind === "error" ? 7000 : 4200);
}

/* Traduz os erros mais comuns do Supabase/PostgREST para português. */
function friendlyError(err) {
  const raw = String(err?.message || err || "Erro desconhecido.");
  const low = raw.toLowerCase();
  if (low.includes("invalid login credentials")) return "E-mail ou senha incorretos.";
  if (low.includes("email not confirmed")) return "E-mail ainda não confirmado. Confirme o cadastro no Supabase Auth.";
  if (low.includes("jwt expired") || low.includes("token is expired")) return "Sua sessão expirou. Entre novamente.";
  if (low.includes("permission denied") || low.includes("row-level security") || low.includes("violates row-level"))
    return "Sem permissão para esta ação (RLS). Confira se seu perfil é admin.";
  if (low.includes("duplicate key") || low.includes("already exists") || low.includes("unique"))
    return "Já existe um registro com esse valor (duplicado).";
  if (low.includes("foreign key")) return "Registro ligado a outro item que não existe mais.";
  if (low.includes("failed to fetch") || low.includes("networkerror"))
    return "Falha de rede ao falar com o Supabase. Confira sua conexão e a URL em config.js.";
  if (low.includes("invalid api key") || low.includes("no api key"))
    return "Chave publicável inválida. Confira SUPABASE_PUBLISHABLE_KEY em config.js.";
  if (low.includes("could not find the function") || low.includes("pgrst202"))
    return "Função (RPC) não encontrada no banco. A migration do SnyxLab já foi aplicada?";
  if (low.includes("relation") && low.includes("does not exist"))
    return "Tabela não encontrada no banco. A migration do SnyxLab já foi aplicada?";
  if (low.includes("admin_required")) return "Esta conta não tem permissão de administrador.";
  if (low.includes("trial_already_used"))
    return "Este e-mail já usou o teste grátis. Escolha um plano pago para continuar usando o SnyxLab.";
  if (low.includes("trial_unavailable")) return "O teste grátis está indisponível no momento. Tente um plano pago ou volte mais tarde.";
  if (low.includes("invalid_customer")) return "Confira seu nome e um e-mail válido para continuar.";
  if (low.includes("coupon") && (low.includes("not_found") || low.includes("invalid")))
    return "Cupom inválido. Confira o código ou finalize sem cupom.";
  if (low.includes("coupon") && low.includes("expired")) return "Este cupom já expirou.";
  if (low.includes("coupon") && (low.includes("exhausted") || low.includes("limit") || low.includes("max")))
    return "Este cupom atingiu o limite de usos.";
  if (low.includes("plan_not_found") || low.includes("plan_not_active") || low.includes("invalid_plan"))
    return "Este plano não está mais disponível. Atualize a página e escolha outro.";
  if (low.includes("order_not_found")) return "Pedido não encontrado.";
  if (low.includes("order_not_pending") || low.includes("already_paid") || low.includes("already_confirmed"))
    return "Este pedido não está mais pendente (talvez já foi confirmado ou cancelado). Atualize a lista.";
  if (low.includes("customer") && low.includes("not_found")) return "Cliente não encontrado.";
  if (low.includes("user already registered") || low.includes("already been registered"))
    return "Este e-mail já tem conta. Use a aba Entrar.";
  if (low.includes("password") && (low.includes("least") || low.includes("short") || low.includes("weak")))
    return "Senha muito curta ou fraca. Use pelo menos 6 caracteres.";
  if (low.includes("signup") && low.includes("disabled"))
    return "Cadastro desativado no Supabase Auth. Ative em Authentication → Providers → Email.";
  if (low.includes("rate limit") || low.includes("too many"))
    return "Muitas tentativas em pouco tempo. Aguarde um pouco e tente de novo.";
  return raw;
}

/* ---------------- sessão / Auth ---------------- */
function saveSession(session) {
  state.session = session;
  if (session) localStorage.setItem(SESSION_KEY, JSON.stringify(session));
  else localStorage.removeItem(SESSION_KEY);
}
function loadSession() {
  try {
    const raw = localStorage.getItem(SESSION_KEY);
    if (!raw) return null;
    const s = JSON.parse(raw);
    return s && s.access_token ? s : null;
  } catch { return null; }
}

async function authRequest(path, body) {
  const res = await fetch(`${SUPABASE_URL}/auth/v1/${path}`, {
    method: "POST",
    headers: { apikey: PUBLISHABLE_KEY, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error_description || data.msg || data.message || `Erro ${res.status} no login.`);
  return data;
}

async function login(email, password) {
  const data = await authRequest("token?grant_type=password", { email, password });
  saveSession({
    access_token: data.access_token,
    refresh_token: data.refresh_token,
    expires_at: data.expires_at || Math.floor(Date.now() / 1000) + (data.expires_in || 3600),
    user: data.user || { email },
  });
}

async function refreshSession() {
  if (!state.session?.refresh_token) return false;
  try {
    const data = await authRequest("token?grant_type=refresh_token", {
      refresh_token: state.session.refresh_token,
    });
    saveSession({
      access_token: data.access_token,
      refresh_token: data.refresh_token || state.session.refresh_token,
      expires_at: data.expires_at || Math.floor(Date.now() / 1000) + (data.expires_in || 3600),
      user: data.user || state.session.user,
    });
    return true;
  } catch {
    return false;
  }
}

async function logout() {
  try {
    if (state.session?.access_token) {
      await fetch(`${SUPABASE_URL}/auth/v1/logout`, {
        method: "POST",
        headers: { apikey: PUBLISHABLE_KEY, Authorization: `Bearer ${state.session.access_token}` },
      });
    }
  } catch { /* sair localmente mesmo se a rede falhar */ }
  saveSession(null);
  showStore();
}

/* ---------------- REST (PostgREST) ---------------- */
async function api(path, { method = "GET", body, prefer } = {}, retry = true) {
  if (!state.session?.access_token) throw new Error("Você não está logado.");
  // Renova antes de expirar (margem de 60s).
  if (state.session.expires_at && state.session.expires_at * 1000 - Date.now() < 60000) {
    await refreshSession();
  }
  const headers = {
    apikey: PUBLISHABLE_KEY,
    Authorization: `Bearer ${state.session.access_token}`,
    "Content-Type": "application/json",
  };
  if (prefer) headers.Prefer = prefer;
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (res.status === 401 && retry && (await refreshSession())) {
    return api(path, { method, body, prefer }, false);
  }
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (!res.ok) {
    const msg = (data && (data.message || data.hint || data.details)) || `Erro ${res.status} ao consultar o banco.`;
    throw new Error(msg);
  }
  return data;
}

const rpc = (name, args) => api(`rpc/${name}`, { method: "POST", body: args || {} });
const insertRow = (table, row) =>
  api(table, { method: "POST", body: row, prefer: "return=representation" }).then((r) => (Array.isArray(r) ? r[0] : r));
const patchRow = (table, id, patch) =>
  api(`${table}?id=eq.${encodeURIComponent(id)}`, {
    method: "PATCH", body: patch, prefer: "return=representation",
  }).then((r) => (Array.isArray(r) ? r[0] : r));
const deleteRow = (table, filter) =>
  api(`${table}?${filter}`, { method: "DELETE", prefer: "return=representation" });

/* ---------------- loja pública (sem login) ----------------
   Só usa a chave publicável, sem token de usuário. O RLS libera a leitura
   dos planos ativos e a RPC public_create_order; nada além disso. */
async function publicApi(path, { method = "GET", body } = {}) {
  if (!CONFIGURED) throw new Error("Loja ainda não configurada (chave publicável em config.js).");
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    method,
    headers: { apikey: PUBLISHABLE_KEY, "Content-Type": "application/json" },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (!res.ok) {
    const msg = (data && (data.message || data.hint || data.details)) || `Erro ${res.status} ao falar com o banco.`;
    throw new Error(msg);
  }
  return data;
}

async function loadPublicPlans() {
  const box = $("#store-plans");
  const warn = $("#store-config-warning");
  if (!CONFIGURED) {
    warn.hidden = false;
    box.innerHTML = emptyState("Os planos aparecem aqui assim que a loja for configurada com o banco.");
    return;
  }
  try {
    const rows = await publicApi(
      "plans?select=id,slug,name,description,price_cents,currency,duration_days,credits,active,sort_order" +
      "&active=eq.true&order=sort_order.asc,price_cents.asc"
    );
    state.publicPlans = Array.isArray(rows) ? rows : [];
    warn.hidden = state.publicPlans.length > 0;
    renderStorePlans();
  } catch (e) {
    warn.hidden = false;
    box.innerHTML = emptyState("Não consegui carregar os planos agora: " + friendlyError(e));
  }
}

function planCreditsLabel(p) {
  if (p.credits === null || p.credits === undefined) return "Comandos ilimitados no período";
  return `${p.credits} crédito(s) de IA`;
}

function renderStorePlans() {
  const box = $("#store-plans");
  if (!state.publicPlans.length) {
    box.innerHTML = emptyState("Nenhum plano ativo no momento. Volte em breve.");
    return;
  }
  box.innerHTML = state.publicPlans.map((p) => {
    const isTrial = p.slug === "trial_3d" || Number(p.price_cents) === 0;
    const featured = p.slug === "advanced_30d";
    return `
    <article class="store-plan ${featured ? "featured" : ""} ${isTrial ? "trial" : ""}">
      ${featured ? '<span class="plan-badge">Mais popular</span>' : ""}
      ${isTrial ? '<span class="plan-badge green">Grátis</span>' : ""}
      <h3>${esc(p.name)}</h3>
      <div class="store-price">${isTrial ? "R$ 0" : esc(money(p.price_cents))}</div>
      <p class="desc">${esc(p.description || "")}</p>
      <ul>
        <li>${esc(planDurationLabel(p))}</li>
        <li>${esc(planCreditsLabel(p))}</li>
        <li>${isTrial ? "Sem criar conta e sem senha — só pegar a chave e entrar na extensão" : "Você cria seu login na compra; licença ativada após confirmação do Pix"}</li>
      </ul>
      <button class="btn btn-primary btn-block" data-buy-plan="${esc(p.slug)}">${isTrial ? "Começar teste grátis" : "Comprar " + esc(p.name)}</button>
    </article>`;
  }).join("");
}


/* Teste grátis: RPC public_claim_trial gera a licença no banco e devolve a
   chave uma única vez (o banco guarda só o hash). 1 teste por e-mail. */
function trialForm(plan) {
  openModal("Teste grátis SnyxLab", modalForm(`
    <div class="checkout-summary">
      <span>${esc(plan.name)}<span class="sub">${esc(planDurationLabel(plan))} · ${esc(planCreditsLabel(plan))} · sem cartão</span></span>
      <strong>R$ 0</strong>
    </div>
    <label class="field"><span>Seu nome *</span>
      <input name="customer_name" required autocomplete="name" placeholder="Nome completo"></label>
    <label class="field"><span>E-mail *</span>
      <input name="customer_email" type="email" required autocomplete="email" placeholder="voce@exemplo.com"></label>
    <label class="field"><span>WhatsApp / telefone (opcional)</span>
      <input name="customer_phone" autocomplete="tel" placeholder="(00) 00000-0000"></label>
    <p class="modal-note"><strong>Teste grátis sem criar conta e sem senha</strong> — só pegar a chave e entrar na extensão.
      Sua chave de licença aparece <strong>na próxima tela, uma única vez</strong>.
      Copie e cole na extensão SnyxLab. É <strong>1 teste por e-mail</strong>.
      Só quando o teste acabar, se quiser continuar, você paga um plano e aí sim cria seu login.</p>
  `, "Gerar minha chave grátis"));
  wireModalForm(async (fd) => {
    const result = await publicApi("rpc/public_claim_trial", {
      method: "POST",
      body: {
        p_customer_name: String(fd.get("customer_name")).trim(),
        p_customer_email: String(fd.get("customer_email")).trim().toLowerCase(),
        p_customer_phone: strOrNull(fd.get("customer_phone")),
      },
    });
    showTrialKey(plan, result);
  });
}

function showTrialKey(plan, result) {
  const r = result && typeof result === "object" ? result : {};
  const key = String(r.license_key || "");
  openModal("Seu teste grátis começou ✓", `
    <p class="modal-note">Copie sua chave agora e cole na extensão SnyxLab.
      Por segurança ela <strong>não fica salva em texto puro</strong> e aparece
      <strong>uma única vez</strong> — se fechar sem copiar, ela se perde.</p>
    <div class="key-box"><div class="key">${esc(key || "—")}</div></div>
    <div class="mini-row"><span class="muted">Plano</span><span>${esc(r.plan_name || plan.name)}</span></div>
    <div class="mini-row"><span class="muted">Créditos</span><span>${esc(r.credits_balance ?? plan.credits ?? "—")}</span></div>
    <div class="mini-row"><span class="muted">Válido até</span><span>${r.expires_at ? esc(fmtDate(r.expires_at)) : esc(planDurationLabel(plan))}</span></div>
    <div class="modal-actions" style="margin-top:18px">
      <button type="button" class="btn btn-outline" id="trial-close">Fechar</button>
      <button type="button" class="btn btn-primary" id="trial-copy">Copiar chave</button>
    </div>`);
  $("#trial-close").addEventListener("click", closeModal);
  $("#trial-copy").addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(key);
      toast("Chave copiada. Cole na extensão SnyxLab.");
    } catch {
      toast("Não consegui copiar automaticamente. Selecione a chave e copie manualmente.", "error");
    }
  });
}

/* Compra paga = criar o login do cliente (Supabase Auth, papel customer).
   O teste grátis NÃO passa por aqui: trial não cria conta nem senha.
   Se o e-mail já tiver conta, tenta entrar com a senha informada e segue
   com o pedido de qualquer forma — o pedido nunca trava por causa do login.
   A senha vai só para o Auth; não é gravada neste site nem no pedido. */
async function ensureCustomerLogin(name, email, password) {
  try {
    const data = await authRequest("signup", {
      email, password, data: name ? { display_name: name } : {},
    });
    return data.access_token
      ? { status: "created", message: "Seu login foi criado com este e-mail e senha." }
      : { status: "confirm_email", message: "Seu login foi criado. Confirme o e-mail (se o Supabase pedir) para poder entrar com ele." };
  } catch (e) {
    const low = String(e?.message || e).toLowerCase();
    if (low.includes("already") || low.includes("registered") || low.includes("exists")) {
      try {
        await authRequest("token?grant_type=password", { email, password });
        return { status: "existing", message: "Este e-mail já tinha login e a senha confere — seu pedido segue com esse login." };
      } catch {
        return { status: "existing", message: "Este e-mail já tem login. Seu pedido foi criado mesmo assim; para entrar, use a senha que você já tinha (ou recupere o acesso)." };
      }
    }
    return { status: "error", message: "Não consegui criar seu login agora (" + friendlyError(e) + "). Seu pedido foi criado mesmo assim; crie o login depois com o mesmo e-mail." };
  }
}

function checkoutForm(plan) {
  openModal(`Comprar ${plan.name}`, modalForm(`
    <div class="checkout-summary">
      <span>${esc(plan.name)}<span class="sub">${esc(planDurationLabel(plan))} · ${esc(planCreditsLabel(plan))}</span></span>
      <strong>${esc(money(plan.price_cents))}</strong>
    </div>
    <label class="field"><span>Seu nome *</span>
      <input name="customer_name" required autocomplete="name" placeholder="Nome completo"></label>
    <label class="field"><span>E-mail *</span>
      <input name="customer_email" type="email" required autocomplete="email" placeholder="voce@exemplo.com"></label>
    <label class="field"><span>WhatsApp / telefone (opcional)</span>
      <input name="customer_phone" autocomplete="tel" placeholder="(00) 00000-0000"></label>
    <label class="field"><span>Crie a senha do seu login *</span>
      <input name="customer_password" type="password" required minlength="6" autocomplete="new-password" placeholder="Mínimo de 6 caracteres"></label>
    <label class="field"><span>Cupom de desconto (opcional)</span>
      <input name="coupon_code" placeholder="Ex.: BEMVINDO10" style="text-transform:uppercase"></label>
    <p class="empty" style="text-align:left;padding:0 0 6px">
      Ao confirmar, <strong>seu login é criado</strong> com este e-mail e senha (é assim que funciona
      para continuar depois do teste grátis, que não pede conta) e seu pedido fica <strong>pendente</strong>.
      O pagamento Pix é confirmado manualmente pelo administrador e só então sua chave de licença é gerada e enviada.</p>
  `, "Confirmar pedido"));
  wireModalForm(async (fd) => {
    const name = String(fd.get("customer_name")).trim();
    const email = String(fd.get("customer_email")).trim().toLowerCase();
    // 1) cria o login do cliente; 2) cria o pedido (mesmo se o login já existir).
    const account = await ensureCustomerLogin(name, email, String(fd.get("customer_password") || ""));
    const result = await publicApi("rpc/public_create_order", {
      method: "POST",
      body: {
        p_plan_slug: plan.slug,
        p_customer_name: name,
        p_customer_email: email,
        p_customer_phone: strOrNull(fd.get("customer_phone")),
        p_coupon_code: strOrNull(String(fd.get("coupon_code") || "").toUpperCase()),
      },
    });
    showOrderCreated(plan, result, account);
  });
}

function showOrderCreated(plan, result, account) {
  const r = result && typeof result === "object" ? result : {};
  const orderId = r.order_id || r.id || "";
  const total = r.total_cents ?? r.total ?? plan.price_cents;
  const discount = r.discount_cents ?? 0;
  openModal("Pedido criado ✓", `
    <p style="margin-top:0;color:var(--muted);font-size:14px;line-height:1.55">
      Pedido registrado para o plano <strong style="color:var(--text)">${esc(plan.name)}</strong>.
      Guarde o número do pedido abaixo.</p>
    <div class="key-box"><div class="key" style="font-size:15px">${esc(orderId || "—")}</div></div>
    <div class="mini-row"><span class="muted">Subtotal</span><span>${esc(money(r.subtotal_cents ?? plan.price_cents))}</span></div>
    ${discount ? `<div class="mini-row"><span class="muted">Desconto do cupom</span><span>− ${esc(money(discount))}</span></div>` : ""}
    <div class="mini-row"><span class="muted">Total a pagar no Pix</span><strong>${esc(money(total))}</strong></div>
    ${account ? `<div class="mini-row"><span class="muted">Seu login</span><span>${esc(account.message)}</span></div>` : ""}
    <div class="alert alert-warn" style="margin-top:16px">
      <strong>Pagamento Pix manual.</strong>
      <p>Este site não mostra chave Pix nem QR Code. Faça o pagamento combinando com o
      administrador e informe o número do pedido. Assim que ele confirmar o Pix no painel,
      sua chave de licença SnyxLab é gerada e enviada para o seu e-mail/WhatsApp.</p>
    </div>
    <div class="modal-actions" style="margin-top:16px">
      <button type="button" class="btn btn-primary" id="order-done">Entendi</button>
    </div>`);
  $("#order-done").addEventListener("click", closeModal);
}

/* ---------------- carregamento de dados ---------------- */
async function loadAll() {
  if (state.loading) return;
  state.loading = true;
  $("#refresh-btn").disabled = true;
  const queries = {
    profiles: "profiles?select=*&order=created_at.desc&limit=500",
    plans: "plans?select=*&order=sort_order.asc,created_at.asc",
    customers: "customers?select=*&order=created_at.desc&limit=500",
    coupons: "coupons?select=*&order=created_at.desc",
    licenses: "licenses?select=*,customers(name,email),plans(name,slug)&order=created_at.desc&limit=500",
    activations: "license_activations?select=*,licenses(key_prefix,customer_id,plan_id)&order=last_seen_at.desc&limit=500",
    orders: "orders?select=*,customers(name,email,phone),plans(name,slug)&order=created_at.desc&limit=500",
    payments: "payments?select=*&order=created_at.desc&limit=500",
    usage: "usage_events?select=*,licenses(key_prefix)&order=created_at.desc&limit=500",
    audit: "audit_logs?select=*&order=created_at.desc&limit=500",
    settings: "app_settings?select=*&order=key.asc",
  };
  const results = await Promise.allSettled(
    Object.entries(queries).map(async ([key, path]) => [key, await api(path)])
  );
  const errors = [];
  for (const r of results) {
    if (r.status === "fulfilled") state.data[r.value[0]] = Array.isArray(r.value[1]) ? r.value[1] : [];
    else errors.push(friendlyError(r.reason));
  }
  state.loading = false;
  $("#refresh-btn").disabled = false;
  const errBox = $("#global-error");
  if (errors.length) {
    errBox.hidden = false;
    errBox.innerHTML = "<strong>Algumas listas não carregaram:</strong><br>" + errors.map(esc).join("<br>");
  } else {
    errBox.hidden = true;
  }
  renderAll();
}

/* ---------------- renderização ---------------- */
function customerName(row) {
  return row?.customers?.name || row?.customers?.email || "Cliente removido";
}
function planName(row) {
  return row?.plans?.name || "Plano removido";
}
function matches(row, term, fields) {
  if (!term) return true;
  const hay = fields.map((f) => String(f(row) ?? "")).join(" ").toLowerCase();
  return hay.includes(term.toLowerCase());
}
function emptyState(msg) {
  return `<p class="empty">${esc(msg)}</p>`;
}

function renderDashboard() {
  const { licenses, orders, payments, customers, plans } = state.data;
  const paidOrders = orders.filter(isPaid);
  const paidPayments = payments.filter(isPaid);
  const revenueCents = paidPayments.length
    ? paidPayments.reduce((s, p) => s + Number(p.amount_cents || 0), 0)
    : paidOrders.reduce((s, o) => s + Number(o.total_cents || 0), 0);
  const activeLicenses = licenses.filter((l) => String(l.status).toLowerCase() === "active").length;
  const expiring = licenses.filter((l) => {
    const d = daysUntil(l.expires_at);
    return String(l.status).toLowerCase() === "active" && d !== null && d >= 0 && d <= 7;
  });
  const monthStart = new Date(); monthStart.setDate(1); monthStart.setHours(0, 0, 0, 0);
  const monthRevenue = paidOrders
    .filter((o) => new Date(o.paid_at || o.created_at) >= monthStart)
    .reduce((s, o) => s + Number(o.total_cents || 0), 0);
  const ticket = paidOrders.length ? Math.round(revenueCents / paidOrders.length) : 0;

  const pendingOrders = orders.filter((o) => String(o.status).toLowerCase() === "pending");
  const cards = [
    ["Receita total", money(revenueCents), `${paidOrders.length} pedido(s) pago(s)`],
    ["Pedidos pendentes", pendingOrders.length, "aguardando confirmação do Pix"],
    ["Receita do mês", money(monthRevenue), "pedidos pagos no mês atual"],
    ["Licenças ativas", activeLicenses, `${licenses.length} no total`],
    ["Clientes", customers.length, `${plans.filter((p) => p.active).length} plano(s) ativo(s)`],
    ["Ticket médio", money(ticket), "por pedido pago"],
    ["Vencendo em 7 dias", expiring.length, "licenças ativas perto do fim"],
  ];
  $("#metrics").innerHTML = cards.map(([label, value, sub]) => `
    <div class="metric">
      <div class="m-label">${esc(label)}</div>
      <div class="m-value">${esc(value)}</div>
      <div class="m-sub">${esc(sub)}</div>
    </div>`).join("");

  $("#pending-orders").innerHTML = pendingOrders.length
    ? pendingOrders.slice(0, 8).map((o) => `
        <div class="mini-row">
          <span>${esc(customerName(o))}<span class="muted"> · ${esc(planName(o))} · ${esc(fmtDateTime(o.created_at))}</span></span>
          <span>${esc(money(o.total_cents))}
            <button class="btn btn-sm btn-ok" data-order-confirm="${esc(o.id)}">Confirmar Pix</button></span>
        </div>`).join("")
    : emptyState("Nenhum pedido pendente. Quando alguém comprar na loja, aparece aqui.");

  $("#recent-audit").innerHTML = state.data.audit.length
    ? state.data.audit.slice(0, 6).map((a) => `
        <div class="mini-row">
          <span>${esc(a.action)}<span class="muted"> · ${esc(a.entity_type || "")}</span></span>
          <span class="muted">${esc(fmtDateTime(a.created_at))}</span>
        </div>`).join("")
    : emptyState("Nenhuma atividade registrada ainda.");

  // Receita por plano
  const byPlan = new Map();
  for (const o of paidOrders) {
    const name = planName(o);
    byPlan.set(name, (byPlan.get(name) || 0) + Number(o.total_cents || 0));
  }
  const maxRev = Math.max(1, ...byPlan.values());
  $("#revenue-by-plan").innerHTML = byPlan.size
    ? [...byPlan.entries()].sort((a, b) => b[1] - a[1]).map(([name, cents]) => `
        <div class="bar-row">
          <span>${esc(name)}</span>
          <div class="bar-track"><div class="bar-fill" style="width:${Math.round((cents / maxRev) * 100)}%"></div></div>
          <span class="bar-val">${esc(money(cents))}</span>
        </div>`).join("")
    : emptyState("Nenhuma venda paga ainda.");

  $("#expiring-list").innerHTML = expiring.length
    ? expiring.slice(0, 8).map((l) => `
        <div class="mini-row">
          <span>${esc(customerName(l))}<span class="muted"> · ${esc(planName(l))}</span></span>
          <span>${esc(fmtDate(l.expires_at))} <span class="muted">(${daysUntil(l.expires_at)}d)</span></span>
        </div>`).join("")
    : emptyState("Nenhuma licença vencendo nos próximos 7 dias.");

  $("#recent-orders").innerHTML = orders.length
    ? orders.slice(0, 6).map((o) => `
        <div class="mini-row">
          <span>${esc(customerName(o))}<span class="muted"> · ${esc(planName(o))}</span></span>
          <span>${esc(money(o.total_cents))} ${statusBadge(o.status)}</span>
        </div>`).join("")
    : emptyState("Nenhum pedido ainda.");

  $("#recent-licenses").innerHTML = licenses.length
    ? licenses.slice(0, 6).map((l) => `
        <div class="mini-row">
          <span>${esc(customerName(l))}<span class="muted"> · ${esc(planName(l))}</span></span>
          <span>${l.expires_at ? esc(fmtDate(l.expires_at)) : "sem expiração"} ${statusBadge(l.status)}</span>
        </div>`).join("")
    : emptyState("Nenhuma licença criada ainda.");
}

function renderLicenses() {
  const term = $("#licenses-search").value.trim();
  const status = $("#licenses-status").value;
  const rows = state.data.licenses.filter((l) =>
    (!status || String(l.status).toLowerCase() === status) &&
    matches(l, term, [(r) => customerName(r), (r) => r.customers?.email, (r) => planName(r), (r) => r.key_prefix, (r) => r.id])
  );
  $("#licenses-table").innerHTML = rows.length ? `
    <table><thead><tr>
      <th>Cliente</th><th>Plano</th><th>Chave</th><th>Status</th>
      <th>Créditos</th><th>Dispositivos</th><th>Validade</th><th>Criada em</th><th>Ações</th>
    </tr></thead><tbody>
    ${rows.map((l) => {
      const st = String(l.status || "").toLowerCase();
      const d = daysUntil(l.expires_at);
      return `<tr>
        <td>${esc(customerName(l))}<span class="sub">${esc(l.customers?.email || "")}</span></td>
        <td>${esc(planName(l))}</td>
        <td class="mono">${esc(l.key_prefix || "—")}…</td>
        <td>${statusBadge(l.status)}</td>
        <td>${esc(l.credits_balance ?? "—")}</td>
        <td>${esc(l.max_devices ?? "—")}</td>
        <td>${l.expires_at ? `${esc(fmtDate(l.expires_at))}${d !== null && d < 0 ? '<span class="sub">vencida</span>' : ""}` : "Sem expiração"}</td>
        <td>${esc(fmtDate(l.created_at))}</td>
        <td><div class="actions">
          <button class="btn btn-sm" data-license-renew="${esc(l.id)}">Renovar</button>
          ${st === "blocked"
            ? `<button class="btn btn-sm btn-ok" data-license-unblock="${esc(l.id)}">Reativar</button>`
            : `<button class="btn btn-sm btn-danger" data-license-block="${esc(l.id)}">Bloquear</button>`}
        </div></td>
      </tr>`;
    }).join("")}
    </tbody></table>`
    : emptyState(term || status ? "Nenhuma licença encontrada com esse filtro." : "Nenhuma licença criada ainda. Clique em “+ Nova licença”.");
}

function renderOrders() {
  const term = $("#orders-search").value.trim();
  const status = $("#orders-status").value;
  const rows = state.data.orders.filter((o) =>
    (!status || String(o.status).toLowerCase() === status) &&
    matches(o, term, [(r) => customerName(r), (r) => r.customers?.email, (r) => planName(r), (r) => r.gateway, (r) => r.gateway_order_id, (r) => r.id])
  );
  $("#orders-table").innerHTML = rows.length ? `
    <table><thead><tr>
      <th>Pedido</th><th>Cliente</th><th>Plano</th><th>Status</th>
      <th>Subtotal</th><th>Desconto</th><th>Total</th><th>Gateway</th><th>Data</th><th>Ações</th>
    </tr></thead><tbody>
    ${rows.map((o) => `<tr>
      <td class="mono" title="${esc(o.id)}">${esc(shortId(o.id))}</td>
      <td>${esc(customerName(o))}<span class="sub">${esc(o.customers?.email || "")}</span></td>
      <td>${esc(planName(o))}</td>
      <td>${statusBadge(o.status)}</td>
      <td>${esc(money(o.subtotal_cents))}</td>
      <td>${o.discount_cents ? "− " + esc(money(o.discount_cents)) : "—"}</td>
      <td><strong>${esc(money(o.total_cents))}</strong></td>
      <td>${esc(o.gateway || "—")}${o.gateway_order_id ? `<span class="sub mono">${esc(o.gateway_order_id)}</span>` : ""}</td>
      <td>${esc(fmtDateTime(o.paid_at || o.created_at))}</td>
      <td>${String(o.status).toLowerCase() === "pending" ? `<div class="actions">
          <button class="btn btn-sm btn-ok" data-order-confirm="${esc(o.id)}">Confirmar Pix</button>
          <button class="btn btn-sm btn-danger" data-order-cancel="${esc(o.id)}">Cancelar</button>
        </div>` : '<span class="muted">—</span>'}</td>
    </tr>`).join("")}
    </tbody></table>`
    : emptyState(term || status ? "Nenhum pedido encontrado com esse filtro." : "Nenhum pedido ainda. As vendas do checkout aparecem aqui.");
}

function renderPayments() {
  const term = $("#payments-search").value.trim();
  const status = $("#payments-status").value;
  const rows = state.data.payments.filter((p) =>
    (!status || String(p.status).toLowerCase() === status) &&
    matches(p, term, [(r) => r.method, (r) => r.gateway, (r) => r.gateway_payment_id, (r) => r.order_id, (r) => r.id])
  );
  $("#payments-table").innerHTML = rows.length ? `
    <table><thead><tr>
      <th>Pagamento</th><th>Pedido</th><th>Método</th><th>Status</th>
      <th>Valor</th><th>Gateway</th><th>Data</th>
    </tr></thead><tbody>
    ${rows.map((p) => `<tr>
      <td class="mono" title="${esc(p.id)}">${esc(shortId(p.id))}</td>
      <td class="mono" title="${esc(p.order_id || "")}">${esc(shortId(p.order_id))}</td>
      <td>${esc(p.method || "—")}</td>
      <td>${statusBadge(p.status)}</td>
      <td><strong>${esc(money(p.amount_cents))}</strong></td>
      <td>${esc(p.gateway || "—")}${p.gateway_payment_id ? `<span class="sub mono">${esc(p.gateway_payment_id)}</span>` : ""}</td>
      <td>${esc(fmtDateTime(p.paid_at || p.created_at))}</td>
    </tr>`).join("")}
    </tbody></table>`
    : emptyState(term || status ? "Nenhum pagamento encontrado com esse filtro." : "Nenhum pagamento ainda.");
}

function renderCustomers() {
  const term = $("#customers-search").value.trim();
  const licCount = new Map();
  for (const l of state.data.licenses) licCount.set(l.customer_id, (licCount.get(l.customer_id) || 0) + 1);
  const rows = state.data.customers.filter((c) =>
    matches(c, term, [(r) => r.name, (r) => r.email, (r) => r.phone])
  );
  $("#customers-table").innerHTML = rows.length ? `
    <table><thead><tr>
      <th>Nome</th><th>E-mail</th><th>Telefone</th><th>Licenças</th><th>Cliente desde</th><th>Ações</th>
    </tr></thead><tbody>
    ${rows.map((c) => `<tr>
      <td>${esc(c.name || "—")}</td>
      <td>${esc(c.email || "—")}</td>
      <td>${esc(c.phone || "—")}</td>
      <td>${esc(licCount.get(c.id) || 0)}</td>
      <td>${esc(fmtDate(c.created_at))}</td>
      <td><div class="actions">
        <button class="btn btn-sm" data-customer-license="${esc(c.id)}">+ Licença</button>
        <button class="btn btn-sm" data-customer-edit="${esc(c.id)}">Editar</button>
      </div></td>
    </tr>`).join("")}
    </tbody></table>`
    : emptyState(term ? "Nenhum cliente encontrado com essa busca." : "Nenhum cliente ainda. Clique em “+ Novo cliente”.");
}

function planDurationLabel(p) {
  if (p.duration_days === null || p.duration_days === undefined) return "Sem expiração";
  return `${p.duration_days} dia(s) de acesso`;
}
function renderPlans() {
  const term = $("#plans-search").value.trim();
  const rows = state.data.plans.filter((p) =>
    matches(p, term, [(r) => r.name, (r) => r.slug, (r) => r.description])
  );
  $("#plans-grid").innerHTML = rows.length ? rows.map((p) => `
    <div class="plan-card ${p.active ? "" : "inactive"}">
      <h4>${esc(p.name)} ${p.active ? "" : '<span class="badge badge-gray">Inativo</span>'}</h4>
      <span class="slug mono">${esc(p.slug)}</span>
      <div class="price">${esc(money(p.price_cents))}</div>
      <p class="desc">${esc(p.description || "")}</p>
      <ul>
        <li>${esc(planDurationLabel(p))}</li>
        <li>${p.credits === null || p.credits === undefined ? "Créditos ilimitados no período" : esc(p.credits) + " crédito(s)"}</li>
        <li>Moeda: ${esc(p.currency || "BRL")}</li>
      </ul>
      <div class="actions">
        <button class="btn btn-sm" data-plan-edit="${esc(p.id)}">Editar</button>
        <button class="btn btn-sm ${p.active ? "btn-danger" : "btn-ok"}" data-plan-toggle="${esc(p.id)}">
          ${p.active ? "Desativar" : "Ativar"}
        </button>
      </div>
    </div>`).join("")
    : emptyState(term ? "Nenhum plano encontrado com essa busca." : "Nenhum plano ainda. Clique em “+ Novo plano”.");
}

function couponDiscountLabel(c) {
  if (String(c.discount_type).toLowerCase().startsWith("percent")) return `${c.discount_value}% de desconto`;
  return `${money(c.discount_value)} de desconto`;
}
function renderCoupons() {
  const term = $("#coupons-search").value.trim();
  const rows = state.data.coupons.filter((c) => matches(c, term, [(r) => r.code]));
  $("#coupons-table").innerHTML = rows.length ? `
    <table><thead><tr>
      <th>Código</th><th>Desconto</th><th>Usos</th><th>Validade</th><th>Status</th><th>Ações</th>
    </tr></thead><tbody>
    ${rows.map((c) => `<tr>
      <td class="mono"><strong>${esc(c.code)}</strong></td>
      <td>${esc(couponDiscountLabel(c))}</td>
      <td>${esc(c.redeemed_count ?? 0)}${c.max_redemptions ? " / " + esc(c.max_redemptions) : " (sem limite)"}</td>
      <td>${c.expires_at ? "até " + esc(fmtDate(c.expires_at)) : "Sem expiração"}</td>
      <td>${c.active ? '<span class="badge badge-green">Ativo</span>' : '<span class="badge badge-gray">Inativo</span>'}</td>
      <td><div class="actions">
        <button class="btn btn-sm" data-coupon-edit="${esc(c.id)}">Editar</button>
        <button class="btn btn-sm ${c.active ? "btn-danger" : "btn-ok"}" data-coupon-toggle="${esc(c.id)}">
          ${c.active ? "Desativar" : "Ativar"}
        </button>
      </div></td>
    </tr>`).join("")}
    </tbody></table>`
    : emptyState(term ? "Nenhum cupom encontrado com essa busca." : "Nenhum cupom ainda. Clique em “+ Novo cupom”.");
}

function renderProfiles() {
  const term = $("#profiles-search").value.trim();
  const role = $("#profiles-role").value;
  const rows = state.data.profiles.filter((r) =>
    (!role || String(r.role).toLowerCase() === role) &&
    matches(r, term, [(x) => x.display_name, (x) => x.email, (x) => x.id])
  );
  $("#profiles-table").innerHTML = rows.length ? `
    <table><thead><tr>
      <th>Nome</th><th>E-mail</th><th>Perfil</th><th>Conta criada</th><th>Ações</th>
    </tr></thead><tbody>
    ${rows.map((r) => {
      const isAdmin = String(r.role).toLowerCase() === "admin";
      const isSelf = state.session?.user?.id && r.id === state.session.user.id;
      return `<tr>
        <td>${esc(r.display_name || "—")}${isSelf ? '<span class="sub">você</span>' : ""}</td>
        <td>${esc(r.email || "—")}</td>
        <td>${isAdmin ? '<span class="badge badge-cyan">Admin</span>' : '<span class="badge badge-gray">Cliente</span>'}</td>
        <td>${esc(fmtDate(r.created_at))}</td>
        <td><div class="actions">
          ${isAdmin
            ? `<button class="btn btn-sm btn-danger" data-profile-role="${esc(r.id)}" data-role="customer">Rebaixar p/ cliente</button>`
            : `<button class="btn btn-sm btn-ok" data-profile-role="${esc(r.id)}" data-role="admin">Promover a admin</button>`}
        </div></td>
      </tr>`;
    }).join("")}
    </tbody></table>`
    : emptyState(term || role ? "Nenhum usuário encontrado com esse filtro." : "Nenhum usuário cadastrado ainda. Contas criadas no primeiro acesso aparecem aqui.");
}

function licenseCustomerLabel(licenseId) {
  const lic = state.data.licenses.find((l) => l.id === licenseId);
  return lic ? `${customerName(lic)} · ${planName(lic)}` : "Licença removida";
}

function renderActivations() {
  const term = $("#activations-search").value.trim();
  const status = $("#activations-status").value;
  const rows = state.data.activations.filter((a) =>
    (!status || (status === "revoked" ? !!a.revoked_at : !a.revoked_at)) &&
    matches(a, term, [(r) => licenseCustomerLabel(r.license_id), (r) => r.device_name, (r) => r.device_id, (r) => r.licenses?.key_prefix])
  );
  $("#activations-table").innerHTML = rows.length ? `
    <table><thead><tr>
      <th>Cliente / Plano</th><th>Chave</th><th>Dispositivo</th><th>Status</th>
      <th>Primeiro uso</th><th>Último uso</th><th>Ações</th>
    </tr></thead><tbody>
    ${rows.map((a) => `<tr>
      <td>${esc(licenseCustomerLabel(a.license_id))}</td>
      <td class="mono">${esc(a.licenses?.key_prefix || "—")}…</td>
      <td>${esc(a.device_name || "Sem nome")}<span class="sub mono">${esc(shortId(a.device_id))}</span></td>
      <td>${a.revoked_at ? '<span class="badge badge-gray">Revogado</span>' : '<span class="badge badge-green">Ativo</span>'}</td>
      <td>${esc(fmtDateTime(a.first_seen_at))}</td>
      <td>${esc(fmtDateTime(a.last_seen_at))}</td>
      <td>${a.revoked_at ? '<span class="muted">—</span>' :
        `<button class="btn btn-sm btn-danger" data-activation-revoke="${esc(a.id)}">Revogar dispositivo</button>`}</td>
    </tr>`).join("")}
    </tbody></table>`
    : emptyState(term || status ? "Nenhum dispositivo encontrado com esse filtro." : "Nenhum dispositivo ativou licença ainda.");
}

function renderUsage() {
  const term = $("#usage-search").value.trim();
  const rows = state.data.usage.filter((u) =>
    matches(u, term, [(r) => r.event_type, (r) => r.licenses?.key_prefix, (r) => licenseCustomerLabel(r.license_id)])
  );
  $("#usage-table").innerHTML = rows.length ? `
    <table><thead><tr>
      <th>Evento</th><th>Cliente / Plano</th><th>Chave</th><th>Créditos</th><th>Quando</th>
    </tr></thead><tbody>
    ${rows.map((u) => `<tr>
      <td>${esc(u.event_type || "—")}</td>
      <td>${esc(licenseCustomerLabel(u.license_id))}</td>
      <td class="mono">${esc(u.licenses?.key_prefix || "—")}…</td>
      <td>${esc(u.credits_delta ?? 0)}</td>
      <td>${esc(fmtDateTime(u.created_at))}</td>
    </tr>`).join("")}
    </tbody></table>`
    : emptyState(term ? "Nenhum evento de uso encontrado com essa busca." : "Nenhum uso de créditos registrado ainda.");
}

function renderAudit() {
  const term = $("#audit-search").value.trim();
  const actorEmail = (id) => state.data.profiles.find((pr) => pr.id === id)?.email || (id ? shortId(id) : "sistema");
  const rows = state.data.audit.filter((a) =>
    matches(a, term, [(r) => r.action, (r) => r.entity_type, (r) => r.entity_id, (r) => actorEmail(r.actor_profile_id)])
  );
  $("#audit-table").innerHTML = rows.length ? `
    <table><thead><tr>
      <th>Ação</th><th>Tipo</th><th>Item</th><th>Quem fez</th><th>Detalhes</th><th>Quando</th>
    </tr></thead><tbody>
    ${rows.map((a) => `<tr>
      <td class="mono">${esc(a.action || "—")}</td>
      <td>${esc(a.entity_type || "—")}</td>
      <td class="mono" title="${esc(a.entity_id || "")}">${esc(shortId(a.entity_id))}</td>
      <td>${esc(actorEmail(a.actor_profile_id))}</td>
      <td class="mono sub">${esc(a.metadata && Object.keys(a.metadata).length ? JSON.stringify(a.metadata) : "—")}</td>
      <td>${esc(fmtDateTime(a.created_at))}</td>
    </tr>`).join("")}
    </tbody></table>`
    : emptyState(term ? "Nenhum registro de auditoria encontrado com essa busca." : "Nenhuma atividade registrada ainda.");
}

function renderSettings() {
  const term = $("#settings-search").value.trim();
  const rows = state.data.settings.filter((st) =>
    matches(st, term, [(r) => r.key, (r) => JSON.stringify(r.value ?? "")])
  );
  $("#settings-table").innerHTML = rows.length ? `
    <table><thead><tr>
      <th>Chave</th><th>Valor</th><th>Atualizada em</th><th>Ações</th>
    </tr></thead><tbody>
    ${rows.map((st) => `<tr>
      <td class="mono"><strong>${esc(st.key)}</strong></td>
      <td class="mono">${esc(JSON.stringify(st.value ?? null))}</td>
      <td>${esc(fmtDateTime(st.updated_at))}</td>
      <td><div class="actions">
        <button class="btn btn-sm" data-setting-edit="${esc(st.key)}">Editar</button>
        <button class="btn btn-sm btn-danger" data-setting-delete="${esc(st.key)}">Excluir</button>
      </div></td>
    </tr>`).join("")}
    </tbody></table>`
    : emptyState(term ? "Nenhuma configuração encontrada com essa busca." : "Nenhuma configuração ainda. Clique em “+ Nova configuração”.");
}

function renderAll() {
  renderDashboard();
  renderOrders();
  renderLicenses();
  renderPayments();
  renderCustomers();
  renderPlans();
  renderCoupons();
  renderProfiles();
  renderActivations();
  renderUsage();
  renderAudit();
  renderSettings();
}

/* ---------------- modal ---------------- */
function openModal(title, bodyHtml) {
  $("#modal-title").textContent = title;
  $("#modal-body").innerHTML = bodyHtml;
  $("#modal-backdrop").hidden = false;
  const first = $("#modal-body input, #modal-body select, #modal-body textarea");
  if (first) first.focus();
}
function closeModal() {
  // Limpa o conteúdo: a chave de licença exibida uma única vez some da tela.
  $("#modal-body").innerHTML = "";
  $("#modal-backdrop").hidden = true;
}
function modalForm(html, submitLabel) {
  return `<form id="modal-form">${html}
    <p class="form-error" id="modal-error" role="alert" hidden></p>
    <div class="modal-actions">
      <button type="button" class="btn btn-outline" id="modal-cancel">Cancelar</button>
      <button type="submit" class="btn btn-primary" id="modal-submit">${esc(submitLabel)}</button>
    </div></form>`;
}
function wireModalForm(onSubmit) {
  $("#modal-cancel").addEventListener("click", closeModal);
  $("#modal-form").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const btn = $("#modal-submit");
    const err = $("#modal-error");
    btn.disabled = true;
    err.hidden = true;
    try {
      await onSubmit(new FormData(ev.target));
    } catch (e) {
      err.textContent = friendlyError(e);
      err.hidden = false;
      btn.disabled = false;
    }
  });
}
const numOrNull = (v) => (v === "" || v === null || v === undefined ? null : Number(v));
const strOrNull = (v) => (String(v || "").trim() ? String(v).trim() : null);

/* ---------------- clientes ---------------- */
function customerForm(c = {}) {
  openModal(c.id ? "Editar cliente" : "Novo cliente", modalForm(`
    <label class="field"><span>Nome *</span>
      <input name="name" required value="${esc(c.name || "")}" placeholder="Nome do cliente"></label>
    <label class="field"><span>E-mail *</span>
      <input name="email" type="email" required value="${esc(c.email || "")}" placeholder="cliente@exemplo.com"></label>
    <label class="field"><span>Telefone (WhatsApp)</span>
      <input name="phone" value="${esc(c.phone || "")}" placeholder="(00) 00000-0000"></label>
  `, c.id ? "Salvar alterações" : "Criar cliente"));
  wireModalForm(async (fd) => {
    const row = {
      name: String(fd.get("name")).trim(),
      email: String(fd.get("email")).trim().toLowerCase(),
      phone: strOrNull(fd.get("phone")),
    };
    if (c.id) await patchRow("customers", c.id, row);
    else await insertRow("customers", row);
    closeModal();
    toast(c.id ? "Cliente atualizado." : "Cliente criado.");
    await loadAll();
  });
}

/* ---------------- licenças ---------------- */
/* Chave forte gerada no navegador: 20 caracteres de alfabeto de 32 símbolos
   sem ambiguidade (100 bits de entropia). O banco guarda só o SHA-256 dela
   (via RPC admin_create_license); aqui ela aparece uma única vez. */
function generateLicenseKey() {
  const alphabet = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; // sem I, L, O, 0, 1
  const bytes = new Uint8Array(20);
  crypto.getRandomValues(bytes);
  const chars = Array.from(bytes, (b) => alphabet[b % alphabet.length]);
  const groups = [];
  for (let i = 0; i < 20; i += 5) groups.push(chars.slice(i, i + 5).join(""));
  return "SNYX-" + groups.join("-");
}

function licenseForm(preselectedCustomerId = "") {
  const { customers, plans } = state.data;
  if (!customers.length) {
    toast("Crie um cliente antes de gerar uma licença.", "error");
    switchView("customers");
    return;
  }
  const activePlans = plans.filter((p) => p.active);
  if (!activePlans.length) {
    toast("Nenhum plano ativo. Ative ou crie um plano antes.", "error");
    switchView("plans");
    return;
  }
  openModal("Nova licença", modalForm(`
    <label class="field"><span>Cliente *</span>
      <select name="customer_id" required>
        ${customers.map((c) => `<option value="${esc(c.id)}" ${c.id === preselectedCustomerId ? "selected" : ""}>${esc(c.name || c.email)} (${esc(c.email || "sem e-mail")})</option>`).join("")}
      </select></label>
    <label class="field"><span>Plano *</span>
      <select name="plan_id" required>
        ${activePlans.map((p) => `<option value="${esc(p.id)}">${esc(p.name)} — ${esc(money(p.price_cents))} · ${esc(planDurationLabel(p))} · ${p.credits === null || p.credits === undefined ? "créditos ilimitados" : esc(p.credits) + " créditos"}</option>`).join("")}
      </select></label>
    <label class="field"><span>Limite de dispositivos</span>
      <input name="max_devices" type="number" min="1" max="50" value="1"></label>
    <p class="empty" style="text-align:left;padding:0 0 6px">
      A chave é gerada agora, no seu navegador. O banco guarda só o hash dela,
      então ela será mostrada <strong>uma única vez</strong> na próxima tela.</p>
  `, "Gerar licença"));
  wireModalForm(async (fd) => {
    const key = generateLicenseKey();
    const result = await rpc("admin_create_license", {
      p_customer_id: fd.get("customer_id"),
      p_plan_id: fd.get("plan_id"),
      p_key: key,
      p_max_devices: Math.max(1, Number(fd.get("max_devices")) || 1),
    });
    showLicenseKeyOnce(key, result);
    await loadAll();
  });
}

function showLicenseKeyOnce(key, result, title = "Licença criada ✓") {
  const info = result && typeof result === "object" ? result : {};
  openModal(title, `
    <p style="margin-top:0;color:var(--muted);font-size:14px;line-height:1.55">
      Copie e envie a chave para o cliente agora. Por segurança ela
      <strong style="color:var(--text)">não fica salva em texto puro</strong> e não poderá ser vista de novo —
      se perder, bloqueie esta licença e gere outra.</p>
    <div class="key-box"><div class="key" id="new-license-key">${esc(key)}</div></div>
    <div class="mini-row"><span class="muted">Prefixo (suporte)</span><span class="mono">${esc(info.key_prefix || key.slice(0, 9))}</span></div>
    <div class="mini-row"><span class="muted">Validade</span><span>${info.expires_at ? esc(fmtDate(info.expires_at)) : "Sem expiração"}</span></div>
    <div class="mini-row"><span class="muted">Créditos</span><span>${esc(info.credits_balance ?? "—")}</span></div>
    <div class="modal-actions" style="margin-top:18px">
      <button type="button" class="btn btn-outline" id="key-close">Fechar</button>
      <button type="button" class="btn btn-primary" id="key-copy">Copiar chave</button>
    </div>`);
  $("#key-close").addEventListener("click", closeModal);
  $("#key-copy").addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(key);
      toast("Chave copiada. Envie para o cliente.");
    } catch {
      toast("Não consegui copiar automaticamente. Selecione a chave e copie manualmente.", "error");
    }
  });
}

async function setLicenseStatus(license, status) {
  const verb = status === "blocked" ? "bloquear" : "reativar";
  if (!confirm(`Tem certeza que quer ${verb} a licença de ${customerName(license)} (${planName(license)})?`)) return;
  try {
    await patchRow("licenses", license.id, { status });
    toast(status === "blocked" ? "Licença bloqueada." : "Licença reativada.");
    await loadAll();
  } catch (e) {
    toast(friendlyError(e), "error");
  }
}

function renewLicenseForm(license) {
  const plan = state.data.plans.find((p) => p.id === license.plan_id);
  const suggestedDays = plan?.duration_days ?? 30;
  openModal("Renovar licença", modalForm(`
    <p style="margin-top:0;color:var(--muted);font-size:14px">
      ${esc(customerName(license))} · ${esc(planName(license))}<br>
      Validade atual: <strong style="color:var(--text)">${license.expires_at ? esc(fmtDate(license.expires_at)) : "sem expiração"}</strong>
      · Créditos: <strong style="color:var(--text)">${esc(license.credits_balance ?? 0)}</strong></p>
    <div class="field-row">
      <label class="field"><span>Adicionar dias</span>
        <input name="days" type="number" min="0" max="3650" value="${esc(suggestedDays)}"></label>
      <label class="field"><span>Adicionar créditos</span>
        <input name="credits" type="number" min="0" max="100000" value="0"></label>
    </div>
    <p class="empty" style="text-align:left;padding:0 0 6px">
      Os dias contam a partir da validade atual (ou de hoje, se já venceu).
      ${license.expires_at ? "" : "Atenção: esta licença não expira; adicionar dias cria uma data de vencimento."}</p>
  `, "Renovar"));
  wireModalForm(async (fd) => {
    const days = Math.max(0, Number(fd.get("days")) || 0);
    const credits = Math.max(0, Number(fd.get("credits")) || 0);
    if (!days && !credits) throw new Error("Informe dias ou créditos para renovar.");
    const patch = { status: "active" };
    if (days) {
      const base = license.expires_at && new Date(license.expires_at) > new Date()
        ? new Date(license.expires_at)
        : new Date();
      base.setDate(base.getDate() + days);
      patch.expires_at = base.toISOString();
    }
    if (credits) patch.credits_balance = Number(license.credits_balance || 0) + credits;
    await patchRow("licenses", license.id, patch);
    closeModal();
    toast("Licença renovada.");
    await loadAll();
  });
}

/* ---------------- planos ---------------- */
function planForm(p = {}) {
  const price = p.price_cents !== undefined && p.price_cents !== null
    ? (Number(p.price_cents) / 100).toFixed(2).replace(".", ",")
    : "";
  openModal(p.id ? "Editar plano" : "Novo plano", modalForm(`
    <div class="field-row">
      <label class="field"><span>Nome *</span>
        <input name="name" required value="${esc(p.name || "")}" placeholder="Ex.: Advanced 30 Dias"></label>
      <label class="field"><span>Slug *</span>
        <input name="slug" required pattern="[a-z0-9_\\-]+" value="${esc(p.slug || "")}" placeholder="advanced_30d"></label>
    </div>
    <label class="field"><span>Descrição</span>
      <textarea name="description" rows="2" placeholder="O que o cliente recebe">${esc(p.description || "")}</textarea></label>
    <div class="field-row">
      <label class="field"><span>Preço (R$) *</span>
        <input name="price" required inputmode="decimal" value="${esc(price)}" placeholder="59,99"></label>
      <label class="field"><span>Duração em dias (vazio = sem expiração)</span>
        <input name="duration_days" type="number" min="1" max="36500" value="${esc(p.duration_days ?? "")}" placeholder="30"></label>
    </div>
    <div class="field-row">
      <label class="field"><span>Créditos inclusos</span>
        <input name="credits" type="number" min="0" max="1000000" value="${esc(p.credits ?? 0)}"></label>
      <label class="field"><span>Ordem de exibição</span>
        <input name="sort_order" type="number" value="${esc(p.sort_order ?? 0)}"></label>
    </div>
    <label class="check-row"><input type="checkbox" name="active" ${p.active === false ? "" : "checked"}> Plano ativo (visível para venda)</label>
  `, p.id ? "Salvar alterações" : "Criar plano"));
  wireModalForm(async (fd) => {
    const priceNum = Number(String(fd.get("price")).replace(/\./g, "").replace(",", "."));
    if (!Number.isFinite(priceNum) || priceNum < 0) throw new Error("Preço inválido. Use algo como 59,99.");
    const row = {
      name: String(fd.get("name")).trim(),
      slug: String(fd.get("slug")).trim().toLowerCase(),
      description: strOrNull(fd.get("description")),
      price_cents: Math.round(priceNum * 100),
      currency: p.currency || "BRL",
      duration_days: numOrNull(fd.get("duration_days")),
      credits: Math.max(0, Number(fd.get("credits")) || 0),
      sort_order: Number(fd.get("sort_order")) || 0,
      active: fd.get("active") === "on",
    };
    if (p.id) await patchRow("plans", p.id, row);
    else await insertRow("plans", row);
    closeModal();
    toast(p.id ? "Plano atualizado." : "Plano criado.");
    await loadAll();
  });
}

/* ---------------- cupons ---------------- */
function couponForm(c = {}) {
  const isPercent = String(c.discount_type || "percent").toLowerCase().startsWith("percent");
  const value = c.discount_value === undefined || c.discount_value === null
    ? ""
    : isPercent ? c.discount_value : (Number(c.discount_value) / 100).toFixed(2).replace(".", ",");
  const expires = c.expires_at ? String(c.expires_at).slice(0, 10) : "";
  openModal(c.id ? "Editar cupom" : "Novo cupom", modalForm(`
    <label class="field"><span>Código *</span>
      <input name="code" required value="${esc(c.code || "")}" placeholder="BEMVINDO10" style="text-transform:uppercase"></label>
    <div class="field-row">
      <label class="field"><span>Tipo de desconto</span>
        <select name="discount_type">
          <option value="percent" ${isPercent ? "selected" : ""}>Porcentagem (%)</option>
          <option value="fixed" ${isPercent ? "" : "selected"}>Valor fixo (R$)</option>
        </select></label>
      <label class="field"><span>Valor *</span>
        <input name="discount_value" required inputmode="decimal" value="${esc(value)}" placeholder="10 ou 15,00"></label>
    </div>
    <div class="field-row">
      <label class="field"><span>Limite de usos (vazio = sem limite)</span>
        <input name="max_redemptions" type="number" min="1" value="${esc(c.max_redemptions ?? "")}"></label>
      <label class="field"><span>Expira em</span>
        <input name="expires_at" type="date" value="${esc(expires)}"></label>
    </div>
    <label class="check-row"><input type="checkbox" name="active" ${c.active === false ? "" : "checked"}> Cupom ativo</label>
  `, c.id ? "Salvar alterações" : "Criar cupom"));
  wireModalForm(async (fd) => {
    const type = fd.get("discount_type");
    const raw = Number(String(fd.get("discount_value")).replace(/\./g, "").replace(",", "."));
    if (!Number.isFinite(raw) || raw <= 0) throw new Error("Valor do desconto inválido.");
    if (type === "percent" && raw > 100) throw new Error("Desconto em porcentagem não pode passar de 100%.");
    const row = {
      code: String(fd.get("code")).trim().toUpperCase(),
      discount_type: type,
      discount_value: type === "percent" ? Math.round(raw) : Math.round(raw * 100),
      max_redemptions: numOrNull(fd.get("max_redemptions")),
      expires_at: fd.get("expires_at") ? new Date(fd.get("expires_at") + "T23:59:59").toISOString() : null,
      active: fd.get("active") === "on",
    };
    if (c.id) await patchRow("coupons", c.id, row);
    else await insertRow("coupons", row);
    closeModal();
    toast(c.id ? "Cupom atualizado." : "Cupom criado.");
    await loadAll();
  });
}

/* ---------------- pedidos: confirmar Pix / cancelar ---------------- */
function confirmOrderForm(order) {
  openModal("Confirmar pagamento Pix", modalForm(`
    <p style="margin-top:0;color:var(--muted);font-size:14px;line-height:1.55">
      Pedido <span class="mono" style="color:var(--text)">${esc(shortId(order.id))}</span> ·
      ${esc(customerName(order))} (${esc(order.customers?.email || "sem e-mail")})<br>
      Plano: <strong style="color:var(--text)">${esc(planName(order))}</strong> ·
      Total: <strong style="color:var(--text)">${esc(money(order.total_cents))}</strong></p>
    <div class="field-row">
      <label class="field"><span>Limite de dispositivos</span>
        <input name="max_devices" type="number" min="1" max="50" value="1"></label>
      <label class="field"><span>ID do Pix/comprovante (opcional)</span>
        <input name="gateway_payment_id" placeholder="Identificador do comprovante"></label>
    </div>
    <p class="empty" style="text-align:left;padding:0 0 6px">
      Só confirme se o Pix já caiu. Ao confirmar, o pedido vira pago, o pagamento é
      registrado e a chave de licença é gerada e mostrada <strong>uma única vez</strong>
      para você enviar ao cliente.</p>
  `, "Confirmar Pix e gerar licença"));
  wireModalForm(async (fd) => {
    const key = generateLicenseKey();
    const result = await rpc("admin_confirm_order_payment", {
      p_order_id: order.id,
      p_license_key: key,
      p_gateway: "manual_pix",
      p_gateway_payment_id: strOrNull(fd.get("gateway_payment_id")),
      p_method: "pix",
      p_max_devices: Math.max(1, Number(fd.get("max_devices")) || 1),
    });
    showLicenseKeyOnce(key, result, "Pagamento confirmado ✓");
    await loadAll();
  });
}

async function cancelOrder(order) {
  if (!confirm(`Cancelar o pedido pendente de ${customerName(order)} (${planName(order)}, ${money(order.total_cents)})?`)) return;
  try {
    await patchRow("orders", order.id, { status: "cancelled" });
    toast("Pedido cancelado.");
    await loadAll();
  } catch (e) {
    toast(friendlyError(e), "error");
  }
}

/* ---------------- usuários / dispositivos / configurações ---------------- */
async function setProfileRole(profile, role) {
  const isSelf = state.session?.user?.id && profile.id === state.session.user.id;
  const verb = role === "admin" ? "promover a administrador" : "rebaixar para cliente";
  const extra = isSelf && role !== "admin"
    ? "\n\nATENÇÃO: é a sua própria conta. Você perde o acesso ao painel no próximo login."
    : "";
  if (!confirm(`Tem certeza que quer ${verb} ${profile.email || profile.display_name || "este usuário"}?${extra}`)) return;
  try {
    await patchRow("profiles", profile.id, { role });
    toast(role === "admin" ? "Usuário promovido a admin." : "Usuário rebaixado para cliente.");
    await loadAll();
  } catch (e) {
    toast(friendlyError(e), "error");
  }
}

async function revokeActivation(activation) {
  if (!confirm(`Revogar o dispositivo "${activation.device_name || shortId(activation.device_id)}" de ${licenseCustomerLabel(activation.license_id)}? Ele não poderá mais usar a licença.`)) return;
  try {
    await patchRow("license_activations", activation.id, { revoked_at: new Date().toISOString() });
    toast("Dispositivo revogado.");
    await loadAll();
  } catch (e) {
    toast(friendlyError(e), "error");
  }
}

function settingForm(st = {}) {
  const valueText = st.value === undefined ? "{}" : JSON.stringify(st.value, null, 2);
  openModal(st.key ? "Editar configuração" : "Nova configuração", modalForm(`
    <label class="field"><span>Chave *</span>
      <input name="key" required value="${esc(st.key || "")}" placeholder="Ex.: brand" ${st.key ? "readonly" : ""}></label>
    <label class="field"><span>Valor (JSON) *</span>
      <textarea name="value" rows="6" required class="mono" placeholder='{"name":"SnyxLab"}'>${esc(valueText)}</textarea></label>
    <p class="empty" style="text-align:left;padding:0 0 6px">
      O valor precisa ser JSON válido. Não guarde segredos aqui: configurações
      podem ser lidas por quem tiver acesso ao painel/banco.</p>
  `, st.key ? "Salvar alterações" : "Criar configuração"));
  wireModalForm(async (fd) => {
    const key = String(fd.get("key")).trim();
    let value;
    try { value = JSON.parse(String(fd.get("value"))); }
    catch { throw new Error("Valor inválido: precisa ser JSON válido, ex.: {\"name\":\"SnyxLab\"}."); }
    if (st.key) {
      await api(`app_settings?key=eq.${encodeURIComponent(key)}`, {
        method: "PATCH", body: { value }, prefer: "return=representation",
      });
    } else {
      await insertRow("app_settings", { key, value });
    }
    closeModal();
    toast(st.key ? "Configuração atualizada." : "Configuração criada.");
    await loadAll();
  });
}

async function deleteSetting(setting) {
  if (!confirm(`Excluir a configuração "${setting.key}"?`)) return;
  try {
    await deleteRow("app_settings", `key=eq.${encodeURIComponent(setting.key)}`);
    toast("Configuração excluída.");
    await loadAll();
  } catch (e) {
    toast(friendlyError(e), "error");
  }
}

async function toggleActive(table, row, label) {
  try {
    await patchRow(table, row.id, { active: !row.active });
    toast(`${label} ${row.active ? "desativado" : "ativado"}.`);
    await loadAll();
  } catch (e) {
    toast(friendlyError(e), "error");
  }
}

/* ---------------- navegação / telas ---------------- */
const VIEW_TITLES = {
  dashboard: "Dashboard", orders: "Pedidos", licenses: "Licenças",
  payments: "Pagamentos", customers: "Clientes", plans: "Planos", coupons: "Cupons",
  profiles: "Usuários", activations: "Dispositivos", usage: "Uso / Créditos",
  audit: "Auditoria", settings: "Configurações",
};
function switchView(view) {
  state.view = view;
  $$(".nav-item").forEach((b) => b.classList.toggle("active", b.dataset.view === view));
  Object.keys(VIEW_TITLES).forEach((v) => { $("#view-" + v).hidden = v !== view; });
  $("#view-title").textContent = VIEW_TITLES[view];
  $(".sidebar").classList.remove("open");
}

function showStore() {
  $("#app").hidden = true;
  $("#login-screen").hidden = true;
  $("#store-screen").hidden = false;
  window.scrollTo({ top: 0 });
  loadPublicPlans();
}

function showAuthTab(tab) {
  const signup = tab === "signup";
  $("#tab-login").classList.toggle("active", !signup);
  $("#tab-signup").classList.toggle("active", signup);
  $("#login-form").hidden = signup;
  $("#signup-form").hidden = !signup;
}

function showLogin() {
  $("#app").hidden = true;
  $("#store-screen").hidden = true;
  $("#login-screen").hidden = false;
  $("#config-warning").hidden = CONFIGURED;
  for (const id of ["login-btn", "login-email", "login-password", "signup-btn", "signup-name", "signup-email", "signup-password"]) {
    document.getElementById(id).disabled = !CONFIGURED;
  }
}

async function enterApp() {
  // Confirma no servidor que a conta é admin antes de abrir o painel.
  const admin = await rpc("is_admin");
  if (admin !== true) {
    saveSession(null);
    throw new Error("Esta conta não tem permissão de administrador (perfil admin).");
  }
  $("#login-screen").hidden = true;
  $("#store-screen").hidden = true;
  $("#app").hidden = false;
  $("#user-email").textContent = state.session?.user?.email || "";
  switchView("dashboard");
  await loadAll();
}

/* ---------------- eventos ---------------- */
function bindEvents() {
  $("#admin-login-btn").addEventListener("click", async () => {
    if (state.session?.access_token) {
      try { await enterApp(); return; } catch { saveSession(null); }
    }
    showLogin();
  });
  $("#back-to-store-btn").addEventListener("click", showStore);
  $("#view-store-btn").addEventListener("click", showStore);
  $("#store-brand-link").addEventListener("click", (ev) => { ev.preventDefault(); showStore(); });
  $("#tab-login").addEventListener("click", () => showAuthTab("login"));
  $("#tab-signup").addEventListener("click", () => showAuthTab("signup"));
  $("#nav").addEventListener("click", (ev) => {
    const btn = ev.target.closest("[data-view]");
    if (btn) switchView(btn.dataset.view);
  });
  $("#menu-btn").addEventListener("click", () => $(".sidebar").classList.toggle("open"));
  $("#logout-btn").addEventListener("click", logout);
  $("#refresh-btn").addEventListener("click", loadAll);
  $("#quick-license-btn").addEventListener("click", () => licenseForm());
  $("#modal-close").addEventListener("click", closeModal);
  $("#modal-backdrop").addEventListener("click", (ev) => {
    if (ev.target === ev.currentTarget) closeModal();
  });
  document.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape" && !$("#modal-backdrop").hidden) closeModal();
  });

  const rerender = [
    ["licenses-search", renderLicenses], ["licenses-status", renderLicenses],
    ["orders-search", renderOrders], ["orders-status", renderOrders],
    ["payments-search", renderPayments], ["payments-status", renderPayments],
    ["customers-search", renderCustomers],
    ["plans-search", renderPlans],
    ["coupons-search", renderCoupons],
    ["profiles-search", renderProfiles], ["profiles-role", renderProfiles],
    ["activations-search", renderActivations], ["activations-status", renderActivations],
    ["usage-search", renderUsage],
    ["audit-search", renderAudit],
    ["settings-search", renderSettings],
  ];
  for (const [id, fn] of rerender) {
    document.getElementById(id).addEventListener("input", fn);
    document.getElementById(id).addEventListener("change", fn);
  }

  document.body.addEventListener("click", (ev) => {
    const t = ev.target.closest("button");
    if (!t) return;
    const d = t.dataset;
    const find = (list, id) => state.data[list].find((r) => r.id === id);
    if (d.buyPlan) {
      const plan = state.publicPlans.find((pl) => pl.slug === d.buyPlan);
      if (plan) {
        if (plan.slug === "trial_3d" || Number(plan.price_cents) === 0) trialForm(plan);
        else checkoutForm(plan);
      }
    }
    else if (d.action === "new-license") licenseForm();
    else if (d.action === "new-customer") customerForm();
    else if (d.action === "new-plan") planForm();
    else if (d.action === "new-coupon") couponForm();
    else if (d.action === "new-setting") settingForm();
    else if (d.orderConfirm) confirmOrderForm(find("orders", d.orderConfirm));
    else if (d.orderCancel) cancelOrder(find("orders", d.orderCancel));
    else if (d.profileRole) setProfileRole(find("profiles", d.profileRole), d.role);
    else if (d.activationRevoke) revokeActivation(find("activations", d.activationRevoke));
    else if (d.settingEdit) settingForm(state.data.settings.find((st) => st.key === d.settingEdit) || {});
    else if (d.settingDelete) deleteSetting(state.data.settings.find((st) => st.key === d.settingDelete) || { key: d.settingDelete });
    else if (d.licenseBlock) setLicenseStatus(find("licenses", d.licenseBlock), "blocked");
    else if (d.licenseUnblock) setLicenseStatus(find("licenses", d.licenseUnblock), "active");
    else if (d.licenseRenew) renewLicenseForm(find("licenses", d.licenseRenew));
    else if (d.customerLicense) licenseForm(d.customerLicense);
    else if (d.customerEdit) customerForm(find("customers", d.customerEdit));
    else if (d.planEdit) planForm(find("plans", d.planEdit));
    else if (d.planToggle) toggleActive("plans", find("plans", d.planToggle), "Plano");
    else if (d.couponEdit) couponForm(find("coupons", d.couponEdit));
    else if (d.couponToggle) toggleActive("coupons", find("coupons", d.couponToggle), "Cupom");
  });

  $("#login-form").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const btn = $("#login-btn");
    const err = $("#login-error");
    btn.disabled = true;
    btn.textContent = "Entrando…";
    err.hidden = true;
    try {
      await login($("#login-email").value.trim(), $("#login-password").value);
      await enterApp();
      toast("Bem-vindo ao painel SnyxLab.");
    } catch (e) {
      err.textContent = friendlyError(e);
      err.hidden = false;
    } finally {
      $("#login-password").value = "";
      btn.disabled = !CONFIGURED;
      btn.textContent = "Entrar no painel";
    }
  });

  $("#signup-form").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const btn = $("#signup-btn");
    const err = $("#signup-error");
    const ok = $("#signup-success");
    btn.disabled = true;
    btn.textContent = "Criando conta…";
    err.hidden = true;
    ok.hidden = true;
    try {
      const email = $("#signup-email").value.trim().toLowerCase();
      const name = $("#signup-name").value.trim();
      // A senha vai direto para o Supabase Auth e não é gravada neste site.
      const data = await authRequest("signup", {
        email,
        password: $("#signup-password").value,
        data: name ? { display_name: name } : {},
      });
      const needsConfirm = !data.access_token;
      ok.textContent = needsConfirm
        ? "Conta criada! Confirme o e-mail (se o Supabase pedir) e depois entre na aba Entrar. " +
          "A conta nasce como cliente: ela só abre o painel depois de ser promovida a admin no banco."
        : "Conta criada! Agora entre na aba Entrar. A conta nasce como cliente: ela só abre " +
          "o painel depois de ser promovida a admin no banco (profiles.role = 'admin').";
      ok.hidden = false;
      $("#login-email").value = email;
      showAuthTab("login");
      const loginOk = $("#login-success");
      loginOk.textContent = ok.textContent;
      loginOk.hidden = false;
    } catch (e) {
      err.textContent = friendlyError(e);
      err.hidden = false;
    } finally {
      $("#signup-password").value = "";
      btn.disabled = !CONFIGURED;
      btn.textContent = "Criar conta";
    }
  });
}

/* ---------------- início ---------------- */
async function init() {
  bindEvents();
  if (!CONFIGURED) {
    showStore();
    return;
  }
  state.session = loadSession();
  if (state.session) {
    try {
      await enterApp();
      return;
    } catch {
      // Sessão velha/inválida: cai para a loja sem travar a tela.
      saveSession(null);
    }
  }
  showStore();
}

document.addEventListener("DOMContentLoaded", init);
