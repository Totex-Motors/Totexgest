// ============================================================================
// REPASSE RELAY — núcleo compartilhado
//
// Pega o carro postado no grupo de repasse (texto e/ou foto), reescreve no tom
// da TOTEX com a margem embutida e reposta no grupo da comunidade via UAZAPI.
//
// Contas feitas AQUI (nunca pela IA):
//   preço final       = preço de venda de origem + margem
//   "abaixo da FIPE"   = valor original do desconto − margem
//                        (ou, sem esse número, FIPE − preço final)
//
// A IA só escreve o texto e marca os lugares com {{PRECO}} e {{ABAIXO}}, além de
// trocar o nome da loja de origem pela assinatura e remover telefone, @, autoria
// das fotos, forma de pagamento/faturamento etc.
//
// Regra inviolável respeitada: o alvo é SEMPRE um grupo (@g.us).
// ============================================================================

import { getIntegrationKey } from "./config.ts";
import { matchDemand } from "./community.ts";
import { uazapiTargetAllowed } from "./wa-policy.ts";

// deno-lint-ignore no-explicit-any
type Sb = any;

const ANTHROPIC_VERSION = "2023-06-01";
const MIN_TEXT_LEN = 15; // ignora "boa tarde", figurinha, etc.
// Grupos em que a foto chega SOZINHA e o texto do carro vem logo depois (ex.: SELETIVA CAR):
// a foto sem legenda fica guardada e é usada no post do texto que chegar até X min depois.
const FOTO_SEM_LEGENDA = "foto sem legenda";
const FOTO_JANELA_MS = 3 * 60_000;

const VOICES: Record<string, string> = {
  equilibrado:
    "profissional mas caloroso, com um leve toque de urgência sem exagero. Passa segurança e ao mesmo tempo empolgação de bom negócio.",
  vendedor:
    "animado e empolgado, gera vontade de correr, usa urgência real ('vai rápido'), mais emojis, energia de vendedor de pátio — sem apelar.",
  consultor:
    "direto, confiável e profissional, foco no bom negócio e na credibilidade, poucos emojis, transmite seriedade.",
  descolado:
    "informal e próximo, papo de amigo que entende de carro, leve, sem gírias forçadas.",
};

export interface RelayInput {
  instanceId: string;
  tenantId: string | null;
  groupJid: string;        // grupo de ORIGEM (repasse) de onde veio a mensagem
  messageId: string;
  text: string;
  messageType?: string;    // ImageMessage / VideoMessage / text ...
  senderName?: string;
}

interface RelayConfig {
  id: string;
  code?: string | null;          // código do grupo de repasse (R1, R2…), gerado no banco
  tenant_id: string | null;
  instance_id: string;
  source_group_jid: string;
  target_group_jid: string;
  margin: number;
  /** Margem por faixa do preço anunciado no grupo de origem. Sem faixas, vale a `margin` fixa. */
  margin_tiers?: MarginTier[] | null;
  voice: string;
  signature: string;
  model: string;
  min_source_price: number | null;
  max_source_price: number | null;
  post_without_price: boolean;
  active: boolean;
  /** true = o grupo só alimenta a busca das encomendas: o carro é lido e catalogado, mas NÃO é repostado na comunidade. */
  so_busca?: boolean | null;
}

interface TransformResult {
  modelo: string | null;
  precoOriginal: number | null;   // preço de VENDA de origem (não a FIPE)
  fipe: number | null;            // valor FIPE, se citado
  abaixoOriginal: number | null;  // "X abaixo da FIPE" citado (número), se houver
  post: string;                   // texto com tokens {{PRECO}} e {{ABAIXO}}
}

interface Rendered {
  orig: number | null;
  /** Margem aplicada neste carro (a da faixa do preço de origem). */
  margin: number;
  final: number | null;
  abaixoFinal: number | null;
  post: string;
}

/** Uma faixa de margem: vale até o preço `ate` (inclusive); `ate: null` = "acima disso". */
export interface MarginTier { ate: number | null; margem: number }

/**
 * Margem do carro pelo preço anunciado no grupo de origem.
 * Ex. (02/12/2026): até R$ 120 mil → R$ 5 mil; até R$ 200 mil → R$ 8 mil; acima → R$ 10 mil.
 * Sem faixas cadastradas, ou sem preço no anúncio, vale a margem fixa do grupo.
 */
