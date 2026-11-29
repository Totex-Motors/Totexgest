-- TRÁFEGO PAGO DA META → NINA (Marco, 27/11/2026).
-- Segundo número oficial na mesma conta do WhatsApp ("Nina atendimentos", +55 11 96378-6699), dedicado aos
-- anúncios Click-to-WhatsApp da Cardoso Veículos. Mensagem que chega nele:
--   whatsapp-cloud-webhook (instância com metadata.modo = 'trafego_meta') → lead no tenant da instância (matriz),
--   leads.metadata.trafego_meta (anúncio/referral, 1ª mensagem, já-cliente) → funil "Tráfego Meta — Cardoso"
--   → agente-stand com o MODO TRÁFEGO PAGO (auto-context) → resposta pelo MESMO número (send-whatsapp-cloud
--   resolveSender) → agendar_visita move o card pra "Visita agendada".
-- Os dados (instância, deployment, funil) foram criados em produção por este mesmo SQL (idempotente).

-- 1) Funil do tráfego (na matriz, onde a Nina e o número vivem)
INSERT INTO public.sales_pipelines (tenant_id, name, description, position, is_active, is_default)
SELECT 'c13681e3-5db9-48d1-9c5c-856e6041d77f', 'Tráfego Meta — Cardoso',
       'Leads que chegaram pelos anúncios da Meta (Click-to-WhatsApp) no número "Nina atendimentos". A Nina atende e agenda a visita.',
       coalesce((SELECT max(position) + 1 FROM public.sales_pipelines WHERE tenant_id = 'c13681e3-5db9-48d1-9c5c-856e6041d77f'), 1), true, false
WHERE NOT EXISTS (SELECT 1 FROM public.sales_pipelines WHERE tenant_id = 'c13681e3-5db9-48d1-9c5c-856e6041d77f' AND name = 'Tráfego Meta — Cardoso');

INSERT INTO public.sales_pipeline_stages (tenant_id, pipeline_id, name, description, color, position, is_won, is_lost)
SELECT p.tenant_id, p.id, v.name, v.descr, v.color, v.pos, v.won, v.lost
FROM public.sales_pipelines p,
     (VALUES ('Novo lead (anúncio)', 'Clicou no anúncio e mandou a primeira mensagem', '#64748b', 0, false, false),
             ('Nina em atendimento', 'Conversando com a Nina', '#3b82f6', 1, false, false),
             ('Visita agendada',     'Dia e hora marcados na loja', '#10b981', 2, false, false),
             ('Compareceu',          'Veio na loja', '#14b8a6', 3, false, false),
             ('Em negociação',       'Proposta / financiamento em andamento', '#f59e0b', 4, false, false),
             ('Vendido',             'Comprou', '#22c55e', 5, true, false),
             ('Perdido',             'Sem interesse / comprou em outro lugar / não respondeu', '#ef4444', 6, false, true)
     ) AS v(name, descr, color, pos, won, lost)
WHERE p.tenant_id = 'c13681e3-5db9-48d1-9c5c-856e6041d77f' AND p.name = 'Tráfego Meta — Cardoso'
  AND NOT EXISTS (SELECT 1 FROM public.sales_pipeline_stages s WHERE s.pipeline_id = p.id AND s.name = v.name);

