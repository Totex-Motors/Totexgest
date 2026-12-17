// ============================================================================
// ENCOMENDAS — regras de casamento (puras, sem rede nem banco: testáveis no vitest)
//
// - titleMatches: o modelo pedido bate com o título de um carro (palavra inteira,
//   sem acento, sem hífen/espaço e pelo som: "tanque" acha "Tank", "corola" acha "Corolla",
//   "HRV" acha "HR-V", "HB 20" acha "HB20").
// - matchRepasse: ofertas dos grupos de repasse que servem pra um pedido. Só devolve
//   Ref., título e o PREÇO FINAL (já com a margem da regra por faixa) — nunca o grupo,
//   quem postou nem o preço de origem.
// - pickSimilares: carros do NOSSO estoque na mesma faixa de preço, pra o vendedor
//   tentar encaixar o cliente antes de pensar em repasse.
// ============================================================================

export interface PedidoMatch {
  modelo: string | null;
  anoMin: number | null;
  anoMax: number | null;
  precoMax: number | null;
}

export interface RepassePost {
  ref_code: string | null;
  modelo: string | null;
  preco_final: number | string | null;
  created_at: string;
  /** Preço pedido no grupo de origem e a margem aplicada no post da comunidade (só pra conta; nunca saem na oferta). */
  preco_original?: number | string | null;
  margem?: number | string | null;
  /** "posted" = repostado na comunidade Abaixo da Tabela; "catalogado" = grupo só de busca. */
  status?: string | null;
  /** Anúncio original. Só entra na comparação (a versão — "Touring", "Premier" — costuma estar só aqui); nunca sai na oferta. */
  source_text?: string | null;
}

export interface RepasseOferta {
  ref: string;
  titulo: string;
  ano: number | null;
  preco: number;
  postado_em: string;
}

export interface VeiculoEstoque {
  id: string | number;
  brand?: string | null;
  model?: string | null;
  version?: string | null;
  year?: number | string | null;
  price?: number | string | null;
  mileage?: number | string | null;
  status?: string | null;
  bodyType?: string | null;
}

export const norm = (s: unknown): string =>
  String(s ?? "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");

/** O som da palavra: "tanque" → "tank", "corolla" → "corola", "hylux" → "hilux". */
export const foldSound = (s: string): string =>
  s.replace(/que\b/g, "k").replace(/qu/g, "k").replace(/ck/g, "k").replace(/y/g, "i").replace(/([a-z])\1/g, "$1");

const splitWords = (s: string): string[] => norm(s).split(/[^a-z0-9-]+/).filter(Boolean);

/** Palavras que identificam o modelo (sem anos soltos nem letras isoladas). */
export function modelWords(modelo: string | null | undefined): string[] {
  return splitWords(String(modelo ?? "")).filter((t) => t.length >= 2 && !/^(19|20)\d{2}$/.test(t));
}

const semHifen = (w: string): string => w.replace(/-/g, "");

/**
 * Formas de comparar as palavras de um título: cada palavra (sem hífen e pelo som) e as vizinhas
 * coladas, pra "HB 20" achar "HB20", "HRV" achar "HR-V" e "T Cross" achar "T-Cross".
 */
function formas(texto: string | null | undefined): Set<string> {
  const ws = splitWords(String(texto ?? "")).map(semHifen).filter(Boolean);
  const out = new Set<string>();
  for (let i = 0; i < ws.length; i++) {
    out.add(ws[i]); out.add(foldSound(ws[i]));
    if (i + 1 < ws.length) { const j = ws[i] + ws[i + 1]; out.add(j); out.add(foldSound(j)); }
  }
  return out;
}

/** Palavras do pedido que NÃO estão no título (comparação por palavra inteira, sem hífen e pelo som). */
function faltando(pedidas: string[], f: Set<string>): string[] {
  return pedidas.filter((w) => { const x = semHifen(w); return !(f.has(x) || f.has(foldSound(x))); });
}

/** O modelo escrito tudo junto ("HB 20" → "hb20", "T Cross" → "tcross"), quando é curto o bastante pra ser um nome só. */
function modeloColado(modelo: string | null | undefined): string | null {
  const ws = splitWords(String(modelo ?? "")).map(semHifen).filter((t) => t && !/^(19|20)\d{2}$/.test(t));
  if (ws.length < 2 || ws.length > 3) return null;
  const junto = ws.join("");
  return junto.length >= 3 && junto.length <= 10 ? junto : null;
}

