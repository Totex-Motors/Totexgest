/**
 * Pedidos de clientes — /comercial/pedidos
 *
 * A fila de carros que os clientes pediram e a loja não tinha. Os pedidos entram pelo
 * grupo de WhatsApp de encomenda (o TotexCar lê a mensagem do vendedor) ou por esta tela.
 * De hora em hora o sistema repassa os abertos contra o estoque e avisa no grupo quando
 * o carro chega; aqui o vendedor marca "Avisei o cliente", renova ou fecha o pedido.
 *
 * Repasse: só Ref. + preço final (margem pela regra por faixa). O grupo, quem postou e o
 * preço de origem ficam com o gestor (Configurações › Repasse → Comunidade, busca pela Ref.).
 *
 * Fonte: encomenda_pedidos (RLS: time comercial do tenant). Escrita só pelas funções
 * encomenda_pedido_criar / encomenda_pedido_acao.
 */
import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { CarFront, CheckCircle2, Clock, ExternalLink, PackageSearch, Plus, RefreshCw, RotateCcw, X } from "lucide-react";
import { AppLayout } from "@/components/layout/AppLayout";
import { supabase } from "@/lib/supabase";
import { useAuth } from "@/contexts/AuthContext";
import { abaDoPedido, type AbaPedido } from "@/lib/encomendaPedidos";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";

interface CarroLink { id: string; titulo: string; ano: number | null; preco: number | null; km: number | null; link: string }
interface OfertaRepasse { ref: string; titulo: string; ano: number | null; preco: number; postado_em: string }

interface Pedido {
  id: string;
  created_at: string;
  member_name: string | null;
  cliente_nome: string | null;
  raw_text: string | null;
  marca: string | null;
  modelo: string | null;
  ano_min: number | null;
  ano_max: number | null;
  preco_max: number | null;
  cambio: string | null;
  status: string;
  carros: CarroLink[] | null;
  similares: CarroLink[] | null;
  repasse_ofertas: OfertaRepasse[] | null;
  expira_em: string | null;
  avisado_at: string | null;
  cliente_avisado_at: string | null;
}

type Aba = AbaPedido;
type Acao = "avisei" | "renovar" | "cancelar";

const DIA = 86_400_000;
const brl = (n: number) => new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL", maximumFractionDigits: 0 }).format(n);
const dataCurta = (iso: string) => new Date(iso).toLocaleDateString("pt-BR", { day: "2-digit", month: "2-digit" });
const diasDesde = (iso: string) => Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / DIA));
const haQuanto = (iso: string) => { const d = diasDesde(iso); return d === 0 ? "hoje" : d === 1 ? "há 1 dia" : `há ${d} dias`; };

function descricao(p: Pedido): string {
  const ano = p.ano_min && p.ano_max ? (p.ano_min === p.ano_max ? String(p.ano_min) : `${p.ano_min} a ${p.ano_max}`) : p.ano_min ? `${p.ano_min} em diante` : p.ano_max ? `até ${p.ano_max}` : null;
  return [ano, p.preco_max ? `até ${brl(Number(p.preco_max))}` : null, p.cambio === "automatico" ? "automático" : p.cambio === "manual" ? "manual" : null].filter(Boolean).join(" · ");
}

function Selo({ p }: { p: Pedido }) {
  if (p.status === "sem_carro") {
    const faltam = p.expira_em ? Math.ceil((new Date(p.expira_em).getTime() - Date.now()) / DIA) : null;
    return faltam != null && faltam <= 7
      ? <Badge variant="outline" className="border-amber-500 text-amber-700 dark:text-amber-400"><Clock className="mr-1 h-3 w-3" />Vence em {Math.max(0, faltam)} {faltam === 1 ? "dia" : "dias"}</Badge>
      : <Badge variant="secondary">Aguardando</Badge>;
  }
  if (p.status === "expirado") return <Badge variant="outline">Vencido</Badge>;
  if (p.status === "cancelado") return <Badge variant="outline">Fechado</Badge>;
  return p.cliente_avisado_at
    ? <Badge variant="outline"><CheckCircle2 className="mr-1 h-3 w-3" />Cliente avisado {dataCurta(p.cliente_avisado_at)}</Badge>
    : <Badge className="bg-emerald-600 hover:bg-emerald-600">Chegou</Badge>;
}

