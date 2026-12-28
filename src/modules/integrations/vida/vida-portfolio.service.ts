import { Injectable } from '@nestjs/common';
import { InvestmentExposureService } from '../../investments/investment-exposure.service';
import { InvestmentsService } from '../../investments/investments.service';
import { UpsertInvestmentTargetsDto } from '../../investments/dto/upsert-investment-targets.dto';
import { VidaIntegrationService } from './vida-integration.service';
import { monthsOf, thinPoints } from './vida-portfolio.utils';

const round = (n: unknown, digits = 2) => {
  const v = Number(n ?? 0);
  return Number.isFinite(v) ? Number(v.toFixed(digits)) : 0;
};
const day = (d: unknown) => (d ? new Date(d as string).toISOString().slice(0, 10) : null);
const OPERATIONS = 400;

/** La cartera al detalle para miVida. Usa los cálculos de Finexa; solo escribe los objetivos de reparto, y cuando se piden. */
@Injectable()
export class VidaPortfolioService {
  constructor(
    private readonly vida: VidaIntegrationService,
    private readonly investments: InvestmentsService,
    private readonly exposure: InvestmentExposureService,
  ) {}

  async portfolio() {
    const userId = await this.vida.resolveUserId();
    const [summary, timeline, operations, exposure, targets, archived] = await Promise.all([
      this.investments.getSummary(userId),
      this.investments.getPortfolioTimeline(userId, null),
      this.investments.listOperations(userId, undefined, true),
      this.exposure.getExposure(userId),
      this.exposure.listInvestmentTargets(userId),
      this.investments.listArchivedAssets(userId),
    ]);
    const live = summary.assets as any[];
    const [series, compositions, closed] = await Promise.all([
      Promise.all(live.map((a) => this.investments.getAssetSeries(userId, a.id))),
      Promise.all(live.map((a) => this.exposure.getComposition(userId, a.id).catch(() => null))),
      Promise.all(archived.map((a) => this.investments.getAssetSummary(userId, a.id))),
    ]);
    const names = new Set([...live, ...archived].map((a) => a.id));

    return {
      asOf: summary.asOf,
      points: thinPoints(timeline.points).map((p) => ({
        day: p.date,
        value: round(p.equity),
        put: round(p.netContributions),
        twr: round(p.twr, 5),
      })),
      flows: timeline.points
        .filter((p) => Math.abs(p.externalFlow) >= 0.005)
        .map((p) => ({ day: p.date, amount: round(p.externalFlow) })),
      months: monthsOf(timeline.points).map((m) => ({
        month: m.month,
        value: round(m.value),
        flow: round(m.flow),
        profit: round(m.profit),
        returnPct: m.returnPct == null ? null : round(m.returnPct),
      })),
      assets: live.map((a, i) => {
        // Las series van en la moneda del activo; aquí todo sale en la moneda base, como el resumen.
        const rate = a.currentValue ? Number(a.currentValueBase ?? a.currentValue) / Number(a.currentValue) : 1;
        const c: any = compositions[i];
        return {
          id: a.id,
          quantity: round(a.quantity, 8),
          code: a.identificator ?? null,
          external: round(a.externalContributed * rate),
          withdrawn: round(a.totalWithdrawn * rate),
          dayProfit: a.dayProfit == null ? null : round(a.dayProfit * rate),
          monthProfit: round(a.monthProfit * rate),
          ytdProfit: round(a.ytdProfit * rate),
          valuedAt: day(a.lastValuationDate),
          series: thinPoints(series[i]).map((p) => ({ day: p.date, value: round(p.value * rate), put: round(p.invested * rate), twr: round(p.returnPct, 5) })),
          holdings: ((c?.holdings ?? []) as any[]).slice(0, 10).map((h) => ({ name: h.name, pct: round(h.weight ?? h.pct) })),
        };
      }),
      closed: closed.map((a) => ({ id: a.id, name: a.abbreviation || a.name, put: round(a.totalContributed), got: round(a.totalWithdrawn), pnl: round(a.pnl), currency: a.currency })),
      operations: operations
        .filter((o) => names.has(o.assetId))
        .slice(0, OPERATIONS)
        .map((o) => ({
          id: o.id,
          assetId: o.assetId,
          asset: o.asset.abbreviation || o.asset.name,
          type: String(o.type),
          day: day(o.date),
          amount: round(o.amount),
          quantity: o.quantity == null ? null : round(o.quantity, 8),
          fee: round(o.fee),
          currency: o.asset.currency,
          external: o.isExternal,
          swap: o.swapGroupId,
        })),
      exposure: {
        countries: exposure.countries.map((x) => ({ name: x.name, pct: round(x.percentage) })),
        sectors: exposure.sectors.map((x) => ({ name: x.name, pct: round(x.percentage) })),
        companies: exposure.indirectHoldings.slice(0, 25).map((x) => ({ name: x.name, ticker: x.ticker, value: round(x.value), pct: round(x.percentage) })),
      },
      targets: { sum: round(targets.targetSumPct), items: targets.items.map((t) => ({ id: t.assetId, pct: round(t.targetPct) })) },
    };
  }

  async setTargets(dto: UpsertInvestmentTargetsDto) {
    const userId = await this.vida.resolveUserId();
    const t = await this.exposure.upsertInvestmentTargets(userId, dto);
    return { sum: round(t.targetSumPct), items: t.items.map((x) => ({ id: x.assetId, pct: round(x.targetPct) })) };
  }
}
