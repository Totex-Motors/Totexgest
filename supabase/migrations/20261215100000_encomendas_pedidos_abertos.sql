-- ENCOMENDAS — pedido que fica aberto até o carro chegar (Marco, 15/12/2026).
--
-- Antes: pedido sem carro virava "sem_carro" e parava ali. Agora:
--   1. o pedido guarda o CLIENTE ("Antônio quer um GWM Tank" → cliente Antônio; o vendedor é quem postou);
--   2. sem o carro exato, o TotexCar mostra carros PARECIDOS do nosso estoque (mesma faixa) e, por último,
--      a opção de repasse — só Ref. + preço final (margem pela regra por faixa do Repasse Relay). Nunca o
--      grupo, quem postou nem o preço de origem. O vendedor fala com o gestor antes de oferecer;
--   3. de hora em hora o sistema repassa os pedidos abertos contra o estoque (e o repasse) e AVISA NO GRUPO,
--      citando a mensagem original do vendedor;
--   4. pedido vence (padrão 90 dias) pra lista não virar cemitério.
-- Só grupo (regra inviolável da UAZAPI). Código: _shared/encomendas.ts + função encomendas-recheck.

-- ─── Config por grupo ───────────────────────────────────────────────────────
ALTER TABLE public.encomenda_grupos ADD COLUMN IF NOT EXISTS usar_repasse   boolean NOT NULL DEFAULT true;
ALTER TABLE public.encomenda_grupos ADD COLUMN IF NOT EXISTS repasse_dias   int     NOT NULL DEFAULT 7;   -- oferta de repasse vale N dias
ALTER TABLE public.encomenda_grupos ADD COLUMN IF NOT EXISTS max_repasse    int     NOT NULL DEFAULT 2;   -- ofertas de repasse por resposta
ALTER TABLE public.encomenda_grupos ADD COLUMN IF NOT EXISTS max_similares  int     NOT NULL DEFAULT 3;   -- parecidos do estoque por resposta
ALTER TABLE public.encomenda_grupos ADD COLUMN IF NOT EXISTS validade_dias  int     NOT NULL DEFAULT 90;  -- pedido aberto vence em N dias
-- Qual loja do marketplace é o "nosso estoque" pros parecidos. Nulo = usa marketplace_store_mappings do tenant.
ALTER TABLE public.encomenda_grupos ADD COLUMN IF NOT EXISTS estoque_dealership_id text;

-- Grupo de repasse entra (ou não) na busca das encomendas. Padrão: entra.
ALTER TABLE public.repasse_relay_config ADD COLUMN IF NOT EXISTS usar_na_busca boolean NOT NULL DEFAULT true;
COMMENT ON COLUMN public.repasse_relay_config.usar_na_busca IS
  'true = os carros postados deste grupo aparecem como opção de repasse nas encomendas (só Ref. + preço final).';

-- ─── Pedido ─────────────────────────────────────────────────────────────────
ALTER TABLE public.encomenda_pedidos ADD COLUMN IF NOT EXISTS cliente_nome       text;         -- cliente final, quando a mensagem diz
ALTER TABLE public.encomenda_pedidos ADD COLUMN IF NOT EXISTS similares          jsonb;        -- parecidos do estoque mostrados
ALTER TABLE public.encomenda_pedidos ADD COLUMN IF NOT EXISTS repasse_ofertas    jsonb;        -- [{ref, titulo, ano, preco, postado_em}] já mostradas
ALTER TABLE public.encomenda_pedidos ADD COLUMN IF NOT EXISTS expira_em          timestamptz;  -- pedido aberto vence aqui
ALTER TABLE public.encomenda_pedidos ADD COLUMN IF NOT EXISTS avisado_at         timestamptz;  -- "chegou" postado no grupo
ALTER TABLE public.encomenda_pedidos ADD COLUMN IF NOT EXISTS verificado_at      timestamptz;  -- última vez que o recheck olhou
ALTER TABLE public.encomenda_pedidos ADD COLUMN IF NOT EXISTS cliente_avisado_at timestamptz;  -- vendedor marcou "avisei o cliente"
ALTER TABLE public.encomenda_pedidos ADD COLUMN IF NOT EXISTS cliente_avisado_por uuid;

