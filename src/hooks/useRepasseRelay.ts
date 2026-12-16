import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { supabase } from "@/lib/supabase";
import { callUazapi } from "@/lib/uazapiProxy";

/**
 * Repasse Relay — hooks da tela de configuração (Configurações › Integrações).
 * Fala direto com as tabelas repasse_relay_config / repasse_relay_posts (RLS de
 * admin do tenant) e com a edge function repasse-relay (preview).
 */

export type RepasseVoice = "equilibrado" | "vendedor" | "consultor" | "descolado";

/** Uma faixa de margem: vale até o preço `ate` (inclusive); `ate: null` = "acima disso". */
export interface RepasseMarginTier { ate: number | null; margem: number }

/** Faixas padrão (02/12/2026): até R$ 120 mil → R$ 5 mil; até R$ 200 mil → R$ 8 mil; acima → R$ 10 mil. */
export const DEFAULT_MARGIN_TIERS: RepasseMarginTier[] = [
  { ate: 120000, margem: 5000 },
  { ate: 200000, margem: 8000 },
  { ate: null, margem: 10000 },
];

export interface RepasseConfig {
  id: string;
  /** Código do grupo de repasse (R1, R2…), gerado no banco. Vai na "Ref." de cada post. */
  code: string | null;
  source_group_name: string | null;
  tenant_id: string;
  instance_id: string;
  source_group_jid: string;
  target_group_jid: string;
  margin: number;
  /** Margem por faixa do preço anunciado no grupo de origem. Sem faixas, vale a `margin` fixa. */
  margin_tiers: RepasseMarginTier[] | null;
  voice: RepasseVoice;
  signature: string;
  model: string;
  min_source_price: number | null;
  max_source_price: number | null;
  post_without_price: boolean;
  active: boolean;
  /** true = só alimenta a busca das encomendas; não reposta na comunidade. */
  so_busca?: boolean;
  created_at?: string;
  updated_at?: string;
}

export interface RepasseLogRow {
  id: string;
  config_id: string | null;
  source_message_id: string;
  source_text: string | null;
  target_group_jid: string | null;
  modelo: string | null;
  preco_original: number | null;
  margem: number | null;
  preco_final: number | null;
  post_text: string | null;
  status: "posted" | "catalogado" | "skipped" | "error";
  /** Referência impressa no post: <grupo>-<ddmm>-<hhmm> (ex.: R2-1111-1432). */
  ref_code: string | null;
  skip_reason: string | null;
  error: string | null;
  /** Quem postou o anúncio no grupo de repasse (nome no WhatsApp). */
  sender?: string | null;
  created_at: string;
}

export interface UazapiGroup {
  jid: string;
  name: string;
}

export interface RepassePreview {
  modelo: string | null;
  precoOriginal: number | null;
  margem: number;
  precoFinal: number | null;
  abaixoFinal: number | null;
  post: string;
  targetGroupJid: string;
}

/** Configs do tenant (normalmente uma). */
export function useRepasseConfigs() {
  return useQuery({
    queryKey: ["repasse-configs"],
    queryFn: async () => {
      const { data, error } = await supabase
        .from("repasse_relay_config")
        .select("*")
        .order("created_at", { ascending: true });
      if (error) throw error;
      return (data ?? []) as RepasseConfig[];
    },
  });
}

/** Instâncias UAZAPI do tenant (o relay só usa número não oficial). */
export function useUazapiInstances(tenantId: string | null) {
  return useQuery({
    queryKey: ["repasse-instances", tenantId],
    enabled: !!tenantId,
    queryFn: async () => {
      const { data } = await supabase
        .from("whatsapp_instances")
        .select("id, name, status, provider")
        .eq("tenant_id", tenantId!)
        .order("name");
      return ((data ?? []) as { id: string; name: string; status: string | null; provider: string | null }[])
        .filter((i) => i.provider !== "meta_cloud");
    },
  });
}

/** Grupos que a instância participa (pra escolher origem/destino sem colar JID). */
export function useUazapiGroups(instanceId: string | null) {
  return useQuery({
    queryKey: ["repasse-groups", instanceId],
    enabled: !!instanceId,
    staleTime: 60_000,
    queryFn: async (): Promise<UazapiGroup[]> => {
      const res = await callUazapi<{ groups?: any[]; Groups?: any[] }>("group_list", instanceId);
      const raw = (res?.data?.groups ?? res?.data?.Groups ?? []) as any[];
      return raw
        .map((g) => ({
          jid: String(g.JID ?? g.jid ?? g.id ?? ""),
          name: String(g.Name ?? g.name ?? g.subject ?? g.JID ?? "Grupo"),
        }))
        .filter((g) => g.jid.endsWith("@g.us"))
        .sort((a, b) => a.name.localeCompare(b.name));
    },
  });
}

/** Cria ou atualiza uma config. tenant_id vem do default (get_tenant_id) no insert. */
export function useSaveRepasseConfig() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (cfg: Partial<RepasseConfig> & { instance_id: string; source_group_jid: string; target_group_jid: string }) => {
      const payload = {
        instance_id: cfg.instance_id,
        source_group_jid: cfg.source_group_jid,
        source_group_name: cfg.source_group_name ?? null,
        target_group_jid: cfg.target_group_jid,
        margin: cfg.margin ?? 5000,
        margin_tiers: cfg.margin_tiers ?? null,
        voice: cfg.voice ?? "equilibrado",
        signature: (cfg.signature ?? "TOTEX Motors").trim() || "TOTEX Motors",
        min_source_price: cfg.min_source_price ?? null,
        max_source_price: cfg.max_source_price ?? null,
        post_without_price: cfg.post_without_price ?? false,
        active: cfg.active ?? true,
        so_busca: cfg.so_busca ?? false,
      };
      if (cfg.id) {
        const { error } = await supabase.from("repasse_relay_config").update(payload).eq("id", cfg.id);
        if (error) throw error;
        return cfg.id;
      }
      const { data, error } = await supabase.from("repasse_relay_config").insert(payload).select("id").single();
      if (error) throw error;
      return (data as { id: string }).id;
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: ["repasse-configs"] }),
  });
}

