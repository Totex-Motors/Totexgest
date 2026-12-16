import { useEffect, useMemo, useState } from "react";
import { Loader2, Save, Repeat, Sparkles, ArrowRight, Trash2, Link2, Plus, Search, Hash, Copy, ExternalLink, ChevronDown } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useAuth } from "@/contexts/AuthContext";
import {
  useRepasseConfigs, useUazapiInstances, useUazapiGroups,
  useSaveRepasseConfig, useDeleteRepasseConfig, useRepasseLog, usePreviewRepasse,
  useResolveGroupLink, useJoinGroupByLink, useGroupInviteLink,
  DEFAULT_MARGIN_TIERS,
  type RepasseConfig, type RepasseVoice, type RepasseLogRow, type RepasseMarginTier,
} from "@/hooks/useRepasseRelay";

/**
 * Configurações › Integrações › Repasse → Comunidade.
 * Monitora um ou mais grupos de repasse e reposta os carros no grupo da comunidade
 * (TOTEX Abaixo da Tabela) com a margem embutida e no tom da loja.
 *
 * Cada grupo de repasse tem um código (R1, R2…). Todo post sai com "Ref. R2-1111-1432"
 * no rodapé: grupo R2, postado em 11/11 às 14:32. A busca do histórico acha pela Ref.
 */

const brl = (n: number | null | undefined) =>
  n == null ? "—" : new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL", maximumFractionDigits: 0 }).format(n);

const onlyDigits = (s: string) => {
  const d = s.replace(/[^\d]/g, "");
  return d ? parseInt(d, 10) : 0;
};

const VOICE_LABEL: Record<RepasseVoice, string> = {
  equilibrado: "Equilibrado (recomendado)",
  vendedor: "Vendedor animado",
  consultor: "Consultor confiável",
  descolado: "Descolado / informal",
};

type FormState = {
  id?: string;
  instance_id: string;
  source_group_jid: string;
  target_group_jid: string;
  margin: number;
  /** Margem por faixa do preço anunciado no grupo de repasse (a última faixa é "acima disso"). */
  margin_tiers: RepasseMarginTier[];
  voice: RepasseVoice;
  signature: string;
  post_without_price: boolean;
  active: boolean;
  so_busca: boolean;
};

const cloneTiers = (t?: RepasseMarginTier[] | null): RepasseMarginTier[] =>
  (t && t.length ? t : DEFAULT_MARGIN_TIERS).map((x) => ({ ate: x.ate, margem: x.margem }));

const EMPTY: FormState = {
  instance_id: "", source_group_jid: "", target_group_jid: "",
  margin: 5000, margin_tiers: cloneTiers(), voice: "equilibrado", signature: "TOTEX Motors",
  post_without_price: false, active: true, so_busca: false,
};

const fromConfig = (c: RepasseConfig): FormState => ({
  id: c.id, instance_id: c.instance_id,
  source_group_jid: c.source_group_jid, target_group_jid: c.target_group_jid,
  margin: Number(c.margin) || 5000, margin_tiers: cloneTiers(c.margin_tiers), voice: c.voice, signature: c.signature,
  post_without_price: c.post_without_price, active: c.active, so_busca: !!c.so_busca,
});

