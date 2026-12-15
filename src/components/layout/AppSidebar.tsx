import { useEffect, useMemo, useState } from "react";
import {
  LayoutDashboard,
  Calendar,
  Settings,
  MessageSquare,
  Smartphone,
  ClipboardList,
  CheckSquare,
  Video,
  Headphones,
  Radar,
  Waypoints,
  Kanban,
  LogOut,
  TrendingUp,
  User2,
  Car,
  ShoppingBag,
  MonitorSmartphone,
  Users,
  Bot,
  Library,
  KeyRound,
  Network,
  Megaphone,
  Mail,
  FileText,
  Workflow,
  Send,
  BrainCircuit,
  Share2,
  Upload,
  Lightbulb,
  Instagram,
  HandCoins,
  Handshake,
  ShieldCheck,
  GraduationCap,
  Sparkles,
  Store,
  PackageSearch,
} from "lucide-react";
import { NavLink, useLocation } from "react-router-dom";
import { useNotificationContext } from "@/hooks/useNotifications";
import { useAuth } from "@/contexts/AuthContext";
import { Badge } from "@/components/ui/badge";
import {
  Sidebar,
  SidebarContent,
  SidebarHeader,
  SidebarFooter,
  useSidebar,
} from "@/components/ui/sidebar";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { cn } from "@/lib/utils";
import { useEnabledModules } from "@/components/settings/sections/ModulesSection";

/* ---------------------------------------------------------------
 * Types & menu data
 * --------------------------------------------------------------- */

interface NavItem {
  title: string;
  url: string;
  icon: React.ElementType;
  /** opcional: id do módulo necessário pra exibir */
  moduleId?: string;
  /** opcional: só aparece para super-admin (tenant Totex) */
  superAdminOnly?: boolean;
  /** opcional: só para gestão (admin/comercial) — ex.: comissões por vendedor */
  adminOnly?: boolean;
  /** opcional: restringe o item aos papéis que podem abrir a rota comercial */
  commercialOnly?: boolean;
}

interface NavSection {
  id: string;
  label: string;
  items: NavItem[];
  /** módulo que deve estar ativo pra seção aparecer */
  moduleId?: string;
  /** seção inteira só aparece pro super-admin (HQ Totex) — lojas veem o menu enxuto */
  superAdminOnly?: boolean;
}

/**
 * URLs que são prefixo de outra rota da navegação. Esses itens só devem ser
 * marcados como ativos em match exato (ex: "/comercial" não pode ficar ativo
 * quando estamos em "/comercial/cockpit").
 */
const buildExactOnlyPaths = (secs: NavSection[]) => {
  const urls = secs.flatMap((s) => s.items.map((i) => i.url));
  return new Set(
    urls.filter((url) => urls.some((other) => other !== url && other.startsWith(url + "/")))
  );
};

