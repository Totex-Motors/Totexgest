// ============================================================================
// ENCOMENDAS — grupo de compra/encomenda (Marco, 11/11/2026; pedido aberto em 15/12/2026)
//
// O TotexCar (instância UAZAPI, admin do grupo) lê cada mensagem do grupo de encomenda.
// Se for um PEDIDO de carro ("procuro Onix 2020 a 2022 até 70 mil", "Antônio quer um GWM
// Tank"), a IA extrai cliente, marca, modelo, faixa de ano e preço; o sistema busca no
// marketplace totexmotors.com (API pública) e:
//   - TEM o carro  → responde NO GRUPO citando o pedido, com o link de cada carro e, por
//                    último, a opção de REPASSE quando há (o repasse é consultado sempre);
//   - NÃO tem      → o pedido fica ABERTO (status sem_carro). Na resposta vão, nesta ordem:
//       1) carros PARECIDOS do nosso estoque (mesma faixa), pra tentar encaixar o cliente;
//       2) por último, a opção de REPASSE (ver abaixo).
// REPASSE no grupo de encomenda (17/12/2026): cada oferta sai como ANÚNCIO pronto (foto + texto),
// já com o preço do vendedor = preço de origem + margem fixa do grupo (encomenda_grupos.repasse_margem,
// padrão R$ 12 mil, igual pra todo carro). Nunca o grupo de origem, quem postou, o contato nem o preço
// de origem — isso vai só pro grupo do gestor. O vendedor passa a Ref. pro gestor pra fechar.
// Carro novo no repasse é casado NA HORA com os pedidos abertos (encomendasNovoRepasse, no webhook).
// Repasse: primeiro o que está na comunidade Abaixo da Tabela, e só ofertas de até 5 dias.
// De hora em hora (função encomendas-recheck) os pedidos abertos são repassados contra o
// estoque e o repasse; quando o carro chega, o aviso sai NO GRUPO citando o pedido.
//
// Regras: só posta em GRUPO (guarda uazapiTargetAllowed antes de todo /send); nunca fala
// em valor de troca/avaliação, taxa de juros nem escassez; a busca é feita no código
// (a IA só interpreta o pedido). Tabelas: encomenda_grupos (config) e encomenda_pedidos (log).
// ============================================================================

import { getIntegrationKey } from "./config.ts";
import { uazapiTargetAllowed } from "./wa-policy.ts";
import { anuncioRepasse } from "./repasse.ts";
import {
  anuncioVazaOrigem,
  janelaRepasseDias,
  margemEncomenda,
  matchRepasse,
  matchRepassePrioridade,
  pickSimilares,
  precoOrigemDoPost,
  precoParaEncomenda,
  titleMatches,
  type RepasseOferta,
  type RepassePost,
  type VeiculoEstoque,
} from "./encomendas-match.ts";

// deno-lint-ignore no-explicit-any
type Sb = any;

const ANTHROPIC_VERSION = "2023-06-01";
const DEFAULT_BASE = "https://totexmotors.com";
const MIN_TEXT_LEN = 8;
const MAX_RESPOSTAS_HORA = 30;
const RECHECK_LOTE = 40;          // pedidos abertos olhados por grupo a cada rodada
const RECHECK_MAX_AVISOS = 10;    // avisos postados por grupo a cada rodada

export interface EncomendaInput {
  instanceId: string;
  tenantId: string | null;
  groupJid: string;
  messageId: string;
  text: string;
  senderName?: string;
  senderPhone?: string;
}

interface GrupoConfig {
  id: string;
  tenant_id: string | null;
  instance_id: string;
  group_jid: string;
  group_name: string | null;
  active: boolean;
  ano_tolerancia: number;
  preco_folga_pct: number;
  max_carros: number;
  model: string | null;
  usar_repasse?: boolean | null;
  repasse_dias?: number | null;
  max_repasse?: number | null;
  max_similares?: number | null;
  validade_dias?: number | null;
  estoque_dealership_id?: string | null;
  /** Margem fixa (R$) sobre o preço de origem do repasse, pro preço que o vendedor vê. Nulo = padrão (R$ 12 mil). */
  repasse_margem?: number | string | null;
  /** Grupo só do gestor: recebe a ORIGEM de cada oferta de repasse (grupo, quem postou, preço original, anúncio). */
  gestor_group_jid?: string | null;
  gestor_group_name?: string | null;
}

interface Pedido {
  isPedido: boolean;
  cliente: string | null;
  marca: string | null;
  modelo: string | null;
  anoMin: number | null;
  anoMax: number | null;
  precoMax: number | null;
  cambio: string | null;
  observacao: string | null;
}

interface Carro {
  id: string;
  titulo: string;
  ano: number | null;
  preco: number | null;
  km: number | null;
  cidade: string | null;
  estado: string | null;
  link: string;
}

const normJid = (j: string | null | undefined) => String(j || "").trim().toLowerCase();
const brl = (n: number) =>
  new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL", maximumFractionDigits: 0 }).format(n);

/**
 * true = a mensagem é do grupo de encomenda monitorado (o webhook para aqui, não vira ticket).
 * false = não é grupo de encomenda; o fluxo normal segue.
 */
export async function maybeHandleEncomenda(sb: Sb, input: EncomendaInput): Promise<boolean> {
  const jid = normJid(input.groupJid);
  if (!jid.endsWith("@g.us")) return false;

  const { data: grupos } = await sb.from("encomenda_grupos")
    .select("*").eq("instance_id", input.instanceId).eq("active", true);
  const cfg = (grupos as GrupoConfig[] | null)?.find((g) => normJid(g.group_jid) === jid);
  if (!cfg) return false;

  const text = (input.text || "").trim();
  if (text.length < MIN_TEXT_LEN) return true; // "bom dia", figurinha… engole

  // Idempotência (o webhook pode chegar repetido)
  const { data: existe } = await sb.from("encomenda_pedidos")
    .select("id").eq("grupo_id", cfg.id).eq("source_message_id", input.messageId).maybeSingle();
  if (existe) return true;

  try {
    await processar(sb, cfg, input, text);
  } catch (e) {
    console.error("[encomendas] falha:", (e as Error).message);
    await registrar(sb, cfg, input, text, null, { status: "erro", erro: (e as Error).message });
  }
  return true;
}

