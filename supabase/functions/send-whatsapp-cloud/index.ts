import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";
import { getIntegrationKey, requireIntegrationKey } from "../_shared/config.ts";

import { getCaller, deny, callerCanTouchLead } from "../_shared/auth.ts";
/**
 * WhatsApp Cloud API — Envio de mensagens
 *
 * Suporta 2 modos:
 * 1. Template (primeiro contato) — action: "send_template"
 * 2. Texto livre (session, após lead responder) — action: "send_text"
 *
 * Uso pelo ai-sales-agent:
 * - Step 0 (primeiro contato): send_template
 * - Conversação normal: send_text
 */

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

// Config lida do banco (tabela `config`, via UI /configuracoes > Integrações).
// NUNCA hardcode valores — use getIntegrationKey.
interface CloudApiCfg {
  token: string;
  phoneNumberId: string;
  geminiKey: string | null;
  graphUrl: string;
}

async function loadCfg(supabase: any, tenantId?: string | null, phoneNumberIdOverride?: string | null): Promise<CloudApiCfg> {
  const token = await requireIntegrationKey(supabase, "WHATSAPP_CLOUD_TOKEN", tenantId);
  const phoneNumberId = phoneNumberIdOverride || await requireIntegrationKey(supabase, "WHATSAPP_PHONE_NUMBER_ID", tenantId);
  const geminiKey = await getIntegrationKey(supabase, "GEMINI_API_KEY", tenantId);
  return {
    token,
    phoneNumberId,
    geminiKey,
    graphUrl: `https://graph.facebook.com/v22.0/${phoneNumberId}/messages`,
  };
}

/**
 * MAIS DE UM NÚMERO OFICIAL na mesma conta (27/11/2026: número de tráfego "Nina atendimentos" além do
 * IAP - OFICIAL). A resposta sai pelo número em que o cliente falou: instance_id explícito → instância da
 * mensagem (typing) → instância da ÚLTIMA mensagem recebida desse telefone → padrão (config
 * WHATSAPP_PHONE_NUMBER_ID). Quem só falou com o número principal continua exatamente como antes.
 */
