import { describe, expect, it } from "vitest";
import { abaDoPedido } from "../encomendaPedidos";
import {
  anuncioVazaOrigem,
  foldSound,
  janelaRepasseDias,
  margemEncomenda,
  precoOrigemDoPost,
  precoParaEncomenda,
  matchRepasse,
  matchRepassePrioridade,
  modelWords,
  pickSimilares,
  repasseMatches,
  titleMatches,
  yearFrom,
} from "../../../supabase/functions/_shared/encomendas-match";

const pedido = (p: Partial<{ modelo: string; anoMin: number; anoMax: number; precoMax: number }>) => ({
  modelo: p.modelo ?? null,
  anoMin: p.anoMin ?? null,
  anoMax: p.anoMax ?? null,
  precoMax: p.precoMax ?? null,
});

describe("titleMatches", () => {
  it("acha Tank quando o vendedor escreve tanque", () => {
    expect(foldSound("tanque")).toBe("tank");
    expect(titleMatches("GWM tanque", "GWM Tank Tank 300 2.0 16V AWD Aut.(Hibrido)")).toBe(true);
  });

  it("acha pelo som com letra dobrada ou y", () => {
    expect(titleMatches("corola", "Toyota Corolla XEi 2.0")).toBe(true);
    expect(titleMatches("hylux", "Toyota Hilux SRX")).toBe(true);
  });

  it("exige a palavra inteira: gol não é Golf", () => {
    expect(titleMatches("Gol", "Volkswagen Golf GTI")).toBe(false);
    expect(titleMatches("Gol", "Volkswagen Gol 1.0")).toBe(true);
  });

  it("ignora o ano solto no modelo pedido e não casa sem modelo", () => {
    expect(modelWords("Onix 2020")).toEqual(["onix"]);
    expect(titleMatches("", "Chevrolet Onix")).toBe(false);
    expect(titleMatches("2020", "Chevrolet Onix 2020")).toBe(false);
  });
});

describe("titleMatches — hífen e espaço", () => {
  it("HRV acha HR-V e HR-V acha HRV", () => {
    expect(titleMatches("HRV", "Honda HR-V 1.8 16V Flex EXL")).toBe(true);
    expect(titleMatches("HR-V", "Honda HRV EXL 2018")).toBe(true);
    expect(titleMatches("HR-V", "Honda HR V 2018")).toBe(true);
  });

  it("HB 20 acha HB20 e HB20 acha HB 20", () => {
    expect(titleMatches("HB 20", "Hyundai HB20 1.0 Comfort 2022")).toBe(true);
    expect(titleMatches("HB20", "Hyundai HB 20 2022")).toBe(true);
    expect(titleMatches("HB20", "Hyundai HB20S 2022")).toBe(false);
  });

  it("T Cross, T-Cross e TCross são o mesmo carro", () => {
    expect(titleMatches("T Cross", "Volkswagen T-Cross Highline")).toBe(true);
    expect(titleMatches("T-Cross", "VW TCross 2023")).toBe(true);
    expect(titleMatches("tcross", "Volkswagen T Cross 200 TSI")).toBe(true);
  });

  it("continua exigindo a palavra inteira", () => {
    expect(titleMatches("Gol", "Volkswagen Golf GTI")).toBe(false);
    expect(titleMatches("Civic Touring", "Honda Civic 2017")).toBe(false);
  });
});

describe("repasseMatches — versão no anúncio", () => {
  it("acha a versão que só está no texto do anúncio", () => {
    expect(repasseMatches("Civic Touring", "Honda Civic 2017", "CIVIC TOURING 1.5 TURBO 2017 - 80 mil km")).toBe(true);
    expect(repasseMatches("Montana Premier", "Chevrolet Montana 2024", "Montana Premier 1.2 turbo aut, única dona")).toBe(true);
  });

  it("não aceita a versão errada nem carro citado só no anúncio", () => {
    expect(repasseMatches("Civic Touring", "Honda Civic 2017", "Civic EXL 2.0 2017")).toBe(false);
    expect(repasseMatches("Civic Touring", "Toyota Corolla 2020", "Corolla XEi, aceito troca por Civic Touring")).toBe(false);
    expect(repasseMatches("Civic", "Toyota Corolla 2020", "aceito troca por Civic")).toBe(false);
  });

  it("sem anúncio vale só o título", () => {
    expect(repasseMatches("HB20", "Hyundai HB20 2022")).toBe(true);
    expect(repasseMatches("Civic Touring", "Honda Civic 2017")).toBe(false);
  });
});