async function processar(sb: Sb, cfg: GrupoConfig, input: EncomendaInput, text: string): Promise<void> {
  const apiKey = await getIntegrationKey(sb, "ANTHROPIC_API_KEY", cfg.tenant_id ?? input.tenantId);
  if (!apiKey) throw new Error("ANTHROPIC_API_KEY não configurada");

  const pedido = await interpretar(apiKey, cfg.model, text);
  if (!pedido || !pedido.isPedido || !pedido.modelo) {
    await registrar(sb, cfg, input, text, pedido, { status: "ignorado" });
    return;
  }

  const carros = await buscarMarketplace(sb, cfg, pedido);

  // O repasse é consultado SEMPRE (17/12/2026): com ou sem o carro no totexmotors.com.
  const repasse = await buscarRepasse(sb, cfg, pedido, []).catch((e) => {
    console.warn("[encomendas] repasse falhou:", (e as Error).message);
    return [] as RepasseOferta[];
  });

  // ── Tem o carro: responde com o link e, por último, a opção de repasse (se houver) ──
  if (carros.length > 0) {
    if (!(await dentroDoLimite(sb, cfg))) {
      await registrar(sb, cfg, input, text, pedido, { status: "sem_resposta", carros, erro: "limite de respostas por hora" });
      return;
    }
    const resposta = montarResposta(input.senderName, pedido, carros, repasse.length);
    await enviarNoGrupo(sb, cfg, resposta, input.messageId, true);
    await registrar(sb, cfg, input, text, pedido, {
      status: "respondido", carros, repasse_ofertas: repasse, resposta, respondido_at: new Date().toISOString(),
    });
    await enviarOfertasRepasse(sb, cfg, pedido, repasse, input.messageId);
    await avisarGestor(sb, cfg, pedido, input.senderName, repasse);
    console.log(`[encomendas] respondido: ${pedido.modelo} → ${carros.length} carro(s), ${repasse.length} de repasse`);
    return;
  }

  // ── Não tem: pedido fica ABERTO. Estoque parecido primeiro, repasse por último. ──
  const similares = await buscarSimilares(sb, cfg, pedido, repasse[0]?.preco ?? null).catch((e) => {
    console.warn("[encomendas] similares falhou:", (e as Error).message);
    return [] as Carro[];
  });
  const validade = Math.max(1, Number(cfg.validade_dias ?? 90));
  const aberto = {
    status: "sem_carro",
    carros: [],
    similares,
    repasse_ofertas: repasse,
    expira_em: new Date(Date.now() + validade * 86_400_000).toISOString(),
  };

  // Grava ANTES de responder: se o envio falhar, o pedido já está aberto na fila.
  await registrar(sb, cfg, input, text, pedido, aberto);

  if (!(await dentroDoLimite(sb, cfg))) return;
  const resposta = montarRespostaAberto(input.senderName, pedido, similares, repasse.length);
  try {
    await enviarNoGrupo(sb, cfg, resposta, input.messageId, similares.length > 0);
    await registrar(sb, cfg, input, text, pedido, { ...aberto, resposta, respondido_at: new Date().toISOString() });
    await enviarOfertasRepasse(sb, cfg, pedido, repasse, input.messageId);
    await avisarGestor(sb, cfg, pedido, input.senderName, repasse);
  } catch (e) {
    console.warn("[encomendas] pedido aberto gravado, resposta não saiu:", (e as Error).message);
    await registrar(sb, cfg, input, text, pedido, { ...aberto, erro: (e as Error).message });
  }
  console.log(`[encomendas] aberto: ${pedido.modelo} (${similares.length} parecido(s), ${repasse.length} de repasse)`);
}

// ─── Recheck: pedidos abertos × estoque e repasse (cron de hora em hora) ─────────────────

export interface RecheckResult { olhados: number; atendidos: number; repasse: number; expirados: number; erros: number }