function LinhaCarro({ c }: { c: CarroLink }) {
  return (
    <a href={c.link} target="_blank" rel="noreferrer" className="flex items-center justify-between gap-3 rounded-md border px-3 py-2 text-sm hover:bg-muted/50">
      <span className="min-w-0">
        <span className="block truncate font-medium">{c.titulo}</span>
        <span className="text-muted-foreground">{[c.ano, c.km != null ? `${c.km.toLocaleString("pt-BR")} km` : null, c.preco != null ? brl(c.preco) : null].filter(Boolean).join(" · ")}</span>
      </span>
      <ExternalLink className="h-4 w-4 shrink-0 text-muted-foreground" />
    </a>
  );
}

function CartaoPedido({ p, onAcao, ocupado }: { p: Pedido; onAcao: (id: string, acao: Acao) => void; ocupado: boolean }) {
  const aba = abaDoPedido(p);
  const carros = p.carros ?? [];
  const similares = p.status === "sem_carro" ? p.similares ?? [] : [];
  const repasse = p.status === "sem_carro" ? p.repasse_ofertas ?? [] : [];
  const detalhe = descricao(p);
  return (
    <Card>
      <CardContent className="space-y-3 p-4">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0">
            <p className="truncate text-base font-semibold">{[p.marca, p.modelo].filter(Boolean).join(" ") || "Carro não identificado"}</p>
            {detalhe && <p className="text-sm text-muted-foreground">{detalhe}</p>}
          </div>
          <Selo p={p} />
        </div>
        <p className="text-sm">
          <span className="text-muted-foreground">Cliente </span><span className="font-medium">{p.cliente_nome || "não informado"}</span>
          <span className="text-muted-foreground"> · Vendedor </span><span className="font-medium">{p.member_name || "não informado"}</span>
          <span className="text-muted-foreground"> · Pedido {haQuanto(p.created_at)}</span>
        </p>

        {carros.length > 0 && <div className="space-y-2">{carros.map((c) => <LinhaCarro key={c.id} c={c} />)}</div>}

        {similares.length > 0 && (
          <div className="space-y-2">
            <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">No nosso estoque, na mesma faixa</p>
            {similares.map((c) => <LinhaCarro key={c.id} c={c} />)}
          </div>
        )}

        {repasse.length > 0 && (
          <div className="space-y-1 rounded-md bg-muted/50 p-3 text-sm">
            <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">Opção de repasse · fale com o gestor antes de oferecer</p>
            {repasse.map((o) => (
              <p key={o.ref}>{o.titulo} · <span className="font-medium">{brl(o.preco)}</span> · Ref. {o.ref} <span className="text-muted-foreground">({haQuanto(o.postado_em)})</span></p>
            ))}
          </div>
        )}

        <div className="flex flex-wrap gap-2">
          {aba === "chegou" && (
            <Button size="sm" disabled={ocupado} onClick={() => onAcao(p.id, "avisei")}><CheckCircle2 className="mr-1 h-4 w-4" />Avisei o cliente</Button>
          )}
          {(p.status === "sem_carro" || p.status === "expirado") && (
            <Button size="sm" variant="outline" disabled={ocupado} onClick={() => onAcao(p.id, "renovar")}><RotateCcw className="mr-1 h-4 w-4" />Renovar prazo</Button>
          )}
          {p.status === "sem_carro" && (
            <Button size="sm" variant="ghost" disabled={ocupado} onClick={() => onAcao(p.id, "cancelar")}><X className="mr-1 h-4 w-4" />Fechar pedido</Button>
          )}
        </div>
      </CardContent>
    </Card>
  );
}