describe("yearFrom", () => {
  it("pega o ano de 4 dígitos, o maior quando há dois", () => {
    expect(yearFrom("GWM Tank 300 2024")).toBe(2024);
    expect(yearFrom("Jeep Compass 2021/2022")).toBe(2022);
    expect(yearFrom("Fiat Pulse")).toBeNull();
  });
});

describe("matchRepasse", () => {
  const posts = [
    { ref_code: "R2-1212-0931", modelo: "GWM Tank 300 2024", preco_final: 315000, created_at: "2026-12-12T12:31:00Z" },
    { ref_code: "R1-1410-1502", modelo: "GWM Tank 300 2025", preco_final: 329000, created_at: "2026-12-14T18:02:00Z" },
    { ref_code: "R3-1309-1100", modelo: "Toyota Corolla XEi 2020", preco_final: 118000, created_at: "2026-12-13T14:00:00Z" },
    { ref_code: null, modelo: "GWM Tank 300 2024", preco_final: 300000, created_at: "2026-12-14T19:00:00Z" },
    { ref_code: "R1-1411-0800", modelo: "GWM Tank 300 2024", preco_final: null, created_at: "2026-12-14T11:00:00Z" },
  ];

  it("traz só o modelo pedido, mais recente primeiro, com o preço final", () => {
    const r = matchRepasse(pedido({ modelo: "GWM tanque" }), posts);
    expect(r.map((o) => o.ref)).toEqual(["R1-1410-1502", "R2-1212-0931"]);
    expect(r[0]).toMatchObject({ preco: 329000, ano: 2025, titulo: "GWM Tank 300 2025" });
  });

  it("nunca devolve oferta sem Ref. ou sem preço final", () => {
    const refs = matchRepasse(pedido({ modelo: "Tank" }), posts, { max: 10 }).map((o) => o.ref);
    expect(refs).not.toContain("R1-1411-0800");
    expect(refs).toHaveLength(2);
  });

  it("respeita o teto do cliente com a folga e a faixa de ano com a tolerância", () => {
    expect(matchRepasse(pedido({ modelo: "Tank", precoMax: 290000 }), posts)).toHaveLength(1); // 315 mil cabe em 290 + 10%
    expect(matchRepasse(pedido({ modelo: "Tank", precoMax: 250000 }), posts)).toHaveLength(0);
    expect(matchRepasse(pedido({ modelo: "Corolla", anoMin: 2022, anoMax: 2023 }), posts)).toHaveLength(0);
    expect(matchRepasse(pedido({ modelo: "Corolla", anoMin: 2021, anoMax: 2022 }), posts)).toHaveLength(1);
  });

  it("usa o anúncio pra achar a versão, sem devolver o anúncio na oferta", () => {
    const comAnuncio = [
      { ref_code: "R1-1612-1000", modelo: "Honda Civic 2017", preco_final: 115000, created_at: "2026-12-16T13:00:00Z", source_text: "Civic Touring 1.5 turbo 2017, loja do João 11 99999-0000" },
      { ref_code: "R1-1612-1100", modelo: "Honda Civic 2017", preco_final: 99000, created_at: "2026-12-16T14:00:00Z", source_text: "Civic EXL 2017" },
    ];
    const r = matchRepasse(pedido({ modelo: "Civic Touring", anoMin: 2017, anoMax: 2017 }), comAnuncio);
    expect(r.map((o) => o.ref)).toEqual(["R1-1612-1000"]);
    expect(Object.keys(r[0]).sort()).toEqual(["ano", "postado_em", "preco", "ref", "titulo"]);
    expect(JSON.stringify(r)).not.toContain("João");
  });

  it("pula as Refs. que já foram avisadas", () => {
    const r = matchRepasse(pedido({ modelo: "Tank" }), posts, { ignorarRefs: ["R1-1410-1502"] });
    expect(r.map((o) => o.ref)).toEqual(["R2-1212-0931"]);
  });
});

