/**
 * nina-dialer — a Nina LIGA pro cliente (Fase B — docs/NINA-VOZ.md §2d).
 *
 * Cron a cada 2 min (pg_cron → POST com header x-voice-token = config VOICE_AGENT_TOKEN).
 * Lê `nina_call_queue`, respeita: chave mestra NINA_OUTBOUND_ENABLED='true', horário
 * comercial do SLA (next_business_time), 1 ligação por vez (WaVoIP = 1 canal), permissão
 * de ligação da Meta (GET /{phone_number_id}/call_permissions). Sem permissão → manda o
 * pedido de permissão (interactive call_permission_request, 1 por 24h / 2 por 7 dias) e
 * espera a resposta (webhook → fila volta pra 'queued').
 *
 * Disca pela ElevenLabs: POST /v1/convai/sip-trunk/outbound-call (ElevenLabs → tronco SIP
 * da WaVoIP → Meta, ligação business-initiated). Passa o dossiê como dynamic variables
 * (customer_phone, customer_name, playbook) e a 1ª frase por playbook.
 *
 * Resultado volta pelo voice-agent-postcall (duração/outcome → fila done/no_answer, retry).
 * Aqui só expira tentativas travadas ('calling' > 15 min sem retorno).
 */

import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";
import { getIntegrationKey } from "../_shared/config.ts";
import { janelaAberta, pickVariant, logVariantSend } from "../_shared/message-variants.ts";
import { buildLeadBrief } from "../_shared/lead-brief.ts";
import { applyExclusivity, brandFirstMessage, getNinaExclusiveStore, getNinaSounds, getNinaVoiceTts, ninaBrand, BLOCK_VERSION, TOOLS_WITH_SOUND, NINA_ASR_KEYWORDS } from "../_shared/nina-store.ts";
import { NINA_PROMPT } from "../_shared/nina-prompt.ts";
import { withLessons } from "../_shared/nina-learnings.ts";
import { settleNoAnswer, processarMensagensPendentes } from "../_shared/nina-cadence.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const HQ_TENANT = "c13681e3-5db9-48d1-9c5c-856e6041d77f";
const ELEVEN = "https://api.elevenlabs.io/v1";
const GRAPH = "https://graph.facebook.com/v22.0";
const STALE_CALLING_MIN = 15; // sem resposta da ElevenLabs por 15 min → não atendeu
const STALE_CHECK_MIN = 2;    // a partir de 2 min em 'calling' já confere na API (toque de 35 s)

const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { "Content-Type": "application/json" } });

function firstMessageFor(playbook: string | null, nome: string, extra: { promotora?: string | null; local?: string | null; carro?: string | null; loja?: string | null; disponivel?: boolean | null; marca?: string }): string {
  const oi = nome ? `Oi, ${nome}! ` : "Oi! ";
  const base = `${oi}Aqui é a Nina, da ${extra.marca || "Totex Motors"}. Tudo bem? `;
  switch (playbook) {
    case "vender":
      return base + (extra.promotora ? `Você conversou com a ${extra.promotora}${extra.local ? ` no ${extra.local}` : " no nosso stand"} sobre vender o seu carro, né? Posso te explicar rapidinho como funciona?` : "Você deixou seu contato com a gente sobre vender o seu carro, né? Posso te explicar rapidinho como funciona?");
    case "trocar":
      return base + (extra.carro ? `Você falou com a gente sobre trocar o seu ${extra.carro}, né? Tenho novidade boa pra você. Tem um minutinho?` : "Você falou com a gente sobre trocar de carro, né? Tem um minutinho?");
    case "comprar":
      if (extra.carro && extra.disponivel === false) {
        return base + `Vi que você se interessou pelo ${extra.carro}${extra.loja ? ` na ${extra.loja}` : ""}. Ele acabou saindo, mas tenho opções bem parecidas pra te mostrar. Tem um minutinho?`;
      }
      return base + (extra.carro ? `Vi que você se interessou pelo ${extra.carro}${extra.loja ? ` na ${extra.loja}` : ""}${extra.disponivel ? ". Ele ainda está disponível" : ""}. Posso te ajudar a ver ele de perto?` : "Vi que você se interessou por um carro com a gente. Posso te ajudar?");
    default:
      return base + "Você deixou seu contato com a gente. Está pensando em vender, trocar ou comprar um carro?";
  }
}