export function marginFor(config: { margin: number; margin_tiers?: MarginTier[] | null }, precoOrigem: number | null): number {
  const fixa = Number(config.margin || 0);
  const tiers = (Array.isArray(config.margin_tiers) ? config.margin_tiers : [])
    .map((t) => ({ ate: t?.ate == null ? null : Number(t.ate), margem: Number(t?.margem) }))
    .filter((t) => Number.isFinite(t.margem) && t.margem >= 0 && (t.ate === null || (Number.isFinite(t.ate) && t.ate > 0)))
    .sort((a, b) => (a.ate ?? Infinity) - (b.ate ?? Infinity));
  if (!tiers.length || precoOrigem == null || !(precoOrigem > 0)) return fixa;
  const faixa = tiers.find((t) => t.ate === null || precoOrigem <= t.ate);
  // preço acima da última faixa com teto e sem faixa "acima disso": usa a última
  return (faixa ?? tiers[tiers.length - 1]).margem;
}

const brl = (n: number) =>
  new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL", maximumFractionDigits: 0 }).format(n);

/**
 * Referência do post: "<código do grupo>-<ddmm>-<hhmm>" no horário de Brasília (ex.: R2-1111-1432 =
 * grupo R2, postado em 11/11 às 14:32). Vai no rodapé do post e em repasse_relay_posts.ref_code, pra
 * saber de qual grupo de repasse veio e quando foi postado sem revelar nada pro cliente.
 */
export function repasseRef(code: string | null | undefined, when: Date = new Date()): string {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("pt-BR", {
      timeZone: "America/Sao_Paulo", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false,
    }).formatToParts(when).map((x) => [x.type, x.value]),
  );
  const hh = p.hour === "24" ? "00" : p.hour;
  return `${(code || "R").toUpperCase()}-${p.day}${p.month}-${hh}${p.minute}`;
}

/**
 * Grava a linha do log com a Ref. antes do envio (status "error"/"enviando…", sobrescrita pelo
 * logPost no fim). Devolve a Ref. reservada, ou null se a mesma mensagem já está sendo processada.
 */
async function reserveRef(sb: Sb, config: RelayConfig, input: RelayInput, modelo: string | null): Promise<string | null> {
  const base = repasseRef(config.code);
  for (let i = 1; i <= 30; i++) {
    const ref = i === 1 ? base : `${base}-${i}`;
    const { error } = await sb.from("repasse_relay_posts").insert({
      tenant_id: config.tenant_id ?? input.tenantId ?? null,
      config_id: config.id,
      instance_id: config.instance_id,
      source_message_id: input.messageId,
      source_text: (input.text || "").slice(0, 4000),
      target_group_jid: config.target_group_jid,
      status: "error",
      error: "enviando…",
      modelo,
      ref_code: ref,
    });
    if (!error) return ref;
    const msg = `${error.message || ""} ${error.details || ""}`;
    if (error.code === "23505" && /ref/i.test(msg)) continue;          // Ref. ocupada → próxima
    if (error.code === "23505") return null;                            // mesma mensagem em paralelo
    console.warn("[repasse-relay] reserva da Ref. falhou, seguindo sem trava:", error.message);
    return i === 1 ? base : `${base}-${i}`;
  }
  return `${base}-${Date.now() % 1000}`;
}

function withRef(post: string, ref: string): string {
  return `${post.trim()}\n\nRef. ${ref}`;
}

function isImage(messageType?: string): boolean {
  return /image/i.test(String(messageType || ""));
}

/**
 * Retorna true se a mensagem veio de um grupo de repasse configurado (ou seja,
 * o webhook deve parar aqui e NÃO tratar como ticket). Retorna false se não há
 * config ativa pra esse grupo/instância — o fluxo normal segue.
 */
export async function maybeRelayRepasse(sb: Sb, input: RelayInput): Promise<boolean> {
  const jid = normalizeJid(input.groupJid);
  if (!jid) return false;

  const { data: configs, error } = await sb
    .from("repasse_relay_config")
    .select("*")
    .eq("instance_id", input.instanceId)
    .eq("active", true);
  if (error) {
    console.error("[repasse-relay] erro ao carregar config:", error.message);
    return false;
  }
  const config = (configs as RelayConfig[] | null)?.find(
    (c) => normalizeJid(c.source_group_jid) === jid,
  );
  if (!config) return false; // não é grupo de repasse monitorado

  // Daqui pra frente É repasse: qualquer saída retorna true pra o webhook parar.
  try {
    await relayOne(sb, config, input);
  } catch (e) {
    console.error("[repasse-relay] falha:", (e as Error).message);
    await logPost(sb, config, input, { status: "error", error: (e as Error).message });
  }
  return true;
}

