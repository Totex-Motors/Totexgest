import { describe, expect, it } from "vitest";
import { agoraLocal, slotDaVez } from "../../../supabase/functions/_shared/recurring-posts";

const agenda = { times: ["09:00", "13:00", "18:00"], dows: [0, 1, 2, 3, 4, 5, 6], timezone: "America/Sao_Paulo" };
// Brasília = UTC-3 (sem horário de verão)
const utc = (iso: string) => new Date(iso);

describe("avisos fixos de grupo — horário da vez", () => {
  it("converte pro horário de Brasília", () => {
    expect(agoraLocal(utc("2026-12-23T16:02:00Z"), "America/Sao_Paulo")).toEqual({ data: "2026-12-23", minutos: 13 * 60 + 2, dow: 3 });
    expect(agoraLocal(utc("2026-12-24T01:30:00Z"), "America/Sao_Paulo")).toMatchObject({ data: "2026-12-23", dow: 3 });
  });

  it("está na vez do minuto marcado até 20 minutos depois", () => {
    expect(slotDaVez(agenda, utc("2026-12-23T12:00:00Z"))).toBe("2026-12-23T09:00");
    expect(slotDaVez(agenda, utc("2026-12-23T16:04:00Z"))).toBe("2026-12-23T13:00");
    expect(slotDaVez(agenda, utc("2026-12-23T16:19:00Z"))).toBe("2026-12-23T13:00");
    expect(slotDaVez(agenda, utc("2026-12-23T21:00:00Z"))).toBe("2026-12-23T18:00");
  });

  it("fora da janela não posta", () => {
    expect(slotDaVez(agenda, utc("2026-12-23T11:59:00Z"))).toBeNull();
    expect(slotDaVez(agenda, utc("2026-12-23T16:20:00Z"))).toBeNull();
    expect(slotDaVez(agenda, utc("2026-12-23T13:37:00Z"))).toBeNull();
  });

  it("respeita os dias da semana e ignora horário mal escrito", () => {
    const soSemana = { ...agenda, dows: [1, 2, 3, 4, 5] };
    expect(slotDaVez(soSemana, utc("2026-12-26T12:00:00Z"))).toBeNull(); // sábado
    expect(slotDaVez(soSemana, utc("2026-12-28T12:00:00Z"))).toBe("2026-12-28T09:00"); // segunda
    expect(slotDaVez({ ...agenda, times: ["9h", "25:00", "9:05"] }, utc("2026-12-23T12:06:00Z"))).toBe("2026-12-23T09:05");
    expect(slotDaVez({ ...agenda, times: [] }, utc("2026-12-23T12:00:00Z"))).toBeNull();
  });
});