async function resolveSender(
  supabase: any, opts: { instanceId?: string | null; messageId?: string | null; phone?: string | null },
): Promise<{ instanceId: string | null; phoneNumberId: string | null }> {
  const pick = async (id: string | null | undefined) => {
    if (!id) return null;
    const { data } = await supabase.from("whatsapp_instances").select("id, provider, metadata, phone_number_id").eq("id", id).maybeSingle();
    const pn = data?.provider === "meta_cloud" ? String(data?.metadata?.phone_number_id || data?.phone_number_id || "") : "";
    return pn ? { instanceId: data.id as string, phoneNumberId: pn } : null;
  };
  try {
    const explicit = await pick(opts.instanceId);
    if (explicit) return explicit;
    if (opts.messageId) {
      const { data: m } = await supabase.from("whatsapp_messages").select("instance_id").eq("message_id", opts.messageId).maybeSingle();
      const byMsg = await pick(m?.instance_id);
      if (byMsg) return byMsg;
    }
    const digits = String(opts.phone || "").replace(/\D/g, "");
    if (digits.length >= 10) {
      const jid = `${digits.startsWith("55") ? digits : `55${digits}`}@s.whatsapp.net`;
      const { data: last } = await supabase.from("whatsapp_messages").select("instance_id")
        .eq("remote_jid", jid).eq("is_from_me", false).not("instance_id", "is", null)
        .order("created_at", { ascending: false }).limit(1).maybeSingle();
      const byLast = await pick(last?.instance_id);
      if (byLast) return byLast;
    }
  } catch (e) {
    console.error("[Cloud API] resolveSender:", (e as Error).message);
  }
  return { instanceId: null, phoneNumberId: null };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }
  // Pente fino 16/10: a anon key (pública no front) passava no gateway e mandava mensagem pelo
  // número oficial. Agora: service/interno (funções, crons) ou usuário logado — e usuário só
  // envia pra lead da própria loja (superadmin passa).
  const caller = await getCaller(req);
  if (!caller.ok) return deny();

  try {
    const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);
    const body = await req.json();
    const { action, phone, lead_id, sent_by, sent_by_name, tenant_id: bodyTenantId } = body;

    // "digitando..." (23/10): marca a mensagem do cliente como lida e mostra "digitando" até
    // a resposta sair (a Meta apaga sozinha em 25 s ou quando a mensagem chega). Só interno.
    if (action === "typing") {
      if (caller.user && !caller.user.superadmin) return deny("só interno", 403);
      if (!body.message_id) return jsonRes({ error: "message_id required" }, 400);
      const snd = await resolveSender(supabase, { instanceId: body.instance_id, messageId: body.message_id });
      const cfg = await loadCfg(supabase, bodyTenantId ?? null, snd.phoneNumberId);
      const r = await callCloudAPI({ messaging_product: "whatsapp", status: "read", message_id: body.message_id, typing_indicator: { type: "text" } }, cfg);
      return jsonRes({ success: r.ok, ...(r.ok ? {} : { error: r.data?.error?.message || "typing falhou" }) });
    }

    if (!phone) {
      return jsonRes({ error: "phone required" }, 400);
    }
    if (caller.user && !caller.user.superadmin) {
      if (bodyTenantId && bodyTenantId !== caller.user.tenantId) return deny("tenant de outra loja", 403);
      if (lead_id && !(await callerCanTouchLead(caller, lead_id))) return deny("lead de outra loja", 403);
      if (!lead_id) {
        // sem lead: o número precisa ser de um lead da loja do usuário
        const { count } = await supabase.from("leads").select("id", { count: "exact", head: true }).eq("tenant_id", caller.user.tenantId).ilike("phone", `%${String(phone).replace(/\D/g, "").slice(-8)}`);
        if (!count) return deny("número não é de um lead da sua loja", 403);
      }
    }

    // Resolver tenant: tenant_id do body (agente passa) → tenant do lead → global.
    // As chaves WhatsApp Cloud são DO tenant (cada loja paga as próprias).
    let tenantId: string | null = bodyTenantId ?? null;
    if (!tenantId && lead_id) {
      const { data: lead } = await supabase
        .from("leads")
        .select("tenant_id")
        .eq("id", lead_id)
        .maybeSingle();
      tenantId = lead?.tenant_id ?? null;
    }
    // Normalizar telefone
    const cleanPhone = phone.replace(/\D/g, "");
    const formattedPhone = cleanPhone.startsWith("55") ? cleanPhone : `55${cleanPhone}`;

    // Número de saída: o mesmo em que o cliente falou (ver resolveSender); senão o padrão
    const sender = await resolveSender(supabase, { instanceId: body.instance_id, phone: formattedPhone });
    const cfg = await loadCfg(supabase, tenantId, sender.phoneNumberId);
    const instanceId = sender.instanceId || await getOfficialInstanceId(supabase);

    let result;

    switch (action) {
      case "send_template":
        result = await sendTemplate(body, formattedPhone, cfg, supabase);
        break;

      case "send_text":
        result = await sendText(body, formattedPhone, cfg);
        break;

      case "send_image":
        result = await sendMedia(body, formattedPhone, "image", cfg);
        break;

      case "send_document":
        result = await sendMedia(body, formattedPhone, "document", cfg);
        break;

      case "send_audio":
        result = await sendMedia(body, formattedPhone, "audio", cfg, supabase);
        break;

      case "send_buttons":
        // Botões de resposta rápida (até 3) — mensagem de pausa do follow-up automático.
        // Free-form: precisa da janela de 24h; fora dela, template com QUICK_REPLY (pausa_conversa).
        result = await sendButtons(body, formattedPhone, cfg);
        break;

      case "send_call_permission":
        // Pedido de permissão pra LIGAR (Meta: 1 por 24h, 2 por 7 dias; vale 7 dias).
        // Free-form = precisa da janela de 24h aberta; fora dela, template aprovado.
        result = await sendCallPermission(body, formattedPhone, cfg);
        break;

      case "send_video":
        result = await sendMedia(body, formattedPhone, "video", cfg);
        break;

      default:
        // Default: se tem template_name → template, senão → text
        if (body.template_name) {
          result = await sendTemplate(body, formattedPhone, cfg, supabase);
        } else if (body.text || body.message) {
          result = await sendText(body, formattedPhone, cfg);
        } else {
          return jsonRes({ error: "action required (send_template, send_text)" }, 400);
        }
    }

    if (!result.ok) {
      console.error("[Cloud API] Error:", JSON.stringify(result.data));
      return jsonRes({ error: result.data.error?.message || "Failed to send", details: result.data }, 500);
    }

    const messageId = result.data.messages?.[0]?.id;
    console.log(`[Cloud API] Sent! Message ID: ${messageId}`);

    // Salvar mensagem no banco
    if (lead_id && instanceId) {
      await supabase.from("whatsapp_messages").insert({
        instance_id: instanceId,
        remote_jid: `${formattedPhone}@s.whatsapp.net`,
        message_id: messageId || `cloud_${Date.now()}`,
        message_type: result.messageType || "Conversation",
        content: result.content,
        media_url: result.extraMeta?.media_url || null,
        is_from_me: true,
        sent_at: new Date().toISOString(),
        lead_id,
        // tenant_id explícito — senão a msg some do inbox (filtrado por tenant via RLS).
        ...(tenantId ? { tenant_id: tenantId } : {}),
        metadata: { sent_by: sent_by || "ai_agent", sent_by_name: sent_by_name || null, cloud_api: true, ...(result.extraMeta || {}) },
      });
    }

    return jsonRes({ success: true, message_id: messageId });
  } catch (err: any) {
    console.error("[Cloud API] Error:", err.message);
    return jsonRes({ error: err.message }, 500);
  }
});

