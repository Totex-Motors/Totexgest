import { describe, expect, it } from "vitest";
import { abaDoPedido } from "../encomendaPedidos";
import {
  foldSound,
  matchRepasse,
  modelWords,
  pickSimilares,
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
