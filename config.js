// Configuração pública do painel administrativo SnyxLab.
//
// SUPABASE_URL: URL pública do projeto Supabase SnyxLvb.
// SUPABASE_PUBLISHABLE_KEY: chave publicável (publishable/anon) do projeto.
//   Pegue em: Supabase Dashboard > Project Settings > API Keys.
//   NUNCA coloque aqui a chave service_role/secret: ela ignora o RLS e
//   daria acesso total ao banco para qualquer visitante do site.
//   A proteção real vem do login (Supabase Auth) + RLS + RPC is_admin().
window.SNYXLAB_CONFIG = {
  SUPABASE_URL: "https://tsjbmhvxxcihfclagvwq.supabase.co",
  SUPABASE_PUBLISHABLE_KEY: "sb_publishable_IP36A5A9KWkVIb-3xNYSDw_b_k6PgTC",
};
