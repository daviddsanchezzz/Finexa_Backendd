import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { PrismaService } from '../../../common/prisma/prisma.service';
import { VidaIntegrationService } from '../vida/vida-integration.service';
import { WidgetIntegrationController } from './widget-integration.controller';
import { WidgetIntegrationGuard } from './widget-integration.guard';
import { WidgetIntegrationService } from './widget-integration.service';

const TOKEN = 'k'.repeat(40);

describe('GET /integrations/widget/month', () => {
  let app: INestApplication;
  const statsForUser = jest.fn(async () => ({
    month: '2026-12',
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
  const findFirst = jest.fn(async () => ({ id: 42 }));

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
    const res = await request(app.getHttpServer()).get('/integrations/widget/month?month=2026-12').set('Authorization', `Bearer ${TOKEN}`).expect(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(findFirst).toHaveBeenCalled();
    expect(statsForUser).toHaveBeenCalledWith(42, '2026-12');
    expect(res.body).toMatchObject({
      month: '2026-12', currency: 'EUR', income: 1685.11, expenses: 849.76, savings: 835.35, savingsRate: 49.57,
      expensesPct: -37.5, previousExpenses: 1359.67, netWorth: { total: 30651.33, monthDelta: 1003.34 },
    });
    // Solo las 4 categorías principales, sin movimientos ni carteras individuales.
    expect(res.body.topCategories).toHaveLength(4);
    expect(res.body.topCategories[0]).toEqual({ name: 'Compras', emoji: '🛍️', amount: 600, pct: 70.6 });
    expect(res.body.dailyExpenses).toEqual([849.76, 0]);
    expect(Object.keys(res.body)).not.toContain('wallets');
    expect(Object.keys(res.body)).not.toContain('items');
  });
});
