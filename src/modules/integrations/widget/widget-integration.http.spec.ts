import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { PrismaService } from '../../../common/prisma/prisma.service';
import { VidaIntegrationService } from '../vida/vida-integration.service';
import { InvestmentsService } from '../../investments/investments.service';
import { currentMonthKey } from '../vida/vida-integration.utils';
import { WidgetIntegrationController } from './widget-integration.controller';
import { WidgetIntegrationGuard } from './widget-integration.guard';
import { WidgetIntegrationService } from './widget-integration.service';

const TOKEN = 'k'.repeat(40);

describe('GET /integrations/widget/month', () => {
  let app: INestApplication;
  const statsForUser = jest.fn(async () => ({
    month: currentMonthKey(),
    totals: { income: 1685.11, expenses: 849.76, investment: 0, balance: 835.35, savingsRate: 49.57 },
    byCategory: [
      { id: 13, name: 'Compras', emoji: '🛍️', color: '#F48FB1', total: 600, count: 1, pct: 70.6 },
      { id: 15, name: 'Viajes', emoji: '✈️', color: '#4DD0E1', total: 206.76, count: 3, pct: 24.3 },
      { id: 20, name: 'Deporte', emoji: '🏋️', color: '#3B82F6', total: 43, count: 1, pct: 5.1 },
      { id: 1, name: 'a', emoji: null, color: null, total: 1, count: 1, pct: 0.1 },
      { id: 2, name: 'b', emoji: null, color: null, total: 1, count: 1, pct: 0.1 },
    ],
    weekly: [],
    daily: [{ date: '2026-12-01', income: 1685.11, expenses: 849.76 }, { date: '2026-12-02', income: 0, expenses: 0 }],
    previous: { month: '2026-11', income: 1683.97, expenses: 1359.67, investment: 512.2, balance: 324.3, savingsRate: 19.26 },
    comparison: { expensesPct: -37.5, incomePct: 0.07 },
  }));
  const netWorthForUser = jest.fn(async () => ({ currency: 'EUR', total: 30651.33, monthDelta: 1003.34, monthDeltaPct: 3.38 }));
  const findFirst = jest.fn(async () => ({ id: 42, currency: 'EUR' }));
  const getCurrentMonthReturn = jest.fn(async () => ({ startValue: 10000, endValue: 10240.09, cashflowNet: 0, profit: 240.09, returnPct: 0.0240 }));
  const getSummary = jest.fn(async () => ({
    assets: [
      { dayProfit: 50, currentValue: 6000, currentValueBase: 6000, lastValuationDate: '2026-12-16T00:00:00.000Z' },
      { dayProfit: -20, currentValue: 1100, currentValueBase: 1000, lastValuationDate: '2026-12-15T00:00:00.000Z' }, // en otra moneda: -20 * (1000/1100)
      { dayProfit: null, currentValue: 300, currentValueBase: 300, lastValuationDate: null },
    ],
  }));
  const listMonthlySnapshots = jest.fn(async () => [{ startValue: 9000, endValue: 9100, cashflowNet: 0, profit: 100, returnPct: 0.0111 }]);

  beforeAll(async () => {
    process.env.FINEXA_WIDGET_TOKEN = TOKEN;
    process.env.FINEXA_WIDGET_USER_EMAIL = 'yo@example.com';
    const mod = await Test.createTestingModule({
      controllers: [WidgetIntegrationController],
      providers: [
        WidgetIntegrationService,
        WidgetIntegrationGuard,
        { provide: PrismaService, useValue: { user: { findFirst } } },
        { provide: VidaIntegrationService, useValue: { statsForUser, netWorthForUser } },
        { provide: InvestmentsService, useValue: { getCurrentMonthReturn, listMonthlySnapshots, getSummary } },
      ],
    }).compile();
    app = mod.createNestApplication();
    await app.init();
  });
  afterAll(() => app.close());

  it('sin token 401, con token de otro servicio 401', async () => {
    await request(app.getHttpServer()).get('/integrations/widget/month').expect(401);
    await request(app.getHttpServer()).get('/integrations/widget/month').set('Authorization', `Bearer ${'z'.repeat(40)}`).expect(401);
  });

  it('con token devuelve un resumen compacto, sin cachear, del usuario configurado', async () => {
    const res = await request(app.getHttpServer()).get(`/integrations/widget/month?month=${currentMonthKey()}`).set('Authorization', `Bearer ${TOKEN}`).expect(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(findFirst).toHaveBeenCalled();
    expect(statsForUser).toHaveBeenCalledWith(42, currentMonthKey());
    expect(res.body).toMatchObject({
      month: currentMonthKey(), currency: 'EUR', income: 1685.11, expenses: 849.76, savings: 835.35, savingsRate: 49.57,
      expensesPct: -37.5, previousExpenses: 1359.67, netWorth: { total: 30651.33, monthDelta: 1003.34 },
    });
    // Solo las 4 categorías principales, sin movimientos ni carteras individuales.
    expect(res.body.topCategories).toHaveLength(4);
    expect(res.body.topCategories[0]).toEqual({ name: 'Compras', emoji: '🛍️', amount: 600, pct: 70.6 });
    expect(res.body.dailyExpenses).toEqual([849.76, 0]);
    expect(Object.keys(res.body)).not.toContain('wallets');
    expect(Object.keys(res.body)).not.toContain('items');
  });

  it('incluye el resultado de inversiones del mes en curso (en vivo, en %)', async () => {
    const res = await request(app.getHttpServer()).get('/integrations/widget/month').set('Authorization', `Bearer ${TOKEN}`).expect(200);
    // Día: 50 + (-20 · 1000/1100) = 31,82; valor previo = (6000 - 50) + (1000 + 18,18) = 6968,18 -> 0,46%
    expect(res.body.investmentResult).toEqual({ profit: 240.09, returnPct: 2.4, day: { profit: 31.82, returnPct: 0.46, date: '2026-12-16' } });
    expect(getCurrentMonthReturn).toHaveBeenCalledWith(42);
  });

  it('un mes anterior sale de su snapshot mensual', async () => {
    statsForUser.mockResolvedValueOnce({ ...(await statsForUser()), month: '2026-10' });
    const res = await request(app.getHttpServer()).get('/integrations/widget/month?month=2026-10').set('Authorization', `Bearer ${TOKEN}`).expect(200);
    // Un mes anterior no tiene dato diario.
    expect(res.body.investmentResult).toEqual({ profit: 100, returnPct: 1.11, day: null });
    expect(getSummary).not.toHaveBeenCalledWith(expect.anything(), expect.anything());
    expect(listMonthlySnapshots).toHaveBeenCalledWith(42, expect.objectContaining({ from: '2026-10-01T00:00:00.000Z', to: '2026-11-01T00:00:00.000Z' }));
  });

  it('sin inversiones (todo a 0) o si falla el cálculo, investmentResult es null y el resto sigue funcionando', async () => {
    getCurrentMonthReturn.mockResolvedValueOnce({ startValue: 0, endValue: 0, cashflowNet: 0, profit: 0, returnPct: null } as any);
    let res = await request(app.getHttpServer()).get('/integrations/widget/month').set('Authorization', `Bearer ${TOKEN}`).expect(200);
    expect(res.body.investmentResult).toBeNull();
    getCurrentMonthReturn.mockRejectedValueOnce(new Error('boom'));
    res = await request(app.getHttpServer()).get('/integrations/widget/month').set('Authorization', `Bearer ${TOKEN}`).expect(200);
    expect(res.body.investmentResult).toBeNull();
    expect(res.body.income).toBe(1685.11);
  });

  it('si ningún activo tiene variación diaria, day es null pero el mes sigue', async () => {
    getSummary.mockResolvedValueOnce({ assets: [{ dayProfit: null, currentValue: 10, currentValueBase: 10, lastValuationDate: null }] } as any);
    const res = await request(app.getHttpServer()).get('/integrations/widget/month').set('Authorization', `Bearer ${TOKEN}`).expect(200);
    expect(res.body.investmentResult.profit).toBe(240.09);
    expect(res.body.investmentResult.day).toBeNull();
  });

  describe('GET /integrations/widget/investments', () => {
    const asset = (over: any) => ({
      name: 'Fondo', abbreviation: null, currency: 'EUR', currentValue: 1000, currentValueBase: 1000,
      monthProfit: 10, monthReturnPct: 0.01, dayProfit: 5, dayReturnPct: 0.005, lastValuationDate: '2026-12-16T00:00:00.000Z', ...over,
    });

    it('sin token 401', async () => {
      await request(app.getHttpServer()).get('/integrations/widget/investments').expect(401);
    });

    it('devuelve total y cada activo (valor, mes y día) en moneda base, de mayor a menor, sin cachear', async () => {
      getSummary.mockResolvedValue({
        assets: [
          asset({ name: 'Pequeño', abbreviation: 'PEQ', currentValue: 500, currentValueBase: 500, monthProfit: -5, monthReturnPct: -0.01, dayProfit: 2, dayReturnPct: 0.004 }),
          asset({ name: 'Grande', currentValue: 6000, currentValueBase: 6000, monthProfit: 120, monthReturnPct: 0.02, dayProfit: 60, dayReturnPct: 0.01 }),
          // En dólares: valor 1100 USD = 1000 EUR -> factor 1000/1100.
          asset({ name: 'En dólares', currency: 'USD', currentValue: 1100, currentValueBase: 1000, monthProfit: -110, monthReturnPct: -0.1, dayProfit: null, dayReturnPct: null, lastValuationDate: null }),
          asset({ name: 'Vacío', currentValue: 0, currentValueBase: 0, monthProfit: 0, monthReturnPct: null, dayProfit: null, dayReturnPct: null }),
        ],
      } as any);
      const res = await request(app.getHttpServer()).get('/integrations/widget/investments').set('Authorization', `Bearer ${TOKEN}`).expect(200);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.body.currency).toBe('EUR');
      expect(res.body.assets.map((a: any) => a.name)).toEqual(['Grande', 'En dólares', 'Pequeño']); // sin "Vacío", por valor
      expect(res.body.assets[0]).toEqual({
        name: 'Grande', abbreviation: null, currency: 'EUR', value: 6000,
        month: { profit: 120, returnPct: 2 }, day: { profit: 60, returnPct: 1, date: '2026-12-16' },
      });
      // En dólares: el resultado del mes se pasa a euros (-110 · 1000/1100 = -100); sin dato diario.
      expect(res.body.assets[1]).toMatchObject({ currency: 'USD', value: 1000, month: { profit: -100, returnPct: -10 }, day: null });
      expect(res.body.assets[2]).toMatchObject({ abbreviation: 'PEQ', value: 500 });
      // Total: el valor suma los activos mostrados; el mes sale del resultado de cartera (igual que /month).
      expect(res.body.total.value).toBe(7500);
      expect(res.body.total.month).toEqual({ profit: 240.09, returnPct: 2.4 });
      expect(res.body.total.day).toMatchObject({ date: '2026-12-16' });
      expect(Object.keys(res.body)).not.toContain('wallets');
    });

    it('sin inversiones: lista vacía y total a 0; el resto de respuestas no se rompe', async () => {
      getSummary.mockResolvedValue({ assets: [] } as any);
      getCurrentMonthReturn.mockResolvedValueOnce({ startValue: 0, endValue: 0, cashflowNet: 0, profit: 0, returnPct: null } as any);
      const res = await request(app.getHttpServer()).get('/integrations/widget/investments').set('Authorization', `Bearer ${TOKEN}`).expect(200);
      expect(res.body.assets).toEqual([]);
      expect(res.body.total).toEqual({ value: 0, month: null, day: null });
    });
  });
});
