import { Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { PrismaService } from '../../../common/prisma/prisma.service';
import { VidaIntegrationService } from '../vida/vida-integration.service';
import { InvestmentsService } from '../../investments/investments.service';
import { currentMonthKey, round2 } from '../vida/vida-integration.utils';

const TOP_CATEGORIES = 4;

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
    const email = (process.env.FINEXA_WIDGET_USER_EMAIL ?? process.env.FINEXA_MCP_USER_EMAIL ?? '').trim().toLowerCase();
    if (!email) throw new ServiceUnavailableException('Widget sin usuario configurado.');
    const user = await this.prisma.user.findFirst({
      where: { email: { equals: email, mode: 'insensitive' } },
      select: { id: true },
    });
    if (!user) throw new NotFoundException('Usuario del widget no encontrado.');
    return user.id;
  }

  /**
   * Resultado de las inversiones del mes (ganancia o pérdida de mercado, sin contar aportaciones ni retiradas): el mismo
   * "Resultado de inversiones" de Patrimonio neto. El mes en curso se calcula en vivo; los anteriores salen de su
   * snapshot mensual. Null si no hay inversiones o no se puede calcular (el widget oculta entonces esa línea).
   */
  private async investmentResult(userId: number, monthKey: string): Promise<{ profit: number; returnPct: number | null } | null> {
    try {
      let row: any;
      if (monthKey === currentMonthKey()) {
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
      return { profit: round2(Number(row.profit ?? 0)), returnPct: row.returnPct == null ? null : round2(Number(row.returnPct) * 100) };
    } catch {
      return null;
    }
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