const sections: NavSection[] = [
  {
    id: "comercial",
    label: "Comercial",
    moduleId: "comercial",
    items: [
      { title: "Torre de Controle", url: "/comercial/operacao", icon: Radar, superAdminOnly: true },
      { title: "Rastreamento", url: "/comercial/rastreamento", icon: Waypoints, superAdminOnly: true },
      { title: "Cockpit", url: "/comercial/cockpit", icon: Headphones },
      { title: "Dashboard", url: "/comercial", icon: LayoutDashboard },
      { title: "Pipeline", url: "/comercial/pipeline", icon: Kanban },
      { title: "Leads", url: "/comercial/leads", icon: User2 },
      { title: "Pedidos de clientes", url: "/comercial/pedidos", icon: PackageSearch },
      { title: "Treinamento", url: "/comercial/treinamento", icon: GraduationCap, commercialOnly: true },
      { title: "Páginas de carro", url: "/comercial/paginas", icon: Sparkles },
      { title: "Vendedores", url: "/comercial/vendedores", icon: Users, adminOnly: true },
      { title: "Inbox", url: "/comercial/inbox", icon: MessageSquare },
      { title: "Intermediação", url: "/comercial/intermediacao", icon: Handshake, superAdminOnly: true },
      { title: "Franqueados", url: "/comercial/franqueados", icon: Store, superAdminOnly: true },
      { title: "Rede", url: "/comercial/rede", icon: Network, superAdminOnly: true },
      { title: "Aprovações", url: "/comercial/aprovacoes", icon: ShieldCheck, superAdminOnly: true },
    ],
  },
  {
    id: "origens",
    label: "Origens",
    items: [
      { title: "Marketplace Digital", url: "/comercial/marketplace", icon: ShoppingBag, moduleId: "marketplace" },
      { title: "Credere", url: "/comercial/credere", icon: Car, moduleId: "credere" },
      { title: "IA de Qualificação", url: "/comercial/totem", icon: MonitorSmartphone, superAdminOnly: true },
      { title: "Canais de Entrada", url: "/marketing/canais", icon: Share2, superAdminOnly: true },
      { title: "Captação (promotoras)", url: "/captacao", icon: HandCoins, superAdminOnly: true },
    ],
  },
  {
    id: "marketing",
    label: "Marketing",
    moduleId: "marketing",
    superAdminOnly: true,
    items: [
      { title: "Dashboard", url: "/marketing", icon: Megaphone },
      { title: "Campanhas Email", url: "/marketing/campanhas", icon: Mail },
      { title: "Templates Email", url: "/marketing/templates", icon: FileText },
      { title: "Automações", url: "/marketing/automacoes", icon: Workflow },
      { title: "Campanhas WhatsApp", url: "/comercial/campanhas", icon: Send },
      { title: "Campanhas Instagram", url: "/marketing/instagram", icon: Instagram },
      { title: "Templates WhatsApp", url: "/marketing/whatsapp-templates", icon: FileText },
      { title: "Lead Ads (Meta)", url: "/marketing/lead-ads", icon: Megaphone },
      { title: "Importar Leads", url: "/marketing/importar", icon: Upload },
      { title: "Formulários", url: "/marketing/formularios", icon: FileText },
    ],
  },
  {
    id: "gestao",
    label: "Gestão",
    moduleId: "gestao",
    items: [
      { title: "Tarefas", url: "/gestao/tarefas", icon: CheckSquare },
      { title: "Calendário", url: "/gestao/calendario", icon: Calendar },
      { title: "Agendamentos", url: "/gestao/reunioes", icon: Video },
      { title: "Melhorias", url: "/gestao/melhorias", icon: Lightbulb, superAdminOnly: true },
    ],
  },
  {
    id: "agentes",
    label: "Agentes IA",
    superAdminOnly: true,
    items: [
      { title: "Meus agentes", url: "/agentes", icon: Bot },
      { title: "Habilidades", url: "/agentes/habilidades", icon: Library },
      { title: "Credenciais", url: "/agentes/credenciais", icon: KeyRound },
      { title: "Organograma", url: "/agentes/organograma", icon: Network },
    ],
  },
  {
    id: "pessoal",
    label: "Meu Espaço",
    superAdminOnly: true,
    items: [
      { title: "Meu WhatsApp", url: "/meu-whatsapp", icon: Smartphone },
    ],
  },
];

const bottomItems: NavItem[] = [
  { title: "Configurações", url: "/configuracoes", icon: Settings },
];

const exactOnlyPaths = buildExactOnlyPaths(sections);

/* ---------------------------------------------------------------
 * AppSidebar
 * --------------------------------------------------------------- */

