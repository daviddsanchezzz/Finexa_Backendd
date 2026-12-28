import { BadRequestException, NotFoundException } from '@nestjs/common';
import { VidaMoneyService } from './vida-money.service';

const build = (tx: any = { id: 9, investmentAssetId: null, source: 'user', baseAmount: null, investmentOperation: null }) => {
  const prisma: any = {
    user: { findUnique: jest.fn().mockResolvedValue({ currency: 'EUR' }) },
    wallet: { findMany: jest.fn().mockResolvedValue([
      { id: 1, name: 'Banco', emoji: '', kind: 'cash', currency: 'EUR' }, { id: 2, name: 'Ahorro', emoji: '', kind: 'savings', currency: 'EUR' },
      { id: 3, name: 'Cartera', emoji: '', kind: 'investment', currency: 'EUR' }, { id: 4, name: 'Dólares', emoji: '', kind: 'cash', currency: 'USD' }]) },
    category: { findMany: jest.fn().mockResolvedValue([]), findFirst: jest.fn().mockResolvedValue({ subcategories: [{ id: 70 }] }) },
    transaction: { findFirst: jest.fn().mockResolvedValue(tx) },
  };
  const transactions: any = { create: jest.fn().mockResolvedValue({ id: 50 }), update: jest.fn(), remove: jest.fn() };
  const monthData: any = { findAll: jest.fn().mockResolvedValue([{ year: 2026, month: 0, income: 10, expense: 4, finalBalance: 100.456 }]) };
  const points = Array.from({ length: 10 }, (_, i) => ({ date: `2026-01-${String(i + 1).padStart(2, '0')}`, totalCurrentValue: i, netContributions: 1 }));
  const service = new VidaMoneyService(prisma, { resolveUserId: async () => 5 } as any, { getPortfolioTimeline: async () => ({ points }), listMonthlySnapshots: async () => [{ monthStart: new Date('2026-01-01T00:00:00Z'), profit: 4.276, externalContributions: 50 }, { monthStart: new Date('2026-02-01T00:00:00Z'), profit: null }] } as any, monthData, transactions);
  return { service, prisma, transactions };
};
const expense: any = { type: 'expense', amount: 12.5, date: '2026-01-02T10:00:00Z', walletId: 1, categoryId: 7, subcategoryId: 70, description: ' Cena ' };

describe('VidaMoneyService', () => {
  it('da los cierres y un punto por semana, con el último siempre', async () => {
    const h = await build().service.history();
    expect(h.closes[0]).toEqual({ month: '2026-01', income: 10, expenses: 4, worth: 100.46 });
    expect(h.portfolio.map((p) => p.day)).toEqual(['2026-01-03', '2026-01-10']);
    expect(h.results[0]).toEqual({ month: '2026-01', profit: 4.28, external: 50 });
    expect(h.results[1].month).toBe('2026-02');
  });
  it('apunta con el servicio de Finexa y para su usuario', async () => {
    const { service, transactions } = build();
    expect(await service.create(expense)).toEqual({ id: 50 });
    expect(transactions.create.mock.calls[0]).toEqual([5, expect.objectContaining({ amount: 12.5, walletId: 1, categoryId: 7, fromWalletId: null, description: 'Cena' })]);
  });
  it('rechaza cuentas ajenas, de inversión o en otra moneda, y categorías que no cuadran', async () => {
    const { service, prisma, transactions } = build();
    for (const walletId of [99, 3, 4, undefined]) await expect(service.create({ ...expense, walletId })).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.create({ ...expense, subcategoryId: 71 })).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.create({ type: 'transfer', amount: 1, date: expense.date, fromWalletId: 1, toWalletId: 1 })).rejects.toBeInstanceOf(BadRequestException);
    prisma.category.findFirst.mockResolvedValue(null);
    await expect(service.create(expense)).rejects.toBeInstanceOf(BadRequestException);
    expect(transactions.create).not.toHaveBeenCalled();
  });
  it('no toca inversiones, otra moneda ni lo que no existe', async () => {
    for (const change of [{ investmentAssetId: 2 }, { source: 'investment' }, { investmentOperation: { id: 1 } }, { baseAmount: 5 }]) {
      const { service, transactions } = build({ id: 9, investmentAssetId: null, source: 'user', baseAmount: null, investmentOperation: null, ...change });
      await expect(service.remove(9)).rejects.toBeInstanceOf(BadRequestException);
      await expect(service.update(9, expense)).rejects.toBeInstanceOf(BadRequestException);
      expect(transactions.remove).not.toHaveBeenCalled();
      expect(transactions.update).not.toHaveBeenCalled();
    }
    await expect(build(null).service.remove(9)).rejects.toBeInstanceOf(NotFoundException);
  });
  it('al corregir, cambia de gasto a traspaso sin dejar restos', async () => {
    const { service, transactions } = build();
    await service.update(9, { type: 'transfer', amount: 5, date: expense.date, fromWalletId: 1, toWalletId: 2 });
    expect(transactions.update).toHaveBeenCalledWith(5, 9, expect.objectContaining({ type: 'transfer', walletId: null, categoryId: null, subcategoryId: null, fromWalletId: 1, toWalletId: 2 }));
  });
});
