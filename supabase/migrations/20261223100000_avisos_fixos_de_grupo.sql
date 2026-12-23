-- AVISOS FIXOS DE GRUPO (Marco, 23/12/2026).
-- Um texto fixo postado num grupo/canal do WhatsApp em horários marcados. Primeiro uso: o
-- "Procedimento de compras no repasse" na comunidade Abaixo da Tabela, 3x ao dia (9h, 13h, 18h).
-- Quem posta: função group-recurring-posts (cron de 5 em 5 min). Só grupo/canal, sempre pelo guarda
-- uazapiTargetAllowed (regra inviolável da UAZAPI); a constraint abaixo recusa alvo que não seja grupo.

CREATE TABLE IF NOT EXISTS public.group_recurring_posts (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      uuid NOT NULL,
  instance_id    uuid NOT NULL REFERENCES public.whatsapp_instances(id) ON DELETE CASCADE,
  group_jid      text NOT NULL CHECK (group_jid ~* '@(g\.us|newsletter)$'),
  slug           text NOT NULL,                              -- apelido estável do aviso
  title          text NOT NULL,
  body           text NOT NULL,
  times          text[] NOT NULL DEFAULT '{09:00,13:00,18:00}',   -- HH:MM no fuso abaixo
  dows           int[]  NOT NULL DEFAULT '{0,1,2,3,4,5,6}',       -- 0 = domingo … 6 = sábado
  timezone       text   NOT NULL DEFAULT 'America/Sao_Paulo',
  active         boolean NOT NULL DEFAULT true,
  last_slot_key  text,                                       -- "2026-12-23T13:00": horário já atendido
  last_posted_at timestamptz,
  last_error     text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT group_recurring_posts_slug_uniq UNIQUE (tenant_id, slug)
);

CREATE TABLE IF NOT EXISTS public.group_recurring_post_log (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  post_id    uuid NOT NULL REFERENCES public.group_recurring_posts(id) ON DELETE CASCADE,
  tenant_id  uuid,
  slot_key   text NOT NULL,
  status     text NOT NULL,           -- sent | error
  error      text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS group_recurring_post_log_post_idx ON public.group_recurring_post_log (post_id, created_at DESC);

ALTER TABLE public.group_recurring_posts    ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.group_recurring_post_log ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS group_recurring_posts_admin ON public.group_recurring_posts;
CREATE POLICY group_recurring_posts_admin ON public.group_recurring_posts FOR ALL TO authenticated
  USING (tenant_id = public.get_tenant_id() AND (public.is_admin() OR public.is_superadmin()))
  WITH CHECK (tenant_id = public.get_tenant_id() AND (public.is_admin() OR public.is_superadmin()));
DROP POLICY IF EXISTS group_recurring_post_log_admin ON public.group_recurring_post_log;
CREATE POLICY group_recurring_post_log_admin ON public.group_recurring_post_log FOR SELECT TO authenticated
  USING (tenant_id = public.get_tenant_id() AND (public.is_admin() OR public.is_superadmin()));

REVOKE ALL ON public.group_recurring_posts, public.group_recurring_post_log FROM anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.group_recurring_posts TO authenticated;
GRANT SELECT ON public.group_recurring_post_log TO authenticated;
GRANT ALL ON public.group_recurring_posts, public.group_recurring_post_log TO service_role;

DROP TRIGGER IF EXISTS trg_touch_group_recurring_posts ON public.group_recurring_posts;
CREATE TRIGGER trg_touch_group_recurring_posts BEFORE UPDATE ON public.group_recurring_posts
  FOR EACH ROW EXECUTE FUNCTION public.touch_repasse_relay_config();

-- ─── Primeiro aviso: procedimento de compras, na comunidade onde o repasse é postado ────────
INSERT INTO public.group_recurring_posts (tenant_id, instance_id, group_jid, slug, title, body)
SELECT c.tenant_id, c.instance_id, c.target_group_jid, 'procedimento-compras-repasse', 'Procedimento de compras no repasse',
$txt$*🚘 PROCEDIMENTO DE COMPRAS NO REPASSE*

Senhores, a TOTEXMOTORS atua com repasse de veículos e oportunidades para lojistas e investidores que conhecem a dinâmica da compra on-line.

*⚠️ 99% das nossas oportunidades vêm de concessionárias. A avaliação presencial do veículo não está disponível. A avaliação é feita exclusivamente por meio do laudo cautelar.*

1️⃣ *PRIMEIRO PASSO — CONTRATO DE SINAL E RESERVA*

O comprador e a TOTEXMOTORS assinam o contrato de sinal. Após o pagamento do sinal de R$ 5.000,00, reservamos o veículo e solicitamos o laudo cautelar.

2️⃣ *LAUDO CAUTELAR — INSPEÇÃO DE PINTURA E ESTRUTURA*

O laudo cautelar inclui a inspeção da pintura e da estrutura do veículo. Se o laudo for reprovado ou apresentar algum apontamento que motive a desistência do comprador no momento da análise, o sinal será devolvido integralmente, sem cobrança da perícia.

3️⃣ *PAGAMENTO E DOCUMENTAÇÃO*

Com o laudo aprovado e o aceite do comprador, as partes assinam o contrato de compra e venda. Após o pagamento, seguimos com o preenchimento do documento de transferência e os procedimentos em cartório.

*Pagamento via Pix ou TED bancária.*
*Não aceitamos carta de crédito nem financiamento e NÃO PEGAMOS TROCAS.*

4️⃣ *RETIRADA E FRETE*

O frete é por conta do comprador. Temos transportadoras parceiras cadastradas e auxiliamos na logística desde a retirada até a entrega do veículo.

*Sinal → laudo aprovado → pagamento → retirada ou transporte.*

Boas compras!
```TOTEXMOTORS```$txt$
FROM (
  SELECT tenant_id, instance_id, target_group_jid
  FROM public.repasse_relay_config
  WHERE active AND NOT COALESCE(so_busca, false) AND target_group_jid ~* '@g\.us$'
  GROUP BY 1, 2, 3 ORDER BY count(*) DESC LIMIT 1
) c
ON CONFLICT (tenant_id, slug) DO NOTHING;

-- ─── Cron: de 5 em 5 minutos (a função decide o que está na vez) ────────────────────────────
CREATE EXTENSION IF NOT EXISTS pg_cron;
CREATE EXTENSION IF NOT EXISTS pg_net;
DO $$ BEGIN PERFORM cron.unschedule('group-recurring-posts-5min'); EXCEPTION WHEN OTHERS THEN NULL; END $$;
SELECT cron.schedule(
  'group-recurring-posts-5min',
  '*/5 * * * *',
  $$
  SELECT net.http_post(
    url := (SELECT value FROM public.config WHERE key = 'SUPABASE_PROJECT_URL' LIMIT 1) || '/functions/v1/group-recurring-posts',
    headers := jsonb_build_object('Content-Type', 'application/json',
                                  'x-internal-token', coalesce((SELECT value FROM public.config WHERE key = 'INTERNAL_CRON_TOKEN' LIMIT 1), '')),
    body := '{}'::jsonb,
    timeout_milliseconds := 60000
  );
  $$
);
