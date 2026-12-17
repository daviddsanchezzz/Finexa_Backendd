import { Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { PrismaService } from '../../../common/prisma/prisma.service';
import { VidaIntegrationService } from '../vida/vida-integration.service';
import { InvestmentsService } from '../../investments/investments.service';
import { currentMonthKey, round2 } from '../vida/vida-integration.utils';

const TOP_CATEGORIES = 4;
const MAX_WIDGET_ASSETS = 12;

type InvestmentDay = { profit: number; returnPct: number | null; date: string };
type InvestmentResult = { profit: number; returnPct: number | null; day: InvestmentDay | null };

/**
 * Resumen COMPACTO del mes para el widget de iPhone (Scriptable). Solo lectura: reutiliza el cálculo de miVida
 * (mismos filtros que la pantalla de inicio de Finexa) y no expone movimientos individuales ni carteras.
 */
@Injectable()
export class WidgetIntegrationService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly vida: VidaIntegrationService,
    private readonly investments: InvestmentsService,
  ) {}

  /** Usuario del widget: FINEXA_WIDGET_USER_EMAIL, y si no está, el del MCP (es la misma cuenta). */
  async resolveUserId(): Promise<number> {
    return (await this.resolveUser()).id;
  }

  private async resolveUser(): Promise<{ id: number; currency: string }> {
    const email = (process.env.FINEXA_WIDGET_USER_EMAIL ?? process.env.FINEXA_MCP_USER_EMAIL ?? '').trim().toLowerCase();
    if (!email) throw new ServiceUnavailableException('Widget sin usuario configurado.');
    const user = await this.prisma.user.findFirst({
      where: { email: { equals: email, mode: 'insensitive' } },
      select: { id: true, currency: true },
    });
    if (!user) throw new NotFoundException('Usuario del widget no encontrado.');
    return { id: user.id, currency: (user as any).currency || 'EUR' };
  }

  /**
   * Resultado de las inversiones, igual que la app:
   *  - `profit`/`returnPct`: el del MES (el "Resultado de inversiones" de Patrimonio neto): ganancia o pérdida de mercado,
   *    sin aportaciones ni retiradas. El mes en curso se calcula en vivo; los anteriores salen de su snapshot mensual.
   *  - `day`: solo en el mes en curso. Es la columna "HOY" de Inversiones: suma de la variación del último día valorado
   *    de cada activo (hoy o ayer: los precios de los fondos se publican a la mañana siguiente), pasada a la moneda base.
   *    `date` es la fecha de esa valoración, para que el widget diga "Hoy" o "Ayer". Null si ningún activo tiene dato.
   * Null en conjunto si no hay inversiones o no se puede calcular (el widget oculta entonces esas líneas).
   */
  private async investmentResult(userId: number, monthKey: string): Promise<InvestmentResult | null> {
    try {
      const isCurrent = monthKey === currentMonthKey();
      let row: any;
      if (isCurrent) {
        row = await this.investments.getCurrentMonthReturn(userId);
      } else {
        const [y, m] = monthKey.split('-').map(Number);
        const from = new Date(Date.UTC(y, m - 1, 1)).toISOString();
        const to = new Date(Date.UTC(y, m, 1)).toISOString();
        row = (await this.investments.listMonthlySnapshots(userId, { from, to, limit: 1 }))[0];
      }
      if (!row) return null;
      const empty = !Number(row.startValue) && !Number(row.endValue) && !Number(row.cashflowNet);
      if (empty) return null;
      return {
        profit: round2(Number(row.profit ?? 0)),
        returnPct: row.returnPct == null ? null : round2(Number(row.returnPct) * 100),
        day: isCurrent ? await this.investmentDay(userId) : null,
      };
    } catch {
      return null;
    }
  }

  private async investmentDay(userId: number, loaded?: any): Promise<InvestmentDay | null> {
    try {
      const summary: any = loaded ?? (await this.investments.getSummary(userId));
      let profit = 0;
      let previousValue = 0;
      let latest: Date | null = null;
      for (const a of (summary.assets ?? []) as any[]) {
        if (a.dayProfit == null || !Number.isFinite(Number(a.dayProfit))) continue;
        const native = Number(a.currentValue ?? 0);
        const base = Number(a.currentValueBase ?? native);
        const rate = native > 0 ? base / native : 1; // moneda del activo -> moneda base
        const p = Number(a.dayProfit) * rate;
        profit += p;
        previousValue += base - p;
        const d = a.lastValuationDate ? new Date(a.lastValuationDate) : null;
        if (d && !Number.isNaN(d.getTime()) && (!latest || d > latest)) latest = d;
      }
      if (!latest) return null;
      return { profit: round2(profit), returnPct: previousValue > 0 ? round2((profit / previousValue) * 100) : null, date: latest.toISOString().slice(0, 10) };
    } catch {
      return null;
    }
  }

  /**
   * Resumen de TODAS las inversiones activas para el widget "Inversiones": total y, por activo, valor, resultado del
   * mes natural en curso y del último día valorado (hoy o ayer). Importes en la moneda base (tipo actual); los % no
   * dependen de la moneda. Los activos van de mayor a menor valor. Solo lectura, sin movimientos ni aportaciones.
   */
  async investmentsOverview() {
    const user = await this.resolveUser();
    const summary: any = await this.investments.getSummary(user.id);
    const month = await this.investmentResult(user.id, currentMonthKey());

    const assets = ((summary.assets ?? []) as any[])
      .map((a) => {
        const native = Number(a.currentValue ?? 0);
        const base = Number(a.currentValueBase ?? native);
        const rate = native > 0 ? base / native : 1; // moneda del activo -> moneda base
        const dayOk = a.dayProfit != null && Number.isFinite(Number(a.dayProfit));
        const lastDate = a.lastValuationDate ? new Date(a.lastValuationDate) : null;
        return {
          name: String(a.name ?? ''),
          abbreviation: a.abbreviation ? String(a.abbreviation) : null,
          currency: String(a.currency ?? user.currency),
          value: round2(base),
          month: {
            profit: round2(Number(a.monthProfit ?? 0) * rate),
            returnPct: a.monthReturnPct == null ? null : round2(Number(a.monthReturnPct) * 100),
          },
          day: dayOk
            ? {
                profit: round2(Number(a.dayProfit) * rate),
                returnPct: a.dayReturnPct == null ? null : round2(Number(a.dayReturnPct) * 100),
                date: lastDate && !Number.isNaN(lastDate.getTime()) ? lastDate.toISOString().slice(0, 10) : null,
              }
            : null,
        };
      })
      // Fuera los activos vacíos (valor 0 y sin resultado este mes).
      .filter((a) => a.value > 0 || a.month.profit !== 0)
      .sort((x, y) => y.value - x.value)
      .slice(0, MAX_WIDGET_ASSETS);

    return {
      currency: user.currency,
      total: {
        value: round2(assets.reduce((acc, a) => acc + a.value, 0)),
        month: month ? { profit: month.profit, returnPct: month.returnPct } : null,
        day: await this.investmentDay(user.id, summary),
      },
      assets,
      generatedAt: new Date().toISOString(),
    };
  }

  async month(month?: string) {
    const userId = await this.resolveUserId();
    const [stats, netWorth] = await Promise.all([this.vida.statsForUser(userId, month), this.vida.netWorthForUser(userId, month)]);
    const investmentResult = await this.investmentResult(userId, stats.month);

    return {
      month: stats.month,
      currency: netWorth.currency,
      income: stats.totals.income,
      expenses: stats.totals.expenses,
      savings: stats.totals.balance,
      savingsRate: stats.totals.savingsRate,
      // Comparación con el mes anterior (en %, null si no hay base).
      expensesPct: stats.comparison.expensesPct,
      previousExpenses: stats.previous.expenses,
      topCategories: stats.byCategory.slice(0, TOP_CATEGORIES).map((c) => ({ name: c.name, emoji: c.emoji, amount: c.total, pct: c.pct })),
      // Gasto de cada día del mes (para la gráfica pequeña); los días futuros llegan a 0.
      dailyExpenses: stats.daily.map((d) => d.expenses),
      netWorth: { total: netWorth.total, monthDelta: netWorth.monthDelta },
      investmentResult,
      generatedAt: new Date().toISOString(),
    };
  }
}