/** Repassa os pedidos abertos de todos os grupos ativos. Avisa NO GRUPO quando o carro chega. */
export async function recheckEncomendas(sb: Sb): Promise<RecheckResult> {
  const out: RecheckResult = { olhados: 0, atendidos: 0, repasse: 0, expirados: 0, erros: 0 };
  const agora = new Date().toISOString();

  // 1) Vence o que passou da validade (sem mensagem: é só a lista que fecha)
  const { data: vencidos } = await sb.from("encomenda_pedidos")
    .update({ status: "expirado" }).eq("status", "sem_carro").lt("expira_em", agora).select("id");
  out.expirados = (vencidos as unknown[] | null)?.length ?? 0;

  const { data: grupos } = await sb.from("encomenda_grupos").select("*").eq("active", true);
  for (const cfg of (grupos as GrupoConfig[] | null) ?? []) {
    const { data: abertos } = await sb.from("encomenda_pedidos")
      .select("id, source_message_id, member_name, cliente_nome, marca, modelo, ano_min, ano_max, preco_max, cambio, repasse_ofertas")
      .eq("grupo_id", cfg.id).eq("status", "sem_carro")
      .order("verificado_at", { ascending: true, nullsFirst: true }).limit(RECHECK_LOTE);

    let avisos = 0;
    // deno-lint-ignore no-explicit-any
    for (const row of (abertos as any[] | null) ?? []) {
      out.olhados++;
      const pedido: Pedido = {
        isPedido: true, cliente: row.cliente_nome ?? null, marca: row.marca ?? null, modelo: row.modelo ?? null,
        anoMin: row.ano_min ?? null, anoMax: row.ano_max ?? null,
        precoMax: row.preco_max != null ? Number(row.preco_max) : null, cambio: row.cambio ?? null, observacao: null,
      };
      const verificado = new Date().toISOString();
      // pedido registrado pela tela não tem mensagem no grupo pra citar
      const replyId = String(row.source_message_id || "").startsWith("tela-") ? null : row.source_message_id;
      try {
        if (!pedido.modelo) { await sb.from("encomenda_pedidos").update({ verificado_at: verificado }).eq("id", row.id); continue; }
        const podeAvisar = avisos < RECHECK_MAX_AVISOS && (await dentroDoLimite(sb, cfg));

        // a) chegou no estoque → avisa e fecha o pedido como atendido
        const carros = await buscarMarketplace(sb, cfg, pedido);
        if (carros.length > 0) {
          if (!podeAvisar) continue; // fica aberto, sem marcar verificado: é o primeiro da próxima rodada
          const resposta = montarAvisoChegou(row.member_name, pedido, carros);
          await enviarNoGrupo(sb, cfg, resposta, replyId, true);
          await sb.from("encomenda_pedidos").update({
            status: "atendido", carros, resposta, avisado_at: verificado, verificado_at: verificado, erro: null,
          }).eq("id", row.id);
          avisos++; out.atendidos++;
          continue;
        }

        // b) apareceu oferta NOVA de repasse (ou o preço de uma já mostrada mudou) → avisa e o pedido segue aberto
        const jaMostradas: RepasseOferta[] = Array.isArray(row.repasse_ofertas) ? row.repasse_ofertas : [];
        const novas = await buscarRepasse(sb, cfg, pedido, jaMostradas);
        if (novas.length > 0 && podeAvisar) {
          await enviarOfertasRepasse(sb, cfg, pedido, novas, replyId, row.member_name);
          await sb.from("encomenda_pedidos").update({
            repasse_ofertas: [...jaMostradas.filter((o) => !novas.some((n) => n.ref === o.ref)), ...novas].slice(-20),
            verificado_at: verificado, erro: null,
          }).eq("id", row.id);
          await avisarGestor(sb, cfg, pedido, row.member_name, novas);
          avisos++; out.repasse++;
          continue;
        }
        await sb.from("encomenda_pedidos").update({ verificado_at: verificado }).eq("id", row.id);
      } catch (e) {
        out.erros++;
        console.error("[encomendas] recheck falhou:", row.id, (e as Error).message);
        await sb.from("encomenda_pedidos").update({ verificado_at: verificado, erro: (e as Error).message.slice(0, 300) }).eq("id", row.id);
      }
    }
  }
  return out;
}

// ─── Carro novo no repasse × pedidos abertos (na hora, chamado pelo webhook) ─────────────

const NOVO_REPASSE_MAX_AVISOS = 5; // pedidos avisados por carro que entra

/**
 * Um carro acabou de entrar por um grupo de repasse (postado na comunidade ou catalogado). Se serve
 * pra algum pedido ABERTO, o anúncio sai no grupo de encomenda citando o pedido — sem esperar a
 * rodada de hora em hora. Best-effort: nunca derruba o webhook.
 */
export async function encomendasNovoRepasse(sb: Sb, input: { instanceId: string; messageId: string }): Promise<number> {
  let avisados = 0;
  try {
    const { data: post } = await sb.from("repasse_relay_posts")
      .select("tenant_id, config_id, ref_code, modelo, preco_final, preco_original, margem, created_at, source_text, status")
      .eq("instance_id", input.instanceId).eq("source_message_id", input.messageId)
      .in("status", ["posted", "catalogado"]).not("ref_code", "is", null).maybeSingle();
    if (!post?.tenant_id || !post.modelo) return 0;
    const { data: origem } = await sb.from("repasse_relay_config").select("usar_na_busca").eq("id", post.config_id).maybeSingle();
    if (origem?.usar_na_busca === false) return 0;

    const { data: grupos } = await sb.from("encomenda_grupos").select("*").eq("tenant_id", post.tenant_id).eq("active", true);
    for (const cfg of (grupos as GrupoConfig[] | null) ?? []) {
      if (cfg.usar_repasse === false) continue;
      const preco = precoParaEncomenda(post as RepassePost, margemEncomenda(cfg.repasse_margem));
      if (preco == null) continue;
      const doGrupo: RepassePost = { ...(post as RepassePost), preco_final: preco };

      const { data: abertos } = await sb.from("encomenda_pedidos")
        .select("id, source_message_id, member_name, cliente_nome, marca, modelo, ano_min, ano_max, preco_max, cambio, repasse_ofertas")
        .eq("grupo_id", cfg.id).eq("status", "sem_carro").order("created_at", { ascending: false }).limit(200);
      // deno-lint-ignore no-explicit-any
      for (const row of (abertos as any[] | null) ?? []) {
        if (avisados >= NOVO_REPASSE_MAX_AVISOS) return avisados;
        const jaMostradas: RepasseOferta[] = Array.isArray(row.repasse_ofertas) ? row.repasse_ofertas : [];
        const pedido: Pedido = {
          isPedido: true, cliente: row.cliente_nome ?? null, marca: row.marca ?? null, modelo: row.modelo ?? null,
          anoMin: row.ano_min ?? null, anoMax: row.ano_max ?? null,
          precoMax: row.preco_max != null ? Number(row.preco_max) : null, cambio: row.cambio ?? null, observacao: null,
        };
        const novas = matchRepasse(pedido, [doGrupo], {
          anoTolerancia: Number(cfg.ano_tolerancia ?? 1), precoFolgaPct: Number(cfg.preco_folga_pct ?? 10),
          max: 1, ignorarRefs: jaMostradas.map((o) => o.ref),
        });
        if (novas.length === 0) continue;
        if (!(await dentroDoLimite(sb, cfg))) break;
        const replyId = String(row.source_message_id || "").startsWith("tela-") ? null : row.source_message_id;
        const agora = new Date().toISOString();
        // grava antes de enviar: se o webhook chegar repetido, a Ref. já está marcada e não sai duas vezes
        await sb.from("encomenda_pedidos").update({
          repasse_ofertas: [...jaMostradas, ...novas].slice(-20), verificado_at: agora, erro: null,
        }).eq("id", row.id);
        await enviarOfertasRepasse(sb, cfg, pedido, novas, replyId, row.member_name);
        await avisarGestor(sb, cfg, pedido, row.member_name, novas);
        avisados++;
      }
    }
    if (avisados > 0) console.log(`[encomendas] carro novo no repasse (${post.ref_code}) → ${avisados} pedido(s) avisado(s)`);
  } catch (e) {
    console.warn("[encomendas] carro novo no repasse falhou:", (e as Error).message);
  }
  return avisados;
}

