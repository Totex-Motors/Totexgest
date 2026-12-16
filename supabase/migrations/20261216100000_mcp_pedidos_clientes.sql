-- MCP (segundo cérebro): pedidos de clientes — a fila das encomendas pro gestor ver no Claude
-- e no widget do celular. Só leitura. Em repasse vai só a QUANTIDADE de opções: Ref., grupo e
-- preço de origem continuam fora daqui.
CREATE OR REPLACE FUNCTION public.mcp_pedidos_clientes()
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE t uuid;
BEGIN
  PERFORM public.mcp_guard_gestor();
  t := public.get_tenant_id();
  RETURN jsonb_build_object(
    'tipo', 'pedidos_clientes',
    'resumo', jsonb_build_object(
      'aguardando', (SELECT count(*) FROM encomenda_pedidos WHERE tenant_id = t AND status = 'sem_carro'),
      'chegou', (SELECT count(*) FROM encomenda_pedidos WHERE tenant_id = t AND status IN ('atendido', 'respondido') AND cliente_avisado_at IS NULL),
      'vencendo_7d', (SELECT count(*) FROM encomenda_pedidos WHERE tenant_id = t AND status = 'sem_carro' AND expira_em < now() + interval '7 days')),
    'pedidos', coalesce((SELECT jsonb_agg(x) FROM (
      SELECT p.id,
             CASE WHEN p.status = 'sem_carro' THEN 'aguardando' ELSE 'chegou' END AS situacao,
             p.cliente_nome AS cliente,
             p.member_name AS vendedor,
             btrim(concat_ws(' ', p.marca, p.modelo)) AS carro,
             CASE WHEN p.ano_min IS NULL AND p.ano_max IS NULL THEN NULL
                  WHEN p.ano_min = p.ano_max THEN p.ano_min::text
                  WHEN p.ano_min IS NOT NULL AND p.ano_max IS NOT NULL THEN p.ano_min || ' a ' || p.ano_max
                  WHEN p.ano_min IS NOT NULL THEN p.ano_min || ' em diante'
                  ELSE 'até ' || p.ano_max END AS ano,
             p.preco_max,
             to_char(p.created_at AT TIME ZONE 'America/Sao_Paulo', 'DD/MM') AS desde,
             greatest(0, floor(extract(epoch FROM now() - p.created_at) / 86400))::int AS dias,
             p.carros -> 0 ->> 'titulo' AS chegou_carro,
             (p.carros -> 0 ->> 'preco')::numeric AS chegou_preco,
             p.carros -> 0 ->> 'link' AS chegou_link,
             coalesce(jsonb_array_length(CASE WHEN jsonb_typeof(p.repasse_ofertas) = 'array' THEN p.repasse_ofertas END), 0) AS opcoes_repasse
        FROM encomenda_pedidos p
       WHERE p.tenant_id = t
         AND (p.status = 'sem_carro' OR (p.status IN ('atendido', 'respondido') AND p.cliente_avisado_at IS NULL))
       ORDER BY (p.status = 'sem_carro'), p.created_at DESC
       LIMIT 40) x), '[]'::jsonb)
  );
END;
$$;
REVOKE ALL ON FUNCTION public.mcp_pedidos_clientes() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.mcp_pedidos_clientes() TO authenticated;