export function AppSidebar() {
  const location = useLocation();
  const currentPath = location.pathname;
  const { unreadWhatsAppCount, markWhatsAppAsRead } = useNotificationContext();
  const { teamMember, signOut, isSuperAdmin, isComercial } = useAuth();
  const isAdmin = teamMember?.role === "admin" || teamMember?.role === "comercial" || teamMember?.team === "admin";
  const { isModuleEnabled } = useEnabledModules();

  // Sidebar do shadcn expõe o estado (expanded/collapsed)
  const { state } = useSidebar();
  const isCollapsed = state === "collapsed";

  // Marca inbox como lido ao abrir
  useEffect(() => {
    if (currentPath === "/comercial/inbox") markWhatsAppAsRead();
  }, [currentPath, markWhatsAppAsRead]);

  const isActive = (path: string) => {
    if (path === "/") return currentPath === "/";
    // URLs que são prefixo de outra rota (ex: "/comercial" é prefixo de
    // "/comercial/cockpit") só ficam ativas em match exato, senão o item raiz
    // (Dashboard) ficaria sempre destacado ao navegar nas rotas filhas.
    if (exactOnlyPaths.has(path)) return currentPath === path;
    return currentPath === path || currentPath.startsWith(path + "/");
  };

  // Filtra seções conforme módulos ativos
  const visibleSections = useMemo(() => {
    return sections
      .filter((s) => (!s.moduleId || isModuleEnabled(s.moduleId)) && (!s.superAdminOnly || isSuperAdmin))
      .map((s) => ({
        ...s,
        items: s.items.filter(
          (i) => (!i.moduleId || isModuleEnabled(i.moduleId)) && (!i.superAdminOnly || isSuperAdmin) && (!i.adminOnly || isAdmin) && (!i.commercialOnly || isAdmin || isComercial || teamMember?.role === "closer" || teamMember?.role === "sdr"),
        ),
      }))
      .filter((s) => s.items.length > 0);
  }, [isModuleEnabled, isSuperAdmin, isAdmin, isComercial, teamMember?.role]);

  const userInitials =
    teamMember?.name
      ?.split(" ")
      .map((n) => n[0])
      .join("")
      .substring(0, 2)
      .toUpperCase() || "??";

  return (
    <TooltipProvider delayDuration={200}>
      <Sidebar
        className={cn(
          // borda direita refinada
          "border-r border-sidebar-border/60",
          // fundo com gradiente sutil que dá profundidade
          "bg-[linear-gradient(180deg,hsl(var(--sidebar-background))_0%,hsl(var(--sidebar-background))_60%,hsl(var(--sidebar-background)/0.97)_100%)]"
        )}
      >
        {/* =========================================================
         *  HEADER — Brand
         * ========================================================= */}
        <SidebarHeader
          className={cn(
            "h-16 px-4 flex items-center border-b border-sidebar-border/50",
            isCollapsed && "px-2 justify-center"
          )}
        >
          <NavLink
            to="/comercial"
            aria-label="Ir para o início"
            className="flex items-center gap-3 w-full group focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sidebar-ring rounded-lg"
          >
            <div
              className={cn(
                "relative shrink-0 w-20 h-12",
                "flex items-center justify-center",
                "transition-transform duration-300 group-hover:scale-105"
              )}
            >
              <img
                src="/logo_totex1.png"
                alt="Totex Motors"
                className="w-[140%] h-[140%] object-contain"
              />
            </div>

            {!isCollapsed && (
              <div className="flex flex-col min-w-0 leading-tight">
                <span className="text-[15px] font-semibold tracking-tight text-sidebar-accent-foreground truncate">
                  TotexGest
                </span>
              </div>
            )}
          </NavLink>
        </SidebarHeader>

        {/* =========================================================
         *  BODY — Navegação
         * ========================================================= */}
        <SidebarContent
          className={cn(
            "px-3 py-5 gap-6",
            // scroll refinado
            "[&::-webkit-scrollbar]:w-1.5",
            "[&::-webkit-scrollbar-track]:bg-transparent",
            "[&::-webkit-scrollbar-thumb]:bg-sidebar-border/60",
            "[&::-webkit-scrollbar-thumb]:rounded-full",
            "[&::-webkit-scrollbar-thumb:hover]:bg-sidebar-border",
            isCollapsed && "px-2"
          )}
        >
          {visibleSections.map((section) => (
            <Section
              key={section.id}
              section={section}
              isCollapsed={isCollapsed}
              isActive={isActive}
              unreadCount={unreadWhatsAppCount}
            />
          ))}

          {/* push para baixo: divisor + settings */}
          <div className="mt-auto flex flex-col gap-1 pt-4 border-t border-sidebar-border/50">
            {!isCollapsed && (
              <p className="px-3 pb-1 text-[10px] font-semibold uppercase tracking-[0.18em] text-sidebar-muted/70">
                Sistema
              </p>
            )}
            {bottomItems.map((item) => (
              <NavItemLink
                key={item.url}
                item={item}
                active={isActive(item.url)}
                isCollapsed={isCollapsed}
              />
            ))}
          </div>
        </SidebarContent>

        {/* =========================================================
         *  FOOTER — User
         * ========================================================= */}
        <SidebarFooter
          className={cn(
            "p-3 border-t border-sidebar-border/50",
            isCollapsed && "p-2"
          )}
        >
          {isCollapsed ? (
            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  onClick={signOut}
                  aria-label="Sair"
                  className="w-full flex items-center justify-center h-10 rounded-lg hover:bg-sidebar-accent/60 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sidebar-ring"
                >
                  <Avatar className="h-8 w-8 ring-1 ring-sidebar-border">
                    <AvatarFallback className="bg-sidebar-primary/15 text-sidebar-primary text-[11px] font-semibold">
                      {userInitials}
                    </AvatarFallback>
                  </Avatar>
                </button>
              </TooltipTrigger>
              <TooltipContent side="right" className="flex flex-col gap-0.5">
                <span className="font-medium">{teamMember?.name || "Usuário"}</span>
                <span className="text-xs text-muted-foreground capitalize">
                  {teamMember?.role || ""}
                </span>
              </TooltipContent>
            </Tooltip>
          ) : (
            <div className="group/user flex items-center gap-3 rounded-xl px-2 py-2 hover:bg-sidebar-accent/40 transition-colors">
              <Avatar className="h-9 w-9 ring-1 ring-sidebar-border shrink-0">
                <AvatarFallback className="bg-sidebar-primary/15 text-sidebar-primary text-[12px] font-semibold">
                  {userInitials}
                </AvatarFallback>
              </Avatar>

              <div className="flex flex-col flex-1 min-w-0 leading-tight">
                <span className="text-[13px] font-medium text-sidebar-accent-foreground truncate">
                  {teamMember?.name || "Usuário"}
                </span>
                <span className="text-[10px] font-medium uppercase tracking-[0.12em] text-sidebar-muted/80 truncate">
                  {teamMember?.role || "membro"}
                </span>
              </div>

              <Tooltip>
                <TooltipTrigger asChild>
                  <button
                    onClick={signOut}
                    aria-label="Sair da conta"
                    className={cn(
                      "shrink-0 p-2 rounded-lg transition-all",
                      "text-sidebar-muted hover:text-red-400",
                      "hover:bg-red-500/10",
                      "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-500/40",
                      "opacity-60 group-hover/user:opacity-100"
                    )}
                  >
                    <LogOut className="h-4 w-4" />
                  </button>
                </TooltipTrigger>
                <TooltipContent side="top">Sair</TooltipContent>
              </Tooltip>
            </div>
          )}
        </SidebarFooter>
      </Sidebar>
    </TooltipProvider>
  );
}

