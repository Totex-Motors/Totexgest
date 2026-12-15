// Pedidos de clientes (encomendas): em qual aba da tela o pedido cai.

export type AbaPedido = "abertos" | "chegou" | "encerrados";

/** "Chegou" = tem carro e o vendedor ainda não avisou o cliente. */
export function abaDoPedido(p: { status: string; cliente_avisado_at: string | null }): AbaPedido | null {
  if (p.status === "sem_carro") return "abertos";
  if ((p.status === "atendido" || p.status === "respondido") && !p.cliente_avisado_at) return "chegou";
  if (["atendido", "respondido", "expirado", "cancelado"].includes(p.status)) return "encerrados";
  return null; // ignorado / erro / sem_resposta não são pedidos da fila
}