/**
 * Mantém o agente da ElevenLabs alinhado com o Totexgest (só quando algo muda — hash em
 * config VOICE_ELEVEN_SYNC_HASH):
 *  - libera a 1ª frase vinda do discador (senão: "Override for field 'first_message' is
 *    not allowed by config" e a ligação cai);
 *  - voz da LIGAÇÃO = config VOICE_CALL_VOICE_ID (ex.: Carla), se preenchida;
 *  - LOJA EXCLUSIVA (config NINA_LOJA_EXCLUSIVA): bloco de regra no topo do prompt e
 *    "Nina, da <loja>" na 1ª frase da ligação recebida (_shared/nina-store.ts).
 */
async function syncNinaAgent(sb: any, elevenKey: string, agentId: string, force = false): Promise<{ ok: boolean; detail: string }> {
  const voiceId = String((await getIntegrationKey(sb, "VOICE_CALL_VOICE_ID")) || "").trim();
  const store = await getNinaExclusiveStore(sb);
  const sounds = await getNinaSounds(sb);
  // prompt: config VOICE_AGENT_PROMPT (tela) ou o padrão do código (v3); versão antiga sem playbook é ignorada
  const stored = String((await getIntegrationKey(sb, "VOICE_AGENT_PROMPT")) || "").trim();
  const basePrompt = stored.includes("# PLAYBOOK") ? stored : NINA_PROMPT;
  // lições aprovadas pela equipe (nina_learnings) entram no fim do prompt
  const withL = await withLessons(sb, basePrompt);
  const promptHash = String(basePrompt.length) + ":" + basePrompt.slice(0, 80).replace(/\s+/g, " ") + ":" + withL.hash;
  const tts = await getNinaVoiceTts(sb);
  const hash = [agentId, voiceId, store?.tenantId || "", store?.name || "", BLOCK_VERSION, "ov1", "dv1", "tv1", "ai1", sounds.key, promptHash, tts.key].join("|");
  if (!force && (await getIntegrationKey(sb, "VOICE_ELEVEN_SYNC_HASH")) === hash) return { ok: true, detail: "em dia" };

  const g = await fetch(`${ELEVEN}/convai/agents/${agentId}`, { headers: { "xi-api-key": elevenKey } });
  if (!g.ok) return { ok: false, detail: `GET agente ${g.status}` };
  const agent = await g.json();
  const ag = agent?.conversation_config?.agent || {};
  const pr = ag.prompt || {};
  const conversation_config: Record<string, unknown> = {
    agent: {
      first_message: brandFirstMessage(String(ag.first_message || ""), store),
      // a 1ª frase sai inteira mesmo que o cliente fale por cima (Gabriel, 14/10: perdeu a Toro)
      disable_first_message_interruptions: true,
      prompt: { prompt: applyExclusivity(withL.prompt, store), llm: pr.llm, tool_ids: pr.tool_ids, temperature: pr.temperature },
      // customer_phone vazio derruba a ligação RECEBIDA ("Missing required dynamic variables in
      // tools") — placeholder não-vazio; voice-agent-tools ignora o que não for telefone.
      dynamic_variables: {
        dynamic_variable_placeholders: {
          customer_name: "", playbook: "descobrir", reason: "",
          ...((ag.dynamic_variables?.dynamic_variable_placeholders as Record<string, unknown>) || {}),
          customer_phone: "desconhecido",
        },
      },
    },
  };
  // voz da ligação: modelo e ajuste fino (config VOICE_CALL_*) — flash soava diferente da Carla
  conversation_config.tts = { ...(voiceId ? { voice_id: voiceId } : {}), model_id: tts.model_id, stability: tts.stability, similarity_boost: tts.similarity_boost, speed: tts.speed, optimize_streaming_latency: tts.optimize_streaming_latency };
  // clima de escritório (som de fundo bem baixo) — config VOICE_BACKGROUND_SOUND/VOLUME
  conversation_config.conversation = { background_sound: sounds.background };
  // nomes de carro que a transcrição erra ("Hora"→Ora, "Nivos"→Nivus)
  conversation_config.asr = { ...((agent?.conversation_config?.asr as Record<string, unknown>) || {}), keywords: NINA_ASR_KEYWORDS };
  const r = await fetch(`${ELEVEN}/convai/agents/${agentId}`, {
    method: "PATCH",
    headers: { "xi-api-key": elevenKey, "Content-Type": "application/json" },
    body: JSON.stringify({
      conversation_config,
      platform_settings: { overrides: { conversation_config_override: { agent: { first_message: true } } } },
    }),
  });
  if (!r.ok) return { ok: false, detail: `PATCH agente ${r.status}: ${(await r.text()).slice(0, 200)}` };
  const tools = await fixToolPhones(elevenKey, (pr.tool_ids || []) as string[], sounds.toolSound);
  if (!tools.ok) return { ok: false, detail: `tools: ${tools.detail}` };
  await sb.from("config").upsert({ key: "VOICE_ELEVEN_SYNC_HASH", value: hash }, { onConflict: "key" });
  return { ok: true, detail: `sincronizado (voz ${voiceId || "padrão"}, loja ${store?.name || "todas"})` };
}

