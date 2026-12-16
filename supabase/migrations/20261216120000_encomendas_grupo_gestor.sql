-- ENCOMENDAS — grupo do gestor (Marco, 15/12/2026).
-- Quando uma opção de repasse é oferecida a um vendedor (só Ref. + preço final no grupo de encomenda),
-- o TotexCar manda num grupo SÓ DO GESTOR a origem: grupo de repasse, quem postou, preço de origem,
-- margem e o anúncio original (com a foto quando há). Assim o gestor não precisa caçar o post no grupo.
-- gestor_group_name: o nome do grupo no WhatsApp; o JID é achado na lista de grupos do número e gravado.
ALTER TABLE public.encomenda_grupos ADD COLUMN IF NOT EXISTS gestor_group_jid  text;
ALTER TABLE public.encomenda_grupos ADD COLUMN IF NOT EXISTS gestor_group_name text;