/** Cada palavra do modelo pedido aparece inteira no título (direto, sem hífen/espaço ou pelo som). */
export function titleMatches(modelo: string | null | undefined, titulo: string | null | undefined): boolean {
  const pedidas = modelWords(modelo);
  if (pedidas.length === 0) return false;
  const f = formas(titulo);
  if (f.size === 0) return false;
  if (faltando(pedidas, f).length === 0) return true;
  const colado = modeloColado(modelo);
  return colado != null && (f.has(colado) || f.has(foldSound(colado)));
}

/**
 * Oferta de repasse × pedido. O título do repasse é só "marca modelo ano"; a versão ("Touring",
 * "Premier") fica no anúncio. Então: o carro tem que ser reconhecido pelo TÍTULO (pelo menos uma
 * palavra do pedido) e o que faltar pode estar no anúncio. Assim "aceito troca por Civic" no anúncio
 * de um Corolla não vira oferta de Civic.
 */
export function repasseMatches(modelo: string | null | undefined, titulo: string | null | undefined, anuncio?: string | null): boolean {
  if (titleMatches(modelo, titulo)) return true;
  const pedidas = modelWords(modelo);
  if (pedidas.length < 2 || !anuncio) return false;
  const noTitulo = formas(titulo);
  const resto = faltando(pedidas, noTitulo);
  if (resto.length === pedidas.length) return false; // nada do pedido no título: não é esse carro
  return faltando(resto, formas(anuncio)).length === 0;
}

/** Ano de 4 dígitos citado num texto ("GWM Tank 300 2024" → 2024). Com dois, fica o maior (ano modelo). */
export function yearFrom(text: string | null | undefined): number | null {
  const anos = (String(text ?? "").match(/\b(?:19|20)\d{2}\b/g) ?? []).map(Number).filter((y) => y >= 1980 && y <= 2100);
  return anos.length ? Math.max(...anos) : null;
}

const num = (v: unknown): number | null => {
  const n = Number(v);
  return v != null && v !== "" && Number.isFinite(n) && n > 0 ? n : null;
};

/**
 * Ofertas de repasse que servem pro pedido. `posts` já vem filtrado por loja, status
 * "posted" e janela de dias. Mais recente primeiro; no máximo `max`.
 */
export function matchRepasse(
  pedido: PedidoMatch,
  posts: RepassePost[],
  opts: { anoTolerancia?: number; precoFolgaPct?: number; max?: number; ignorarRefs?: string[] } = {},
): RepasseOferta[] {
  const tol = Math.max(0, opts.anoTolerancia ?? 1);
  const folga = 1 + Math.max(0, opts.precoFolgaPct ?? 10) / 100;
  const ignorar = new Set(opts.ignorarRefs ?? []);
  const vistos = new Set<string>();
  const out: RepasseOferta[] = [];

  const ordenados = [...posts].sort((a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : 0));
  for (const p of ordenados) {
    const ref = String(p.ref_code ?? "").trim();
    const preco = num(p.preco_final);
    if (!ref || preco == null || !p.modelo) continue; // sem Ref. ou sem preço final não é oferta mostrável
    if (ignorar.has(ref) || vistos.has(ref)) continue;
    if (!repasseMatches(pedido.modelo, p.modelo, p.source_text)) continue;
    const ano = yearFrom(p.modelo);
    if (ano != null) {
      if (pedido.anoMin != null && ano < pedido.anoMin - tol) continue;
      if (pedido.anoMax != null && ano > pedido.anoMax + tol) continue;
    }
    if (pedido.precoMax != null && preco > pedido.precoMax * folga) continue;
    vistos.add(ref);
    out.push({ ref, titulo: p.modelo.trim(), ano, preco, postado_em: p.created_at });
    if (out.length >= Math.max(1, opts.max ?? 2)) break;
  }
  return out;
}

/** Oferta de repasse vale no máximo isto: mais velha que 5 dias, o carro pode já ter sido vendido (Marco, 17/12/2026). */
export const REPASSE_MAX_DIAS = 5;

/** Janela da busca no repasse, em dias: a do grupo de encomenda, nunca acima de REPASSE_MAX_DIAS. */
export function janelaRepasseDias(doGrupo: number | null | undefined): number {
  const n = Number(doGrupo);
  return Math.min(REPASSE_MAX_DIAS, Number.isFinite(n) && n >= 1 ? Math.floor(n) : REPASSE_MAX_DIAS);
}

/** Margem do grupo de encomenda sobre o preço de origem do repasse, igual pra todo carro (Marco, 17/12/2026). */
export const MARGEM_ENCOMENDA_PADRAO = 12000;