/**
 * Gera o post SEM enviar nem gravar — pra um botão "Testar" na UI. Usa a config
 * ativa da instância + grupo de origem informados.
 */
export async function previewRepasse(
  sb: Sb,
  args: { instanceId: string; sourceGroupJid: string; text: string; tenantId?: string | null },
): Promise<{
  modelo: string | null;
  precoOriginal: number | null;
  margem: number;
  precoFinal: number | null;
  abaixoFinal: number | null;
  post: string;
  targetGroupJid: string;
}> {
  const jid = normalizeJid(args.sourceGroupJid);
  const { data: configs } = await sb
    .from("repasse_relay_config")
    .select("*")
    .eq("instance_id", args.instanceId)
    .eq("active", true);
  const config = (configs as RelayConfig[] | null)?.find((c) => normalizeJid(c.source_group_jid) === jid);
  if (!config) throw new Error("nenhuma config ativa pra essa instância + grupo de origem");

  const anthropicKey = await getIntegrationKey(sb, "ANTHROPIC_API_KEY", config.tenant_id ?? args.tenantId);
  if (!anthropicKey) throw new Error("ANTHROPIC_API_KEY não configurada");

  const t = await transform(anthropicKey, config, (args.text || "").trim());
  const r = render(config, t);
  return {
    modelo: t.modelo,
    precoOriginal: r.orig,
    margem: r.margin,
    precoFinal: r.final,
    abaixoFinal: r.abaixoFinal,
    post: withRef(r.post, repasseRef(config.code)),
    targetGroupJid: config.target_group_jid,
  };
}

/**
 * Anúncio pronto de um carro do repasse com uma margem FIXA (grupo de encomenda dos vendedores).
 * Mesmas regras do post da comunidade (sem origem, sem contato, sem preço original). Não envia nem
 * grava. O preço de origem é o já catalogado (o mesmo que o gestor vê), não o que a IA releu.
 */
export async function anuncioRepasse(
  sb: Sb,
  args: { configId: string; sourceText: string; precoOrigem: number; margem: number; tenantId?: string | null },
): Promise<{ post: string; precoFinal: number } | null> {
  const texto = (args.sourceText || "").trim();
  if (!texto || !(args.precoOrigem > 0)) return null;
  const { data: config } = await sb.from("repasse_relay_config").select("*").eq("id", args.configId).maybeSingle();
  if (!config) return null;
  const anthropicKey = await getIntegrationKey(sb, "ANTHROPIC_API_KEY", config.tenant_id ?? args.tenantId);
  if (!anthropicKey) return null;
  const t = await transform(anthropicKey, config as RelayConfig, texto);
  t.precoOriginal = args.precoOrigem;
  const r = render({ ...(config as RelayConfig), margin: args.margem, margin_tiers: null }, t);
  if (r.final == null || !r.post) return null;
  return { post: r.post, precoFinal: r.final };
}