export function RepasseRelaySection() {
  const { tenantId } = useAuth();
  const { data: configs = [], isLoading } = useRepasseConfigs();
  const { data: instances = [] } = useUazapiInstances(tenantId);
  const save = useSaveRepasseConfig();
  const del = useDeleteRepasseConfig();
  const resolveLink = useResolveGroupLink();
  const joinLink = useJoinGroupByLink();
  const [link, setLink] = useState("");

  // Qual grupo de repasse está aberto no formulário: id da config ou "new" (adicionando outro).
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [form, setForm] = useState<FormState>(EMPTY);
  useEffect(() => {
    if (selectedId === "new") return;
    const c = configs.find((x) => x.id === selectedId) ?? configs[0];
    if (c) {
      if (c.id !== selectedId) setSelectedId(c.id);
      setForm(fromConfig(c));
    }
  }, [configs, selectedId]);
  const selected = configs.find((c) => c.id === form.id);

  const startNew = () => {
    const base = configs[0];
    setSelectedId("new");
    setLink("");
    setForm({
      ...EMPTY,
      instance_id: base?.instance_id ?? "",
      target_group_jid: base?.target_group_jid ?? "",
      margin: base ? Number(base.margin) || 5000 : EMPTY.margin,
      margin_tiers: cloneTiers(base?.margin_tiers),
      voice: base?.voice ?? EMPTY.voice,
      signature: base?.signature ?? EMPTY.signature,
    });
  };

  const { data: groups = [], isLoading: groupsLoading, isError: groupsError } =
    useUazapiGroups(form.instance_id || null);
  const groupName = (jid: string, saved?: string | null) =>
    groups.find((g) => g.jid === jid)?.name ?? saved ?? jid;

  // Garante que o JID salvo apareça no select mesmo enquanto a lista carrega.
  const groupOptions = useMemo(() => {
    const map = new Map(groups.map((g) => [g.jid, g.name]));
    for (const jid of [form.source_group_jid, form.target_group_jid]) {
      if (jid && !map.has(jid)) map.set(jid, jid);
    }
    return Array.from(map, ([jid, name]) => ({ jid, name }));
  }, [groups, form.source_group_jid, form.target_group_jid]);

  const setTier = (i: number, patch: Partial<RepasseMarginTier>) =>
    setForm((f) => ({ ...f, margin_tiers: f.margin_tiers.map((t, k) => (k === i ? { ...t, ...patch } : t)) }));

  const canSave = form.instance_id && form.source_group_jid && form.target_group_jid
    && form.source_group_jid !== form.target_group_jid;

  const addSourceByLink = async () => {
    if (!form.instance_id) { toast.info("Escolha o número primeiro."); return; }
    if (!link.trim()) { toast.info("Cole o link do grupo de repasse."); return; }
    try {
      const g = await resolveLink.mutateAsync({ instanceId: form.instance_id, link });
      const isMember = groups.some((x) => x.jid === g.jid);
      if (!isMember) {
        await joinLink.mutateAsync({ instanceId: form.instance_id, link });
        toast.success(`Pedido pra entrar em "${g.name}" enviado. Se o grupo exigir aprovação de admin, começa a valer quando aprovarem.`);
      } else {
        toast.success(`Grupo "${g.name}" definido como origem.`);
      }
      setForm((f) => ({ ...f, source_group_jid: g.jid }));
      setLink("");
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Erro ao adicionar pelo link");
    }
  };

  const onSave = async () => {
    if (form.source_group_jid === form.target_group_jid) {
      toast.error("O grupo de origem e o de destino não podem ser o mesmo.");
      return;
    }
    if (configs.some((c) => c.id !== form.id && c.source_group_jid === form.source_group_jid)) {
      toast.error("Esse grupo de repasse já está cadastrado. Abra ele na lista acima pra editar.");
      return;
    }
    try {
      const id = await save.mutateAsync({
        ...form,
        // a margem fixa antiga acompanha a primeira faixa (vale quando o anúncio vem sem preço)
        margin: form.margin_tiers[0]?.margem || form.margin,
        source_group_name: groupName(form.source_group_jid, selected?.source_group_name ?? null),
      });
      setSelectedId(id);
      toast.success(form.so_busca ? "Configuração salva. Os carros deste grupo passam a aparecer só na busca dos pedidos." : "Configuração salva. A partir de agora os carros do repasse são repostados sozinhos.");
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Erro ao salvar");
    }
  };

  const onDelete = async () => {
    if (!form.id) { setSelectedId(null); setForm(EMPTY); return; }
    try {
      await del.mutateAsync(form.id);
      setSelectedId(null);
      setForm(EMPTY);
      toast.success("Configuração removida.");
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Erro ao remover");
    }
  };

  if (isLoading) {
    return <div className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" /> Carregando…</div>;
  }

  return (
    <div className="space-y-4 max-w-2xl">
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base"><Hash className="h-4 w-4" /> Grupos de repasse</CardTitle>
          <CardDescription>
            Cada grupo tem um código. Todo carro repostado sai com <strong>Ref. código-dia/mês-hora</strong> no
            final (ex.: <span className="font-mono">Ref. R2-1111-1432</span> = grupo R2, postado em 11/11 às 14:32).
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-2">
          {configs.length === 0 && <p className="text-sm text-muted-foreground">Nenhum grupo cadastrado ainda. Preencha abaixo.</p>}
          {configs.map((c) => (
            <button
              key={c.id}
              type="button"
              onClick={() => { setSelectedId(c.id); setLink(""); }}
              className={`w-full flex items-center gap-3 rounded-md border px-3 py-2 text-left transition-colors ${
                c.id === form.id ? "border-primary bg-primary/5" : "border-border/60 hover:bg-muted/50"}`}
            >
              <Badge variant="outline" className="font-mono shrink-0">{c.code ?? "—"}</Badge>
              <span className="text-sm truncate flex-1">{groupName(c.source_group_jid, c.source_group_name)}</span>
              <span className={`text-[11px] shrink-0 ${c.active ? "text-emerald-600" : "text-muted-foreground"}`}>{c.active ? "ativo" : "pausado"}</span>
            </button>
          ))}
          <Button variant="outline" size="sm" className="w-full" onClick={startNew} disabled={selectedId === "new"}>
            <Plus className="h-4 w-4 mr-2" /> Adicionar outro grupo de repasse
          </Button>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <Repeat className="h-4 w-4" /> Repasse → Comunidade
            {selectedId === "new"
              ? <Badge variant="secondary" className="font-mono">novo</Badge>
              : selected?.code && <Badge variant="outline" className="font-mono">{selected.code}</Badge>}
            <Badge variant={form.active ? "default" : "secondary"} className="ml-auto">
              {form.active ? "Ativo" : "Pausado"}
            </Badge>
          </CardTitle>
          <CardDescription>
            Todo carro postado no <strong>grupo de repasse</strong> é reescrito no tom da loja — com a sua
            margem embutida, o preço original escondido e a foto real — e repostado sozinho no
            <strong> grupo da comunidade</strong>. Só posta em grupo (regra da API não oficial).
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-5">
          <div className="flex items-center justify-between">
            <div>
              <Label>Automação ligada</Label>
              <p className="text-xs text-muted-foreground">Desligado = os carros do repasse não são repostados.</p>
            </div>
            <Switch checked={form.active} onCheckedChange={(active) => setForm({ ...form, active })} />
          </div>

          <div className="flex items-center justify-between">
            <div>
              <Label>Só busca (não repostar)</Label>
              <p className="text-xs text-muted-foreground">Ligado = os carros deste grupo só aparecem como opção de repasse nos pedidos de clientes, com Ref. e preço final. Nada é postado na comunidade.</p>
            </div>
            <Switch checked={form.so_busca} onCheckedChange={(so_busca) => setForm({ ...form, so_busca })} />
          </div>

          <div className="space-y-1.5">
            <Label>Número (instância WhatsApp)</Label>
            <Select value={form.instance_id} onValueChange={(v) => setForm({ ...form, instance_id: v, source_group_jid: "", target_group_jid: "" })}>
              <SelectTrigger><SelectValue placeholder="Escolha o número que está nos dois grupos" /></SelectTrigger>
              <SelectContent>
                {instances.map((i) => (
                  <SelectItem key={i.id} value={i.id}>{i.name}{i.status === "connected" ? "" : ` (${i.status ?? "?"})`}</SelectItem>
                ))}
              </SelectContent>
            </Select>
            <p className="text-xs text-muted-foreground">Precisa ser um número que participa do grupo de repasse E do grupo da comunidade.</p>
          </div>

          <div className="grid sm:grid-cols-[1fr_auto_1fr] items-end gap-3">
            <div className="space-y-1.5">
              <Label>Grupo de repasse (origem)</Label>
              <Select
                value={form.source_group_jid}
                disabled={!form.instance_id || groupsLoading}
                onValueChange={(v) => setForm({ ...form, source_group_jid: v })}
              >
                <SelectTrigger><SelectValue placeholder={groupsLoading ? "Carregando grupos…" : "Escolha o grupo"} /></SelectTrigger>
                <SelectContent>
                  {groupOptions.map((g) => <SelectItem key={g.jid} value={g.jid}>{g.name}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
            <ArrowRight className="h-4 w-4 text-muted-foreground mb-2.5 hidden sm:block" />
            <div className="space-y-1.5">
              <Label>Comunidade (destino)</Label>
              <Select
                value={form.target_group_jid}
                disabled={!form.instance_id || groupsLoading}
                onValueChange={(v) => setForm({ ...form, target_group_jid: v })}
              >
                <SelectTrigger><SelectValue placeholder={groupsLoading ? "Carregando grupos…" : "Escolha o grupo"} /></SelectTrigger>
                <SelectContent>
                  {groupOptions.map((g) => <SelectItem key={g.jid} value={g.jid}>{g.name}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
          </div>
          {groupsError && <p className="text-xs text-amber-600">Não consegui listar os grupos dessa instância agora. Confira se ela está conectada.</p>}

          <div className="space-y-2 rounded-md border border-dashed border-border/70 p-3">
            <Label className="flex items-center gap-1.5"><Link2 className="h-3.5 w-3.5" /> Adicionar grupo de repasse por link</Label>
            <p className="text-xs text-muted-foreground">
              Cole o link de convite (chat.whatsapp.com/…). Se o número ainda não estiver no grupo, ele pede pra entrar —
              grupos com aprovação de admin só passam a valer depois que aprovarem.
            </p>
            <div className="flex gap-2">
              <Input
                placeholder="https://chat.whatsapp.com/…"
                value={link}
                onChange={(e) => setLink(e.target.value)}
              />
              <Button variant="outline" className="shrink-0" onClick={addSourceByLink}
                disabled={!form.instance_id || resolveLink.isPending || joinLink.isPending}>
                {(resolveLink.isPending || joinLink.isPending)
                  ? <Loader2 className="h-4 w-4 animate-spin" />
                  : <>Definir origem</>}
              </Button>
            </div>
          </div>

          <div className="grid sm:grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label>Sua margem por faixa de preço</Label>
              <div className="space-y-1.5">
                {form.margin_tiers.map((t, i) => (
                  <div key={i} className="flex items-center gap-2 text-sm">
                    {t.ate === null ? (
                      <span className="w-36 shrink-0 text-muted-foreground">Acima disso</span>
                    ) : (
                      <div className="w-36 shrink-0 flex items-center gap-1.5">
                        <span className="text-muted-foreground">Até</span>
                        <Input
                          inputMode="numeric"
                          className="h-8"
                          value={t.ate ? t.ate.toLocaleString("pt-BR") : ""}
                          onChange={(e) => setTier(i, { ate: onlyDigits(e.target.value) })}
                          aria-label={`Preço máximo da faixa ${i + 1}`}
                        />
                      </div>
                    )}
                    <ArrowRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                    <Input
                      inputMode="numeric"
                      className="h-8"
                      value={t.margem ? t.margem.toLocaleString("pt-BR") : ""}
                      onChange={(e) => setTier(i, { margem: onlyDigits(e.target.value) })}
                      aria-label={`Margem da faixa ${i + 1}`}
                    />
                  </div>
                ))}
              </div>
              <p className="text-xs text-muted-foreground">A faixa é a do preço anunciado no grupo de repasse. A margem é somada a esse preço e o "abaixo da FIPE" é recalculado sozinho.</p>
            </div>
            <div className="space-y-1.5">
              <Label>Tom do post</Label>
              <Select value={form.voice} onValueChange={(v) => setForm({ ...form, voice: v as RepasseVoice })}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  {(Object.keys(VOICE_LABEL) as RepasseVoice[]).map((v) => (
                    <SelectItem key={v} value={v}>{VOICE_LABEL[v]}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>

          <div className="space-y-1.5">
            <Label>Assinatura / rodapé</Label>
            <Input value={form.signature} onChange={(e) => setForm({ ...form, signature: e.target.value })} placeholder="TOTEX Motors" />
          </div>

          <div className="flex items-center justify-between">
            <div>
              <Label>Postar mesmo sem preço claro</Label>
              <p className="text-xs text-muted-foreground">Desligado (recomendado) = se o anúncio não tiver preço, o carro é pulado em vez de sair "(consultar)".</p>
            </div>
            <Switch checked={form.post_without_price} onCheckedChange={(v) => setForm({ ...form, post_without_price: v })} />
          </div>

          <div className="flex justify-between gap-2 pt-1">
            <Button variant="ghost" className="text-destructive hover:text-destructive" onClick={onDelete} disabled={del.isPending}>
              <Trash2 className="h-4 w-4 mr-2" /> {form.id ? "Remover" : "Limpar"}
            </Button>
            <Button onClick={onSave} disabled={!canSave || save.isPending}>
              {save.isPending ? <Loader2 className="h-4 w-4 animate-spin mr-2" /> : <Save className="h-4 w-4 mr-2" />}
              Salvar
            </Button>
          </div>
        </CardContent>
      </Card>

      <TestCard instanceId={form.instance_id} sourceJid={form.source_group_jid} />

      <LogCard configs={configs} />
    </div>
  );
}

/** Cola um anúncio de exemplo e vê o post que sairia, sem enviar. */
function TestCard({ instanceId, sourceJid }: { instanceId: string; sourceJid: string }) {
  const preview = usePreviewRepasse();
  const [text, setText] = useState("");

  const run = async () => {
    if (!instanceId || !sourceJid) { toast.info("Salve a configuração (número e grupo de origem) antes de testar."); return; }
    if (text.trim().length < 15) { toast.info("Cole o texto de um anúncio pra testar."); return; }
    try {
      await preview.mutateAsync({ instance_id: instanceId, source_group_jid: sourceJid, text: text.trim() });
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Erro ao gerar a prévia");
    }
  };

  const r = preview.data;
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base"><Sparkles className="h-4 w-4" /> Testar (sem enviar)</CardTitle>
        <CardDescription>Cole um anúncio do repasse e veja exatamente o post que iria pra comunidade.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <Textarea
          rows={5}
          placeholder="Cole aqui o texto do carro (com preço, FIPE, etc.)…"
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
        <div className="flex justify-end">
          <Button variant="outline" onClick={run} disabled={preview.isPending}>
            {preview.isPending ? <Loader2 className="h-4 w-4 animate-spin mr-2" /> : <Sparkles className="h-4 w-4 mr-2" />}
            Gerar prévia
          </Button>
        </div>

        {r && (
          <div className="space-y-3">
            <div className="grid grid-cols-3 gap-px rounded-md overflow-hidden border border-border/60 bg-border/60 text-center">
              <div className="bg-card p-2">
                <div className="text-[10px] uppercase tracking-wide text-muted-foreground">Repasse</div>
                <div className="font-mono text-sm mt-0.5">{brl(r.precoOriginal)}</div>
              </div>
              <div className="bg-card p-2">
                <div className="text-[10px] uppercase tracking-wide text-muted-foreground">Margem</div>
                <div className="font-mono text-sm mt-0.5 text-amber-600">+ {brl(r.margem)}</div>
              </div>
              <div className="bg-card p-2">
                <div className="text-[10px] uppercase tracking-wide text-muted-foreground">Anunciar por</div>
                <div className="font-mono text-sm mt-0.5 text-emerald-600">{brl(r.precoFinal)}</div>
              </div>
            </div>
            <div className="rounded-lg bg-muted/50 p-3 text-sm whitespace-pre-wrap break-words border border-border/60">
              {r.post}
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

/** Histórico dos últimos carros processados. */
function LogCard({ configs }: { configs: RepasseConfig[] }) {
  const [busca, setBusca] = useState("");
  const { data: rows = [], isLoading } = useRepasseLog(busca.trim() ? 50 : 20, busca);
  const [aberto, setAberto] = useState<string | null>(null);
  const codeOf = (configId: string | null) => configs.find((c) => c.id === configId)?.code ?? null;
  const nameOf = (configId: string | null) => configs.find((c) => c.id === configId)?.source_group_name ?? null;
  const statusColor = (s: string) => s === "posted" ? "text-emerald-600" : s === "catalogado" ? "text-sky-600" : s === "error" ? "text-destructive" : "text-muted-foreground";
  const statusLabel = (s: string) => s === "posted" ? "postado" : s === "catalogado" ? "só busca" : s === "error" ? "erro" : "pulado";

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Últimos processados</CardTitle>
        <CardDescription>Cada carro que chegou nos grupos de repasse e o que aconteceu com ele.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="relative">
          <Search className="h-4 w-4 absolute left-2.5 top-2.5 text-muted-foreground" />
          <Input
            className="pl-8 font-mono"
            placeholder="Buscar pela Ref. do post (ex.: R2-1111-1432 ou R2-1111)"
            value={busca}
            onChange={(e) => setBusca(e.target.value)}
          />
        </div>
        {isLoading ? (
          <div className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" /> Carregando…</div>
        ) : rows.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            {busca.trim()
              ? "Nenhum post com essa Ref. (a Ref. só existe nos posts feitos a partir de 11/11/2026)."
              : "Nenhum carro processado ainda. Assim que cair um no grupo de repasse, aparece aqui."}
          </p>
        ) : (
          <ul className="divide-y divide-border/60">
            {rows.map((row) => (
              <li key={row.id} className="py-2">
                <button type="button" className="w-full flex items-center gap-3 text-left"
                  onClick={() => setAberto(aberto === row.id ? null : row.id)}>
                {codeOf(row.config_id) && (
                  <Badge variant="outline" className="font-mono shrink-0" title={nameOf(row.config_id) ?? undefined}>{codeOf(row.config_id)}</Badge>
                )}
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-medium truncate">{row.modelo ?? "Carro"}</p>
                  {row.ref_code && <p className="text-[11px] font-mono text-muted-foreground">Ref. {row.ref_code}{nameOf(row.config_id) ? ` · ${nameOf(row.config_id)}` : ""}</p>}
                  <p className="text-[11px] text-muted-foreground truncate">
                    {new Date(row.created_at).toLocaleString("pt-BR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" })}
                    {(row.status === "posted" || row.status === "catalogado") && row.preco_final != null && <> · {brl(row.preco_final)}</>}
                    {row.status === "skipped" && row.skip_reason && <> · {row.skip_reason}</>}
                    {row.status === "error" && row.error && row.error !== "enviando…" && <> · {row.error}</>}
                  </p>
                </div>
                <span className={`text-[11px] font-medium shrink-0 ${row.error === "enviando…" ? "text-muted-foreground" : statusColor(row.status)}`}>{row.error === "enviando…" ? "enviando" : statusLabel(row.status)}</span>
                <ChevronDown className={`h-4 w-4 shrink-0 text-muted-foreground transition-transform ${aberto === row.id ? "rotate-180" : ""}`} />
                </button>
                {aberto === row.id && (
                  <PostDetalhe row={row} config={configs.find((c) => c.id === row.config_id)} />
                )}
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}

/** Post completo + abrir o grupo no WhatsApp + copiar a Ref. (WhatsApp não tem link pra mensagem de grupo). */
function PostDetalhe({ row, config }: { row: RepasseLogRow; config?: RepasseConfig }) {
  const instanceId = config?.instance_id ?? null;
  const target = row.target_group_jid ?? config?.target_group_jid ?? null;
  const { data: link, isLoading } = useGroupInviteLink(instanceId, target, row.status === "posted");
  const [verOrigem, setVerOrigem] = useState(false);

  const copiar = async () => {
    if (!row.ref_code) return;
    try {
      await navigator.clipboard.writeText(row.ref_code);
      toast.success(`Ref. ${row.ref_code} copiada. No grupo, toque na lupa e cole.`);
    } catch {
      toast.info(`Ref.: ${row.ref_code}`);
    }
  };

  return (
    <div className="mt-2 space-y-2 rounded-md border border-border/60 bg-muted/30 p-3">
      {row.post_text ? (
        <div className="text-sm whitespace-pre-wrap break-words">{row.post_text}</div>
      ) : (
        <p className="text-xs text-muted-foreground">Esse carro não foi postado, então não há post.</p>
      )}

      {row.status === "posted" && (
        <div className="flex flex-wrap gap-2 pt-1">
          <Button size="sm" variant="outline" disabled={!link} asChild={!!link}>
            {link ? (
              <a href={link} target="_blank" rel="noopener noreferrer"><ExternalLink className="h-4 w-4 mr-2" /> Abrir grupo no WhatsApp</a>
            ) : (
              <span>{isLoading ? <Loader2 className="h-4 w-4 animate-spin" /> : "Link do grupo indisponível"}</span>
            )}
          </Button>
          {row.ref_code && (
            <Button size="sm" variant="outline" onClick={copiar}><Copy className="h-4 w-4 mr-2" /> Copiar Ref.</Button>
          )}
        </div>
      )}
      {row.status === "posted" && row.ref_code && (
        <p className="text-[11px] text-muted-foreground">
          O WhatsApp não abre uma mensagem de grupo direto por link: abra o grupo, toque na lupa e cole a Ref. ({row.ref_code}) que o carro aparece.
        </p>
      )}

      {(row.sender || row.preco_original != null) && (
        <p className="text-xs text-muted-foreground">
          {row.sender ? <>Postado por <span className="font-medium text-foreground">{row.sender}</span></> : null}
          {row.sender && row.preco_original != null ? " · " : null}
          {row.preco_original != null ? <>preço de origem <span className="font-medium text-foreground">{brl(row.preco_original)}</span></> : null}
        </p>
      )}

      {row.source_text && (
        <div>
          <button type="button" className="text-[11px] text-muted-foreground underline" onClick={() => setVerOrigem(!verOrigem)}>
            {verOrigem ? "Esconder anúncio original" : "Ver anúncio original do repasse"}
          </button>
          {verOrigem && (
            <div className="mt-1 text-xs whitespace-pre-wrap break-words text-muted-foreground border-l-2 border-border pl-2">{row.source_text}</div>
          )}
        </div>
      )}
    </div>
  );
}