export function margemEncomenda(doGrupo: number | string | null | undefined): number {
  const n = Number(doGrupo);
  return doGrupo != null && doGrupo !== "" && Number.isFinite(n) && n >= 0 ? n : MARGEM_ENCOMENDA_PADRAO;
}

/** Preço de origem do post: o gravado; sem ele, o preço da comunidade menos a margem de lá. */
export function precoOrigemDoPost(p: RepassePost): number | null {
  const orig = num(p.preco_original);
  if (orig != null) return orig;
  const final = num(p.preco_final);
  if (final == null) return null;
  const m = Number(p.margem);
  return Number.isFinite(m) && m >= 0 && final - m > 0 ? final - m : null;
}

/** Preço que o vendedor vê no grupo de encomenda: origem + margem do grupo. Sem preço de origem, não há oferta. */
export function precoParaEncomenda(p: RepassePost, margem: number): number | null {
  const orig = precoOrigemDoPost(p);
  return orig != null ? orig + margem : null;
}

/**
 * Trava do anúncio que vai pro grupo de encomenda: true = o texto deixa escapar a origem
 * (o preço de origem ou um celular/link de contato) e NÃO pode ser postado.
 */
export function anuncioVazaOrigem(post: string, precoOrigem: number | null): boolean {
  const t = String(post ?? "");
  if (/wa\.me\/|api\.whatsapp\.com/i.test(t)) return true;
  if (/(?<!\d)(?:55)?(?:\(?\d{2}\)?[\s-]?)?9\d{4}[-\s]?\d{4}(?!\d)/.test(t)) return true; // celular, com ou sem DDD
  if (precoOrigem != null && precoOrigem > 0) {
    const semPonto = t.replace(/(\d)\.(?=\d{3}(?!\d))/g, "$1");
    if (new RegExp(`(?<!\\d)${Math.round(precoOrigem)}(?!\\d)`).test(semPonto)) return true;
  }
  return false;
}

/**
 * Primeiro o que foi postado na comunidade Abaixo da Tabela (status "posted"); só se sobrar lugar
 * entram os carros dos grupos "só busca" (catalogados). Dentro de cada parte, mais recente primeiro.
 */
export function matchRepassePrioridade(
  pedido: PedidoMatch,
  posts: RepassePost[],
  opts: { anoTolerancia?: number; precoFolgaPct?: number; max?: number; ignorarRefs?: string[] } = {},
): RepasseOferta[] {
  const max = Math.max(1, opts.max ?? 2);
  const naComunidade = matchRepasse(pedido, posts.filter((p) => p.status === "posted"), { ...opts, max });
  if (naComunidade.length >= max) return naComunidade;
  const resto = matchRepasse(pedido, posts.filter((p) => p.status !== "posted"), {
    ...opts,
    max: max - naComunidade.length,
    ignorarRefs: [...(opts.ignorarRefs ?? []), ...naComunidade.map((o) => o.ref)],
  });
  return [...naComunidade, ...resto];
}

/**
 * Carros do nosso estoque na faixa do pedido (referência = teto do cliente ou, sem teto,
 * o preço da oferta de repasse). Sem referência de preço não há como dizer o que é "parecido".
 */
export function pickSimilares(
  pedido: PedidoMatch,
  estoque: VeiculoEstoque[],
  opts: { precoRef?: number | null; abaixoPct?: number; precoFolgaPct?: number; anosAbaixo?: number; max?: number } = {},
): VeiculoEstoque[] {
  const ref = num(opts.precoRef ?? pedido.precoMax);
  if (ref == null) return [];
  const piso = ref * (1 - Math.max(0, opts.abaixoPct ?? 25) / 100);
  const teto = ref * (1 + Math.max(0, opts.precoFolgaPct ?? 10) / 100);
  const anoPiso = pedido.anoMin != null ? pedido.anoMin - Math.max(0, opts.anosAbaixo ?? 2) : null;

  return estoque
    .filter((v) => !v.status || String(v.status).toUpperCase() === "ACTIVE")
    .filter((v) => !/moto/i.test(String(v.bodyType ?? "")))
    .filter((v) => {
      const preco = num(v.price);
      if (preco == null || preco < piso || preco > teto) return false;
      const ano = num(v.year);
      return anoPiso == null || ano == null || ano >= anoPiso;
    })
    .sort((a, b) => Math.abs(Number(a.price) - ref) - Math.abs(Number(b.price) - ref))
    .slice(0, Math.max(1, opts.max ?? 3));
}