async function relayOne(sb: Sb, config: RelayConfig, input: RelayInput): Promise<void> {
  const text = (input.text || "").trim();

  // 1) Ruído / mensagens curtas. Foto sem legenda fica guardada pro texto que vier logo depois.
  if (text.length < MIN_TEXT_LEN) {
    await logPost(sb, config, input, {
      status: "skipped",
      skip_reason: isImage(input.messageType) ? FOTO_SEM_LEGENDA : "texto/legenda muito curto",
    });
    return;
  }

  // 2) Idempotência (não reposta a mesma mensagem)
  const { data: existing } = await sb
    .from("repasse_relay_posts")
    .select("id")
    .eq("config_id", config.id)
    .eq("source_message_id", input.messageId)
    .maybeSingle();
  if (existing) {
    console.log("[repasse-relay] já processado:", input.messageId);
    return;
  }

  // 3) Instância (credenciais + política)
  const { data: instance, error: instErr } = await sb
    .from("whatsapp_instances")
    .select("id, api_url, api_key, provider, group_only, tenant_id")
    .eq("id", config.instance_id)
    .single();
  if (instErr || !instance) throw new Error("instância não encontrada");
  const apiUrl = String(instance.api_url || "").replace(/\/$/, "");
  if (!apiUrl || !instance.api_key) throw new Error("instância sem credenciais UAZAPI");

  // 4) Transforma com o Claude
  const anthropicKey = await getIntegrationKey(sb, "ANTHROPIC_API_KEY", config.tenant_id ?? input.tenantId);
  if (!anthropicKey) throw new Error("ANTHROPIC_API_KEY não configurada");
  const t = await transform(anthropicKey, config, text);

  // 5) Preço + filtros (conta feita no código)
  // (grupo só de busca precisa do preço: sem ele não há o que mostrar numa encomenda)
  if (t.precoOriginal == null && (config.so_busca || !config.post_without_price)) {
    await logPost(sb, config, input, { status: "skipped", skip_reason: "sem preço claro", modelo: t.modelo });
    return;
  }
  if (t.precoOriginal != null && config.min_source_price != null && t.precoOriginal < config.min_source_price) {
    await logPost(sb, config, input, { status: "skipped", skip_reason: "abaixo do preço mínimo", modelo: t.modelo, preco_original: t.precoOriginal });
    return;
  }
  if (t.precoOriginal != null && config.max_source_price != null && t.precoOriginal > config.max_source_price) {
    await logPost(sb, config, input, { status: "skipped", skip_reason: "acima do preço máximo", modelo: t.modelo, preco_original: t.precoOriginal });
    return;
  }

  const r = render(config, t);
  // Ref. única por grupo: reserva a linha do log ANTES de postar (índice único config_id+ref_code).
  // Carros que chegam no mesmo minuto (álbum, várias mensagens juntas) ganham "-2", "-3"…
  const ref = await reserveRef(sb, config, input, t.modelo);
  if (!ref) return; // outra execução já está postando esta mesma mensagem
  r.post = withRef(r.post, ref);

  // 5b) Grupo SÓ DE BUSCA: cataloga (Ref. + preço final com a margem da faixa) e para aqui.
  //     Nada é enviado a grupo nenhum; a oferta aparece nas encomendas (_shared/encomendas.ts).
  if (config.so_busca) {
    await logPost(sb, config, input, {
      status: "catalogado",
      modelo: t.modelo,
      preco_original: r.orig,
      margem: r.margin,
      preco_final: r.final,
      post_text: null,
      ref_code: ref,
      error: null,
    });
    console.log("[repasse-relay] catalogado (só busca):", t.modelo, r.final != null ? brl(r.final) : "(sem preço)");
    return;
  }

  // 6) Política inviolável: alvo tem que ser grupo/canal
  const allowed = await uazapiTargetAllowed(
    sb,
    { id: instance.id, provider: instance.provider, group_only: instance.group_only },
    config.target_group_jid,
    "repasse-relay",
    r.post,
  );
  if (!allowed) throw new Error("política bloqueou o alvo (não é grupo/canal)");

  // 7) Posta no grupo da comunidade — com a FOTO REAL quando a origem for imagem, ou com a foto
  //    sem legenda que a mesma pessoa mandou logo antes do texto.
  let sentWithMedia = false;
  let photoId: string | null = isImage(input.messageType) ? input.messageId : null;
  let pendingPhotoRow: string | null = null;
  if (!photoId) {
    const pending = await findPendingPhoto(sb, config, input);
    if (pending) { photoId = pending.source_message_id; pendingPhotoRow = pending.id; }
  }
  if (photoId) {
    const link = await getMediaLink(apiUrl, instance.api_key, photoId);
    if (link) {
      const res = await fetch(`${apiUrl}/send/media`, {
        method: "POST",
        headers: { "Content-Type": "application/json", token: instance.api_key },
        body: JSON.stringify({ number: config.target_group_jid, type: "image", file: link, text: r.post }),
      });
      if (res.ok) sentWithMedia = true;
      else console.warn("[repasse-relay] send/media falhou, caindo pra texto:", res.status);
    }
  }
  if (!sentWithMedia) {
    const res = await fetch(`${apiUrl}/send/text`, {
      method: "POST",
      headers: { "Content-Type": "application/json", token: instance.api_key },
      body: JSON.stringify({ number: config.target_group_jid, text: r.post }),
    });
    if (!res.ok) {
      const raw = await res.text();
      throw new Error(`UAZAPI ${res.status}: ${raw.slice(0, 200)}`);
    }
  }

  // 8) Log
  await logPost(sb, config, input, {
    status: "posted",
    modelo: t.modelo,
    preco_original: r.orig,
    margem: r.margin,
    preco_final: r.final,
    post_text: r.post,
    ref_code: ref,
    error: null,
    photo_message_id: sentWithMedia ? photoId : null,
  });
  if (pendingPhotoRow && sentWithMedia) {
    await sb.from("repasse_relay_posts").update({ skip_reason: `foto usada no post ${ref}` }).eq("id", pendingPhotoRow);
  }
  console.log("[repasse-relay] postado:", t.modelo, r.final != null ? brl(r.final) : "(consultar)", sentWithMedia ? "(com foto)" : "(texto)");

  // 9) Casa com a demanda captada na comunidade (marca pra o time abordar)
  try {
    const n = await matchDemand(sb, config.tenant_id ?? input.tenantId, { modelo: t.modelo, precoFinal: r.final });
    if (n > 0) console.log(`[repasse-relay] casou com ${n} pedido(s) da comunidade`);
  } catch { /* match é best-effort */ }
}

