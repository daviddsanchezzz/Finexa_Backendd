import { buildPortfolioPerformanceSeries } from '../../investments/investment-performance';
import { VidaPortfolioService } from './vida-portfolio.service';
import { monthsOf, thinPoints } from './vida-portfolio.utils';

const at = (d: string) => new Date(d + 'T00:00:00Z');
const { points } = buildPortfolioPerformanceSeries({
  assets: [{ id: 1, createdAt: at('2026-01-10'), initialInvested: 0 }],
  operations: [
    { id: 1, assetId: 1, type: 'buy', date: at('2026-01-10'), amount: 1000, fee: 0 },
    { id: 2, assetId: 1, type: 'buy', date: at('2026-02-05'), amount: 500, fee: 5 },
  ],
  valuations: [
    { id: 1, assetId: 1, date: at('2026-01-31'), value: 1100 },
    { id: 2, assetId: 1, date: at('2026-02-28'), value: 1500 },
  ],
  asOf: at('2026-06-30'),
});

describe('cartera para miVida', () => {
  it('da cada día reciente, uno por semana de lo anterior, y conserva primero y último', () => {
    const thin = thinPoints(points);
    expect(thin[0]).toBe(points[0]);
    expect(thin.at(-1)).toBe(points.at(-1));
    expect(thin.filter((p) => p.date >= '2026-03-22')).toHaveLength(101);
    expect(thin.length).toBeLessThan(points.length);
    expect(thinPoints([])).toEqual([]);
  });

  it('el resultado de los meses no cuenta las aportaciones y suma lo ganado', () => {
    const months = monthsOf(points);
    expect(months.slice(0, 2)).toEqual([
      { month: '2026-01', value: 1100, flow: 1000, profit: 100, returnPct: 10 },
      { month: '2026-02', value: 1500, flow: 505, profit: -105, returnPct: expect.closeTo(-6.977, 2) },
    ]);
    const last = points.at(-1)!;
    expect(months.reduce((s, m) => s + m.profit, 0)).toBeCloseTo(last.equity - last.netContributions, 6);
  });

  it('junta la cartera, pasa las series a la moneda base y no enseña datos de más', async () => {
    const investments: any = {
      getSummary: async () => ({ asOf: 'x', assets: [{ id: 1, currentValue: 1500, currentValueBase: 3000, quantity: 2, externalContributed: 0, totalWithdrawn: 0, dayProfit: null, monthProfit: 10, ytdProfit: -5, lastValuationDate: at('2026-02-28') }] }),
      getPortfolioAndAssetSeries: async () => ({ points, assets: new Map([[1, points]]) }),
      listOperations: async () => [
        { id: 1, userId: 5, assetId: 1, type: 'buy', date: at('2026-01-10'), amount: 1000, quantity: null, fee: 0, isExternal: false, swapGroupId: null, asset: { name: 'Fondo', abbreviation: 'F', currency: 'EUR' }, transaction: { description: 'privado' } },
        { id: 2, assetId: 77, type: 'buy', date: at('2026-01-10'), amount: 1, asset: { name: 'Borrado', currency: 'EUR' } },
      ],
      listArchivedAssets: async () => [{ id: 3 }],
      getAssetSummary: async () => ({ id: 3, name: 'Vendido', abbreviation: null, totalContributed: 100, totalWithdrawn: 130, pnl: 30, currency: 'EUR' }),
    };
    const prisma: any = {
      investmentAssetHolding: { findMany: async () => [] },
      investmentAssetSector: { findMany: async () => [{ assetId: 1, sector: 'Energy', pct: 40 }] },
      investmentAssetRegion: { findMany: async () => [] },
      assetMetadata: { findMany: async () => [{ assetId: 1, topHoldingsJson: [{ name: 'Empresa', weight: 4.567 }], sectorsJson: { Otro: 9 }, countriesJson: { Japan: 10, Spain: 30 } }] },
    };
    const exposure: any = {
      getExposure: async () => ({ countries: [{ name: 'Japan', value: 1, percentage: 12.345 }], sectors: [], indirectHoldings: [] }),
      listInvestmentTargets: async () => ({ targetSumPct: 100, items: [{ assetId: 1, targetPct: 100 }] }),
      upsertInvestmentTargets: jest.fn().mockResolvedValue({ targetSumPct: 100, items: [{ assetId: 1, targetPct: 100 }] }),
    };
    const service = new VidaPortfolioService(prisma, { resolveUserId: async () => 5 } as any, investments, exposure);
    const p = await service.portfolio();
    expect(p.assets[0]).toMatchObject({ id: 1, monthProfit: 20, valuedAt: '2026-02-28', holdings: [{ name: 'Empresa', pct: 4.57 }], sectors: [{ name: 'Energy', pct: 40 }], countries: [{ name: 'Spain', pct: 30 }, { name: 'Japan', pct: 10 }] });
    expect(p.assets[0].series.at(-1)).toMatchObject({ value: 3000, put: 3010 });
    expect(p.assets[0].months[0]).toEqual({ month: '2026-01', value: 2200, flow: 2000, profit: 200, returnPct: 10 });
    expect(p.flows).toEqual([{ day: '2026-01-10', amount: 1000 }, { day: '2026-02-05', amount: 505 }]);
    expect(p.operations.map((o) => o.id)).toEqual([1]);
    expect(JSON.stringify(p)).not.toContain('privado');
    expect(p.closed[0]).toMatchObject({ name: 'Vendido', pnl: 30 });
    expect(p.exposure.countries).toEqual([{ name: 'Japan', pct: 12.35 }]);
    await service.setTargets({ items: [{ assetId: 1, targetPct: 100 }] });
    expect(exposure.upsertInvestmentTargets).toHaveBeenCalledWith(5, { items: [{ assetId: 1, targetPct: 100 }] });
  });
});