/**
 * Tools antigas pediam a dynamic variable customizada customer_phone → a ElevenLabs derrubava a
 * ligação RECEBIDA ("Missing required dynamic variables in tools"; placeholder não vale em SIP).
 * Troca por called_phone = system__called_number (variável de sistema, sempre existe).
 */
async function fixToolPhones(elevenKey: string, toolIds: string[], toolSound: string | null = null): Promise<{ ok: boolean; detail: string }> {
  let fixed = 0;
  for (const id of toolIds) {
    const g = await fetch(`${ELEVEN}/convai/tools/${id}`, { headers: { "xi-api-key": elevenKey } });
    if (!g.ok) return { ok: false, detail: `GET tool ${id} ${g.status}` };
    const t = await g.json();
    const tc = t?.tool_config;
    const schema = tc?.api_schema?.request_body_schema;
    const props = schema?.properties;
    if (!tc || !props) continue;
    let changed = false;
    if (props.customer_phone) {
      delete props.customer_phone;
      props.called_phone = { type: "string", dynamic_variable: "system__called_number" };
      if (Array.isArray(schema.required)) schema.required = schema.required.filter((k: string) => k !== "customer_phone");
      changed = true;
    }
    // teclado digitando enquanto a ferramenta roda (mesmo com a Nina em silêncio)
    const wantSound = TOOLS_WITH_SOUND.includes(String(tc.name)) ? toolSound : null;
    if ((tc.tool_call_sound ?? null) !== wantSound || (wantSound && tc.tool_call_sound_behavior !== "always")) {
      tc.tool_call_sound = wantSound;
      tc.tool_call_sound_behavior = "always";
      changed = true;
    }
    if (!changed) continue;
    const p = await fetch(`${ELEVEN}/convai/tools/${id}`, {
      method: "PATCH",
      headers: { "xi-api-key": elevenKey, "Content-Type": "application/json" },
      body: JSON.stringify({ tool_config: tc }),
    });
    if (!p.ok) return { ok: false, detail: `PATCH tool ${id} ${p.status}: ${(await p.text()).slice(0, 200)}` };
    fixed++;
  }
  return { ok: true, detail: `${fixed} tool(s) corrigida(s)` };
}