describe("pickSimilares", () => {
  const estoque = [
    { id: 1, brand: "BYD", model: "Seal", year: 2025, price: 215000, status: "ACTIVE" },
    { id: 2, brand: "Toyota", model: "Hilux", year: 2024, price: 300000, status: "ACTIVE" },
    { id: 3, brand: "Porsche", model: "911", year: 2021, price: 670000, status: "ACTIVE" },
    { id: 4, brand: "Jeep", model: "Commander", year: 2023, price: 155000, status: "ACTIVE" },
    { id: 5, brand: "Toyota", model: "SW4", year: 2023, price: 310000, status: "SOLD" },
    { id: 6, brand: "BMW", model: "R 1250", year: 2024, price: 290000, status: "ACTIVE", bodyType: "Moto" },
    { id: 7, brand: "Ford", model: "Ranger", year: 2018, price: 295000, status: "ACTIVE" },
  ];

  it("traz os do estoque na faixa, os mais perto do preço primeiro, sem vendido nem moto", () => {
    const r = pickSimilares(pedido({ modelo: "Tank", precoMax: 320000, anoMin: 2023 }), estoque);
    expect(r.map((v) => v.id)).toEqual([2]);
  });

  it("sem ano mínimo aceita o mais antigo e respeita o limite", () => {
    const r = pickSimilares(pedido({ modelo: "Tank", precoMax: 320000 }), estoque, { max: 1 });
    expect(r.map((v) => v.id)).toEqual([2]);
    expect(pickSimilares(pedido({ modelo: "Tank", precoMax: 320000 }), estoque).map((v) => v.id)).toEqual([2, 7]);
  });

  it("sem referência de preço não sugere nada; com a do repasse, sugere", () => {
    expect(pickSimilares(pedido({ modelo: "Tank" }), estoque)).toEqual([]);
    expect(pickSimilares(pedido({ modelo: "Tank" }), estoque, { precoRef: 220000 }).map((v) => v.id)).toEqual([1]);
  });
});

describe("abaDoPedido (tela Pedidos de clientes)", () => {
  it("separa aguardando, chegou e encerrados; ignora o que não é pedido", () => {
    expect(abaDoPedido({ status: "sem_carro", cliente_avisado_at: null })).toBe("abertos");
    expect(abaDoPedido({ status: "atendido", cliente_avisado_at: null })).toBe("chegou");
    expect(abaDoPedido({ status: "respondido", cliente_avisado_at: null })).toBe("chegou");
    expect(abaDoPedido({ status: "atendido", cliente_avisado_at: "2026-12-15T10:00:00Z" })).toBe("encerrados");
    expect(abaDoPedido({ status: "expirado", cliente_avisado_at: null })).toBe("encerrados");
    expect(abaDoPedido({ status: "ignorado", cliente_avisado_at: null })).toBeNull();
  });
});

describe("repasse — Abaixo da Tabela primeiro, até 5 dias", () => {
  const posts = [
    { ref_code: "S1-1712-0900", modelo: "Honda Civic 2020", preco_final: 120000, created_at: "2026-12-17T12:00:00Z", status: "catalogado" },
    { ref_code: "R1-1512-1000", modelo: "Honda Civic 2020", preco_final: 125000, created_at: "2026-12-15T13:00:00Z", status: "posted" },
    { ref_code: "S1-1612-0900", modelo: "Honda Civic 2021", preco_final: 131000, created_at: "2026-12-16T12:00:00Z", status: "catalogado" },
    { ref_code: "R1-1412-1000", modelo: "Honda Civic 2019", preco_final: 110000, created_at: "2026-12-14T13:00:00Z", status: "posted" },
  ];
  const civic = { modelo: "Civic", anoMin: null, anoMax: null, precoMax: null };

  it("o que está na comunidade vem antes, mesmo sendo mais antigo", () => {
    expect(matchRepassePrioridade(civic, posts, { max: 2 }).map((o) => o.ref)).toEqual(["R1-1512-1000", "R1-1412-1000"]);
    expect(matchRepassePrioridade(civic, posts, { max: 3 }).map((o) => o.ref)).toEqual(["R1-1512-1000", "R1-1412-1000", "S1-1712-0900"]);
  });

  it("sem nada na comunidade, usa os grupos só de busca; e respeita as Refs. já avisadas", () => {
    const soBusca = posts.filter((p) => p.status === "catalogado");
    expect(matchRepassePrioridade(civic, soBusca, { max: 2 }).map((o) => o.ref)).toEqual(["S1-1712-0900", "S1-1612-0900"]);
    expect(matchRepassePrioridade(civic, posts, { max: 2, ignorarRefs: ["R1-1512-1000"] }).map((o) => o.ref)).toEqual(["R1-1412-1000", "S1-1712-0900"]);
  });

  it("a janela nunca passa de 5 dias", () => {
    expect(janelaRepasseDias(7)).toBe(5);
    expect(janelaRepasseDias(90)).toBe(5);
    expect(janelaRepasseDias(3)).toBe(3);
    expect(janelaRepasseDias(null)).toBe(5);
    expect(janelaRepasseDias(0)).toBe(5);
  });
});

