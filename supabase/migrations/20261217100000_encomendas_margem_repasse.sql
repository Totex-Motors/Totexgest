-- ENCOMENDAS — margem fixa do repasse no grupo dos vendedores (Marco, 17/12/2026).
-- No grupo de encomenda, cada oferta de repasse sai como anúncio pronto com o preço do vendedor =
-- preço de origem + esta margem, igual pra todo carro (padrão R$ 12 mil). A margem por faixa
-- (repasse_relay_config.margin_tiers) continua valendo só pro post da comunidade Abaixo da Tabela.
-- O código usa R$ 12 mil enquanto a coluna não existir ou estiver nula.
ALTER TABLE public.encomenda_grupos ADD COLUMN IF NOT EXISTS repasse_margem numeric NOT NULL DEFAULT 12000;
COMMENT ON COLUMN public.encomenda_grupos.repasse_margem IS
  'Margem fixa (R$) somada ao preço de origem do repasse no anúncio do grupo de encomenda. Padrão 12000.';
