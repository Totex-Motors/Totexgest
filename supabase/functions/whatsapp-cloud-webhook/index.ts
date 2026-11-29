import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";
import { tryHandleViaAgentPlatformCloud } from "./agent-platform.ts";
import { getIntegrationKey } from "../_shared/config.ts";
import { markVariantOutcome } from "../_shared/message-variants.ts";

/**
 * WhatsApp Cloud API Webhook
 * Recebe mensagens e status updates da Meta Cloud API.
 *
 * Configurar na Meta:
 * - Webhook URL: https://YOUR_PROJECT_REF.supabase.co/functions/v1/whatsapp-cloud-webhook
 * - Verify Token: YOUR_VERIFY_TOKEN
 * - Campos: messages, message_status
 */

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const VERIFY_TOKEN = Deno.env.get("WHATSAPP_CLOUD_VERIFY_TOKEN") || "";
const WHATSAPP_TOKEN = Deno.env.get("WHATSAPP_CLOUD_API_TOKEN") || "";
const OPENAI_API_KEY = Deno.env.get("OPENAI_API_KEY") || "";
const GEMINI_API_KEY = Deno.env.get("GEMINI_API_KEY") || "";

Deno.serve(async (req) => {
  // CORS
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  // ========== WEBHOOK VERIFICATION (GET) ==========
  // Meta envia GET com hub.mode, hub.verify_token, hub.challenge pra validar o webhook
  if (req.method === "GET") {
    const url = new URL(req.url);
    const mode = url.searchParams.get("hub.mode");
    const token = url.searchParams.get("hub.verify_token");
    const challenge = url.searchParams.get("hub.challenge");

    // Verify token vem da config global (tela API Keys) com fallback pro secret.
    let expected = VERIFY_TOKEN;
    try {
      const sb = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);
      const { data } = await sb.from("config").select("value").eq("key", "WHATSAPP_CLOUD_VERIFY_TOKEN").maybeSingle();
      if (data?.value && String(data.value).trim()) expected = String(data.value).trim();
    } catch (_e) { /* usa o env */ }

    if (mode === "subscribe" && token === expected && expected) {
      console.log("[Cloud Webhook] Verification successful");
      return new Response(challenge, { status: 200 });
    }

    console.error("[Cloud Webhook] Verification failed — invalid token");
    return new Response("Forbidden", { status: 403 });
  }

  // ========== WEBHOOK EVENTS (POST) ==========
  try {
    const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);
    // Assinatura da Meta (X-Hub-Signature-256 = HMAC-SHA256 do corpo com o App Secret).
    // Com META_APP_SECRET configurado (Integrações), corpo sem assinatura válida é recusado:
    // sem isso qualquer um podia "injetar" mensagem recebida e fazer o agente responder.
    // Sem o secret configurado, só avisa no log (pra não derrubar o inbound).
    const rawBody = await req.text();
    const appSecret = await getIntegrationKey(supabase, "META_APP_SECRET");
    if (appSecret) {
      const sig = String(req.headers.get("x-hub-signature-256") || "").replace(/^sha256=/, "").toLowerCase();
      const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(appSecret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
      const mac = Array.from(new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(rawBody)))).map((b) => b.toString(16).padStart(2, "0")).join("");
      let same = sig.length === mac.length; let diff = 0;
      for (let i = 0; i < mac.length && same; i++) diff |= mac.charCodeAt(i) ^ sig.charCodeAt(i);
      if (!same || diff !== 0) { console.warn("[Cloud Webhook] assinatura da Meta inválida — ignorado"); return new Response("invalid signature", { status: 401 }); }
    } else if (!req.headers.get("x-hub-signature-256")) {
      console.warn("[Cloud Webhook] META_APP_SECRET não configurado: webhook aceito sem verificar assinatura");
    }
    let body: any;
    try { body = JSON.parse(rawBody); } catch { return new Response("invalid json", { status: 400 }); }

    // Meta envelopa em object.entry[].changes[].value
    const entries = body.entry || [];

    for (const entry of entries) {
      const changes = entry.changes || [];

      for (const change of changes) {
        const value = change.value;
        if (!value) continue;

        const metadata = value.metadata;
        const phoneNumberId = metadata?.phone_number_id;

        // Buscar instância oficial pelo phone_number_id
        const { data: instance } = await supabase
          .from("whatsapp_instances")
          .select("id, name, tenant_id, metadata")
          .eq("metadata->>phone_number_id", phoneNumberId)
          .maybeSingle();

        // Fallback: buscar por nome
        const fallback = instance ? null : await getOfficialInstance(supabase);
        const instanceId = instance?.id || fallback?.id || null;
        const instanceTenantId = instance?.tenant_id || fallback?.tenant_id || null;

        // ===== MENSAGENS RECEBIDAS =====
        if (value.messages) {
          for (const msg of value.messages) {
            // Tráfego pago da Meta — dois jeitos de ligar num número oficial:
            //  - COMPARTILHADO (o número oficial de sempre): metadata.trafego_meta = { loja, loja_tenant_id,
            //    pipeline_id, lead_source } → só é tráfego a mensagem que veio de anúncio (objeto `referral`)
            //    ou de quem já está no funil do tráfego; o resto do número segue igual;
            //  - DEDICADO: metadata.modo = 'trafego_meta' → toda mensagem do número é de anúncio.
            // Nos dois o lead fica no tenant da instância, no funil do tráfego, e a Nina atende pela loja.
            const imd = (instance?.metadata || {}) as Record<string, any>;
            const trafegoCfg: TrafegoCfg | null = !instance ? null
              : imd.modo === "trafego_meta" ? { instanceId: instance.id, ...imd, dedicado: true }
              : imd.trafego_meta?.pipeline_id ? { instanceId: instance.id, ...imd.trafego_meta, dedicado: false }
              : null;
            await handleIncomingMessage(supabase, msg, value.contacts, instanceId, instanceTenantId, trafegoCfg);
          }
        }

        // ===== STATUS UPDATES (sent, delivered, read) =====
        if (value.statuses) {
          for (const status of value.statuses) {
            await handleStatusUpdate(supabase, status, instanceId);
          }
        }
      }
    }

    // Meta espera 200 sempre — se retornar erro, reenvia
    return new Response(JSON.stringify({ received: true }), {
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  } catch (err: any) {
    console.error("[Cloud Webhook] Error:", err.message);
    // Retornar 200 mesmo com erro pra Meta não reenviar infinitamente
    return new Response(JSON.stringify({ received: true, error: err.message }), {
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
});

// ==================== HANDLE INCOMING MESSAGE ====================

/** Config do tráfego pago do número (whatsapp_instances.metadata.trafego_meta, ou o metadata inteiro no número dedicado). */
type TrafegoCfg = { instanceId: string; dedicado?: boolean; loja?: string; loja_tenant_id?: string; pipeline_id?: string; lead_source?: string };

async function handleIncomingMessage(supabase: any, msg: any, contacts: any[], instanceId: string | null, tenantId: string | null, trafegoCfg: TrafegoCfg | null = null) {
  // Tenant DONO da instância (número oficial). O agente central (agente-stand) é
  // deployado aqui — o roteador V2 precisa deste tenant, NÃO do tenant do lead
  // (que vira a loja após a distribuição). Sem isso, lead em loja = agente mudo.
  const instanceTenantId = tenantId;
  const from = msg.from; // número do lead (ex: 5531999999999)
  const msgId = msg.id; // wamid.xxxxx
  const timestamp = msg.timestamp; // unix timestamp
  const msgType = msg.type; // text, image, audio, video, document, reaction, etc

  // Extrair conteúdo baseado no tipo
  let content = "";
  let mediaUrl = null;
  let messageType = "Conversation";
  // Eventos de SISTEMA (ex.: resposta à permissão de ligação) ficam no histórico mas
  // NÃO viram "fala do cliente" pros agentes — senão o agente de texto responde
  // "anotado, um especialista vai te ligar" e atropela a ligação da Nina.
  let skipAgents = false;

  switch (msgType) {
    case "text":
      content = msg.text?.body || "";
      break;
    case "image":
      content = msg.image?.caption || "[Imagem]";
      mediaUrl = msg.image?.id; // Media ID — precisa buscar URL depois
      messageType = "image";
      break;
    case "audio":
      content = "[Áudio]";
      mediaUrl = msg.audio?.id;
      messageType = "audio";
      break;
    case "video":
      content = msg.video?.caption || "[Vídeo]";
      mediaUrl = msg.video?.id;
      messageType = "video";
      break;
    case "document":
      content = msg.document?.caption || `[Documento: ${msg.document?.filename || ""}]`;
      mediaUrl = msg.document?.id;
      messageType = "document";
      break;
    case "sticker":
      content = "[Sticker]";
      messageType = "sticker";
      break;
    case "reaction":
      // Reações não são mensagens — tratar separadamente se necessário
      console.log(`[Cloud Webhook] Reaction from ${from}: ${msg.reaction?.emoji}`);
      return;
    case "button":
      // resposta a template com QUICK_REPLY (ex.: pausa_conversa fora da janela)
      content = msg.button?.text || "[Botão]";
      if (await handlePausaReply(supabase, from.replace(/\D/g, ""), String(msg.button?.payload || msg.button?.text || ""))) { skipAgents = true; messageType = "pausa_reply"; }
      break;
    case "interactive":
      if (msg.interactive?.type === "call_permission_reply" || msg.interactive?.call_permission_reply) {
        // Resposta ao pedido de permissão pra LIGAR (Nina — Fase B). Guarda no lead e libera a fila.
        const cpr = msg.interactive.call_permission_reply || {};
        const accepted = String(cpr.response || "").toLowerCase() === "accept";
        const expiresAt = cpr.expiration_timestamp ? new Date(Number(cpr.expiration_timestamp) * 1000).toISOString() : null;
        content = accepted ? `✅ Permitiu ligação${cpr.is_permanent ? " (permanente)" : expiresAt ? ` até ${new Date(expiresAt).toLocaleDateString("pt-BR")}` : ""}` : "❌ Não permitiu ligação";
        messageType = "call_permission_reply";
        skipAgents = true;
        try {
          await handleCallPermissionReply(supabase, from.replace(/\D/g, ""), { accepted, expiresAt, isPermanent: !!cpr.is_permanent, source: cpr.response_source || null });
        } catch (e) { console.error("[Cloud Webhook] call_permission_reply:", (e as Error).message); }
      } else {
        content = msg.interactive?.button_reply?.title || msg.interactive?.list_reply?.title || "[Interativo]";
        // botões da mensagem de PAUSA (follow-up automático): "Encerrar" e "Me chama outro dia" são
        // tratados pelo sistema; "Continuar" segue pro agente como texto normal.
        const bid = String(msg.interactive?.button_reply?.id || "");
        if (await handlePausaReply(supabase, from.replace(/\D/g, ""), bid || content)) { skipAgents = true; messageType = "pausa_reply"; }
      }
      break;
    default:
      content = `[${msgType}]`;
  }

  // Nome do contato (Meta envia no array contacts)
  const contactName = contacts?.find((c: any) => c.wa_id === from)?.profile?.name || from;
  const cleanPhone = from.replace(/\D/g, "");

  // Se tem mídia, baixar e armazenar no Storage
  let storedMediaUrl: string | null = null;
  if (mediaUrl) {
    storedMediaUrl = await downloadAndStoreMedia(supabase, mediaUrl, msgType, instanceTenantId);
  }

  // Transcrever áudio com Whisper pra o agente poder ler.
  // Chave via getIntegrationKey (Integrações da loja → config → env) — o env puro estava
  // vazio em produção e o agente recebia só "[Áudio]" ("não consegui ouvir").
  const openaiKey = msgType === "audio" && storedMediaUrl
    ? (await getIntegrationKey(supabase, "OPENAI_API_KEY", instanceTenantId)) || OPENAI_API_KEY
    : null;
  if (msgType === "audio" && storedMediaUrl && openaiKey) {
    const transcription = await transcribeAudio(supabase, storedMediaUrl, openaiKey);
    if (transcription) {
      content = transcription;
      console.log(`[Cloud Webhook] Audio transcribed: "${transcription.substring(0, 80)}"`);
    }
  }

  console.log(`[Cloud Webhook] Message from ${contactName} (${cleanPhone}): "${content.substring(0, 50)}"${storedMediaUrl ? ` [media: ${storedMediaUrl}]` : ''}`);

  // Deduplicação: checar se já existe msg com esse message_id
  const { data: existing } = await supabase
    .from("whatsapp_messages")
    .select("id")
    .eq("message_id", msgId)
    .maybeSingle();

  if (existing) {
    console.log(`[Cloud Webhook] Duplicate message ${msgId} — skipping`);
    return;
  }

  // === ROTEAMENTO MULTI-TENANT (número oficial COMPARTILHADO entre lojas) ===
  // Com um único número oficial servindo várias lojas, a resposta do cliente cai
  // no tenant do lead dele — a loja que recebeu o lead na distribuição. A regra é
  // "lead mais recente daquele telefone": a distribuição cria o lead na loja DEPOIS
  // do lead de origem (master), então o mais recente é o da loja. Sem lead em
  // nenhum tenant → tenant da instância oficial (master, 1º contato / IA central).
  const last8 = cleanPhone.slice(-8);
  let routedTenantId = tenantId;

  // Botão do WhatsApp do site: o clique criou um lead SEM telefone ("Cliente (não identificado)");
  // a mensagem é a 1ª vez que o número aparece → funde o clique com este número ANTES do roteamento.
  try { await absorbMarketplaceClick(supabase, cleanPhone, contactName, content); } catch (e) { console.error("[Cloud Webhook] clique do site:", (e as Error).message); }
  // Otimizador: cliente respondeu → desfecho da variante + Nina em "awaiting_window" volta pra fila
  // (a janela de 24 h abriu; o discador manda o pedido de permissão na próxima rodada).
  try { await onClienteRespondeu(supabase, cleanPhone, content); } catch (e) { console.error("[Cloud Webhook] awaiting_window:", (e as Error).message); }

  // Esta mensagem é de TRÁFEGO PAGO? (número dedicado: sempre; número compartilhado: veio de anúncio
  // ou a pessoa já está no funil do tráfego). Erro aqui nunca derruba o fluxo normal.
  let trafego: TrafegoCfg | null = trafegoCfg?.dedicado ? trafegoCfg : null;
  if (trafegoCfg && !trafegoCfg.dedicado && tenantId) {
    try { trafego = await resolveTrafegoCompartilhado(supabase, trafegoCfg, msg, content, cleanPhone, tenantId); }
    catch (e) { console.error("[Cloud Webhook] tráfego (detecção):", (e as Error).message); }
  }

  // Mensagem de TRÁFEGO: não segue o "lead mais recente em qualquer loja" — o lead é sempre o do tenant
  // da instância (find_or_create_lead abaixo), pra cair no funil do tráfego mesmo se a pessoa já for
  // cliente da base de alguma loja.
  const { data: lead } = trafego ? { data: null } : await supabase
    .from("leads")
    .select("id, tenant_id")
    .ilike("phone", `%${last8}`)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  let finalLeadId = lead?.id || null;
  if (lead?.tenant_id) routedTenantId = lead.tenant_id;

  // Se não encontrou lead em nenhum tenant, cria no tenant da instância (master) pela
  // porta única (passo 2 — docs/ENTRADAS-DE-LEADS.md): dedupe por telefone dentro do
  // tenant + trava anti-corrida (duas mensagens seguidas do mesmo número = 1 lead).
  let leadFoiCriadoAgora = false;
  if (!finalLeadId) {
    if (!routedTenantId) {
      console.error(`[Cloud Webhook] Sem tenant pra criar o lead de ${cleanPhone} (instância sem tenant) — mensagem salva sem lead`);
    } else {
      const { data: foc, error: focErr } = await supabase.rpc("find_or_create_lead", {
        p_tenant: routedTenantId,
        p_phone: cleanPhone,
        p_name: contactName !== cleanPhone ? contactName : null,
        p_source: trafego ? (trafego.lead_source || "meta_ads") : "whatsapp",
        p_lead_kind: "buyer",
        p_metadata: {},
      });
      if (focErr) console.error(`[Cloud Webhook] find_or_create_lead err:`, focErr.message);
      finalLeadId = foc?.lead_id || null;
      leadFoiCriadoAgora = !!foc?.created;
      console.log(`[Cloud Webhook] ${foc?.created ? "Created new" : "Reused"} lead: ${finalLeadId} (tenant ${routedTenantId})`);
    }
  }

  // Tráfego pago: guarda o anúncio (referral da Meta) + 1ª mensagem no lead e põe no funil do tráfego
  if (finalLeadId && trafego) {
    try { await absorbTrafegoMeta(supabase, finalLeadId, trafego, msg, content, cleanPhone); } catch (e) { console.error("[Cloud Webhook] tráfego meta:", (e as Error).message); }
  }

  // Clique no botão do e-mail de reativação da loja parceira (texto pronto "Sou cliente da Cardoso…")
  if (finalLeadId) {
    try { await absorbEmailClick(supabase, finalLeadId, cleanPhone, content); } catch (e) { console.error("[Cloud Webhook] clique do e-mail:", (e as Error).message); }
    // Indique e Ganhe: "Vim pela indicação ABC123" amarra o lead ao indicador (RPC decide dedupe/teto)
    try { await absorbIndicacao(supabase, routedTenantId, finalLeadId, cleanPhone, content, contactName !== cleanPhone ? contactName : null, leadFoiCriadoAgora); }
    catch (e) { console.error("[Cloud Webhook] indicação:", (e as Error).message); }
    // Indicador pedindo o painel ("meu painel"): só responde pro telefone CADASTRADO (prova de posse)
    try { await responderPainelIndicador(supabase, routedTenantId, finalLeadId, cleanPhone, content); }
    catch (e) { console.error("[Cloud Webhook] painel do indicador:", (e as Error).message); }
  }

  // Daqui pra frente o tenant é o do lead ROTEADO (não o da instância oficial),
  // pra mensagem, inbox e agente caírem na loja certa.
  tenantId = routedTenantId;

  // Salvar mensagem
  const sentAt = timestamp ? new Date(parseInt(timestamp) * 1000).toISOString() : new Date().toISOString();

  const { error } = await supabase.from("whatsapp_messages").insert({
    instance_id: instanceId,
    remote_jid: `${cleanPhone}@s.whatsapp.net`,
    message_id: msgId,
    message_type: messageType,
    content,
    is_from_me: false,
    sent_at: sentAt,
    sender_name: contactName,
    sender_phone: cleanPhone,
    lead_id: finalLeadId,
    media_url: storedMediaUrl || null,
    ...(tenantId ? { tenant_id: tenantId } : {}),
    metadata: { source: "cloud_api", original_type: msgType, cloud_media_id: mediaUrl || null },
  });

  if (error) {
    console.error(`[Cloud Webhook] Error saving message:`, error.message);
    return;
  }

  // === GATILHO DE DISTRIBUIÇÃO (piloto multi-loja) ===
  // A mensagem do QR/totem (ou do vendedor/promotora) já nomeia a loja, ex.:
  // "...vi o veículo BMW M 135i da loja PG Motors no Totem...". Casa o nome da
  // loja com um tenant que participa da distribuição (destino de handoff ativo)
  // e, se for diferente da loja atual do lead, distribui (cria o lead na loja +
  // avisa o grupo dela). Idempotente e nunca quebra o fluxo do webhook.
  // (número de tráfego não distribui: o lead fica no funil do tráfego e a Nina agenda pela loja)
  if (content && content.trim() && finalLeadId && !trafego) {
    try {
      const targetTenant = await matchStoreTenant(supabase, content);
      if (targetTenant && targetTenant !== tenantId) {
        await fetch(`${SUPABASE_URL}/functions/v1/distribuir-lead`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`, apikey: SUPABASE_SERVICE_ROLE_KEY },
          body: JSON.stringify({ lead_id: finalLeadId, target_tenant_id: targetTenant, motivo: content.slice(0, 160) }),
        });
      }
    } catch (e) {
      console.error("[Cloud Webhook] gatilho de distribuição:", (e as Error).message);
    }
  }

  // === ROTEADOR V2 (Plataforma de Agentes) — PORTEIRO ===
  // Gated por config.agent_platform_v2_enabled (off = legado intacto).
  // Se um agente V2 casar nesta instância, ele responde via Cloud API e o legado é pulado.
  if (skipAgents) {
    console.log(`[Cloud Webhook] evento de sistema (${messageType}) — não vai pros agentes`);
    return;
  }
  if (content && content.trim()) {
    try {
      const handledByV2 = await tryHandleViaAgentPlatformCloud({
        supabase,
        instanceId: instanceId || "",
        senderPhone: cleanPhone,
        text: content,
        messageId: msgId,
        leadId: finalLeadId,
        tenantId: instanceTenantId, // agente roteia pelo tenant da INSTÂNCIA (central), não do lead/loja
        inboundType: msgType,       // áudio do lead → agente pode responder em áudio (voice_reply mirror)
        keepLeadSource: !!trafego,  // lead de anúncio fica como meta_ads (o deployment do número marca "stand")
      });
      if (handledByV2) return; // agente V2 respondeu — não cai no legado
    } catch (e) {
      console.error("[Cloud Webhook] V2 router error (caindo pro legado):", (e as Error).message);
    }
  }

  // Enqueue pra AI agent (mesmo mecanismo do webhook UAZAPI)
  if (finalLeadId && instanceId) {
    // Buscar agente que usa esta instância
    const { data: agent } = await supabase
      .from("ai_sales_agents")
      .select("id")
      .eq("instance_id", instanceId)
      .eq("is_active", true)
      .limit(1)
      .maybeSingle();

    if (agent) {
      await supabase.from("ai_agent_message_queue").insert({
        lead_id: finalLeadId,
        agent_id: agent.id,
        status: "pending",
      });
      console.log(`[Cloud Webhook] Enqueued message for agent ${agent.id}`);
    }
  }
}

// Casa o nome de uma loja citada no texto com um tenant que participa da
// distribuição (tem destino de handoff ATIVO em tenant_lead_destinations).
// Prefere o match mais longo (evita casar "Totex" quando o texto diz "PG Motors").
// ==================== BOTÕES DA MENSAGEM DE PAUSA (follow-up automático, 2026-10-15) ====================
// "Encerrar por agora" → nao_contatar por 30 dias + despedida curta, sem agente.
// "Me chama outro dia" → lembrete de retomada em 3 dias (9h30) + confirmação curta, sem agente.
// "Continuar por aqui" → false: vai pro agente como mensagem normal (ele retoma com valor).
async function handlePausaReply(supabase: any, phone: string, idOuTitulo: string): Promise<boolean> {
  const v = String(idOuTitulo || "").toLowerCase();
  const encerrar = v === "pausa_encerrar" || /encerrar por agora/.test(v);
  const depois = v === "pausa_depois" || /me chama outro dia/.test(v);
  if (!encerrar && !depois) return false;
  const last8 = phone.slice(-8);
  const { data: lead } = await supabase.from("leads").select("id, tenant_id, name, metadata").ilike("phone", `%${last8}`).order("created_at", { ascending: false }).limit(1).maybeSingle();
  if (!lead) return false;
  const md = (lead.metadata || {}) as Record<string, any>;
  const nome = String(lead.name || "").trim().split(/\s+/)[0];
  const quem = (await getIntegrationKey(supabase, "REAQUECIMENTO_ASSINATURA")) || "Nina";
  const sendText = (text: string) => fetch(`${SUPABASE_URL}/functions/v1/send-whatsapp-cloud`, {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`, apikey: SUPABASE_SERVICE_ROLE_KEY },
    body: JSON.stringify({ action: "send_text", phone, text, lead_id: lead.id, tenant_id: lead.tenant_id, sent_by: "followup_auto" }),
  }).catch((e) => console.error("[Cloud Webhook] pausa reply:", (e as Error).message));

  if (encerrar) {
    const ate = new Date(Date.now() + 30 * 86400_000).toISOString();
    await supabase.from("leads").update({ metadata: { ...md, nao_contatar: true, nao_contatar_ate: ate, nao_contatar_motivo: "pausa: encerrar por agora", pausa_encerrada_em: new Date().toISOString() } }).eq("id", lead.id);
    await supabase.from("agent_reminders").update({ status: "cancelled" }).eq("status", "pending").contains("resume_context", { lead_id: lead.id });
    await sendText(`Combinado${nome && !/^\+?\d+$/.test(nome) ? `, ${nome}` : ""}! Vou deixar quieto por aqui. Quando quiser retomar, é só me chamar que eu continuo de onde paramos. Até mais! 😊`);
    console.log(`[Cloud Webhook] pausa: ${phone} encerrou (não contatar até ${ate})`);
    return true;
  }
  // "me chama outro dia": retomada em 3 dias, 9h30 (sessão do agente deste número)
  const { data: sess } = await supabase.from("agents_sessions").select("id, agent_id, tenant_id").eq("channel", "whatsapp")
    .contains("provider_state", { external_session_key: `whatsapp:${phone}` }).order("created_at", { ascending: false }).limit(1).maybeSingle();
  if (sess) {
    const br = new Date(Date.now() - 3 * 3600_000);
    const fireAt = new Date(Date.UTC(br.getUTCFullYear(), br.getUTCMonth(), br.getUTCDate() + 3, 9, 30) + 3 * 3600_000).toISOString();
    const { data: inst } = await supabase.from("whatsapp_instances").select("id").eq("provider", "meta_cloud").limit(1).maybeSingle();
    await supabase.from("agent_reminders").update({ status: "cancelled" }).eq("session_id", sess.id).eq("status", "pending").is("repeat_every_minutes", null);
    await supabase.from("agent_reminders").insert({
      tenant_id: sess.tenant_id, agent_id: sess.agent_id, session_id: sess.id, channel: "whatsapp", fire_at: fireAt, status: "pending",
      message: "Cliente pediu pra chamar outro dia (botão da pausa)",
      resume_context: { kind: "followup_auto", step: 1, lead_id: lead.id, instance_id: inst?.id || null, recipient: phone, user_id: null, pedido_pelo_cliente: true },
    });
  }
  await supabase.from("leads").update({ metadata: { ...md, pausa_retomar_em: new Date(Date.now() + 3 * 86400_000).toISOString() } }).eq("id", lead.id);
  await sendText(`Perfeito${nome && !/^\+?\d+$/.test(nome) ? `, ${nome}` : ""}! Te chamo daqui a uns dias, então. Se antes disso quiser alguma coisa, é só mandar mensagem. 😊`);
  console.log(`[Cloud Webhook] pausa: ${phone} pediu pra chamar outro dia`);
  return true;
}

// ==================== CLIQUE NO BOTÃO DO WHATSAPP DO SITE (2026-10-15) ====================
// O marketplace cria, no clique do botão, um lead sem telefone ("Cliente (não identificado)",
// source 'marketplace', metadata.vehicle + deal) — o WhatsApp não entrega o número de quem
// clica, só de quem manda mensagem. Quando a mensagem chega ("vi o X da loja Y no site da
// TotexMotors", opcionalmente com "ref ABCD1234" = 8 primeiros caracteres do id do lead):
//  - ref presente → casa exato (48 h); sem ref → o órfão mais recente (2 h) com o mesmo carro;
//  - se o número JÁ tem lead na loja do órfão → carro/loja/deal vão pra ele e o órfão some;
//  - senão → o órfão GANHA o telefone e o nome do WhatsApp e vira o lead da conversa
//    (é o mais recente daquele telefone → o roteamento cai na loja certa).
// Órfão que nunca recebe mensagem: marketplace_cliques_sem_contato() (cron diário) tira do funil.
async function absorbMarketplaceClick(supabase: any, phone: string, contactName: string | null, text: string): Promise<void> {
  const t = String(text || "");
  const ref = t.match(/\bref\.?\s*[:#]?\s*([0-9a-f]{6,12})\b/i)?.[1]?.toLowerCase() || null;
  const m = t.match(/\bvi\s+(?:o|a|um|uma)?\s*(.+?)\s+da\s+loja\s+(.+?)\s+no\s+site/i);
  if (!ref && !m) return;
  const norm = (s: unknown) => String(s || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");
  const NOISE = /^(\d+([.,]\d+)?|\d+v|\d+p|flex|aut\.?|automatico|manual|turbo|tb|awd|4x4|4x2|hibrido|eletrico|diesel|cvt|evolut\.?|\d{4})$/;
  const carro = m?.[1] || "";
  const tokens = [...new Set(norm(carro).replace(/[().,]/g, " ").split(/\s+/).filter((k) => k.length >= 3 && !NOISE.test(k)))];

  const since = new Date(Date.now() - (ref ? 48 : 2) * 3600_000).toISOString();
  const { data: orphans } = await supabase.from("leads").select("id, tenant_id, name, metadata, created_at")
    .is("phone", null).eq("source", "marketplace").gte("created_at", since)
    .order("created_at", { ascending: false }).limit(20);
  const list = (orphans || []) as any[];
  if (!list.length) return;

  let orphan: any = null;
  if (ref) orphan = list.find((o) => String(o.id).replace(/-/g, "").toLowerCase().startsWith(ref) || String(o.id).toLowerCase().startsWith(ref)) || null;
  if (!orphan && tokens.length) {
    orphan = list.find((o) => {
      const v = (o.metadata || {}).vehicle || {};
      const s = norm([v.brand, v.model, v.version, v.description, v.title].filter(Boolean).join(" "));
      return tokens.filter((k) => s.includes(k)).length >= Math.min(2, tokens.length);
    }) || null;
  }
  if (!orphan) return;

  const now = new Date().toISOString();
  const omd = (orphan.metadata || {}) as Record<string, any>;
  const { data: target } = await supabase.from("leads").select("id, name, metadata")
    .eq("tenant_id", orphan.tenant_id).ilike("phone", `%${phone.slice(-8)}`).neq("id", orphan.id)
    .order("created_at", { ascending: false }).limit(1).maybeSingle();

  if (target) {
    // o número já tem lead nessa loja: o clique vira dado dele
    const tmd = (target.metadata || {}) as Record<string, any>;
    const patch: Record<string, any> = { ...tmd, marketplace_click: { lead_id: orphan.id, at: orphan.created_at, fundido_em: now } };
    if (omd.vehicle) {
      const vid = String(omd.vehicle.id || "");
      const rest = (Array.isArray(tmd.vehicles) ? tmd.vehicles : (tmd.vehicle ? [tmd.vehicle] : [])).filter((x: any) => String(x?.id || "") !== vid);
      patch.vehicle = omd.vehicle; patch.vehicles = [omd.vehicle, ...rest].slice(0, 5);
      patch.veiculo_interesse_texto = [omd.vehicle.brand, omd.vehicle.model, omd.vehicle.version, omd.vehicle.year].filter(Boolean).join(" ") || tmd.veiculo_interesse_texto;
    }
    for (const k of ["store", "marketplace_store_name", "credere_store_name"]) if (omd[k] && !tmd[k]) patch[k] = omd[k];
    await supabase.from("leads").update({ metadata: patch, last_interaction_at: now }).eq("id", target.id);
    await supabase.from("deals").update({ lead_id: target.id }).eq("lead_id", orphan.id);
    const del = await supabase.from("leads").delete().eq("id", orphan.id);
    if (del.error) {
      await supabase.from("leads").update({ name: "Clique do site (fundido)", status: "fundido", metadata: { ...omd, fundido_em: target.id } }).eq("id", orphan.id);
    }
    console.log(`[Cloud Webhook] clique do site ${orphan.id} fundido no lead ${target.id} (${phone})`);
  } else {
    // o clique vira o lead: ganha o telefone e o nome do WhatsApp
    const placeholder = /n[aã]o identificado|^cliente$/i.test(String(orphan.name || ""));
    await supabase.from("leads").update({
      phone,
      name: placeholder && contactName && !/^\+?\d+$/.test(contactName) ? contactName : orphan.name,
      last_interaction_at: now,
      metadata: { ...omd, identificado_por: "mensagem_whatsapp", identificado_em: now, ...(ref ? { ref_site: ref } : {}) },
    }).eq("id", orphan.id);
    console.log(`[Cloud Webhook] clique do site ${orphan.id} identificado: ${phone}`);
  }
}

// ==================== CLIQUE NO E-MAIL (reativação da base de uma loja parceira) ====================
// O e-mail da Nina (ex.: Cardoso Veículos) tem o botão do WhatsApp com texto pronto:
//   A: "Oi, Nina! Sou cliente da Cardoso e recebi seu e-mail sobre a troca do meu Ka."
//   B: "Oi, Nina! Quero saber a FIPE do meu Ka. Sou cliente da Cardoso."
// O número é o oficial (matriz): o lead nascia como "stand", a ligação automática de stand entrava
// na fila e a Nina abria com o roteiro genérico "da Totex Motors" (Edy, 04/11 18:46). Aqui:
// marca o lead (metadata.email_reativacao) pro agente saber que é cliente da loja e qual carro,
// registra o carro dele na troca, liga ao cadastro da base, cancela a ligação de stand e anda o
// funil da campanha ("Nina em contato"). A base pode ter outro telefone (família): o vínculo é
// certo quando o telefone bate, senão vale o modelo quando é único na variante.
/** INDIQUE E GANHE — o indicado chega pelo link do indicador: "Oi Nina! Vim pela indicação ABC123 …".
 *  A RPC resolve o código, aplica "um telefone = um indicador (primeiro vence)", barra
 *  auto-indicação e cliente que já estava em negociação, e marca o lead (metadata.indicacao + utm). */
async function absorbIndicacao(supabase: any, tenantId: string | null, leadId: string, phone: string, text: string, nome: string | null, leadNovo: boolean): Promise<void> {
  const m = String(text || "").match(/indica[çc][ãa]o\s+([A-Za-z0-9]{4,8})\b/i);
  if (!m || !tenantId) return;
  const { data, error } = await supabase.rpc("indique_registrar_contato", {
    p_tenant: tenantId, p_code: m[1].toUpperCase(), p_phone: phone, p_lead: leadId, p_nome: nome, p_lead_novo: leadNovo,
  });
  if (error) console.error("[Cloud Webhook] indique_registrar_contato:", error.message);
  else console.log("[Cloud Webhook] indicação:", JSON.stringify(data));
}

/** INDIQUE E GANHE — recuperação do painel. O indicador manda "meu painel" (ou "minha indicação",
 *  "meu link") pro número oficial; se o telefone remetente é o cadastrado, devolvemos o link do
 *  painel (token privado) + o link de indicação. Nunca por outro canal: é a prova de posse. */
async function responderPainelIndicador(supabase: any, tenantId: string | null, leadId: string, phone: string, text: string): Promise<void> {
  const t = String(text || "").trim();
  if (!tenantId || t.length > 60 || !/\b(meu|minha|meus|minhas)\s+(painel|link|indica[çc][ãa]o|indica[çc][õo]es|indicad[oa]s?)\b/i.test(t)) return;
  const { data, error } = await supabase.rpc("indique_recuperar_painel", { p_tenant: tenantId, p_phone: phone });
  if (error) { console.error("[Cloud Webhook] indique_recuperar_painel:", error.message); return; }
  if (!data?.ok || !data?.painel_token) return;
  const { data: appRow } = await supabase.from("config").select("value").eq("key", "app_url").maybeSingle();
  const appUrl = String(appRow?.value || "https://totexgest.vercel.app").replace(/\/$/, "");
  const { data: inst } = await supabase.from("whatsapp_instances").select("phone_number").eq("tenant_id", tenantId).eq("provider", "meta_cloud").eq("status", "connected").order("created_at").limit(1).maybeSingle();
  const oficial = String(inst?.phone_number || "").replace(/\D/g, "");
  const linkIndicacao = oficial ? `https://wa.me/${oficial}?text=${encodeURIComponent(`Oi Nina! Vim pela indicação ${data.code} e quero ver os carros da Totex.`)}` : "";
  const nome = String(data.nome || "").split(/\s+/)[0];
  const msg = `Oi${nome ? `, ${nome}` : ""}! Aqui está o seu painel do Indique e Ganhe (link só seu, não compartilhe): ${appUrl}/indique/painel/${data.painel_token}` +
    (linkIndicacao ? `\n\nE o seu link de indicação pra mandar pras pessoas: ${linkIndicacao}` : "");
  await fetch(`${SUPABASE_URL}/functions/v1/send-whatsapp-cloud`, {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`, apikey: SUPABASE_SERVICE_ROLE_KEY },
    body: JSON.stringify({ action: "send_text", phone, text: msg, lead_id: leadId, tenant_id: tenantId, sent_by: "indique_painel" }),
  });
  console.log(`[Cloud Webhook] painel do indicador enviado pra ${phone}`);
}

/** Dias em que a conversa de quem veio de anúncio continua no modo tráfego sem um novo clique. */
const TRAFEGO_JANELA_DIAS = 30;

/**
 * Número oficial COMPARTILHADO: decide se ESTA mensagem é de tráfego pago.
 *  - veio de anúncio/post da Meta (objeto `referral` do Click-to-WhatsApp) → é tráfego, a não ser que o
 *    anúncio/mensagem cite OUTRA loja participante (aí segue o fluxo normal, que distribui pra loja citada);
 *  - sem anúncio nesta mensagem → continua no tráfego se o lead do tenant da instância já está no funil
 *    (leads.metadata.trafego_meta) e falou nos últimos TRAFEGO_JANELA_DIAS dias, e não citou outra loja.
 */
async function resolveTrafegoCompartilhado(supabase: any, cfg: TrafegoCfg, msg: any, text: string, phone: string, tenantId: string): Promise<TrafegoCfg | null> {
  const r = (msg?.referral || null) as Record<string, any> | null;
  const outraLoja = async (t: string): Promise<boolean> => {
    if (!cfg.loja_tenant_id || !t.trim()) return false;
    const citada = await matchStoreTenant(supabase, t);
    return !!citada && citada !== cfg.loja_tenant_id;
  };
  if (r && (r.source_id || r.source_url || r.headline || r.ctwa_clid)) {
    if (await outraLoja([r.headline, r.body, text].filter(Boolean).join(" "))) return null;
    return cfg;
  }
  const { data: lead } = await supabase.from("leads").select("metadata")
    .eq("tenant_id", tenantId).ilike("phone", `%${phone.slice(-8)}`)
    .not("metadata->trafego_meta", "is", null)
    .order("created_at", { ascending: false }).limit(1).maybeSingle();
  const tm = (lead?.metadata as any)?.trafego_meta;
  if (!tm?.ultima_em) return null;
  if (Date.now() - new Date(tm.ultima_em).getTime() > TRAFEGO_JANELA_DIAS * 86_400_000) return null;
  if (await outraLoja(text || "")) return null;
  return cfg;
}

/**
 * TRÁFEGO PAGO (27/11/2026): mensagem de quem veio de anúncio da Meta (número compartilhado ou dedicado).
 * Guarda em leads.metadata.trafego_meta o anúncio (objeto `referral` do Click-to-WhatsApp: título, texto,
 * link, id do anúncio, ctwa_clid), a 1ª mensagem e se a pessoa já é cliente da base da loja; marca a origem
 * (source/utm) e move o card no funil do tráfego (rpc trafego_meta_touch — só avança, nunca volta).
 * O agente lê isso em agent-runner/lib/auto-context.ts (MODO TRÁFEGO PAGO).
 */
async function absorbTrafegoMeta(supabase: any, leadId: string, cfg: TrafegoCfg, msg: any, text: string, phone: string): Promise<void> {
  const { data: lead } = await supabase.from("leads").select("tenant_id, metadata, utm_source, utm_campaign, utm_content").eq("id", leadId).maybeSingle();
  if (!lead) return;
  const md = (lead.metadata || {}) as Record<string, any>;
  const prev = (md.trafego_meta || null) as Record<string, any> | null;
  const now = new Date().toISOString();
  const r = (msg?.referral || null) as Record<string, any> | null;
  const anuncio = r ? {
    source_id: r.source_id || null, source_type: r.source_type || null, source_url: r.source_url || null,
    headline: r.headline || null, body: r.body || null, media_type: r.media_type || null,
    media_url: r.image_url || r.video_url || r.thumbnail_url || null, ctwa_clid: r.ctwa_clid || null, em: now,
  } : null;

  // já é cliente da base da loja? (carteira importada — base_clientes)
  let jaCliente: Record<string, any> | null = prev?.ja_cliente || null;
  if (!prev && cfg.loja_tenant_id) {
    const { data: b } = await supabase.from("base_clientes").select("nome, ultimo_modelo, ultima_compra")
      .eq("tenant_id", cfg.loja_tenant_id).like("telefone_norm", `%${phone.slice(-8)}`).order("ultima_compra", { ascending: false }).limit(1).maybeSingle();
    if (b?.ultimo_modelo) jaCliente = { nome: b.nome, modelo: b.ultimo_modelo, ultima_compra: b.ultima_compra };
  }

  const marca = {
    ...(prev || {}),
    loja: cfg.loja || prev?.loja || null, loja_tenant_id: cfg.loja_tenant_id || prev?.loja_tenant_id || null,
    instance_id: cfg.instanceId, pipeline_id: cfg.pipeline_id || prev?.pipeline_id || null,
    em: prev?.em || now, ultima_em: now, mensagens: Number(prev?.mensagens || 0) + 1,
    primeira_mensagem: prev?.primeira_mensagem || (text && !/^\[.+\]$/.test(text.trim()) ? text.slice(0, 500) : null),
    // 1º anúncio fica; se ele clicar em outro anúncio depois, o mais recente vai em anuncio_recente
    anuncio: prev?.anuncio || anuncio,
    ...(anuncio && prev?.anuncio && prev.anuncio.source_id !== anuncio.source_id ? { anuncio_recente: anuncio } : {}),
    ja_cliente: jaCliente,
  };
  const src = cfg.lead_source || "meta_ads";
  await supabase.from("leads").update({
    metadata: { ...md, trafego_meta: marca },
    source: src,
    utm_source: lead.utm_source || "meta_ads",
    utm_campaign: lead.utm_campaign || (anuncio?.headline ? String(anuncio.headline).slice(0, 120) : null),
    utm_content: lead.utm_content || anuncio?.source_id || null,
    last_interaction_at: now,
  }).eq("id", leadId);

  const { error } = await supabase.rpc("trafego_meta_touch", { p_lead: leadId, p_stage: prev ? "Nina em atendimento" : "Novo lead (anúncio)" });
  if (error) console.error("[Cloud Webhook] trafego_meta_touch:", error.message);

  // a pessoa está conversando por texto agora: tira da fila qualquer ligação pendente pra esse telefone
  await supabase.from("nina_call_queue").update({ status: "cancelled", outcome: "trafego_meta_texto", last_error: null, updated_at: now })
    .like("phone", `%${phone.slice(-8)}`).in("status", ["queued", "awaiting_permission"]);
}

async function absorbEmailClick(supabase: any, leadId: string, phone: string, text: string): Promise<void> {
  const t = String(text || "").trim();
  const mA = t.match(/recebi seu e-?mail sobre a troca do meu (.+?)\.?\s*$/i);
  const mB = t.match(/quero saber a fipe do meu (.+?)\.\s*sou cliente/i);
  // campanha de OFERTA (ex.: carros chineses): "vi no e-mail o GWM Haval H6. Quero saber mais."
  const mO = t.match(/vi no e-?mail (?:o|a|um|uma)?\s*(.+?)\.\s*quero saber mais/i);
  // botão "Agendar minha avaliação" (13/11): "Quero agendar a avaliação do meu Virtus. Sou cliente da Cardoso."
  const mG = t.match(/quero agendar (?:a |uma )?(?:avalia[cç][aã]o|visita) do meu (.+?)\.\s*sou cliente/i);
  const lojaTxt = t.match(/sou cliente da ([^.!,]+)/i)?.[1]?.trim() || "";
  if ((!mA && !mB && !mO && !mG) || !lojaTxt) return;
  const tipo: "troca" | "fipe" | "oferta" | "agendar" = mO ? "oferta" : mG ? "agendar" : mA ? "troca" : "fipe";
  const carroInteresse = mO ? mO[1].trim() : "";

  const { data: tenant } = await supabase.from("tenants").select("id, name").ilike("name", `${lojaTxt}%`).limit(1).maybeSingle();
  if (!tenant?.id) return;

  const last8 = phone.slice(-8);
  let q = supabase.from("leads").select("id, name, phone, metadata, utm_content, utm_campaign").eq("tenant_id", tenant.id).not("metadata->base_cardoso", "is", null);
  q = tipo === "oferta" ? q.ilike("phone", `%${last8}`) : q.ilike("utm_campaign", "reativacao%").ilike("metadata->email_vars->>modelo", mA?.[1]?.trim() || mB?.[1]?.trim() || mG?.[1]?.trim() || "");
  const { data: cands } = await q.limit(50);
  const list = (cands || []) as any[];
  let base = list.find((l) => String(l.phone || "").replace(/\D/g, "").endsWith(last8)) || null;
  const telefoneBate = !!base;
  let variante = tipo === "oferta" || tipo === "agendar" ? (base?.utm_content || "") : (mA ? "A" : "B");
  if (!base && tipo !== "oferta") { const vs = list.filter((l) => !variante || !l.utm_content || l.utm_content === variante); if (vs.length === 1) base = vs[0]; }
  if (tipo === "agendar" && !variante) variante = base?.utm_content || "";
  const vars = (base?.metadata?.email_vars || {}) as Record<string, any>;
  // "modelo" = carro DELE (troca/fipe vêm do texto; na oferta vem do cadastro da base, se houver)
  const modelo = tipo === "oferta" ? String(vars.modelo || "") : (mA?.[1] || mB?.[1] || mG?.[1] || "").trim();
  const now = new Date().toISOString();

  const { data: lead } = await supabase.from("leads").select("tenant_id, metadata").eq("id", leadId).maybeSingle();
  const md = ((lead?.metadata || {}) as Record<string, any>);
  if (md.email_reativacao?.em) return; // já marcado (mesmo texto de novo)
  const marca = {
    tipo, carro_interesse: carroInteresse || null,
    loja: tenant.name, loja_tenant_id: tenant.id, campanha: base?.utm_campaign || (tipo === "oferta" ? "oferta" : "reativacao"), variante, modelo,
    ano_compra: vars.ano_compra || null, anos: vars.anos || null, base_lead_id: base?.id || null, base_nome: base?.name || null, telefone_bate: telefoneBate, em: now,
  };
  // Quando o telefone bate, o lead que respondeu É o cadastro da base (mesma linha): um único update.
  // (Renata, 05/11 11:50: dois updates na mesma linha, o segundo com o metadata antigo, apagaram a marcação
  // e a ligação de stand entrou na fila.)
  const mesmaLinha = !!base && base.id === leadId;
  await supabase.from("leads").update({
    metadata: { ...md, tem_veiculo_troca: true, email_reativacao: marca, ...(mesmaLinha ? { whatsapp_lead_id: leadId, clicou_whatsapp_em: now } : {}) },
    last_interaction_at: now,
  }).eq("id", leadId);

  // carro DELE na troca → brief/dialer/agente tratam como TROCA do {modelo}
  const { data: ti } = await supabase.from("trade_in_vehicles").select("id").eq("lead_id", leadId).limit(1);
  if (!ti?.length && modelo) {
    // ano_compra é quando ele COMPROU na loja (carro podia ser usado): ano-modelo fica em aberto pro agente perguntar
    await supabase.from("trade_in_vehicles").insert({ tenant_id: lead?.tenant_id || null, lead_id: leadId, modelo, ano: null,
      observacoes: `Veio do e-mail de reativação da ${tenant.name} (variante ${variante})${vars.ano_compra ? `. Comprou na loja em ${vars.ano_compra}` : ""}.` });
  }

  // a ligação automática de stand não serve aqui (se apresenta como Totex e fala de "carro que você viu")
  await supabase.from("nina_call_queue").update({ status: "cancelled", outcome: "email_reativacao_texto", last_error: null, updated_at: now })
    .like("phone", `%${last8}`).in("status", ["queued", "awaiting_permission"]);

  if (base) {
    // base em outra linha: ela também recebe a marcação (o discador e o agente podem olhar qualquer uma das duas)
    if (!mesmaLinha) await supabase.from("leads").update({ metadata: { ...(base.metadata || {}), whatsapp_lead_id: leadId, clicou_whatsapp_em: now, email_reativacao: marca } }).eq("id", base.id);
    await supabase.from("email_campaign_leads").update({ clicked_at: now, click_count: 1, status: "clicked", updated_at: now }).eq("lead_id", base.id).is("clicked_at", null);
    const { error: stErr } = await supabase.rpc("base_cardoso_set_stage", { p_lead: base.id, p_stage_name: "Nina em contato" });
    if (stErr) console.warn("[Cloud Webhook] etapa da base:", stErr.message);
  }
  console.log(`[Cloud Webhook] clique do e-mail (${tenant.name}, ${tipo}, ${carroInteresse || modelo}, var ${variante}) → lead ${leadId}${base ? ` ↔ base ${base.id}${telefoneBate ? " (telefone bate)" : ""}` : " (sem par na base)"}`);
}

async function matchStoreTenant(supabase: any, text: string): Promise<string | null> {
  const norm = (s: string) => (s || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").trim();
  const t = norm(text);
  if (!t) return null;
  const { data: dests } = await supabase
    .from("tenant_lead_destinations")
    .select("tenant_id, label, aliases")
    .eq("active", true);
  if (!dests || dests.length === 0) return null;
  const ids = [...new Set(dests.map((d: any) => d.tenant_id))];
  const { data: tenants } = await supabase.from("tenants").select("id, name").in("id", ids);
  const nameById: Record<string, string> = {};
  for (const tn of tenants || []) nameById[tn.id] = tn.name;
  let best: string | null = null;
  let bestLen = 0;
  for (const d of dests) {
    // aliases: outros nomes da mesma loja no marketplace/totem (ex.: "Cardoso Prime" = Cardoso Veículos)
    for (const cand of [nameById[d.tenant_id], d.label, ...((d.aliases as string[] | null) || [])]) {
      const name = norm(cand || "");
      if (name.length >= 3 && t.includes(name) && name.length > bestLen) {
        best = d.tenant_id;
        bestLen = name.length;
      }
    }
  }
  return best;
}

// ==================== HANDLE STATUS UPDATE ====================

async function handleStatusUpdate(supabase: any, status: any, instanceId: string | null) {
  const msgId = status.id;
  const statusValue = status.status; // sent, delivered, read, failed
  const recipientId = status.recipient_id;
  const timestamp = status.timestamp;

  // Atualizar status da mensagem no banco
  if (msgId && statusValue) {
    await supabase
      .from("whatsapp_messages")
      .update({
        status: statusValue,
        metadata: supabase.rpc ? undefined : undefined, // Não sobrescrever metadata
      })
      .eq("message_id", msgId);
  }

  // Se falhou, logar o erro COM o detalhe da Meta (error_data.details diz o motivo real,
  // ex.: "Unsupported MIME type …") e guardar na mensagem pra aparecer no inbox/diagnóstico.
  if (statusValue === "failed" && status.errors) {
    const errs = status.errors.map((e: any) => ({
      code: e.code, title: e.title, details: e.error_data?.details || e.message || null,
    }));
    const errorMsg = errs.map((e: any) => `${e.code}: ${e.title}${e.details ? ` — ${e.details}` : ""}`).join(", ");
    console.error(`[Cloud Webhook] Message ${msgId} failed: ${errorMsg}`);
    try {
      const { data: row } = await supabase.from("whatsapp_messages").select("metadata").eq("message_id", msgId).maybeSingle();
      await supabase.from("whatsapp_messages")
        .update({ metadata: { ...((row?.metadata as Record<string, unknown>) || {}), delivery_errors: errs } })
        .eq("message_id", msgId);
    } catch (e) { console.warn("[Cloud Webhook] não gravou delivery_errors:", (e as Error).message); }
  }
}

// ==================== HELPERS ====================

// Transcrever áudio com OpenAI Whisper
async function transcribeAudio(supabase: any, audioUrl: string, openaiKey: string): Promise<string | null> {
  try {
    // Baixar áudio do Storage. O bucket `whatsapp-media` é PRIVADO: a URL "pública" não
    // baixa por fetch — usa o service role quando é do nosso storage.
    let audioBlob: Blob;
    const st = String(audioUrl).match(/\/storage\/v1\/object\/(?:public|sign)\/([^/]+)\/(.+)/);
    if (st) {
      const { data, error } = await supabase.storage.from(st[1]).download(decodeURIComponent(st[2].split("?")[0]));
      if (error || !data) { console.error("[Cloud Webhook] transcribe: download storage falhou:", error?.message); return null; }
      audioBlob = data;
    } else {
      const audioRes = await fetch(audioUrl);
      if (!audioRes.ok) return null;
      audioBlob = await audioRes.blob();
    }

    // Montar multipart form pra Whisper API
    const boundary = `----WhisperBoundary${Date.now()}`;
    const mimeType = audioBlob.type || "audio/ogg";
    const ext = mimeType.includes("ogg") ? "ogg" : mimeType.includes("mp4") ? "m4a" : "webm";

    // Header parts
    const parts: Uint8Array[] = [];
    const enc = new TextEncoder();

    // model field
    parts.push(enc.encode(`--${boundary}\r\nContent-Disposition: form-data; name="model"\r\n\r\nwhisper-1\r\n`));
    // language field
    parts.push(enc.encode(`--${boundary}\r\nContent-Disposition: form-data; name="language"\r\n\r\npt\r\n`));
    // file field header
    parts.push(enc.encode(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="audio.${ext}"\r\nContent-Type: ${mimeType}\r\n\r\n`));
    // file content
    parts.push(new Uint8Array(await audioBlob.arrayBuffer()));
    // footer
    parts.push(enc.encode(`\r\n--${boundary}--\r\n`));

    // Concat all parts
    const totalLength = parts.reduce((acc, p) => acc + p.length, 0);
    const body = new Uint8Array(totalLength);
    let offset = 0;
    for (const part of parts) {
      body.set(part, offset);
      offset += part.length;
    }

    const response = await fetch("https://api.openai.com/v1/audio/transcriptions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${openaiKey}`,
        "Content-Type": `multipart/form-data; boundary=${boundary}`,
      },
      body,
    });

    const data = await response.json();
    if (!response.ok) {
      console.error("[Cloud Webhook] Whisper error:", JSON.stringify(data));
      return null;
    }

    const text = data.text?.trim();
    return text && text.length > 0 ? text : null;
  } catch (err: any) {
    console.error("[Cloud Webhook] Transcription error:", err.message);
    return null;
  }
}

/** Cliente respondeu (qualquer mensagem): marca a variante como respondida e libera a Nina. */
async function onClienteRespondeu(supabase: any, phone: string, text: string): Promise<void> {
  await markVariantOutcome(supabase, phone, "replied");
  const last8 = phone.slice(-8);
  const { data: q } = await supabase.from("nina_call_queue").select("id, metadata").eq("status", "awaiting_window").like("phone", `%${last8}`);
  if (!q?.length) return;
  const prefereTexto = /prefiro por aqui|manda por aqui|por aqui/i.test(String(text || ""));
  for (const row of q) {
    if (prefereTexto) {
      await supabase.from("nina_call_queue").update({ status: "cancelled", outcome: "prefere_whatsapp", last_error: null, metadata: { ...(row.metadata || {}), prefere_whatsapp_em: new Date().toISOString() } }).eq("id", row.id);
    } else {
      await supabase.from("nina_call_queue").update({ status: "queued", scheduled_for: new Date().toISOString(), last_error: null }).eq("id", row.id);
    }
  }
  console.log(`[Cloud Webhook] ${phone} respondeu ao primeiro contato → ${prefereTexto ? "prefere WhatsApp (ligação cancelada)" : "Nina volta pra fila (janela aberta)"}`);
}

/**
 * Permissão de ligação (Meta) respondida pelo cliente: grava em leads.metadata.call_permission
 * (todos os leads com esse telefone) e, se aceitou, libera as ligações da Nina que esperavam.
 */
async function handleCallPermissionReply(supabase: any, phone: string, r: { accepted: boolean; expiresAt: string | null; isPermanent: boolean; source: string | null }) {
  const last8 = phone.slice(-8);
  const { data: leads } = await supabase.from("leads").select("id, metadata").like("phone", `%${last8}`).limit(10);
  for (const l of leads || []) {
    const md = (l.metadata || {}) as Record<string, unknown>;
    await supabase.from("leads").update({
      metadata: { ...md, call_permission: { status: r.accepted ? (r.isPermanent ? "permanent" : "temporary") : "rejected", expires_at: r.expiresAt, source: r.source, at: new Date().toISOString() } },
    }).eq("id", l.id);
  }
  const { data: q } = await supabase.from("nina_call_queue").select("id").eq("status", "awaiting_permission").like("phone", `%${last8}`);
  if (q && q.length) {
    await supabase.from("nina_call_queue")
      .update(r.accepted ? { status: "queued", scheduled_for: new Date().toISOString() } : { status: "expired", last_error: "cliente não permitiu a ligação" })
      .in("id", q.map((x: any) => x.id));
    if (r.accepted) { try { await markVariantOutcome(supabase, phone, "permitted"); } catch { /* ok */ } }
    console.log(`[Cloud Webhook] permissão ${r.accepted ? "aceita" : "negada"} por ${phone} → ${q.length} ligação(ões) da Nina ${r.accepted ? "liberadas" : "encerradas"}`);
  }
}

// Baixar mídia do Meta Cloud API e salvar no Supabase Storage
async function downloadAndStoreMedia(supabase: any, mediaId: string, msgType: string, tenantId: string | null = null): Promise<string | null> {
  try {
    // Token da Cloud API via getIntegrationKey (Integrações da loja → config → env).
    // O env WHATSAPP_CLOUD_API_TOKEN estava vazio em produção → "No URL for media" em
    // todo áudio/imagem recebido (nunca baixava nem transcrevia).
    const token = (await getIntegrationKey(supabase, "WHATSAPP_CLOUD_TOKEN", tenantId)) || WHATSAPP_TOKEN;
    if (!token) { console.error("[Cloud Webhook] Sem WHATSAPP_CLOUD_TOKEN pra baixar mídia"); return null; }

    // 1. Obter URL de download do media
    const metaRes = await fetch(`https://graph.facebook.com/v22.0/${mediaId}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const metaData = await metaRes.json();
    if (!metaData.url) {
      console.error(`[Cloud Webhook] No URL for media ${mediaId}`);
      return null;
    }

    // 2. Baixar o arquivo
    const fileRes = await fetch(metaData.url, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!fileRes.ok) {
      console.error(`[Cloud Webhook] Failed to download media: ${fileRes.status}`);
      return null;
    }
    const fileBlob = await fileRes.blob();
    const mimeType = metaData.mime_type || fileRes.headers.get("content-type") || "application/octet-stream";

    // 3. Determinar extensão
    const extMap: Record<string, string> = {
      "audio/ogg": "ogg", "audio/mpeg": "mp3", "audio/mp4": "m4a", "audio/aac": "aac", "audio/amr": "amr",
      "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp",
      "video/mp4": "mp4", "video/3gpp": "3gp",
      "application/pdf": "pdf",
    };
    const ext = extMap[mimeType] || mimeType.split("/")[1] || "bin";
    const path = `cloud_${Date.now()}_${mediaId.slice(-8)}.${ext}`;

    // 4. Upload pro Storage
    const { error } = await supabase.storage.from("whatsapp-media").upload(path, fileBlob, { contentType: mimeType });
    if (error) {
      console.error(`[Cloud Webhook] Storage upload failed:`, error.message);
      return null;
    }

    const { data: urlData } = supabase.storage.from("whatsapp-media").getPublicUrl(path);
    console.log(`[Cloud Webhook] Media stored: ${urlData.publicUrl}`);
    return urlData.publicUrl;
  } catch (err: any) {
    console.error(`[Cloud Webhook] Error downloading media:`, err.message);
    return null;
  }
}

async function getOfficialInstance(supabase: any): Promise<{ id: string; tenant_id: string | null } | null> {
  const { data } = await supabase
    .from("whatsapp_instances")
    .select("id, tenant_id")
    .eq("name", "IAP - OFICIAL")
    .limit(1)
    .maybeSingle();
  return data ? { id: data.id, tenant_id: data.tenant_id ?? null } : null;
}
