// encomendas-recheck — repassa os pedidos ABERTOS do grupo de encomenda contra o estoque
// (marketplace) e as ofertas de repasse. Quando o carro chega, avisa NO GRUPO citando o
// pedido do vendedor. Também vence os pedidos que passaram da validade.
//
// - Sem corpo (cron de hora em hora, minuto 7): faz a varredura.
// - Com { action: "run" } (painel): roda agora; exige usuário logado que enxergue algum
//   grupo de encomenda (RLS do tenant, admin).
// A função é verify_jwt=false (pro cron). Ela só lê pedidos e posta em grupo já
// configurado — o guarda uazapiTargetAllowed roda antes de todo envio.

import { createClient } from "jsr:@supabase/supabase-js@2";
import { recheckEncomendas } from "../_shared/encomendas.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY") ?? "";
const serviceClient = createClient(SUPABASE_URL, SERVICE_ROLE_KEY);

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  try {
    const body = await req.json().catch(() => ({}));
    // deno-lint-ignore no-explicit-any
    const action = (body as any)?.action as string | undefined;

    if (action) {
      if (action !== "run") return json({ ok: false, error: `Ação inválida: ${action}` }, 400);
      const authHeader = req.headers.get("Authorization");
      if (!authHeader) return json({ ok: false, error: "Não autenticado" }, 401);
      const userClient = createClient(SUPABASE_URL, ANON_KEY, { global: { headers: { Authorization: authHeader } } });
      const { data: visible } = await userClient.from("encomenda_grupos").select("id").limit(1);
      if (!visible?.length) return json({ ok: false, error: "Sem acesso aos grupos de encomenda" }, 403);
    }

    const r = await recheckEncomendas(serviceClient);
    console.log("[encomendas-recheck]", JSON.stringify(r));
    return json({ ok: true, ...r });
  } catch (err) {
    console.error("[encomendas-recheck] Erro:", err);
    return json({ ok: false, error: (err as Error)?.message || "Erro interno" }, 500);
  }
});