COMMENT ON COLUMN public.encomenda_pedidos.status IS
  'respondido (tinha o carro na hora) | sem_carro (ABERTO, aguardando) | atendido (carro chegou e foi avisado no grupo) | '
  'expirado (venceu sem carro) | cancelado (vendedor fechou) | sem_resposta (limite/hora) | ignorado (não é pedido) | erro';

-- Pedidos "sem_carro" antigos passam a ter validade contada da criação.
UPDATE public.encomenda_pedidos p
   SET expira_em = p.created_at + make_interval(days => g.validade_dias)
  FROM public.encomenda_grupos g
 WHERE g.id = p.grupo_id AND p.status = 'sem_carro' AND p.expira_em IS NULL;

-- Fila do recheck: abertos, os verificados há mais tempo primeiro.
CREATE INDEX IF NOT EXISTS encomenda_pedidos_abertos_idx
  ON public.encomenda_pedidos (grupo_id, verificado_at NULLS FIRST)
  WHERE status = 'sem_carro';

-- ─── Tela "Pedidos de clientes": o time comercial VÊ os pedidos; mexer é só por função ──
-- (promotora não entra: é captação de fora). Em repasse_ofertas só há Ref. + preço final.
CREATE OR REPLACE FUNCTION public.encomenda_time_comercial() RETURNS boolean
LANGUAGE sql SECURITY DEFINER STABLE SET search_path = public AS $$
  SELECT EXISTS (
    SELECT 1 FROM team_members
    WHERE auth_user_id = auth.uid() AND is_active
      AND tenant_id = public.get_tenant_id()
      AND role IN ('admin', 'comercial', 'closer', 'sdr')
  );
$$;
REVOKE ALL ON FUNCTION public.encomenda_time_comercial() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.encomenda_time_comercial() TO authenticated, service_role;

DROP POLICY IF EXISTS encomenda_pedidos_time ON public.encomenda_pedidos;
CREATE POLICY encomenda_pedidos_time ON public.encomenda_pedidos FOR SELECT TO authenticated
  USING (tenant_id = public.get_tenant_id() AND public.encomenda_time_comercial());

-- Registro pela tela (pra quem não quer escrever no grupo). Entra aberto, na fila do recheck.
CREATE OR REPLACE FUNCTION public.encomenda_pedido_criar(
  p_modelo text, p_cliente text DEFAULT NULL, p_marca text DEFAULT NULL,
  p_ano_min int DEFAULT NULL, p_ano_max int DEFAULT NULL, p_preco_max numeric DEFAULT NULL,
  p_cambio text DEFAULT NULL, p_observacao text DEFAULT NULL
) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_tenant uuid := public.get_tenant_id();
  v_grupo  public.encomenda_grupos%ROWTYPE;
  v_nome   text;
  v_fone   text;
  v_id     uuid;