const VAZIO: Record<Aba, string> = {
  abertos: "Nenhum pedido aguardando carro.",
  chegou: "Nenhum carro chegou esperando aviso ao cliente.",
  encerrados: "Nenhum pedido encerrado ainda.",
};

export default function CustomerRequests() {
  const qc = useQueryClient();
  const { isAdmin } = useAuth();
  const [aba, setAba] = useState<Aba>("abertos");
  const [novo, setNovo] = useState(false);
  const [form, setForm] = useState({ cliente: "", marca: "", modelo: "", anoMin: "", anoMax: "", precoMax: "" });

  const { data: pedidos, isLoading, error } = useQuery({
    queryKey: ["encomenda-pedidos"],
    queryFn: async () => {
      const { data, error } = await supabase.from("encomenda_pedidos")
        .select("id, created_at, member_name, cliente_nome, raw_text, marca, modelo, ano_min, ano_max, preco_max, cambio, status, carros, similares, repasse_ofertas, expira_em, avisado_at, cliente_avisado_at")
        .in("status", ["sem_carro", "atendido", "respondido", "expirado", "cancelado"])
        .order("created_at", { ascending: false }).limit(300);
      if (error) throw error;
      return (data ?? []) as unknown as Pedido[];
    },
    refetchInterval: 60_000,
  });

  const porAba = useMemo(() => {
    const out: Record<Aba, Pedido[]> = { abertos: [], chegou: [], encerrados: [] };
    for (const p of pedidos ?? []) { const a = abaDoPedido(p); if (a) out[a].push(p); }
    return out;
  }, [pedidos]);

  const acao = useMutation({
    mutationFn: async ({ id, acao }: { id: string; acao: Acao }) => {
      const { error } = await supabase.rpc("encomenda_pedido_acao", { p_id: id, p_acao: acao });
      if (error) throw error;
      return acao;
    },
    onSuccess: (a) => {
      toast.success(a === "avisei" ? "Marcado: cliente avisado." : a === "renovar" ? "Prazo renovado." : "Pedido fechado.");
      qc.invalidateQueries({ queryKey: ["encomenda-pedidos"] });
    },
    onError: (e) => toast.error(e instanceof Error ? e.message : "Não consegui atualizar o pedido."),
  });

  const criar = useMutation({
    mutationFn: async () => {
      const n = (v: string) => { const x = Number(String(v).replace(/\D/g, "")); return x > 0 ? x : null; };
      const { error } = await supabase.rpc("encomenda_pedido_criar", {
        p_modelo: form.modelo.trim(), p_cliente: form.cliente.trim() || null, p_marca: form.marca.trim() || null,
        p_ano_min: n(form.anoMin), p_ano_max: n(form.anoMax) ?? n(form.anoMin), p_preco_max: n(form.precoMax),
      });
      if (error) throw error;
    },
    onSuccess: () => {
      toast.success("Pedido guardado. O aviso sai no grupo quando o carro entrar.");
      setNovo(false);
      setForm({ cliente: "", marca: "", modelo: "", anoMin: "", anoMax: "", precoMax: "" });
      setAba("abertos");
      qc.invalidateQueries({ queryKey: ["encomenda-pedidos"] });
    },
    onError: (e) => toast.error(e instanceof Error ? e.message : "Não consegui guardar o pedido."),
  });

  const verificar = useMutation({
    mutationFn: async () => {
      const { data, error } = await supabase.functions.invoke("encomendas-recheck", { body: { action: "run" } });
      if (error) throw error;
      if (!data?.ok) throw new Error(data?.error || "Não consegui verificar agora.");
      return data as { olhados: number; atendidos: number; repasse: number };
    },
    onSuccess: (r) => {
      toast.success(`${r.olhados} pedido(s) verificados: ${r.atendidos} com carro no estoque, ${r.repasse} com opção nova de repasse.`);
      qc.invalidateQueries({ queryKey: ["encomenda-pedidos"] });
    },
    onError: (e) => toast.error(e instanceof Error ? e.message : "Não consegui verificar agora."),
  });

  const campo = (k: keyof typeof form) => ({ value: form[k], onChange: (e: React.ChangeEvent<HTMLInputElement>) => setForm((f) => ({ ...f, [k]: e.target.value })) });
  const lista = porAba[aba];

  return (
    <AppLayout>
      <div className="mx-auto max-w-3xl space-y-4 p-4 md:p-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="flex items-center gap-2 text-2xl font-semibold"><PackageSearch className="h-6 w-6" />Pedidos de clientes</h1>
            <p className="text-sm text-muted-foreground">Carros que o cliente quer e ainda não temos. O aviso sai no grupo quando entrar.</p>
          </div>
          <div className="flex gap-2">
            {isAdmin && (
              <Button variant="outline" disabled={verificar.isPending} onClick={() => verificar.mutate()}>
                <RefreshCw className={`mr-1 h-4 w-4 ${verificar.isPending ? "animate-spin" : ""}`} />Verificar agora
              </Button>
            )}
            <Button onClick={() => setNovo(true)}><Plus className="mr-1 h-4 w-4" />Novo pedido</Button>
          </div>
        </div>

        <Tabs value={aba} onValueChange={(v) => setAba(v as Aba)}>
          <TabsList className="grid w-full grid-cols-3">
            <TabsTrigger value="abertos">Aguardando ({porAba.abertos.length})</TabsTrigger>
            <TabsTrigger value="chegou">Chegou ({porAba.chegou.length})</TabsTrigger>
            <TabsTrigger value="encerrados">Encerrados ({porAba.encerrados.length})</TabsTrigger>
          </TabsList>
        </Tabs>

        {isLoading && <div className="space-y-3"><Skeleton className="h-28 w-full" /><Skeleton className="h-28 w-full" /></div>}
        {error && <p className="text-sm text-destructive">Não consegui carregar os pedidos. Atualize a página; se continuar, avise o gestor.</p>}
        {!isLoading && !error && lista.length === 0 && (
          <Card><CardContent className="flex flex-col items-center gap-2 p-8 text-center text-muted-foreground"><CarFront className="h-8 w-8" /><p>{VAZIO[aba]}</p></CardContent></Card>
        )}
        <div className="space-y-3">
          {lista.map((p) => <CartaoPedido key={p.id} p={p} ocupado={acao.isPending} onAcao={(id, a) => acao.mutate({ id, acao: a })} />)}
        </div>
      </div>

      <Dialog open={novo} onOpenChange={setNovo}>
        <DialogContent>
          <DialogHeader><DialogTitle>Novo pedido de cliente</DialogTitle></DialogHeader>
          <div className="grid gap-3">
            <div className="grid gap-1"><Label htmlFor="ped-cliente">Cliente</Label><Input id="ped-cliente" placeholder="Antônio" {...campo("cliente")} /></div>
            <div className="grid grid-cols-2 gap-3">
              <div className="grid gap-1"><Label htmlFor="ped-marca">Marca</Label><Input id="ped-marca" placeholder="GWM" {...campo("marca")} /></div>
              <div className="grid gap-1"><Label htmlFor="ped-modelo">Modelo</Label><Input id="ped-modelo" placeholder="Tank 300" {...campo("modelo")} /></div>
            </div>
            <div className="grid grid-cols-3 gap-3">
              <div className="grid gap-1"><Label htmlFor="ped-ano1">Ano de</Label><Input id="ped-ano1" inputMode="numeric" placeholder="2023" {...campo("anoMin")} /></div>
              <div className="grid gap-1"><Label htmlFor="ped-ano2">Ano até</Label><Input id="ped-ano2" inputMode="numeric" placeholder="2025" {...campo("anoMax")} /></div>
              <div className="grid gap-1"><Label htmlFor="ped-preco">Preço até (R$)</Label><Input id="ped-preco" inputMode="numeric" placeholder="320000" {...campo("precoMax")} /></div>
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setNovo(false)}>Cancelar</Button>
            <Button disabled={criar.isPending || form.modelo.trim().length < 2} onClick={() => criar.mutate()}>Guardar pedido</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </AppLayout>
  );
}