// ==================== SMART NAME NORMALIZATION ====================

async function smartNormalizeName(name: string, cfg: CloudApiCfg, leadId?: string): Promise<string> {
  if (!name || name.trim().length < 2) return '';
  if (!cfg.geminiKey) return name.split(' ')[0]; // Sem API key, pega primeiro trecho

  try {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${cfg.geminiKey}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{ parts: [{ text: `Extraia o primeiro nome REAL de uma pessoa a partir deste texto: "${name}".
Regras:
- Se parece um username de rede social (ex: "eliasrafaelrocha"), separe as palavras e retorne só o primeiro nome capitalizado (ex: "Elias")
- Se é um número de telefone ou texto sem nome, retorne exatamente: INVALIDO
- Se tem nome e sobrenome grudado (ex: "joaosilva"), separe e retorne só o primeiro nome capitalizado (ex: "João")
- Se contém "|" ou bio de rede social (ex: "Frank Costa | IA para Negócios"), extraia só o primeiro nome (ex: "Frank")
- Se o texto é um placeholder genérico como "Visitante", "Usuário", "Lead", "Cliente", "Teste", "Test", "Admin", retorne: INVALIDO
- Retorne APENAS o primeiro nome, nada mais. Sem explicação.` }] }],
          generationConfig: { temperature: 0, maxOutputTokens: 20 },
        }),
      }
    );
    const data = await res.json();
    const result = data.candidates?.[0]?.content?.parts?.[0]?.text?.trim() || '';

    // Rejeitar variações de INVALIDO (com/sem acento, maiúsculo/minúsculo)
    const resultUpper = result.toUpperCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    if (resultUpper === 'INVALIDO' || result.length < 2 || result.length > 30) return '';

    const cleanName = result.replace(/[^a-zA-ZÀ-ÿ\s]/g, '').trim();
    if (!cleanName || cleanName.length < 2) return '';

    // Rejeitar placeholders que passaram pelo Gemini
    const blacklist = ['invalido', 'visitante', 'teste', 'test', 'admin', 'usuario', 'lead', 'cliente', 'unknown', 'undefined', 'null'];
    if (blacklist.includes(cleanName.toLowerCase())) return '';

    console.log(`[Cloud API] Name normalized: "${name}" → "${cleanName}"`);

    // Atualizar o lead no banco com o nome limpo (se tiver leadId)
    if (leadId && cleanName) {
      const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);
      await supabase.from('leads').update({ name: cleanName }).eq('id', leadId);
      console.log(`[Cloud API] Lead ${leadId} name updated to "${cleanName}"`);
    }

    return cleanName;
  } catch (err: any) {
    console.error("[Cloud API] Name normalization error:", err.message);
    return '';
  }
}