BEGIN
  IF NOT public.encomenda_time_comercial() THEN RAISE EXCEPTION 'Sem acesso aos pedidos'; END IF;
  IF p_modelo IS NULL OR length(btrim(p_modelo)) < 2 THEN RAISE EXCEPTION 'Informe o carro'; END IF;
  SELECT * INTO v_grupo FROM public.encomenda_grupos
   WHERE tenant_id = v_tenant AND active ORDER BY created_at LIMIT 1;
  IF v_grupo.id IS NULL THEN RAISE EXCEPTION 'Nenhum grupo de encomenda ativo'; END IF;
  SELECT name, phone INTO v_nome, v_fone FROM team_members
   WHERE auth_user_id = auth.uid() AND tenant_id = v_tenant AND is_active LIMIT 1;

  INSERT INTO public.encomenda_pedidos (
    tenant_id, grupo_id, source_message_id, member_name, member_phone, raw_text,
    cliente_nome, marca, modelo, ano_min, ano_max, preco_max, cambio, observacao, status, carros, expira_em
  ) VALUES (
    v_tenant, v_grupo.id, 'tela-' || gen_random_uuid(), v_nome, v_fone,
    left(concat_ws(' ', nullif(btrim(coalesce(p_cliente, '')), ''), 'quer', nullif(btrim(coalesce(p_marca, '')), ''), btrim(p_modelo)), 2000),
    nullif(left(btrim(coalesce(p_cliente, '')), 60), ''), nullif(btrim(coalesce(p_marca, '')), ''), left(btrim(p_modelo), 120),
    p_ano_min, p_ano_max, CASE WHEN p_preco_max > 0 THEN p_preco_max END,
    CASE WHEN p_cambio IN ('automatico', 'manual') THEN p_cambio END, nullif(left(btrim(coalesce(p_observacao, '')), 500), ''),
    'sem_carro', '[]'::jsonb, now() + make_interval(days => v_grupo.validade_dias)
  ) RETURNING id INTO v_id;
  RETURN v_id;
END $$;

-- Ações do vendedor num pedido: avisei (o cliente) | renovar (a validade) | cancelar.
CREATE OR REPLACE FUNCTION public.encomenda_pedido_acao(p_id uuid, p_acao text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_tenant uuid := public.get_tenant_id();
  v_dias   int;
BEGIN
  IF NOT public.encomenda_time_comercial() THEN RAISE EXCEPTION 'Sem acesso aos pedidos'; END IF;
  SELECT g.validade_dias INTO v_dias FROM public.encomenda_pedidos p
    JOIN public.encomenda_grupos g ON g.id = p.grupo_id
   WHERE p.id = p_id AND p.tenant_id = v_tenant;
  IF v_dias IS NULL THEN RAISE EXCEPTION 'Pedido não encontrado'; END IF;

  IF p_acao = 'avisei' THEN
    UPDATE public.encomenda_pedidos SET cliente_avisado_at = now(), cliente_avisado_por = auth.uid()
     WHERE id = p_id AND status IN ('atendido', 'respondido');
  ELSIF p_acao = 'renovar' THEN
    UPDATE public.encomenda_pedidos SET status = 'sem_carro', expira_em = now() + make_interval(days => v_dias)
     WHERE id = p_id AND status IN ('sem_carro', 'expirado');
  ELSIF p_acao = 'cancelar' THEN
    UPDATE public.encomenda_pedidos SET status = 'cancelado' WHERE id = p_id AND status = 'sem_carro';
  ELSE
    RAISE EXCEPTION 'Ação inválida: %', p_acao;
  END IF;
  IF NOT FOUND THEN RAISE EXCEPTION 'Essa ação não vale pra este pedido agora'; END IF;
END $$;

REVOKE ALL ON FUNCTION public.encomenda_pedido_criar(text, text, text, int, int, numeric, text, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.encomenda_pedido_acao(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.encomenda_pedido_criar(text, text, text, int, int, numeric, text, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.encomenda_pedido_acao(uuid, text) TO authenticated;

-- ─── Cron: recheck de hora em hora (minuto 7) ───────────────────────────────
-- A função é verify_jwt=false e, sem corpo, só faz a varredura (mesmo padrão do community-window-tick).
CREATE EXTENSION IF NOT EXISTS pg_cron;
CREATE EXTENSION IF NOT EXISTS pg_net;
DO $$ BEGIN PERFORM cron.unschedule('encomendas-recheck-1h'); EXCEPTION WHEN OTHERS THEN NULL; END $$;
SELECT cron.schedule(
  'encomendas-recheck-1h',
  '7 * * * *',
  $$
  SELECT net.http_post(
    url := (SELECT value FROM public.config WHERE key = 'SUPABASE_PROJECT_URL' LIMIT 1) || '/functions/v1/encomendas-recheck',
    headers := jsonb_build_object('Content-Type', 'application/json'),
    body := '{}'::jsonb,
    timeout_milliseconds := 120000
  );
  $$
);
