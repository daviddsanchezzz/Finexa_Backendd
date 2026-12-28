import type { PortfolioPerformancePoint } from '../../investments/investment-performance';

const DAY = 86_400_000;
/** Días que se dan uno a uno; más atrás, un punto por semana. */
export const DAILY_DAYS = 100;

/** Todos los puntos recientes, uno por semana de lo anterior y siempre el primero y el último. */
export function thinPoints<T extends { date: string }>(points: T[], daily = DAILY_DAYS): T[] {
  const last = points.at(-1);
  if (!last) return [];
  const end = Date.parse(last.date);
  return points.filter((p, i) => {
    const age = Math.round((end - Date.parse(p.date)) / DAY);
    return i === 0 || age <= daily || age % 7 === 0;
  });
}

export type VidaMonth = { month: string; value: number; flow: number; profit: number; returnPct: number | null };

/** Resultado de cada mes, con la misma regla que la pestaña Rentabilidad de Finexa: sobre el dinero puesto, sin contar aportaciones. */
export function monthsOf(points: PortfolioPerformancePoint[]): VidaMonth[] {
  const out: VidaMonth[] = [];
  let value = 0;
  let put = 0;
  for (let i = 0; i < points.length; ) {
    const month = points[i].date.slice(0, 7);
    const startValue = value;
    const startPut = put;
    for (; i < points.length && points[i].date.slice(0, 7) === month; i++) {
      value = points[i].equity;
      put = points[i].netContributions;
    }
    const flow = put - startPut;
    const profit = value - startValue - flow;
    if (Math.abs(value) < 0.005 && Math.abs(flow) < 0.005 && Math.abs(profit) < 0.005) continue;
    out.push({ month, value, flow, profit, returnPct: put > 1e-9 ? (profit / put) * 100 : null });
  }
  return out;
}