Deno.serve(async (req) => {
  const sb = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false, autoRefreshToken: false } });
  const expected = await getIntegrationKey(sb, "VOICE_AGENT_TOKEN");
  const got = req.headers.get("x-voice-token") || "";
  if (!expected || got.trim() !== expected.trim()) return json({ error: "unauthorized" }, 401);

  // 0a. primeiro contato por template sem resposta em 72 h → expira (o otimizador conta como silêncio)
  await sb.from("nina_call_queue").update({ status: "expired", last_error: "sem resposta ao primeiro contato (72 h)" })
    .eq("status", "awaiting_window").lt("permission_requested_at", new Date(Date.now() - 72 * 3600_000).toISOString());

  // 0. ligações em 'calling' sem retorno: confere na ElevenLabs (a ligação não atendida às
  //    vezes não gera webhook). Terminou curta/falhou → cadência de não atendeu
  //    (_shared/nina-cadence.ts). Sem resposta da API por 15 min → mesma coisa.
  {
    const k = await getIntegrationKey(sb, "ELEVENLABS_API_KEY", HQ_TENANT);
    const since = new Date(Date.now() - STALE_CHECK_MIN * 60_000).toISOString();
    const { data: stale } = await sb.from("nina_call_queue").select("*").eq("status", "calling").lt("last_attempt_at", since).limit(5);
    for (const row of (stale || []) as any[]) {
      let ended = false; let dur = 0;
      if (k && row.conversation_id) {
        try {
          const r = await fetch(`${ELEVEN}/convai/conversations/${row.conversation_id}`, { headers: { "xi-api-key": k } });
          const j = r.ok ? await r.json() : null;
          const st = String(j?.status || "");
          dur = Number(j?.metadata?.call_duration_secs || 0);
          ended = ["done", "failed", "ended"].includes(st) || (r.status === 404);
        } catch { /* tenta de novo no próximo ciclo */ }
      }
      const muitoAntiga = new Date(row.last_attempt_at).getTime() < Date.now() - STALE_CALLING_MIN * 60_000;
      if (ended && dur >= 8) continue; // atendeu: o webhook do pós-chamada fecha (chega em instantes)
      if (ended || muitoAntiga) {
        const res = await settleNoAnswer(sb, row);
        console.log(`[nina-dialer] ${row.id} sem atender (${row.attempts}ª) → ${res}`);
      }
    }
  }
  // 0b. 2ª mensagem de curiosidade que venceu (3 h depois da 3ª tentativa)
  const msgs = await processarMensagensPendentes(sb).catch((e) => { console.error("[nina-dialer] msg2:", (e as Error).message); return 0; });
  if (msgs) console.log(`[nina-dialer] ${msgs} mensagem(ns) final(is) enviada(s)`);

  // Manutenção: { action: "ensure_agent" } só libera a 1ª frase no agente (não liga pra ninguém).
  const body = await req.json().catch(() => ({} as Record<string, unknown>));
  if (body?.action === "ensure_agent") {
    const k = await getIntegrationKey(sb, "ELEVENLABS_API_KEY", HQ_TENANT);
    const a = await getIntegrationKey(sb, "VOICE_ELEVEN_AGENT_ID");
    if (!k || !a) return json({ ok: false, error: "ElevenLabs não provisionada" }, 400);
    return json(await syncNinaAgent(sb, k, a, true));
  }

  // Agente alinhado (voz/loja/1ª frase) — barato: só age quando a config muda. Roda mesmo com
  // a chave de ligações desligada, pra ligação RECEBIDA também pegar a mudança.
  {
    const k = await getIntegrationKey(sb, "ELEVENLABS_API_KEY", HQ_TENANT);
    const a = await getIntegrationKey(sb, "VOICE_ELEVEN_AGENT_ID");
    if (k && a) {
      const sync = await syncNinaAgent(sb, k, a).catch((e) => ({ ok: false, detail: String(e) }));
      if (!sync.ok || sync.detail !== "em dia") console.log(`[nina-dialer] agente: ${sync.detail}`);
    }
  }

  const enabled = (await getIntegrationKey(sb, "NINA_OUTBOUND_ENABLED")) === "true";
  if (!enabled) return json({ skipped: "NINA_OUTBOUND_ENABLED != true" });

  // 1. horário da NINA (config NINA_HORARIO_*; padrão todo dia 10h–22h = shopping) — vale pras
  //    ligações AUTOMÁTICAS. Pedido manual (botão) liga agora.
  const { data: nbt } = await sb.rpc("nina_business_time", { p_ts: new Date().toISOString() });
  const outsideHours = !!nbt && new Date(nbt).getTime() > Date.now() + 60_000;

  // 2. 1 por vez
  const { data: active } = await sb.from("nina_call_queue").select("id").eq("status", "calling").limit(1);
  if (active && active.length) return json({ skipped: "ligação em curso" });

  let q = sb.from("nina_call_queue").select("*")
    .eq("status", "queued").lte("scheduled_for", new Date().toISOString())
    .not("metadata", "cs", '{"step":"msg2"}') // linhas de mensagem final não são discadas
    .order("scheduled_for", { ascending: true }).limit(1);
  if (outsideHours) q = q.eq("reason", "manual");
  const { data: row } = await q.maybeSingle();
  if (!row) return json({ idle: true, outside_hours: outsideHours, next: nbt });

  const log = (msg: string) => console.log(`[nina-dialer] ${row.id} ${msg}`);
  const fail = async (status: string, err: string) => {
    await sb.from("nina_call_queue").update({ status, last_error: err }).eq("id", row.id);
    log(`${status}: ${err}`);
    return json({ id: row.id, status, error: err });
  };

  // 3. credenciais
  const tenantId = row.tenant_id || HQ_TENANT;
  const waToken = await getIntegrationKey(sb, "WHATSAPP_CLOUD_TOKEN", tenantId);
  const phoneNumberId = await getIntegrationKey(sb, "WHATSAPP_PHONE_NUMBER_ID", tenantId);
  const elevenKey = await getIntegrationKey(sb, "ELEVENLABS_API_KEY", HQ_TENANT);
  const agentId = await getIntegrationKey(sb, "VOICE_ELEVEN_AGENT_ID");
  const elevenPhoneId = await getIntegrationKey(sb, "VOICE_ELEVEN_PHONE_ID");
  if (!waToken || !phoneNumberId) return fail("failed", "sem WHATSAPP_CLOUD_TOKEN/PHONE_NUMBER_ID");
  if (!elevenKey || !agentId || !elevenPhoneId) return fail("failed", "ElevenLabs não provisionada (agente/número)");

  // 4. permissão de ligação (Meta)
  const permRes = await fetch(`${GRAPH}/${phoneNumberId}/call_permissions?user_wa_id=${row.phone}`, { headers: { Authorization: `Bearer ${waToken}` } });
  const perm = await permRes.json().catch(() => ({}));
  const status = String(perm?.permission?.status || "no_permission");
  const actions: any[] = Array.isArray(perm?.actions) ? perm.actions : [];
  const canCall = actions.find((a) => a.action_name === "start_call")?.can_perform_action !== false && status !== "no_permission";
  const canAsk = actions.find((a) => a.action_name === "send_call_permission_request")?.can_perform_action !== false;
  log(`permissão: ${status} canCall=${canCall} canAsk=${canAsk} (${permRes.status})`);

  const brief = await buildLeadBrief(sb, row.lead_id).catch(() => null);
  const nome = brief?.primeiro_nome || "";
  const store = await getNinaExclusiveStore(sb);

  // Cliente de loja parceira que veio do e-mail de reativação (metadata.email_reativacao): a conversa é
  // da Nina da LOJA, por texto. A ligação automática se apresentaria como Totex e falaria de "carro que
  // você viu" (Edy, 04/11). Só liga se o cliente pedir (fila manual, requested_by).
  if (!row.requested_by) {
    const { data: ld } = await sb.from("leads").select("metadata").eq("id", row.lead_id).maybeSingle();
    if ((ld?.metadata as any)?.email_reativacao?.loja) {
      await sb.from("nina_call_queue").update({ status: "cancelled", outcome: "email_reativacao_texto", last_error: null, updated_at: new Date().toISOString() }).eq("id", row.id);
      log("cancelled: cliente do e-mail de reativação — atendimento por texto como Nina da loja");
      return json({ id: row.id, status: "cancelled", outcome: "email_reativacao_texto" });
    }
  }

  if (!canCall) {
    if (row.permission_requested_at && Date.now() - new Date(row.permission_requested_at).getTime() < 7 * 86400_000 && row.status === "queued" && row.attempts === 0 && !canAsk) {
      return fail("expired", "cliente não autorizou a ligação");
    }
    if (!canAsk) return fail("expired", `sem permissão e sem poder pedir (${status})`);
    // pede permissão (free-form: precisa da janela de 24h aberta — o lead acabou de falar com a gente)
    // O MOTIVO vai numa mensagem antes do pedido (decisão do Marco, 15/10, caso Soraya): na troca e na
    // venda o cliente precisa sentir que o carro DELE interessa — "é pra entender melhor as condições
    // do seu HR-V, ele nos interessa muito". Sem valor, sem faixa (trava): isso é na ligação/avaliação.
    const pb = brief?.playbook || row.playbook || "descobrir";
    // Trava: nome de carro só entra se for texto limpo (nunca "[object Object]", "undefined", "null").
    const nomeCarro = (v: unknown): string | null => {
      const t = typeof v === "string" ? v.trim() : "";
      return t && !/\[object|\bundefined\b|\bnull\b/i.test(t) ? t : null;
    };
    const carroDele = nomeCarro(brief?.carro_do_cliente?.fala) || nomeCarro(brief?.carro_do_cliente?.descricao);
    const carroVisto = nomeCarro(brief?.carro_interesse_fala) || nomeCarro(brief?.carro_interesse);
    // Cliente que veio do e-mail de reativação de uma loja parceira (ligação pedida pelo cliente): a Nina é da LOJA.
    const lojaEmail = String((brief as any)?.email_reativacao_loja || (await sb.from("leads").select("metadata").eq("id", row.lead_id).maybeSingle()).data?.metadata?.email_reativacao?.loja || "");
    const marca = lojaEmail || ninaBrand(store);
    const oi = nome ? `Oi, ${nome}! ` : "Oi! ";
    let motivo: string | null = null;
    let assunto: string;
    if (pb === "trocar") {
      assunto = carroDele ? `o seu ${carroDele}` : "a troca do seu carro";
      motivo = `${oi}Aqui é a Nina, da ${marca}. Vou te pedir pra me deixar te ligar, e já explico o porquê: é pra entender melhor as condições do seu ${carroDele || "carro"}, porque ele nos interessa muito${carroVisto ? ` e pode encaixar direitinho na troca pelo ${carroVisto}` : " na troca"}. São dois minutos: ano, quilometragem, como ele está, e eu já te digo como ele entra no negócio. 😊`;
    } else if (pb === "vender") {
      assunto = carroDele ? `o seu ${carroDele}` : "a venda do seu carro";
      motivo = `${oi}Aqui é a Nina, da ${marca}. Vou te pedir pra me deixar te ligar, e já explico o porquê: é pra entender melhor as condições do seu ${carroDele || "carro"}, porque ele nos interessa muito. Em dois minutos eu te explico como funciona a venda pela ${marca} e o que faz ele valer mais. 😊`;
    } else if (pb === "comprar") {
      assunto = carroVisto ? `o ${carroVisto}` : "o carro que você viu";
      motivo = `${oi}Aqui é a Nina, da ${marca}. Vou te pedir pra me deixar te ligar, e já explico o porquê: é pra te passar as condições do ${carroVisto || "carro que você viu"} e combinar o melhor dia pra você ver ele de perto. Rapidinho, dois minutos. 😊`;
    } else {
      assunto = "o seu carro";
    }
    const headers = { "Content-Type": "application/json", Authorization: `Bearer ${SERVICE_KEY}`, apikey: SERVICE_KEY };

    // JANELA DE 24 H FECHADA (lead nunca falou com a gente / faz mais de um dia): texto livre e o
    // pedido de permissão NÃO entregam ("Re-engagement message" — auditoria de 02/11: 20 primeiras
    // mensagens e 21 pedidos falharam assim). Sai um TEMPLATE com botões (variante do otimizador);
    // a fila fica em awaiting_window e o webhook reativa quando o cliente responder.
    const aberta = await janelaAberta(sb, row.lead_id, row.phone);
    if (!aberta) {
      // TRAVA ANTI-LOOP (incidente 03/11: 500 envios pro mesmo lead porque a gravação do status falhou
      // em silêncio): no máximo 1 primeiro contato por telefone a cada 24 h, custe o que custar.
      const { count: jaMandou } = await sb.from("message_variant_sends").select("id", { count: "exact", head: true })
        .eq("touchpoint", "nina_primeiro_contato").like("phone", `%${String(row.phone).replace(/\D/g, "").slice(-8)}`).gte("sent_at", new Date(Date.now() - 24 * 3600_000).toISOString());
      if ((jaMandou || 0) > 0) {
        const { error: e1 } = await sb.from("nina_call_queue").update({ status: "awaiting_window", last_error: "primeiro contato já enviado nas últimas 24 h; aguardando resposta" }).eq("id", row.id);
        if (e1) await sb.from("nina_call_queue").update({ status: "failed", last_error: `não consegui gravar awaiting_window: ${e1.message}` }).eq("id", row.id);
        return json({ id: row.id, status: "awaiting_window", skipped: "já enviado nas últimas 24 h" });
      }
      const v = await pickVariant(sb, tenantId, "nina_primeiro_contato", { kind: "template" });
      if (!v) return fail("expired", "janela de 24 h fechada e nenhum template de primeiro contato aprovado (nina_primeiro_contato)");
      const motivoCurto = pb === "trocar"
        ? `Vi que você quer colocar ${carroDele ? `o seu ${carroDele}` : "o seu carro"} na troca${carroVisto ? ` pelo ${carroVisto}` : ""}, e ele nos interessa.`
        : pb === "vender"
          ? `Vi que você quer vender ${carroDele ? `o seu ${carroDele}` : "o seu carro"}, e ele nos interessa.`
          : `Vi que você se interessou pelo ${carroVisto || "carro que viu com a gente"}.`;
      const r = await fetch(`${SUPABASE_URL}/functions/v1/send-whatsapp-cloud`, {
        method: "POST", headers,
        body: JSON.stringify({ action: "send_template", phone: row.phone, template_name: v.name, template_params: [nome, motivoCurto], lead_id: row.lead_id, tenant_id: tenantId, sent_by: "nina_dialer" }),
      });
      const j = await r.json().catch(() => ({}));
      const ok = r.ok && !j?.error;
      await logVariantSend(sb, v, { leadId: row.lead_id, phone: row.phone, delivered: ok ? null : false, metadata: { playbook: pb, queue_id: row.id, erro: ok ? null : JSON.stringify(j).slice(0, 200) } });
      if (!ok) return fail("failed", `template de primeiro contato falhou: ${JSON.stringify(j).slice(0, 200)}`);
      const { error: upErr } = await sb.from("nina_call_queue").update({ status: "awaiting_window", permission_requested_at: new Date().toISOString(), metadata: { ...(row.metadata || {}), primeiro_contato: { variante: v.name, em: new Date().toISOString() } } }).eq("id", row.id);
      if (upErr) {
        // NUNCA deixar a linha em queued depois de enviar (viraria loop)
        await sb.from("nina_call_queue").update({ status: "failed", last_error: `enviado, mas não gravei awaiting_window: ${upErr.message}` }).eq("id", row.id);
        return fail("failed", `status awaiting_window recusado pelo banco: ${upErr.message}`);
      }
      log(`janela fechada → template ${v.name} enviado; aguardando resposta`);
      return json({ id: row.id, status: "awaiting_window", variante: v.name });
    }

    if (motivo) {
      const m = await fetch(`${SUPABASE_URL}/functions/v1/send-whatsapp-cloud`, { method: "POST", headers, body: JSON.stringify({ action: "send_text", phone: row.phone, text: motivo, lead_id: row.lead_id, tenant_id: tenantId, sent_by: "nina_dialer" }) });
      if (!m.ok) log(`motivo da ligação não enviado (${m.status})`);
    }
    const texto = motivo ? `Posso te ligar? É só tocar em permitir. 😊` : `${oi}Aqui é a Nina, da ${marca}. Posso te ligar rapidinho pra falar sobre ${assunto}? É só tocar em permitir. 😊`;
    const res = await fetch(`${SUPABASE_URL}/functions/v1/send-whatsapp-cloud`, {
      method: "POST",
      headers,
      body: JSON.stringify({ action: "send_call_permission", phone: row.phone, text: texto, lead_id: row.lead_id, tenant_id: tenantId, sent_by: "nina_dialer" }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data?.error) return fail("failed", `pedido de permissão falhou: ${JSON.stringify(data).slice(0, 200)}`);
    const { error: upErr2 } = await sb.from("nina_call_queue").update({ status: "awaiting_permission", permission_requested_at: new Date().toISOString() }).eq("id", row.id);
    if (upErr2) { await sb.from("nina_call_queue").update({ status: "failed", last_error: `pedido enviado, mas não gravei awaiting_permission: ${upErr2.message}` }).eq("id", row.id); return fail("failed", upErr2.message); }
    log("pedido de permissão enviado");
    return json({ id: row.id, status: "awaiting_permission" });
  }

  // 5. liga
  const attempts = Number(row.attempts || 0) + 1;
  await sb.from("nina_call_queue").update({ status: "calling", attempts, last_attempt_at: new Date().toISOString(), playbook: brief?.playbook || row.playbook }).eq("id", row.id);
  const firstMessage = firstMessageFor(brief?.playbook || row.playbook, nome, {
    promotora: brief?.promotora ? brief.promotora.split(/\s+/)[0] : null, local: brief?.local_captacao || null,
    carro: brief?.carro_do_cliente?.fala || brief?.carro_do_cliente?.descricao || brief?.carro_interesse_fala || brief?.carro_interesse || null, loja: brief?.loja_referencia || null,
    disponivel: brief?.carro_interesse_disponivel ?? null,
    marca: ninaBrand(store),
  });
  const call = await fetch(`${ELEVEN}/convai/sip-trunk/outbound-call`, {
    method: "POST",
    headers: { "xi-api-key": elevenKey, "Content-Type": "application/json" },
    body: JSON.stringify({
      agent_id: agentId,
      agent_phone_number_id: elevenPhoneId,
      to_number: `+${row.phone}`,
      conversation_initiation_client_data: {
        dynamic_variables: { customer_phone: row.phone, customer_name: nome, playbook: brief?.playbook || row.playbook || "descobrir", reason: row.reason || "" },
        conversation_config_override: { agent: { first_message: firstMessage } },
      },
      telephony_call_config: { ringing_timeout_secs: 35 },
    }),
  });
  const callData = await call.json().catch(() => ({}));
  if (!call.ok || callData?.success === false) {
    const err = `ElevenLabs ${call.status}: ${JSON.stringify(callData).slice(0, 300)}`;
    const retry = attempts < Number(row.max_attempts || 3);
    const { data: next } = await sb.rpc("nina_business_time", { p_ts: new Date(Date.now() + 2 * 3600_000).toISOString() });
    await sb.from("nina_call_queue").update({ status: retry ? "queued" : "failed", scheduled_for: next || new Date().toISOString(), last_error: err }).eq("id", row.id);
    log(`erro ao discar: ${err}`);
    return json({ id: row.id, status: retry ? "queued" : "failed", error: err }, 502);
  }
  await sb.from("nina_call_queue").update({ conversation_id: callData.conversation_id || null, metadata: { ...(row.metadata || {}), sip_call_id: callData.sip_call_id || null, first_message: firstMessage } }).eq("id", row.id);
  log(`discando conv=${callData.conversation_id}`);
  return json({ id: row.id, status: "calling", conversation_id: callData.conversation_id });
});
