// group-recurring-posts — AVISOS FIXOS DE GRUPO (Marco, 23/12/2026).
//
// Posta um texto fixo num grupo/canal do WhatsApp em horários marcados (ex.: o "Procedimento de
// compras no repasse" na comunidade Abaixo da Tabela, 3x ao dia). Config em group_recurring_posts;
// cada envio (ou falha) fica em group_recurring_post_log.
//
// - Cron de 5 em 5 minutos (x-internal-token): posta os avisos cujo horário está na vez.
// - { action: "send_now", id } (cron/serviço, ou admin logado do tenant): posta agora, fora da agenda.
//
// Regra inviolável: UAZAPI só fala em grupo/canal — o guarda uazapiTargetAllowed roda antes do
// envio e o alvo precisa ser @g.us/@newsletter. Nunca manda pra número particular.

import { createClient } from "jsr:@supabase/supabase-js@2";
import { getCaller, deny } from "../_shared/auth.ts";
import { isGroupOrChannelJid, uazapiTargetAllowed } from "../_shared/wa-policy.ts";
import { slotDaVez } from "../_shared/recurring-posts.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-internal-token",
};
const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const sb = createClient(SUPABASE_URL, SERVICE_ROLE_KEY);
const LOG = "[group-recurring-posts]";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });

// deno-lint-ignore no-explicit-any
async function postar(aviso: any, slotKey: string): Promise<{ ok: boolean; erro?: string }> {
  let erro: string | null = null;
  try {
    const jid = String(aviso.group_jid || "").trim();
    const texto = String(aviso.body || "").trim();
    if (!texto) throw new Error("aviso sem texto");
    if (!isGroupOrChannelJid(jid)) throw new Error("o alvo não é grupo nem canal");

    const { data: inst } = await sb.from("whatsapp_instances")
      .select("id, api_url, api_key, provider, group_only").eq("id", aviso.instance_id).single();
    const apiUrl = String(inst?.api_url || "").replace(/\/$/, "");
    if (!inst || !apiUrl || !inst.api_key) throw new Error("instância sem credenciais UAZAPI");
    if (inst.provider === "meta_cloud") throw new Error("aviso de grupo sai só por instância UAZAPI");

    const ok = await uazapiTargetAllowed(sb, { id: inst.id, provider: inst.provider, group_only: inst.group_only }, jid, "group-recurring-posts", texto);
    if (!ok) throw new Error("política bloqueou o alvo (não é grupo/canal)");

    const res = await fetch(`${apiUrl}/send/text`, {
      method: "POST",
      headers: { "Content-Type": "application/json", token: inst.api_key },
      body: JSON.stringify({ number: jid, text: texto, linkPreview: false }),
    });
    if (!res.ok) throw new Error(`UAZAPI ${res.status}: ${(await res.text()).slice(0, 200)}`);
  } catch (e) {
    erro = (e as Error).message;
    console.error(LOG, aviso.id, slotKey, erro);
  }
  await sb.from("group_recurring_post_log").insert({
    post_id: aviso.id, tenant_id: aviso.tenant_id, slot_key: slotKey, status: erro ? "error" : "sent", error: erro,
  });
  await sb.from("group_recurring_posts").update(
    erro ? { last_error: erro } : { last_posted_at: new Date().toISOString(), last_error: null },
  ).eq("id", aviso.id);
  return erro ? { ok: false, erro } : { ok: true };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  try {
    const caller = await getCaller(req);
    if (!caller.ok) return deny();
    // deno-lint-ignore no-explicit-any
    const body: any = await req.json().catch(() => ({}));

    // ── Enviar agora (fora da agenda) ──
    if (body?.action === "send_now") {
      const { data: aviso } = await sb.from("group_recurring_posts").select("*").eq("id", String(body.id || "")).maybeSingle();
      if (!aviso) return json({ ok: false, error: "aviso não encontrado" }, 404);
      if (caller.user && !caller.user.superadmin && caller.user.tenantId !== aviso.tenant_id) return deny("sem acesso a este aviso", 403);
      const r = await postar(aviso, `manual-${new Date().toISOString().slice(0, 16)}`);
      return json(r.ok ? { ok: true } : { ok: false, error: r.erro });
    }
    if (body?.action) return json({ ok: false, error: `Ação inválida: ${body.action}` }, 400);

    // ── Varredura da agenda: só cron/serviço ──
    if (!caller.service && !caller.internal) return deny();
    const { data: avisos } = await sb.from("group_recurring_posts").select("*").eq("active", true);
    const agora = new Date();
    let enviados = 0, erros = 0;
    // deno-lint-ignore no-explicit-any
    for (const aviso of (avisos as any[] | null) ?? []) {
      const slot = slotDaVez(aviso, agora);
      if (!slot || aviso.last_slot_key === slot) continue;
      // Trava do horário ANTES de enviar: duas rodadas ao mesmo tempo não postam duas vezes.
      const { data: travou } = await sb.from("group_recurring_posts")
        .update({ last_slot_key: slot }).eq("id", aviso.id)
        .or(`last_slot_key.is.null,last_slot_key.neq."${slot}"`).select("id");
      if (!travou?.length) continue;
      const r = await postar(aviso, slot);
      if (r.ok) { enviados++; continue; }
      erros++;
      // Falhou: solta a trava pra próxima rodada (5 min) tentar de novo, enquanto o horário estiver na vez.
      await sb.from("group_recurring_posts").update({ last_slot_key: aviso.last_slot_key ?? null }).eq("id", aviso.id).eq("last_slot_key", slot);
    }
    return json({ ok: true, olhados: avisos?.length ?? 0, enviados, erros });
  } catch (err) {
    console.error(LOG, "Erro:", err);
    return json({ ok: false, error: (err as Error)?.message || "Erro interno" }, 500);
  }
});
