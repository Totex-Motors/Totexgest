// ============================================================================
// ENCOMENDAS — regras de casamento (puras, sem rede nem banco: testáveis no vitest)
//
// - titleMatches: o modelo pedido bate com o título de um carro (palavra inteira,
//   sem acento, e pelo som: "tanque" acha "Tank", "corola" acha "Corolla").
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

/** Cada palavra do modelo pedido aparece inteira no título (direto ou pelo som). */
export function titleMatches(modelo: string | null | undefined, titulo: string | null | undefined): boolean {
  const pedidas = modelWords(modelo);
  if (pedidas.length === 0) return false;
  const doCarro = splitWords(String(titulo ?? ""));
  if (doCarro.length === 0) return false;
  const doCarroSom = doCarro.map(foldSound);
  return pedidas.every((w) => doCarro.includes(w) || doCarroSom.includes(foldSound(w)));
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
    if (!titleMatches(pedido.modelo, p.modelo)) continue;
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
