-- Tráfego pago da Meta passa a entrar pelo número oficial principal (+55 11 97884-6716),
-- compartilhado com o resto do atendimento. O +55 11 96378-6699 deixa de ser o número do
-- tráfego (fica reservado pro TotexCar Copilot; ainda pendente na Meta).
--
-- No número compartilhado só é "tráfego" a mensagem que veio de anúncio (objeto `referral`
-- do Click-to-WhatsApp) ou de quem já está no funil do tráfego — ver whatsapp-cloud-webhook
-- (resolveTrafegoCompartilhado). O funil, a função trafego_meta_touch e as regras da Nina
-- continuam os da migration 20261127100000.

-- 1) Número oficial principal: liga o tráfego (loja padrão dos anúncios = Cardoso Veículos)
update public.whatsapp_instances
   set metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object('trafego_meta', jsonb_build_object(
         'loja', 'Cardoso Veículos',
         'loja_tenant_id', '1a108c13-7fa4-47e9-8264-17e110332549',
         'pipeline_id', (select id from public.sales_pipelines
                          where tenant_id = 'c13681e3-5db9-48d1-9c5c-856e6041d77f' and name = 'Tráfego Meta — Cardoso' limit 1),
         'lead_source', 'meta_ads'))
 where provider = 'meta_cloud'
   and metadata->>'phone_number_id' = '1195563230311406';

-- 2) 6699: sai do modo tráfego e a Nina não fica mais ligada nele
delete from public.agents_deployments
 where config->>'instance_id' in (select id::text from public.whatsapp_instances where metadata->>'phone_number_id' = '1183235834876373');

update public.whatsapp_instances
   set name = 'Copilot — 6699 (pendente na Meta)',
       metadata = (coalesce(metadata, '{}'::jsonb) - 'modo' - 'loja' - 'loja_tenant_id' - 'lead_source' - 'pipeline_id')
                  || jsonb_build_object('reservado_para', 'totexcar_copilot')
 where metadata->>'phone_number_id' = '1183235834876373';
