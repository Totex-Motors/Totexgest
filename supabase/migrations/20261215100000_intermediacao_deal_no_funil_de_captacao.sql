-- Intermediação: card de captação que nasce fora do funil de captação nunca andava.
--
-- Caso (INT-00065, Luiz Antonio, RAV4): o dono entrou primeiro como lead comum (Pipeline Padrão / Novo Lead)
-- e só depois foi captado. O capture_handoff criava o deal "Captação — …" na etapa em que o LEAD já estava,
-- ou seja, no Pipeline Padrão. Como intermediation_move_deal/capture_move_stage procuram a etapa de destino
-- ("Contratar", "Preparação", "Em vitrine"…) dentro do funil do deal, não achavam e devolviam false: o contrato
-- foi assinado em 30/11 e o card ficou em "Novo Lead".
--
-- 1) capture_handoff: o deal de captação nasce SEMPRE no funil de captação.
-- 2) intermediation_move_deal / capture_move_stage: se a etapa não existe no funil do deal de captação,
--    procuram no funil de captação e levam o deal pra lá (rede de segurança pros que já nasceram errados).
-- 3) Conserta os deals de intermediação em contrato/formalizada que estão fora do funil de captação.

-- 1) ------------------------------------------------------------------------------------------------
DO $patch$
DECLARE v_def text;
  v_old text := 'v_stage := coalesce(v_lead.pipeline_stage_id, public.capture_pipeline_first_stage(v_lead.tenant_id));';
  v_new text := $n$-- lead que já existia em outro funil (ex.: Pipeline Padrão): só aproveita a etapa dele se for do funil de captação
  SELECT s.id INTO v_stage FROM sales_pipeline_stages s
   WHERE s.id = v_lead.pipeline_stage_id AND s.pipeline_id = public.capture_pipeline_id(v_lead.tenant_id);
  v_stage := coalesce(v_stage, public.capture_pipeline_first_stage(v_lead.tenant_id));$n$;
BEGIN
  SELECT pg_get_functiondef(p.oid) INTO v_def FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'public' AND p.proname = 'capture_handoff';
  IF v_def IS NULL THEN RAISE EXCEPTION 'capture_handoff não encontrada'; END IF;
  IF position('s.pipeline_id = public.capture_pipeline_id(v_lead.tenant_id)' in v_def) > 0 THEN RETURN; END IF; -- já aplicado
  IF position(v_old in v_def) = 0 THEN RAISE EXCEPTION 'capture_handoff mudou: linha da etapa não encontrada'; END IF;
  EXECUTE replace(v_def, v_old, v_new);
END $patch$;

-- 2) ------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.intermediation_move_deal(p_lead_id uuid, p_pattern text)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE v_deal uuid; v_pipe uuid; v_target uuid; v_cur uuid; v_tenant uuid; v_captacao boolean; v_cap uuid;
BEGIN
  SELECT id, pipeline_id, pipeline_stage_id, tenant_id, coalesce((metadata->>'captacao')::boolean, false)
    INTO v_deal, v_pipe, v_cur, v_tenant, v_captacao FROM deals
  WHERE lead_id = p_lead_id AND status = 'negotiation' ORDER BY created_at DESC LIMIT 1;
  IF v_deal IS NULL THEN
    SELECT s.pipeline_id, l.pipeline_stage_id INTO v_pipe, v_cur FROM leads l JOIN sales_pipeline_stages s ON s.id = l.pipeline_stage_id WHERE l.id = p_lead_id;
  END IF;
  IF v_pipe IS NULL THEN RETURN false; END IF;
  SELECT id INTO v_target FROM sales_pipeline_stages WHERE pipeline_id = v_pipe AND name ILIKE p_pattern ORDER BY position LIMIT 1;
  -- deal de captação que nasceu em outro funil: as etapas da intermediação só existem no funil de captação
  IF v_target IS NULL AND v_deal IS NOT NULL AND v_captacao THEN
    v_cap := public.capture_pipeline_id(v_tenant);
    IF v_cap IS NOT NULL AND v_cap IS DISTINCT FROM v_pipe THEN
      SELECT id INTO v_target FROM sales_pipeline_stages WHERE pipeline_id = v_cap AND name ILIKE p_pattern ORDER BY position LIMIT 1;
      IF v_target IS NOT NULL THEN v_pipe := v_cap; END IF;
    END IF;
  END IF;
  IF v_target IS NULL OR v_target = v_cur THEN RETURN false; END IF;
  PERFORM set_config('app.intermediation_bypass', 'on', true);
  IF v_deal IS NOT NULL THEN
    UPDATE deals SET pipeline_id = v_pipe, pipeline_stage_id = v_target, stage_changed_at = now(), updated_at = now() WHERE id = v_deal;
  ELSE
    UPDATE leads SET pipeline_stage_id = v_target WHERE id = p_lead_id;
  END IF;
  PERFORM set_config('app.intermediation_bypass', 'off', true);
  RETURN true;