// ==================== SEND TEMPLATE ====================

async function sendTemplate(body: any, phone: string, cfg: CloudApiCfg, supabase?: any) {
  const { template_name, template_params, template_language, lead_id } = body;
  const templateName = template_name || "primeiro_contato_qualificacao";
  const languageCode = template_language || "pt_BR";

  // Sempre normalizar nome via IA — extrai primeiro nome real de qualquer input
  if (template_params && template_params.length > 0) {
    const normalized = await smartNormalizeName(template_params[0], cfg, lead_id);
    template_params[0] = normalized || 'tudo bem';
    console.log(`[Cloud API] Template param[0]: "${template_params[0]}"`);
  }

  const payload: any = {
    messaging_product: "whatsapp",
    to: phone,
    type: "template",
    template: {
      name: templateName,
      language: { code: languageCode },
    },
  };

  if (template_params && template_params.length > 0) {
    payload.template.components = [{
      type: "body",
      parameters: template_params.map((p: string) => ({ type: "text", text: p })),
    }];
  }

  const response = await callCloudAPI(payload, cfg);
  const content = supabase ? await buildTemplateText(supabase, templateName, template_params) : `[Template: ${templateName}]`;

  return {
    ok: response.ok,
    data: response.data,
    content,
    messageType: "template",
    extraMeta: { template_name: templateName },
  };
}

// ==================== SEND TEXT ====================

async function sendText(body: any, phone: string, cfg: CloudApiCfg) {
  const text = body.text || body.message;
  if (!text) throw new Error("text/message required");

  const payload = {
    messaging_product: "whatsapp",
    to: phone,
    type: "text",
    text: { body: text },
  };

  const response = await callCloudAPI(payload, cfg);

  return {
    ok: response.ok,
    data: response.data,
    content: text,
    messageType: "Conversation",
  };
}

// ==================== REPLY BUTTONS ====================

async function sendButtons(body: any, phone: string, cfg: CloudApiCfg) {
  const text = String(body.text || "").slice(0, 1024);
  const buttons = (Array.isArray(body.buttons) ? body.buttons : []).slice(0, 3)
    .map((b: any, i: number) => ({ type: "reply", reply: { id: String(b.id || `btn_${i + 1}`).slice(0, 256), title: String(b.title || "").slice(0, 20) } }))
    .filter((b: any) => b.reply.title);
  if (!text || !buttons.length) throw new Error("text e buttons (1–3) são obrigatórios");
  const payload = {
    messaging_product: "whatsapp",
    recipient_type: "individual",
    to: phone,
    type: "interactive",
    interactive: { type: "button", body: { text }, action: { buttons } },
  };
  const response = await callCloudAPI(payload, cfg);
  return {
    ok: response.ok, data: response.data,
    content: `${text}\n${buttons.map((b: any) => `[${b.reply.title}]`).join(" ")}`,
    messageType: "interactive", extraMeta: { buttons: buttons.map((b: any) => b.reply) },
  };
}

// ==================== CALL PERMISSION REQUEST ====================

async function sendCallPermission(body: any, phone: string, cfg: CloudApiCfg) {
  const text = String(body.text || "Podemos te ligar? É só tocar em permitir.").slice(0, 1024);
  const payload = {
    messaging_product: "whatsapp",
    recipient_type: "individual",
    to: phone,
    type: "interactive",
    interactive: { type: "call_permission_request", action: { name: "call_permission_request" }, body: { text } },
  };
  const response = await callCloudAPI(payload, cfg);
  return { ok: response.ok, data: response.data, content: `📞 ${text}`, messageType: "call_permission_request", extraMeta: { call_permission_request: true } };
}