// Aplica a margem e recalcula o "abaixo da FIPE"; substitui os tokens.
function render(config: RelayConfig, t: TransformResult): Rendered {
  const orig = typeof t.precoOriginal === "number" && t.precoOriginal > 0 ? t.precoOriginal : null;
  const margin = marginFor(config, orig);
  const final = orig != null ? orig + margin : null;

  // "abaixo da FIPE": usa o número citado − margem; senão FIPE − preço final.
  let abaixoFinal: number | null = null;
  if (typeof t.abaixoOriginal === "number" && t.abaixoOriginal > 0) {
    abaixoFinal = Math.max(0, t.abaixoOriginal - margin);
  } else if (typeof t.fipe === "number" && t.fipe > 0 && final != null) {
    abaixoFinal = Math.max(0, t.fipe - final);
  }

  let post = t.post
    .replace(/\{\{\s*PRECO\s*\}\}/g, final != null ? brl(final) : "(consultar)")
    .replace(/\{\{\s*ABAIXO\s*\}\}/g, abaixoFinal != null ? brl(abaixoFinal) : "");
  // Limpa sobras se o token de abaixo ficou vazio (ex: "R$  ABAIXO" → some a linha)
  post = post.replace(/^.*\bABAIXO DA (FIPE|TABELA)\b.*$\n?/im, (line) =>
    /R\$\s*\d/.test(line) ? line : "");
  return { orig, margin, final, abaixoFinal, post: post.trim() };
}

/** Foto sem legenda do mesmo grupo (e da mesma pessoa, quando dá pra saber) nos últimos minutos. */
async function findPendingPhoto(sb: Sb, config: RelayConfig, input: RelayInput): Promise<{ id: string; source_message_id: string } | null> {
  const q = sb.from("repasse_relay_posts")
    .select("id, source_message_id, sender")
    .eq("config_id", config.id)
    .eq("skip_reason", FOTO_SEM_LEGENDA)
    .gte("created_at", new Date(Date.now() - FOTO_JANELA_MS).toISOString())
    .order("created_at", { ascending: false })
    .limit(5);
  const { data } = await q;
  const rows = (data ?? []) as { id: string; source_message_id: string; sender: string | null }[];
  const sender = (input.senderName || "").trim();
  const mine = sender ? rows.find((r) => (r.sender || "").trim() === sender) : null;
  return mine ?? (rows.length > 0 && !sender ? rows[0] : null);
}

async function getMediaLink(apiUrl: string, token: string, messageId: string): Promise<string | null> {
  try {
    const res = await fetch(`${apiUrl}/message/download`, {
      method: "POST",
      headers: { "Content-Type": "application/json", token },
      body: JSON.stringify({ id: messageId, return_link: true }),
    });
    if (!res.ok) return null;
    const d = await res.json();
    return d.fileURL || d.FileURL || d.url || d.link || d.download_url || null;
  } catch {
    return null;
  }
}