/** Liga/desliga sem abrir o formulário. */
export function useToggleRepasseConfig() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({ id, active }: { id: string; active: boolean }) => {
      const { error } = await supabase.from("repasse_relay_config").update({ active }).eq("id", id);
      if (error) throw error;
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: ["repasse-configs"] }),
  });
}

export function useDeleteRepasseConfig() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (id: string) => {
      const { error } = await supabase.from("repasse_relay_config").delete().eq("id", id);
      if (error) throw error;
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: ["repasse-configs"] }),
  });
}

/**
 * Últimos posts processados (auditoria). Com `ref`, busca pela referência impressa no post
 * (ex.: "R2-1111-1432", ou só "R2-1111" pra ver tudo do grupo R2 no dia 11/11).
 */
export function useRepasseLog(limit = 20, ref = "") {
  const term = ref.trim().toUpperCase().replace(/^REF\.?\s*/, "").replace(/[^A-Z0-9-]/g, "");
  return useQuery({
    queryKey: ["repasse-log", limit, term],
    queryFn: async () => {
      let q = supabase
        .from("repasse_relay_posts")
        .select("id, config_id, source_message_id, source_text, target_group_jid, modelo, preco_original, margem, preco_final, post_text, status, ref_code, skip_reason, error, sender, created_at")
        .order("created_at", { ascending: false })
        .limit(limit);
      if (term) q = q.ilike("ref_code", `${term}%`);
      const { data, error } = await q;
      if (error) throw error;
      return (data ?? []) as RepasseLogRow[];
    },
    refetchInterval: 30_000,
  });
}

/**
 * Link de convite do grupo da comunidade (abre o grupo no WhatsApp). O WhatsApp não tem link pra
 * uma mensagem específica de grupo — por isso a tela abre o grupo e copia a Ref. pra buscar lá.
 */
export function useGroupInviteLink(instanceId: string | null, groupJid: string | null, enabled = true) {
  return useQuery({
    queryKey: ["repasse-group-link", instanceId, groupJid],
    enabled: enabled && !!instanceId && !!groupJid,
    staleTime: 60 * 60_000,
    queryFn: async (): Promise<string | null> => {
      const res = await callUazapi<{ invite_link?: string | null }>("group_invite_link", instanceId, { groupjid: groupJid });
      return res?.data?.invite_link ?? null;
    },
  });
}

/** Extrai o código de convite de um link do WhatsApp (ou aceita o código puro). */
export function extractInviteCode(input: string): string {
  const s = (input || "").trim();
  const m = s.match(/chat\.whatsapp\.com\/([A-Za-z0-9_-]+)/i);
  if (m) return m[1];
  if (/^[A-Za-z0-9_-]{8,40}$/.test(s)) return s;
  return "";
}

export interface ResolvedGroup { jid: string; name: string; }

/** Resolve um link de grupo → JID + nome (só leitura, não entra). */
export function useResolveGroupLink() {
  return useMutation({
    mutationFn: async ({ instanceId, link }: { instanceId: string; link: string }): Promise<ResolvedGroup> => {
      const code = extractInviteCode(link);
      if (!code) throw new Error("Link inválido. Cole o link do grupo (chat.whatsapp.com/…).");
      const res = await callUazapi<any>("group_invite_info", instanceId, { invitecode: code });
      const g = res?.data?.group ?? res?.data ?? {};
      const jid = String(g.JID ?? g.jid ?? "");
      if (!jid.endsWith("@g.us")) throw new Error("Não consegui identificar o grupo por esse link.");
      return { jid, name: String(g.Name ?? g.name ?? jid) };
    },
  });
}

/** Faz o número entrar num grupo pelo link (pode exigir aprovação de admin). */
export function useJoinGroupByLink() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({ instanceId, link }: { instanceId: string; link: string }): Promise<{ jid: string }> => {
      const code = extractInviteCode(link);
      if (!code) throw new Error("Link inválido.");
      const res = await callUazapi<any>("group_join", instanceId, { invitecode: code });
      const g = res?.data?.group ?? {};
      return { jid: String(g.JID ?? "") };
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: ["repasse-groups"] }),
  });
}

/** Gera o post SEM enviar (botão "Testar"), via edge function repasse-relay. */
export function usePreviewRepasse() {
  return useMutation({
    mutationFn: async (args: { instance_id: string; source_group_jid: string; text: string }): Promise<RepassePreview> => {
      const { data, error } = await supabase.functions.invoke("repasse-relay", {
        body: { action: "preview", ...args },
      });
      if (error) {
        let message = error.message || "Falha ao gerar a prévia";
        try {
          const ctx = await (error as any).context?.json?.();
          if (ctx?.error) message = ctx.error;
        } catch { /* mantém a mensagem padrão */ }
        throw new Error(message);
      }
      if (data && typeof data === "object" && "error" in data && !("ok" in data)) {
        throw new Error((data as any).error);
      }
      return (data as { data: RepassePreview }).data;
    },
  });
}