// ==================== SEND MEDIA ====================

async function sendMedia(body: any, phone: string, type: "image" | "document" | "audio" | "video", cfg: CloudApiCfg, supabase?: any) {
  const { media_url, caption, filename } = body;
  if (!media_url) throw new Error("media_url required");

  // Áudio: upload via Media API pra garantir formato nativo WhatsApp
  if (type === "audio") {
    return await sendAudioViaUpload(media_url, phone, cfg, caption, supabase);
  }

  const mediaObj: any = { link: media_url };
  if (caption) mediaObj.caption = caption;
  if (filename && type === "document") mediaObj.filename = filename;

  const payload = {
    messaging_product: "whatsapp",
    to: phone,
    type,
    [type]: mediaObj,
  };

  const response = await callCloudAPI(payload, cfg);

  return {
    ok: response.ok,
    data: response.data,
    content: caption || `[${type === "image" ? "Imagem" : "Documento"}]`,
    messageType: type,
    extraMeta: { media_url },
  };
}

// ==================== SEND AUDIO VIA MEDIA UPLOAD ====================

/** Bucket privado → a URL "pública" não baixa por fetch; extrai bucket/path pra baixar via service role. */
function parseStorageUrl(url: string): { bucket: string; path: string } | null {
  const m = String(url).match(/\/storage\/v1\/object\/(?:public|sign)\/([^/]+)\/(.+)/);
  if (!m) return null;
  return { bucket: m[1], path: decodeURIComponent(m[2].split("?")[0]) };
}