-- 2) Move o card do lead de tráfego (lead + negócio) pro funil/etapa. Só avança; nunca volta nem mexe em
--    card já Vendido/Perdido. Lead que não é de tráfego (sem metadata.trafego_meta) → não faz nada.
CREATE OR REPLACE FUNCTION public.trafego_meta_touch(p_lead uuid, p_stage text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $f$
DECLARE v_tenant uuid; v_name text; v_phone text; v_pipe uuid; v_stage uuid; v_pos int;
BEGIN
  SELECT tenant_id, name, phone, nullif(metadata->'trafego_meta'->>'pipeline_id', '')::uuid
    INTO v_tenant, v_name, v_phone, v_pipe
  FROM leads WHERE id = p_lead AND coalesce(metadata, '{}'::jsonb) ? 'trafego_meta';
  IF v_tenant IS NULL OR v_pipe IS NULL THEN RETURN; END IF;
  SELECT id, position INTO v_stage, v_pos FROM sales_pipeline_stages WHERE pipeline_id = v_pipe AND name = p_stage LIMIT 1;
  IF v_stage IS NULL THEN RETURN; END IF;

  UPDATE leads l SET pipeline_stage_id = v_stage, last_interaction_at = now()
   WHERE l.id = p_lead
     AND NOT EXISTS (SELECT 1 FROM sales_pipeline_stages s WHERE s.id = l.pipeline_stage_id AND s.pipeline_id = v_pipe
                       AND (s.is_won OR s.is_lost OR s.position >= v_pos));

  IF NOT EXISTS (SELECT 1 FROM deals d WHERE d.lead_id = p_lead) THEN
    INSERT INTO deals (lead_id, tenant_id, pipeline_id, pipeline_stage_id, title, status, stage_changed_at)
    VALUES (p_lead, v_tenant, v_pipe, v_stage, coalesce(v_name, v_phone, 'Lead'), 'open', now());
  ELSE
    UPDATE deals d SET pipeline_id = v_pipe, pipeline_stage_id = v_stage, stage_changed_at = now(), updated_at = now()
     WHERE d.lead_id = p_lead AND coalesce(d.status, 'open') = 'open'
       AND NOT EXISTS (SELECT 1 FROM sales_pipeline_stages s WHERE s.id = d.pipeline_stage_id AND s.pipeline_id = v_pipe
                         AND (s.is_won OR s.is_lost OR s.position >= v_pos));
  END IF;
END $f$;
REVOKE ALL ON FUNCTION public.trafego_meta_touch(uuid, text) FROM public, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.trafego_meta_touch(uuid, text) TO service_role;

-- 3) Instância do número de tráfego (Cloud API oficial, mesma conta/WABA do IAP - OFICIAL)
INSERT INTO public.whatsapp_instances (tenant_id, name, provider, status, phone_number, phone_number_id, business_account_id, purpose, group_only, metadata)
SELECT 'c13681e3-5db9-48d1-9c5c-856e6041d77f', 'Nina — Tráfego Cardoso', 'meta_cloud', 'disconnected', '5511963786699', '1183235834876373', '1825337721779046',
       'inbox', false,
       jsonb_build_object('type', 'cloud_api', 'provider', 'whatsapp_cloud', 'phone_number_id', '1183235834876373', 'modo', 'trafego_meta',
                          'loja', 'Cardoso Veículos', 'loja_tenant_id', '1a108c13-7fa4-47e9-8264-17e110332549', 'lead_source', 'meta_ads',
                          'pipeline_id', (SELECT id::text FROM public.sales_pipelines WHERE tenant_id = 'c13681e3-5db9-48d1-9c5c-856e6041d77f' AND name = 'Tráfego Meta — Cardoso'))
WHERE NOT EXISTS (SELECT 1 FROM public.whatsapp_instances WHERE metadata->>'phone_number_id' = '1183235834876373');

-- 4) A Nina (agente-stand) atende esse número
INSERT INTO public.agents_deployments (tenant_id, agent_id, channel, is_active, config)
SELECT a.tenant_id, a.id, 'whatsapp', true,
       jsonb_build_object('priority', 50, 'access_mode', 'open', 'lead_source', 'meta_ads', 'instance_id', i.id::text)
FROM public.agents_registry a, public.whatsapp_instances i
WHERE a.tenant_id = 'c13681e3-5db9-48d1-9c5c-856e6041d77f' AND a.slug = 'agente-stand'
  AND i.metadata->>'phone_number_id' = '1183235834876373'
  AND NOT EXISTS (SELECT 1 FROM public.agents_deployments d WHERE d.agent_id = a.id AND d.channel = 'whatsapp' AND d.config->>'instance_id' = i.id::text);
