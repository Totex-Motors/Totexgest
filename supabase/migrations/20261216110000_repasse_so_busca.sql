-- REPASSE — grupo "só busca" (Marco, 15/12/2026).
-- Grupo de repasse marcado como so_busca é lido e catalogado (modelo, Ref., preço final com a margem
-- por faixa), mas NÃO é repostado na comunidade "Abaixo da Tabela". Serve só pra aparecer como opção
-- de repasse nas encomendas (encomenda_pedidos.repasse_ofertas), sempre só com Ref. + preço final.
-- O post fica em repasse_relay_posts com status 'catalogado' (em vez de 'posted').
ALTER TABLE public.repasse_relay_config ADD COLUMN IF NOT EXISTS so_busca boolean NOT NULL DEFAULT false;
COMMENT ON COLUMN public.repasse_relay_config.so_busca IS
  'true = só alimenta a busca das encomendas (status catalogado); nada é postado na comunidade.';