// ─── Envio (só grupo) e freio ────────────────────────────────────────────────────────────

/** Freio: no máximo N mensagens do TotexCar por hora no grupo (respostas + avisos). */
async function dentroDoLimite(sb: Sb, cfg: GrupoConfig): Promise<boolean> {
  const umaHora = new Date(Date.now() - 3600_000).toISOString();
  const conta = async (coluna: "respondido_at" | "avisado_at") => {
    const { count } = await sb.from("encomenda_pedidos")
      .select("id", { count: "exact", head: true }).eq("grupo_id", cfg.id).gte(coluna, umaHora);
    return count ?? 0;
  };
  return (await conta("respondido_at")) + (await conta("avisado_at")) < MAX_RESPOSTAS_HORA;
}

async function enviarNoGrupo(sb: Sb, cfg: GrupoConfig, texto: string, replyId: string | null, linkPreview: boolean): Promise<void> {
  const { data: inst } = await sb.from("whatsapp_instances")
    .select("id, api_url, api_key, provider, group_only").eq("id", cfg.instance_id).single();
  const apiUrl = String(inst?.api_url || "").replace(/\/$/, "");
  if (!inst || !apiUrl || !inst.api_key) throw new Error("instância sem credenciais UAZAPI");

  // Regra inviolável: UAZAPI só fala em grupo/canal
  const ok = await uazapiTargetAllowed(
    sb, { id: inst.id, provider: inst.provider, group_only: inst.group_only }, cfg.group_jid, "encomendas", texto,
  );
  if (!ok) throw new Error("política bloqueou o alvo (não é grupo/canal)");

  const res = await fetch(`${apiUrl}/send/text`, {
    method: "POST",
    headers: { "Content-Type": "application/json", token: inst.api_key },
    body: JSON.stringify({ number: cfg.group_jid, text: texto, ...(replyId ? { replyid: replyId } : {}), linkPreview }),
  });
  if (!res.ok) throw new Error(`UAZAPI ${res.status}: ${(await res.text()).slice(0, 200)}`);
}

