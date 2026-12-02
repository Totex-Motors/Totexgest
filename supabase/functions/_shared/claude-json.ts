/**
 * Chamada curta à Anthropic devolvendo JSON (extração/avaliação pós-ligação).
 * Chave: ANTHROPIC_API_KEY do tenant (fallback global) via getIntegrationKey.
 * Nunca lança: sem chave/erro → null (quem chama segue sem o dado).
 */
import type { SupabaseClient } from "jsr:@supabase/supabase-js@2";
import { getIntegrationKey } from "./config.ts";

export const CLAUDE_FAST = "claude-haiku-4-5-20251001";
/** Sonnet atual (o 4.5 saiu do ar na API em 30/11/2026). */
export const CLAUDE_SONNET = "claude-sonnet-5-5";

// Modelos que a Anthropic já desligou (a API devolve 404). Se um deles ainda estiver gravado numa
// configuração antiga (OPTIMIZER_MODEL, VEHICLE_PAGE_MODEL…), usa o substituto em vez de quebrar.
const MODELOS_DESLIGADOS: Record<string, string> = {
  "claude-sonnet-4-5-20250929": CLAUDE_SONNET,
  "claude-sonnet-4-5": CLAUDE_SONNET,
  "claude-sonnet-4-20250514": CLAUDE_SONNET,
  "claude-3-7-sonnet-20250219": CLAUDE_SONNET,
  "claude-3-5-sonnet-20241022": CLAUDE_SONNET,
};
export function modeloVigente(model: string): string {
  return MODELOS_DESLIGADOS[String(model || "").trim()] || model;
}
/** output_config.effort só existe nos modelos novos (Haiku 4.5 e anteriores devolvem erro). */
export function aceitaEffort(model: string): boolean {
  return /^claude-(sonnet|opus|haiku)-5|^claude-(fable|mythos)-|^claude-opus-4-[5-8]|^claude-sonnet-4-6/.test(model);
}

export function extractJson(text: string): Record<string, any> | null {
  if (!text) return null;
  let t = text.trim();
  const fence = t.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) t = fence[1].trim();
  const first = t.indexOf("{"); const last = t.lastIndexOf("}");
  if (first === -1 || last === -1) return null;
  try { return JSON.parse(t.slice(first, last + 1)); } catch { return null; }
}

export async function askClaudeJson(
  sb: SupabaseClient, tenantId: string | null, system: string, user: string,
  opts: { model?: string; maxTokens?: number; tag?: string; effort?: "low" | "medium" | "high" } = {},
): Promise<Record<string, any> | null> {
  const key = await getIntegrationKey(sb, "ANTHROPIC_API_KEY", tenantId || undefined);
  if (!key) { console.warn(`[claude-json${opts.tag ? ":" + opts.tag : ""}] sem ANTHROPIC_API_KEY`); return null; }
  const model = modeloVigente(opts.model || (await getIntegrationKey(sb, "NINA_REVIEW_MODEL")) || CLAUDE_FAST);
  // Nos modelos novos o raciocínio vem ligado e conta dentro do max_tokens: o nível de esforço
  // controla quanto ele pensa (extração/redação em JSON não precisa de muito).
  const effort = opts.effort && aceitaEffort(model) ? { output_config: { effort: opts.effort } } : {};
  try {
    const r = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-api-key": key, "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ model, max_tokens: opts.maxTokens || 1500, ...effort, system, messages: [{ role: "user", content: user }] }),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { console.warn(`[claude-json${opts.tag ? ":" + opts.tag : ""}] ${r.status} ${JSON.stringify(j).slice(0, 200)}`); return null; }
    // lê só os blocos de texto (a resposta pode começar com blocos "thinking")
    const text = Array.isArray(j?.content) ? j.content.filter((c: any) => c?.type === "text").map((c: any) => c?.text || "").join("") : "";
    if (j?.stop_reason && j.stop_reason !== "end_turn") console.warn(`[claude-json${opts.tag ? ":" + opts.tag : ""}] stop_reason=${j.stop_reason} (modelo ${model})`);
    return extractJson(text);
  } catch (e) {
    console.warn(`[claude-json${opts.tag ? ":" + opts.tag : ""}] erro:`, (e as Error).message);
    return null;
  }
}