async function transform(apiKey: string, config: RelayConfig, sourceText: string): Promise<TransformResult> {
  const voice = VOICES[config.voice] || VOICES.equilibrado;
  const system =
    `Você é o social media da ${config.signature}, uma revenda de carros. Recebo anúncios de um grupo de repasse e transformo cada um num post para a comunidade da loja.\n\n` +
    `REGRAS OBRIGATÓRIAS:\n` +
    `- O post é uma oportunidade da própria ${config.signature}. NÃO revele o preço original de repasse nem diga que veio de outro grupo.\n` +
    `- Troque QUALQUER nome/marca da loja de origem pela assinatura "${config.signature}" (ex.: "VALOR X MOTORS: ..." vira "VALOR ${config.signature}: {{PRECO}}").\n` +
    `- Onde entra o PREÇO DE VENDA final, escreva EXATAMENTE o token {{PRECO}} (uma vez, no destaque de preço).\n` +
    `- Se o anúncio disser algo como "X abaixo da FIPE/tabela", escreva o token {{ABAIXO}} no lugar desse número (o sistema recalcula, pois a margem reduz o desconto). Mantenha a palavra "ABAIXO DA FIPE"/"ABAIXO DA TABELA".\n` +
    `- REMOVA e NÃO inclua no post: número de telefone/WhatsApp, @arroba ou nome de contato, linha sobre autoria/edição das fotos (ex.: "fotos reais do veículo", "alterado o cenário", "padrão G5"), forma de pagamento (ex.: "paga na concessionária") e faturamento (ex.: "faturamento somente para PJ") — e qualquer linha parecida com essas.\n` +
    `- Mantenha os dados reais do carro (modelo, ano, km, opcionais, FIPE, laudo, localização). NÃO invente nada.\n` +
    `- Tom: ${voice}\n` +
    `- Formatação de WhatsApp: *asterisco* para negrito, emojis com moderação. Curto e escaneável.\n` +
    `- Termine com chamada pra ação e a assinatura: ${config.signature}. Português do Brasil.\n\n` +
    `Responda SOMENTE com um objeto JSON válido, sem texto fora dele:\n` +
    `{"modelo":"marca modelo ano","precoOriginal":<preço de VENDA pedido pela loja de origem, só dígitos em reais, ou null>,"fipe":<valor FIPE em reais ou null>,"abaixoOriginal":<número do "abaixo da fipe/tabela" citado, em reais, ou null>,"post":"o post com os tokens {{PRECO}} e (se houver) {{ABAIXO}}"}`;

  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": apiKey,
      "anthropic-version": ANTHROPIC_VERSION,
    },
    body: JSON.stringify({
      model: config.model || "claude-sonnet-4-6",
      max_tokens: 1024,
      system,
      messages: [{ role: "user", content: `TEXTO DO REPASSE:\n"""\n${sourceText}\n"""` }],
    }),
  });
  if (!res.ok) {
    const raw = await res.text();
    throw new Error(`Anthropic ${res.status}: ${raw.slice(0, 200)}`);
  }
  const data = await res.json();
  const raw = data?.content?.[0]?.text ?? "";
  const parsed = extractJson(raw);
  if (!parsed || typeof parsed.post !== "string") {
    throw new Error("resposta da IA sem JSON válido");
  }
  return {
    modelo: typeof parsed.modelo === "string" ? parsed.modelo : null,
    precoOriginal: typeof parsed.precoOriginal === "number" ? parsed.precoOriginal : null,
    fipe: typeof parsed.fipe === "number" ? parsed.fipe : null,
    abaixoOriginal: typeof parsed.abaixoOriginal === "number" ? parsed.abaixoOriginal : null,
    post: parsed.post,
  };
}

// Extrai o primeiro objeto JSON do texto (tolerante a cercas de código / prosa).
function extractJson(raw: string): any | null {
  if (!raw) return null;
  const fence = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const body = fence ? fence[1] : raw;
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) return null;
  try {
    return JSON.parse(body.slice(start, end + 1));
  } catch {
    return null;
  }
}

function normalizeJid(jid: string | null | undefined): string {
  return String(jid || "").trim().toLowerCase();
}

async function logPost(
  sb: Sb,
  config: RelayConfig,
  input: RelayInput,
  fields: Record<string, unknown>,
): Promise<void> {
  try {
    await sb.from("repasse_relay_posts").upsert(
      {
        tenant_id: config.tenant_id ?? input.tenantId ?? null,
        config_id: config.id,
        instance_id: config.instance_id,
        source_message_id: input.messageId,
        source_text: (input.text || "").slice(0, 4000),
        target_group_jid: config.target_group_jid,
        sender: input.senderName ?? null,
        message_type: input.messageType ?? null,
        ...fields,
      },
      { onConflict: "config_id,source_message_id" },
    );
  } catch (e) {
    console.warn("[repasse-relay] log falhou:", (e as Error).message);
  }
}