async function sendAudioViaUpload(audioUrl: string, phone: string, cfg: CloudApiCfg, caption?: string, supabase?: any) {
  // 1. Baixar o áudio do Storage. `whatsapp-media` é PRIVADO (policies: authenticated/service
  //    role) — o fetch anônimo na URL pública dá 400. Baixa pelo service role quando é do nosso storage.
  let audioBuffer: ArrayBuffer;
  let contentType = "audio/ogg";
  const st = parseStorageUrl(audioUrl);
  if (st && supabase) {
    const { data, error } = await supabase.storage.from(st.bucket).download(st.path);
    if (error || !data) throw new Error(`Falha ao baixar áudio do storage (${st.bucket}/${st.path}): ${error?.message || "vazio"}`);
    audioBuffer = await data.arrayBuffer();
    contentType = data.type || "audio/ogg";
  } else {
    const audioRes = await fetch(audioUrl);
    if (!audioRes.ok) throw new Error("Falha ao baixar áudio do storage");
    audioBuffer = await audioRes.arrayBuffer();
    contentType = audioRes.headers.get("content-type") || "audio/ogg";
  }

  // 2. Upload via Media API (multipart/form-data manual)
  const boundary = `----FormBoundary${Date.now()}`;
  // Tipos que a Meta aceita: audio/ogg (só OPUS mono), audio/mpeg, audio/mp4, audio/aac, audio/amr
  const base = contentType.split(";")[0].trim().toLowerCase();
  const mimeType = base.includes("ogg") ? "audio/ogg; codecs=opus" : base || "audio/mpeg";
  const filename = base.includes("ogg") ? "audio.ogg"
    : base === "audio/mpeg" || base === "audio/mp3" ? "audio.mp3"
    : base === "audio/mp4" || base === "audio/m4a" ? "audio.m4a"
    : base === "audio/aac" ? "audio.aac"
    : base === "audio/amr" ? "audio.amr"
    : "audio.webm";

  // Construir body multipart manualmente (Deno edge runtime não suporta FormData com Blob).
  // ATENÇÃO: cada parte precisa de uma LINHA EM BRANCO (\r\n\r\n) entre os cabeçalhos e o
  // conteúdo. Faltava essa linha antes dos bytes do arquivo → a Meta lia o começo do áudio
  // como cabeçalho, o arquivo chegava corrompido e a entrega falhava com 131053
  // ("on processing it is of type application/octet-stream").
  const header =
    `--${boundary}\r\n` +
    `Content-Disposition: form-data; name="messaging_product"\r\n\r\n` +
    `whatsapp\r\n` +
    `--${boundary}\r\n` +
    `Content-Disposition: form-data; name="type"\r\n\r\n` +
    `${mimeType}\r\n` +
    `--${boundary}\r\n` +
    `Content-Disposition: form-data; name="file"; filename="${filename}"\r\n` +
    `Content-Type: ${mimeType}\r\n\r\n`;

  const footer = `\r\n--${boundary}--\r\n`;
  const headerBytes = new TextEncoder().encode(header);
  const footerBytes = new TextEncoder().encode(footer);
  const body = new Uint8Array(headerBytes.length + audioBuffer.byteLength + footerBytes.length);
  body.set(headerBytes, 0);
  body.set(new Uint8Array(audioBuffer), headerBytes.length);
  body.set(footerBytes, headerBytes.length + audioBuffer.byteLength);

  const uploadUrl = `https://graph.facebook.com/v22.0/${cfg.phoneNumberId}/media`;
  const uploadRes = await fetch(uploadUrl, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${cfg.token}`,
      "Content-Type": `multipart/form-data; boundary=${boundary}`,
    },
    body,
  });

  const uploadData = await uploadRes.json();
  if (!uploadRes.ok || !uploadData.id) {
    console.error("[Cloud API] Media upload failed:", JSON.stringify(uploadData));
    // Fallback: tentar via link direto
    console.log("[Cloud API] Trying link fallback...");
    const payload = {
      messaging_product: "whatsapp",
      to: phone,
      type: "audio",
      audio: { link: audioUrl },
    };
    const response = await callCloudAPI(payload, cfg);
    return {
      ok: response.ok,
      data: response.data,
      content: caption || "[Áudio]",
      messageType: "audio",
      extraMeta: { media_url: audioUrl },
    };
  }

  const mediaId = uploadData.id;
  console.log(`[Cloud API] Audio uploaded, media_id: ${mediaId}`);

  // 3. Enviar mensagem de áudio com media_id
  const payload = {
    messaging_product: "whatsapp",
    to: phone,
    type: "audio",
    audio: { id: mediaId },
  };

  const response = await callCloudAPI(payload, cfg);

  return {
    ok: response.ok,
    data: response.data,
    content: caption || "[Áudio]",
    messageType: "audio",
    extraMeta: { media_url: audioUrl, media_id: mediaId },
  };
}

// ==================== CALL CLOUD API ====================

async function callCloudAPI(payload: any, cfg: CloudApiCfg): Promise<{ ok: boolean; data: any }> {
  const response = await fetch(cfg.graphUrl, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${cfg.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
  });

  const data = await response.json();
  return { ok: response.ok, data };
}

// ==================== HELPERS ====================

async function getOfficialInstanceId(supabase: any): Promise<string | null> {
  const { data } = await supabase
    .from("whatsapp_instances")
    .select("id")
    .eq("name", "IAP - OFICIAL")
    .limit(1)
    .maybeSingle();
  return data?.id || null;
}

async function buildTemplateText(supabase: any, templateName: string, params?: string[]): Promise<string> {
  // Buscar texto da tabela sincronizada com a Meta (fonte única de verdade).
  // O corpo vive em components[].BODY.text.
  const { data: tpl } = await supabase
    .from('whatsapp_cloud_templates')
    .select('components')
    .eq('name', templateName)
    .maybeSingle();

  const bodyComponent = (tpl?.components || []).find((c: any) => c?.type === 'BODY');
  let text = bodyComponent?.text || `[Template: ${templateName}]`;
  if (params) {
    params.forEach((p, i) => {
      text = text.replace(`{{${i + 1}}}`, p);
    });
  }
  return text;
}

function jsonRes(data: any, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}
