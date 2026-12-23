// ============================================================================
// AVISOS FIXOS DE GRUPO — regras puras (sem rede nem banco: testáveis no vitest)
//
// Um aviso tem horários ("09:00", "13:00", "18:00"), dias da semana e fuso. O
// agendador roda de 5 em 5 minutos; um horário está "na vez" do minuto marcado
// até `toleranciaMin` depois. A chave do horário (dia + hora local) é gravada
// antes do envio, então o mesmo horário nunca sai duas vezes.
// ============================================================================

export interface AvisoAgenda {
  times: string[] | null;
  dows: number[] | null;      // 0 = domingo … 6 = sábado; vazio/nulo = todo dia
  timezone: string | null;
}

const HORA = /^([01]?\d|2[0-3]):([0-5]\d)$/;

/** Data, hora e dia da semana no fuso do aviso. */
export function agoraLocal(now: Date, timezone: string | null | undefined): { data: string; minutos: number; dow: number } {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", {
      timeZone: timezone || "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", hour12: false, weekday: "short",
    }).formatToParts(now).map((x) => [x.type, x.value]),
  );
  const hora = p.hour === "24" ? 0 : Number(p.hour);
  const dow = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(String(p.weekday));
  return { data: `${p.year}-${p.month}-${p.day}`, minutos: hora * 60 + Number(p.minute), dow };
}

/**
 * Chave do horário que está na vez agora ("2026-12-23T13:00"), ou null. Com dois horários
 * dentro da tolerância, vale o mais recente.
 */
export function slotDaVez(agenda: AvisoAgenda, now: Date, toleranciaMin = 20): string | null {
  const { data, minutos, dow } = agoraLocal(now, agenda.timezone);
  const dias = Array.isArray(agenda.dows) ? agenda.dows.map(Number).filter((d) => d >= 0 && d <= 6) : [];
  if (dias.length > 0 && !dias.includes(dow)) return null;

  let melhor: { min: number; hhmm: string } | null = null;
  for (const bruto of agenda.times ?? []) {
    const m = HORA.exec(String(bruto ?? "").trim());
    if (!m) continue;
    const min = Number(m[1]) * 60 + Number(m[2]);
    if (minutos < min || minutos - min >= toleranciaMin) continue;
    if (!melhor || min > melhor.min) melhor = { min, hhmm: `${m[1].padStart(2, "0")}:${m[2]}` };
  }
  return melhor ? `${data}T${melhor.hhmm}` : null;
}