/* ---------------------------------------------------------------
 * Section — grupo com label uppercase + lista de itens
 * --------------------------------------------------------------- */

interface SectionProps {
  section: NavSection;
  isCollapsed: boolean;
  isActive: (path: string) => boolean;
  unreadCount: number;
}

function Section({ section, isCollapsed, isActive, unreadCount }: SectionProps) {
  return (
    <div className="flex flex-col gap-1">
      {!isCollapsed && (
        <div className="flex items-center justify-between px-3 pb-1">
          <span className="text-[10px] font-semibold uppercase tracking-[0.18em] text-sidebar-muted/70">
            {section.label}
          </span>
          {/* mini-indicador decorativo */}
          <span className="h-px flex-1 ml-3 bg-gradient-to-r from-sidebar-border/50 to-transparent" />
        </div>
      )}

      <nav aria-label={section.label} className="flex flex-col gap-0.5">
        {section.items.map((item) => {
          const active = isActive(item.url);
          const showBadge = item.url === "/comercial/inbox" && unreadCount > 0;
          return (
            <NavItemLink
              key={item.url}
              item={item}
              active={active}
              isCollapsed={isCollapsed}
              badge={showBadge ? unreadCount : undefined}
            />
          );
        })}
      </nav>
    </div>
  );
}

