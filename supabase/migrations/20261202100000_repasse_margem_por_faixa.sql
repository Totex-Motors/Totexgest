-- Repasse → Comunidade: margem por faixa do preço anunciado no grupo de repasse, no lugar da margem fixa.
-- Regra (02/12/2026): até R$ 120 mil → R$ 5 mil; acima disso até R$ 200 mil → R$ 8 mil; acima de R$ 200 mil → R$ 10 mil.
-- Formato: [{ "ate": 120000, "margem": 5000 }, { "ate": 200000, "margem": 8000 }, { "ate": null, "margem": 10000 }]
-- ("ate" é inclusive; "ate": null = acima disso). Sem faixas, vale a coluna margin (margem fixa).
ALTER TABLE public.repasse_relay_config ADD COLUMN IF NOT EXISTS margin_tiers jsonb;

COMMENT ON COLUMN public.repasse_relay_config.margin_tiers IS
  'Margem por faixa do preço de origem: [{"ate": 120000, "margem": 5000}, …, {"ate": null, "margem": 10000}]. Nulo = usa margin (fixa).';

UPDATE public.repasse_relay_config
   SET margin_tiers = '[{"ate": 120000, "margem": 5000}, {"ate": 200000, "margem": 8000}, {"ate": null, "margem": 10000}]'::jsonb
 WHERE margin_tiers IS NULL;