describe("repasse no grupo de encomenda — margem fixa de R$ 12 mil", () => {
  const hrv = { ref_code: "R3-1712-1520", modelo: "Honda HR-V EX 2016", preco_final: 64990, preco_original: 59990, margem: 5000, created_at: "2026-12-17T18:20:00Z", status: "catalogado" };

  it("o preço do vendedor é a origem + 12 mil, não o da comunidade", () => {
    expect(margemEncomenda(null)).toBe(12000);
    expect(margemEncomenda(undefined)).toBe(12000);
    expect(margemEncomenda("15000")).toBe(15000);
    expect(margemEncomenda(0)).toBe(0);
    expect(precoParaEncomenda(hrv, margemEncomenda(null))).toBe(71990);
  });

  it("sem preço de origem gravado, desfaz a margem da comunidade; sem preço nenhum, não há oferta", () => {
    expect(precoOrigemDoPost({ ...hrv, preco_original: null })).toBe(59990);
    expect(precoParaEncomenda({ ...hrv, preco_original: null }, 12000)).toBe(71990);
    expect(precoParaEncomenda({ ...hrv, preco_original: null, preco_final: null }, 12000)).toBeNull();
  });

  it("o teto do cliente é comparado com o preço do vendedor", () => {
    const doGrupo = [{ ...hrv, preco_final: precoParaEncomenda(hrv, 12000) }];
    const hr = (precoMax: number) => ({ modelo: "HR-V", anoMin: null, anoMax: null, precoMax });
    expect(matchRepasse(hr(70000), doGrupo)).toHaveLength(1); // 71.990 cabe em 70 mil + 10%
    expect(matchRepasse(hr(65000), doGrupo)).toHaveLength(0); // 65 mil + 10% = 71.500
    expect(matchRepasse(hr(70000), doGrupo)[0]).toMatchObject({ ref: "R3-1712-1520", preco: 71990 });
  });
});

describe("anuncioVazaOrigem — trava do anúncio do grupo de encomenda", () => {
  const bom = "🔥 *HONDA HR-V EX 2016*\n💰 FIPE: R$ 81.000\n✅ VALOR TOTEX: R$ 71.990\n📍 SP · 148.000 km · Automático";

  it("anúncio limpo passa", () => {
    expect(anuncioVazaOrigem(bom, 59990)).toBe(false);
  });

  it("barra o preço de origem, escrito com ou sem ponto", () => {
    expect(anuncioVazaOrigem(bom + "\nVENDA: R$ 59.990", 59990)).toBe(true);
    expect(anuncioVazaOrigem(bom + "\nrepasse 59990", 59990)).toBe(true);
    expect(anuncioVazaOrigem(bom + "\nKm 159.990", 59990)).toBe(false);
  });

  it("barra celular e link de WhatsApp", () => {
    expect(anuncioVazaOrigem(bom + "\nDouglas 11 94775-1605", 59990)).toBe(true);
    expect(anuncioVazaOrigem(bom + "\n11947751605", 59990)).toBe(true);
    expect(anuncioVazaOrigem(bom + "\nhttps://wa.me/5511900000000", 59990)).toBe(true);
    expect(anuncioVazaOrigem("Ano 2016/2016 · 148.000 km · R$ 71.990", 59990)).toBe(false);
  });
});