END;
$function$;

CREATE OR REPLACE FUNCTION public.capture_move_stage(p_lead_id uuid, p_pattern text)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE v_deal_id uuid; v_stage uuid; v_pipeline uuid; v_cur_pos integer; v_cur_won boolean; v_cur_lost boolean;
  v_target_id uuid; v_target_pos integer; v_tenant uuid; v_captacao boolean; v_cap uuid; v_trocou boolean := false;
BEGIN
  SELECT id, pipeline_stage_id, pipeline_id, tenant_id, coalesce((metadata->>'captacao')::boolean, false)
    INTO v_deal_id, v_stage, v_pipeline, v_tenant, v_captacao FROM deals
  WHERE lead_id = p_lead_id AND status = 'negotiation' ORDER BY created_at DESC LIMIT 1;
  IF v_deal_id IS NULL THEN SELECT pipeline_stage_id INTO v_stage FROM leads WHERE id = p_lead_id; END IF;
  IF v_stage IS NULL THEN RETURN false; END IF;
  SELECT coalesce(v_pipeline, s.pipeline_id), s.position, coalesce(s.is_won, false), coalesce(s.is_lost, false)
    INTO v_pipeline, v_cur_pos, v_cur_won, v_cur_lost FROM sales_pipeline_stages s WHERE s.id = v_stage;
  IF v_pipeline IS NULL OR v_cur_won OR v_cur_lost THEN RETURN false; END IF;
  SELECT id, position INTO v_target_id, v_target_pos FROM sales_pipeline_stages
  WHERE pipeline_id = v_pipeline AND name ILIKE p_pattern ORDER BY position LIMIT 1;
  -- deal de captação que nasceu em outro funil: procura a etapa no funil de captação e leva o deal pra lá
  IF v_target_id IS NULL AND v_deal_id IS NOT NULL AND v_captacao THEN
    v_cap := public.capture_pipeline_id(v_tenant);
    IF v_cap IS NOT NULL AND v_cap IS DISTINCT FROM v_pipeline THEN
      SELECT id, position INTO v_target_id, v_target_pos FROM sales_pipeline_stages
      WHERE pipeline_id = v_cap AND name ILIKE p_pattern ORDER BY position LIMIT 1;
      IF v_target_id IS NOT NULL THEN v_pipeline := v_cap; v_trocou := true; END IF;
    END IF;
  END IF;
  -- dentro do mesmo funil só anda pra frente; trocando de funil a posição antiga não se compara
  IF v_target_id IS NULL OR (NOT v_trocou AND v_target_pos <= coalesce(v_cur_pos, 0)) THEN RETURN false; END IF;
  PERFORM set_config('app.intermediation_bypass', 'on', true);
  IF v_deal_id IS NOT NULL THEN
    UPDATE deals SET pipeline_id = v_pipeline, pipeline_stage_id = v_target_id, stage_changed_at = now(), updated_at = now() WHERE id = v_deal_id;
  ELSE
    UPDATE leads SET pipeline_stage_id = v_target_id WHERE id = p_lead_id;
  END IF;
  PERFORM set_config('app.intermediation_bypass', 'off', true);
  RETURN true;
END;
$function$;

-- 3) ------------------------------------------------------------------------------------------------
-- Intermediação em contrato ou formalizada cujo deal de captação está fora do funil de captação:
-- leva pra etapa que o evento já tinha determinado (contrato gerado → Contratar; assinado → Preparação).
DO $fix$
DECLARE r record;
BEGIN
  FOR r IN
    SELECT i.owner_lead_id, i.status
    FROM intermediations i
    JOIN LATERAL (SELECT d.pipeline_id, d.tenant_id FROM deals d WHERE d.lead_id = i.owner_lead_id AND d.status = 'negotiation'
                  ORDER BY d.created_at DESC LIMIT 1) d ON true
    WHERE i.status IN ('contracting', 'active')
      AND d.pipeline_id IS DISTINCT FROM public.capture_pipeline_id(d.tenant_id)
  LOOP
    PERFORM public.intermediation_move_deal(r.owner_lead_id, CASE r.status WHEN 'active' THEN 'Prepara%' ELSE 'Contratar%' END);
  END LOOP;
END $fix$;