/* ---------------------------------------------------------------
 * NavItemLink — link individual (com active indicator refinado)
 * --------------------------------------------------------------- */

interface NavItemLinkProps {
  item: NavItem;
  active: boolean;
  isCollapsed: boolean;
  badge?: number;
}

function NavItemLink({ item, active, isCollapsed, badge }: NavItemLinkProps) {
  const Icon = item.icon;

  const content = (
    <NavLink
      to={item.url}
      aria-current={active ? "page" : undefined}
      className={cn(
        "group relative flex items-center gap-3 h-10 rounded-lg text-[13px] transition-all duration-200",
        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sidebar-ring focus-visible:ring-offset-0",
        isCollapsed ? "px-0 justify-center w-10 mx-auto" : "px-3",
        active
          ? "text-sidebar-accent-foreground font-medium bg-sidebar-accent/80"
          : "text-sidebar-foreground/80 hover:text-sidebar-accent-foreground hover:bg-sidebar-accent/40"
      )}
    >
      {/* Indicador lateral (barra dourada à esquerda) */}
      <span
        aria-hidden
        className={cn(
          "absolute left-0 top-1.5 bottom-1.5 w-[3px] rounded-r-full transition-all duration-300",
          active
            ? "bg-sidebar-primary opacity-100 scale-y-100"
            : "bg-sidebar-primary opacity-0 scale-y-50 group-hover:opacity-40 group-hover:scale-y-75"
        )}
      />

      <Icon
        className={cn(
          "h-[18px] w-[18px] shrink-0 transition-colors",
          active ? "text-sidebar-primary" : "text-sidebar-foreground/60 group-hover:text-sidebar-accent-foreground"
        )}
        strokeWidth={active ? 2.25 : 1.9}
      />

      {!isCollapsed && (
        <>
          <span className="flex-1 truncate">{item.title}</span>
          {badge !== undefined && (
            <Badge
              className={cn(
                "h-5 min-w-[20px] px-1.5 text-[10px] font-semibold tabular-nums",
                "bg-sidebar-primary text-sidebar-primary-foreground border-0",
                "shadow-[0_0_0_0_hsl(var(--sidebar-primary)/0.45)]",
                "animate-[pulse-ring_2.5s_ease-out_infinite]"
              )}
            >
              {badge > 99 ? "99+" : badge}
            </Badge>
          )}
        </>
      )}
    </NavLink>
  );

  if (isCollapsed) {
    return (
      <Tooltip>
        <TooltipTrigger asChild>{content}</TooltipTrigger>
        <TooltipContent side="right" className="flex items-center gap-2">
          <span>{item.title}</span>
          {badge !== undefined && (
            <Badge className="h-4 px-1 text-[10px] bg-sidebar-primary text-sidebar-primary-foreground border-0">
              {badge > 99 ? "99+" : badge}
            </Badge>
          )}
        </TooltipContent>
      </Tooltip>
    );
  }

  return content;
}