/** Link da foto do anúncio (quando a origem foi imagem, ou a foto usada no post da comunidade). */
// deno-lint-ignore no-explicit-any
async function fotoDoPost(apiUrl: string, token: string, post: any): Promise<string | null> {
  const fotoId = /image/i.test(String(post?.message_type || "")) ? post?.source_message_id : post?.photo_message_id;
  if (!fotoId) return null;
  const dl = await fetch(`${apiUrl}/message/download`, {
    method: "POST", headers: { "Content-Type": "application/json", token }, body: JSON.stringify({ id: fotoId, return_link: true }),
  }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
  return dl?.fileURL || dl?.FileURL || dl?.url || dl?.link || dl?.download_url || null;
}

/**
 * Posta NO GRUPO DE ENCOMENDA cada oferta de repasse como anúncio pronto (foto + texto), já com o preço
 * do vendedor (origem + margem do grupo) e a Ref. Se o anúncio não puder ser montado (IA fora, texto
 * deixando escapar a origem), a oferta sai na linha curta: título · preço · Ref. Best-effort.
 */
async function enviarOfertasRepasse(
  sb: Sb, cfg: GrupoConfig, p: Pedido, ofertas: RepasseOferta[], replyId: string | null, nome?: string | null,
): Promise<void> {
  if (ofertas.length === 0 || !cfg.tenant_id) return;
  const curtas: RepasseOferta[] = [];
  try {
    const { data: inst } = await sb.from("whatsapp_instances")
      .select("id, api_url, api_key, provider, group_only").eq("id", cfg.instance_id).single();
    const apiUrl = String(inst?.api_url || "").replace(/\/$/, "");
    if (!inst || !apiUrl || !inst.api_key) throw new Error("instância sem credenciais UAZAPI");
    const { data: posts } = await sb.from("repasse_relay_posts")
      .select("ref_code, config_id, preco_final, preco_original, margem, source_text, created_at, modelo, source_message_id, message_type, photo_message_id")
      .eq("tenant_id", cfg.tenant_id).in("ref_code", ofertas.map((o) => o.ref));

    for (const o of ofertas) {
      try {
        // deno-lint-ignore no-explicit-any
        const post = ((posts as any[] | null) ?? []).find((x) => x.ref_code === o.ref);
        const origem = post ? precoOrigemDoPost(post as RepassePost) : null;
        if (!post || origem == null) { curtas.push(o); continue; }
        const an = await anuncioRepasse(sb, {
          configId: post.config_id, sourceText: String(post.source_text || ""), precoOrigem: origem,
          margem: o.preco - origem, tenantId: cfg.tenant_id,
        });
        if (!an || an.precoFinal !== o.preco || anuncioVazaOrigem(an.post, origem)) { curtas.push(o); continue; }

        const texto = montarAnuncioRepasse(nome, p, o, an.post);
        // Regra inviolável: UAZAPI só fala em grupo/canal
        const ok = await uazapiTargetAllowed(
          sb, { id: inst.id, provider: inst.provider, group_only: inst.group_only }, cfg.group_jid, "encomendas-repasse", texto,
        );
        if (!ok) throw new Error("política bloqueou o alvo (não é grupo/canal)");

        const cita = replyId ? { replyid: replyId } : {};
        const foto = await fotoDoPost(apiUrl, inst.api_key, post);
        let enviado = false;
        if (foto) {
          const res = await fetch(`${apiUrl}/send/media`, {
            method: "POST", headers: { "Content-Type": "application/json", token: inst.api_key },
            body: JSON.stringify({ number: cfg.group_jid, type: "image", file: foto, text: texto, ...cita }),
          });
          enviado = res.ok;
        }
        if (!enviado) {
          const res = await fetch(`${apiUrl}/send/text`, {
            method: "POST", headers: { "Content-Type": "application/json", token: inst.api_key },
            body: JSON.stringify({ number: cfg.group_jid, text: texto, linkPreview: false, ...cita }),
          });
          if (!res.ok) throw new Error(`UAZAPI ${res.status}`);
        }
      } catch (e) {
        console.warn("[encomendas] anúncio de repasse não saiu, vai na linha curta:", o.ref, (e as Error).message);
        curtas.push(o);
      }
    }
  } catch (e) {
    console.warn("[encomendas] ofertas de repasse:", (e as Error).message);
    for (const o of ofertas) if (!curtas.includes(o)) curtas.push(o);
  }
  if (curtas.length > 0) {
    try { await enviarNoGrupo(sb, cfg, montarAvisoRepasse(nome ?? null, p, curtas), replyId, false); }
    catch (e) { console.warn("[encomendas] aviso curto de repasse não saiu:", (e as Error).message); }
  }
}

// ─── Grupo do gestor: a origem de cada oferta de repasse (só o gestor vê) ────────────────
// O vendedor vê Ref. + preço final no grupo de encomenda. O gestor recebe, num grupo só dele, de qual
// grupo veio, quem postou, o preço de origem, a margem e o anúncio original (com a foto, quando há).

const normNome = (s: unknown) => String(s ?? "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, "");
const dataHora = (iso: string) => new Intl.DateTimeFormat("pt-BR", { timeZone: "America/Sao_Paulo", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }).format(new Date(iso));

/** JID do grupo do gestor: o gravado, ou achado pelo nome na lista de grupos do número (e gravado pra próxima). */
async function gestorJid(sb: Sb, cfg: GrupoConfig, apiUrl: string, token: string): Promise<string | null> {
  if (cfg.gestor_group_jid) return normJid(cfg.gestor_group_jid);
  const alvo = normNome(cfg.gestor_group_name);
  if (!alvo) return null;
  const res = await fetch(`${apiUrl}/group/list`, { headers: { token } });
  if (!res.ok) return null;
  const d = await res.json().catch(() => null);
  // deno-lint-ignore no-explicit-any
  const lista: any[] = Array.isArray(d?.groups) ? d.groups : Array.isArray(d?.Groups) ? d.Groups : Array.isArray(d) ? d : [];
  const g = lista.find((x) => normNome(x?.Name ?? x?.name ?? x?.subject) === alvo);
  const jid = normJid(g?.JID ?? g?.jid ?? g?.id);
  if (!jid.endsWith("@g.us")) return null;
  cfg.gestor_group_jid = jid;
  await sb.from("encomenda_grupos").update({ gestor_group_jid: jid }).eq("id", cfg.id);
  return jid;
}

/** Best-effort: nunca derruba o fluxo do pedido. Só posta em grupo (guarda uazapiTargetAllowed). */
async function avisarGestor(sb: Sb, cfg: GrupoConfig, p: Pedido, vendedor: string | null | undefined, ofertas: RepasseOferta[]): Promise<void> {
  try {
    if (ofertas.length === 0 || !cfg.tenant_id || (!cfg.gestor_group_jid && !cfg.gestor_group_name)) return;
    const { data: inst } = await sb.from("whatsapp_instances")
      .select("id, api_url, api_key, provider, group_only").eq("id", cfg.instance_id).single();
    const apiUrl = String(inst?.api_url || "").replace(/\/$/, "");
    if (!inst || !apiUrl || !inst.api_key) return;
    const jid = await gestorJid(sb, cfg, apiUrl, inst.api_key);
    if (!jid) { console.warn("[encomendas] grupo do gestor não encontrado:", cfg.gestor_group_name); return; }
    if (jid === normJid(cfg.group_jid)) return; // a origem nunca vai pro grupo de encomenda

    const { data: posts } = await sb.from("repasse_relay_posts")
      .select("ref_code, config_id, modelo, preco_original, margem, preco_final, source_text, sender, created_at, source_message_id, message_type, photo_message_id")
      .eq("tenant_id", cfg.tenant_id).in("ref_code", ofertas.map((o) => o.ref));
    const { data: configs } = await sb.from("repasse_relay_config").select("id, code, source_group_name").eq("tenant_id", cfg.tenant_id);

    for (const o of ofertas) {
      // deno-lint-ignore no-explicit-any
      const post = ((posts as any[] | null) ?? []).find((x) => x.ref_code === o.ref);
      if (!post) continue;
      // deno-lint-ignore no-explicit-any
      const g = ((configs as any[] | null) ?? []).find((c) => c.id === post.config_id);
      const precoOrigem = precoOrigemDoPost(post as RepassePost);
      const cabeca = montarAvisoGestor(p, vendedor, o, {
        grupo: g?.source_group_name ?? null, codigo: g?.code ?? null, quem: post.sender ?? null, quando: dataHora(post.created_at),
        // a margem mostrada é a DESTE grupo (preço do vendedor − origem), não a da comunidade
        precoOrigem, margem: precoOrigem != null ? o.preco - precoOrigem : null,
      });
      const anuncio = String(post.source_text || "").trim();
      const ok = await uazapiTargetAllowed(sb, { id: inst.id, provider: inst.provider, group_only: inst.group_only }, jid, "encomendas-gestor", cabeca);
      if (!ok) return;

      // com a foto do anúncio quando a origem foi imagem (legenda mais curta); senão, texto
      let enviado = false;
      {
        const link = await fotoDoPost(apiUrl, inst.api_key, post);
        if (link) {
          const res = await fetch(`${apiUrl}/send/media`, {
            method: "POST", headers: { "Content-Type": "application/json", token: inst.api_key },
            body: JSON.stringify({ number: jid, type: "image", file: link, text: anuncio ? `${cabeca}\n\nAnúncio original:\n${anuncio.slice(0, 600)}` : cabeca }),
          });
          enviado = res.ok;
        }
      }
      if (!enviado) {
        const res = await fetch(`${apiUrl}/send/text`, {
          method: "POST", headers: { "Content-Type": "application/json", token: inst.api_key },
          body: JSON.stringify({ number: jid, text: anuncio ? `${cabeca}\n\nAnúncio original:\n${anuncio.slice(0, 1500)}` : cabeca, linkPreview: false }),
        });
        if (!res.ok) console.warn("[encomendas] aviso ao gestor não saiu:", res.status);
      }
    }
  } catch (e) {
    console.warn("[encomendas] aviso ao gestor falhou:", (e as Error).message);
  }
}

// ─── IA: interpreta o pedido (só extrai; a busca e a resposta são do código) ──────────────

async function interpretar(apiKey: string, model: string | null, text: string): Promise<Pedido | null> {
  const anoAtual = new Date().getFullYear();
  const system =
    `Você lê mensagens de um grupo de WhatsApp de COMPRA/ENCOMENDA de carros. Diga se a mensagem é um ` +
    `PEDIDO (alguém procurando um carro pra comprar/encomendar) e extraia os dados.\n` +
    `- Venda/oferta de carro, saudação, conversa, foto sem pedido, resposta a outra pessoa → isPedido=false.\n` +
    `- cliente: primeiro nome do CLIENTE FINAL quando a mensagem diz de quem é o pedido ("Antônio quer um Tank" → "Antônio"; ` +
    `"cliente Maria procura Onix" → "Maria"). Quem escreve pedindo pra si mesmo, ou sem nome → null. Nunca invente.\n` +
    `- marca e modelo como o mercado escreve (ex.: "Chevrolet", "Onix"; "Volkswagen", "T-Cross"; "tanque" da GWM → "Tank"). Sem modelo claro → modelo=null.\n` +
    `- Ano: "2020" → anoMin=2020, anoMax=2020; "2019 a 2021" → 2019/2021; "2020 pra cima" → anoMin=2020, anoMax=${anoAtual + 1}; sem ano → null.\n` +
    `- precoMax: teto em reais, só dígitos ("até 70 mil" → 70000). Sem teto → null.\n` +
    `- cambio: "automatico" | "manual" | null.\n` +
    `Responda SOMENTE com JSON: {"isPedido":true|false,"cliente":string|null,"marca":string|null,"modelo":string|null,"anoMin":number|null,"anoMax":number|null,"precoMax":number|null,"cambio":string|null,"observacao":string|null}`;
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-api-key": apiKey, "anthropic-version": ANTHROPIC_VERSION },
    body: JSON.stringify({
      model: model || "claude-sonnet-4-6",
      max_tokens: 300,
      system,
      messages: [{ role: "user", content: text.slice(0, 1500) }],
    }),
  });
  if (!res.ok) throw new Error(`Anthropic ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const data = await res.json();
  const raw = String(data?.content?.[0]?.text ?? "");
  const s = raw.indexOf("{"), e = raw.lastIndexOf("}");
  if (s === -1 || e <= s) return null;
  try {
    const p = JSON.parse(raw.slice(s, e + 1));
    const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null);
    const txt = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
    return {
      isPedido: p.isPedido === true,
      cliente: txt(p.cliente)?.slice(0, 60) ?? null,
      marca: txt(p.marca),
      modelo: txt(p.modelo),
      anoMin: num(p.anoMin), anoMax: num(p.anoMax), precoMax: num(p.precoMax),
      cambio: typeof p.cambio === "string" ? p.cambio : null,
      observacao: typeof p.observacao === "string" ? p.observacao : null,
    };
  } catch { return null; }
}

// ─── Busca no marketplace (API pública /api/vehicles) ───────────────────────────────────

async function marketplaceBase(sb: Sb): Promise<string> {
  return String((await getIntegrationKey(sb, "TOTEX_MARKETPLACE_API_URL")) || DEFAULT_BASE).replace(/\/$/, "");
}

// deno-lint-ignore no-explicit-any
function paraCarro(v: any, base: string): Carro {
  return {
    id: String(v.id),
    titulo: [v.brand, v.model, v.version].filter(Boolean).map((x: string) => tituloBonito(String(x))).join(" "),
    ano: Number(v.year) || null,
    preco: Number.isFinite(Number(v.price)) ? Number(v.price) : null,
    km: Number.isFinite(Number(v.mileage)) ? Number(v.mileage) : null,
    cidade: v.city ?? null,
    estado: v.state ?? null,
    link: `${base}/veiculo/${v.id}`,
  };
}

async function buscarMarketplace(sb: Sb, cfg: GrupoConfig, p: Pedido): Promise<Carro[]> {
  const base = await marketplaceBase(sb);
  const tol = Math.max(0, Number(cfg.ano_tolerancia ?? 1));
  const folga = 1 + Math.max(0, Number(cfg.preco_folga_pct ?? 10)) / 100;

  const qs = new URLSearchParams();
  qs.set("search", p.modelo!);
  if (p.anoMin) qs.set("minYear", String(p.anoMin - tol));
  if (p.anoMax) qs.set("maxYear", String(p.anoMax + tol));
  if (p.precoMax) qs.set("maxPrice", String(Math.round(p.precoMax * folga)));
  qs.set("limit", "24");
  qs.set("sort", "price_asc");

  const res = await fetch(`${base}/api/vehicles?${qs}`, { headers: { Accept: "application/json" } });
  if (!res.ok) throw new Error(`marketplace ${res.status}`);
  const data = await res.json();
  // deno-lint-ignore no-explicit-any
  const lista: any[] = Array.isArray(data?.data) ? data.data : [];

  const querAuto = p.cambio ? /auto/i.test(p.cambio) : null; // null = tanto faz
  const alvoAno = p.anoMin && p.anoMax ? (p.anoMin + p.anoMax) / 2 : (p.anoMin ?? p.anoMax ?? null);

  const carros = lista
    .filter((v) => !v.status || String(v.status).toUpperCase() === "ACTIVE")
    .filter((v) => {
      // câmbio: automático aceita AUTOMATIC/CVT; manual só MANUAL; sem câmbio informado no carro, passa
      const t = String(v.transmission || "").toUpperCase();
      if (querAuto === true && t === "MANUAL") return false;
      if (querAuto === false && (t === "AUTOMATIC" || t === "CVT")) return false;
      // A API casa por substring ("gol" traz "Golf"): exige cada palavra do modelo como palavra inteira.
      return titleMatches(p.modelo, [v.brand, v.model, v.version].filter(Boolean).join(" "));
    })
    .map((v) => paraCarro(v, base));

  // Mais perto do ano pedido primeiro; empate → mais barato
  carros.sort((a, b) => {
    const da = alvoAno && a.ano ? Math.abs(a.ano - alvoAno) : 0;
    const db = alvoAno && b.ano ? Math.abs(b.ano - alvoAno) : 0;
    return da - db || (a.preco ?? 9e9) - (b.preco ?? 9e9);
  });
  return carros.slice(0, Math.max(1, Number(cfg.max_carros ?? 3)));
}

/** Parecidos do NOSSO estoque (loja do tenant no marketplace), na faixa de preço do pedido. */
async function buscarSimilares(sb: Sb, cfg: GrupoConfig, p: Pedido, precoRepasse: number | null): Promise<Carro[]> {
  const max = Math.max(0, Number(cfg.max_similares ?? 3));
  const precoRef = p.precoMax ?? precoRepasse;
  if (max === 0 || !cfg.tenant_id || !precoRef) return [];

  // "Nosso estoque" = a loja marcada no grupo; sem ela, a loja do tenant no marketplace.
  let dealershipId: string | null = cfg.estoque_dealership_id ? String(cfg.estoque_dealership_id) : null;
  if (!dealershipId) {
    const { data: mapping } = await sb.from("marketplace_store_mappings")
      .select("marketplace_store_id").eq("tenant_id", cfg.tenant_id).eq("active", true).limit(1).maybeSingle();
    dealershipId = mapping?.marketplace_store_id ?? null;
  }
  if (!dealershipId) return [];

  const base = await marketplaceBase(sb);
  const qs = new URLSearchParams({ dealershipId: String(dealershipId), limit: "100", sort: "price_asc" });
  const res = await fetch(`${base}/api/vehicles?${qs}`, { headers: { Accept: "application/json" } });
  if (!res.ok) throw new Error(`marketplace ${res.status}`);
  const data = await res.json();
  const estoque: VeiculoEstoque[] = Array.isArray(data?.data) ? data.data : [];

  return pickSimilares(p, estoque, { precoRef, precoFolgaPct: Number(cfg.preco_folga_pct ?? 10), max })
    .map((v) => paraCarro(v, base));
}

/**
 * Ofertas de repasse pro pedido. Primeiro o que foi postado na comunidade Abaixo da Tabela; se sobrar
 * lugar, os carros dos grupos "só busca". Só entram ofertas de até 5 dias (mais velha que isso o carro
 * pode já ter sido vendido). Lê só Ref., modelo e PREÇO FINAL (já com a margem por faixa aplicada na
 * hora do post) — o que sai daqui pode ir pro grupo.
 */
async function buscarRepasse(sb: Sb, cfg: GrupoConfig, p: Pedido, jaMostradas: RepasseOferta[]): Promise<RepasseOferta[]> {
  if (cfg.usar_repasse === false || !cfg.tenant_id) return [];
  const { data: configs } = await sb.from("repasse_relay_config")
    .select("id").eq("tenant_id", cfg.tenant_id).eq("usar_na_busca", true);
  const ids = ((configs as { id: string }[] | null) ?? []).map((c) => c.id);
  if (ids.length === 0) return [];

  const dias = janelaRepasseDias(cfg.repasse_dias);
  const desde = new Date(Date.now() - dias * 86_400_000).toISOString();
  const { data: posts } = await sb.from("repasse_relay_posts")
    .select("ref_code, modelo, preco_final, preco_original, margem, created_at, source_text, status")
    .in("config_id", ids).in("status", ["posted", "catalogado"]).gte("created_at", desde)
    .not("ref_code", "is", null).not("preco_final", "is", null)
    .order("created_at", { ascending: false }).limit(1000);

  // O preço que entra na conta (teto do cliente) e sai na oferta é o do vendedor: origem + margem do grupo.
  const margem = margemEncomenda(cfg.repasse_margem);
  // Oferta já mostrada só é pulada se o preço continua o mesmo: preço mudou, o vendedor é avisado de novo.
  const mostrado = new Map(jaMostradas.map((o) => [o.ref, Number(o.preco)]));
  const comPreco = ((posts as RepassePost[] | null) ?? [])
    .map((x) => ({ ...x, preco_final: precoParaEncomenda(x, margem) }))
    .filter((x) => x.preco_final != null && mostrado.get(String(x.ref_code ?? "").trim()) !== x.preco_final);

  return matchRepassePrioridade(p, comPreco, {
    anoTolerancia: Number(cfg.ano_tolerancia ?? 1),
    precoFolgaPct: Number(cfg.preco_folga_pct ?? 10),
    max: Math.max(1, Number(cfg.max_repasse ?? 2)),
  });
}

// ─── Textos ──────────────────────────────────────────────────────────────────────────────

function tituloBonito(s: string): string {
  // "CHEVROLET ONIX 1.0 TURBO" → "Chevrolet Onix 1.0 Turbo" (siglas curtas ficam: LTZ, GTS, TSI)
  return s.split(/\s+/).map((w) => (/^[A-ZÀ-Ú]{4,}$/.test(w) ? w[0] + w.slice(1).toLowerCase() : w)).join(" ");
}

function quemFala(nome: string | null | undefined): string {
  const primeiro = String(nome || "").trim().split(/\s+/)[0];
  return primeiro && !/^\d+$/.test(primeiro) ? `${primeiro}, ` : "";
}

const doCliente = (p: Pedido) => (p.cliente ? ` (cliente ${p.cliente})` : "");

function linhasCarros(carros: Carro[]): string {
  return carros.map((c) => {
    const det = [
      c.ano ? String(c.ano) : null,
      c.km != null ? `${c.km.toLocaleString("pt-BR")} km` : null,
      c.preco != null ? brl(c.preco) : null,
      c.cidade ? `${c.cidade}${c.estado ? "/" + c.estado : ""}` : null,
    ].filter(Boolean).join(" · ");
    return `🚗 *${c.titulo}*\n${det}\n👉 ${c.link}`;
  }).join("\n\n");
}

/** Repasse: só título, preço final e Ref. Nada de grupo, contato ou preço de origem. */
function linhasRepasse(ofertas: RepasseOferta[]): string {
  return ofertas.map((o) => `• ${o.titulo} · ${brl(o.preco)} · Ref. ${o.ref}`).join("\n");
}

const AVISO_GESTOR = "fale com o gestor antes de oferecer";

const TEM_REPASSE = (n: number) => (n > 0 ? `\n\n📦 Achei também no repasse: ${n === 1 ? "o anúncio vem" : "os anúncios vêm"} logo abaixo.` : "");

function montarResposta(nome: string | undefined, p: Pedido, carros: Carro[], repasse = 0): string {
  const um = carros.length === 1;
  return (
    `🔎 ${quemFala(nome)}${um ? "encontrei no" : `encontrei ${carros.length} opções no`} *totexmotors.com* pro seu pedido de *${p.modelo}*:\n\n` +
    linhasCarros(carros) +
    TEM_REPASSE(repasse) +
    `\n\nQuer ver de perto ou fazer uma simulação? É só responder aqui.`
  );
}

function montarRespostaAberto(nome: string | undefined, p: Pedido, similares: Carro[], repasse = 0): string {
  let t = `📝 ${quemFala(nome)}não achei *${p.modelo}* no estoque agora. Pedido guardado${doCliente(p)}: aviso aqui quando entrar.`;
  if (similares.length > 0) t += `\n\nNo nosso estoque, na mesma faixa:\n\n${linhasCarros(similares)}`;
  return t + TEM_REPASSE(repasse);
}

function montarAvisoChegou(nome: string | null, p: Pedido, carros: Carro[]): string {
  return (
    `🚗 ${quemFala(nome)}chegou carro pro pedido de *${p.modelo}*${doCliente(p)}:\n\n` +
    linhasCarros(carros) +
    `\n\nAvise o cliente e marque o pedido como avisado no Totexgest.`
  );
}

function montarAvisoRepasse(nome: string | null, p: Pedido, ofertas: RepasseOferta[]): string {
  return (
    `📦 ${quemFala(nome)}apareceu opção de repasse pro pedido de *${p.modelo}*${doCliente(p)} (${AVISO_GESTOR}):\n` +
    linhasRepasse(ofertas)
  );
}

/** Anúncio de repasse no grupo de encomenda: o texto já vem com o preço do vendedor; aqui entram o pedido e a Ref. */
function montarAnuncioRepasse(nome: string | null | undefined, p: Pedido, o: RepasseOferta, post: string): string {
  return (
    `📦 ${quemFala(nome)}opção de repasse pro pedido de *${p.modelo}*${doCliente(p)}:\n\n` +
    post.trim() +
    `\n\nRef. ${o.ref}\nInteressou? Passe a Ref. pro gestor.`
  );
}

/** Só pro grupo do gestor: aqui a origem aparece inteira. */
function montarAvisoGestor(
  p: Pedido, vendedor: string | null | undefined, o: RepasseOferta,
  origem: { grupo: string | null; codigo: string | null; quem: string | null; quando: string; precoOrigem: number | null; margem: number | null },
): string {
  const grupo = [origem.grupo, origem.codigo ? `(${origem.codigo})` : null].filter(Boolean).join(" ") || "grupo de repasse";
  const valores = [
    origem.precoOrigem != null ? `Preço de origem: ${brl(origem.precoOrigem)}` : null,
    origem.margem != null ? `margem ${brl(origem.margem)}` : null,
    `final ${brl(o.preco)}`,
  ].filter(Boolean).join(" · ");
  return (
    `📦 *Repasse oferecido* · Ref. ${o.ref}\n` +
    `Carro: *${o.titulo}*\n` +
    `Pedido: *${p.modelo}*${doCliente(p)} · vendedor ${String(vendedor || "").trim() || "não informado"}\n` +
    `Origem: ${grupo}${origem.quem ? ` · postado por ${origem.quem}` : ""} · ${origem.quando}\n` +
    valores
  );
}

// ─── Log ─────────────────────────────────────────────────────────────────────────────────

async function registrar(
  sb: Sb, cfg: GrupoConfig, input: EncomendaInput, text: string, p: Pedido | null, extra: Record<string, unknown>,
): Promise<void> {
  try {
    await sb.from("encomenda_pedidos").upsert({
      tenant_id: cfg.tenant_id ?? input.tenantId ?? null,
      grupo_id: cfg.id,
      source_message_id: input.messageId,
      member_phone: input.senderPhone ?? null,
      member_name: input.senderName ?? null,
      raw_text: text.slice(0, 2000),
      cliente_nome: p?.cliente ?? null,
      marca: p?.marca ?? null,
      modelo: p?.modelo ?? null,
      ano_min: p?.anoMin ?? null,
      ano_max: p?.anoMax ?? null,
      preco_max: p?.precoMax ?? null,
      cambio: p?.cambio ?? null,
      observacao: p?.observacao ?? null,
      ...extra,
    }, { onConflict: "grupo_id,source_message_id" });
  } catch (e) {
    console.warn("[encomendas] log falhou:", (e as Error).message);
  }
}
