import { AUTO_CLOSE_BY, MonthDataService, isUntouchedAutoCloseRow, monthRangeLocal } from './month-data.service';

// Regresión real: una nómina programada para la 1 de la madrugada (hora de
// Madrid) del día 1 de octubre quedó contabilizada como ingreso de
// SEPTIEMBRE, porque el cierre mensual usaba límites en UTC puro — 1:00
// Madrid (CEST, UTC+2) es todavía 23:00 UTC del día anterior.
describe('monthRangeLocal', () => {
  it('el rango de octubre 2026 (CEST, UTC+2) empieza en Madrid, no en UTC', () => {
    const { start, end } = monthRangeLocal(new Date(Date.UTC(2026, 9, 1)));

    // 1 de octubre 00:00 en Madrid = 30 de septiembre 22:00 UTC.
    expect(start.toISOString()).toBe('2026-09-30T22:00:00.000Z');
    // 1 de noviembre 00:00 en Madrid = 31 de octubre 23:00 UTC (CET ya para entonces).
    expect(end.toISOString()).toBe('2026-10-31T23:00:00.000Z');
  });

  it('una nómina a la 1:00 de Madrid el día 1 de octubre cae DENTRO del rango de octubre', () => {
    const { start, end } = monthRangeLocal(new Date(Date.UTC(2026, 9, 1)));
    // 1:00 Madrid (CEST) del 1 de octubre = 23:00 UTC del 30 de septiembre.
    const salaryInstant = new Date('2026-09-30T23:00:00.000Z');

    expect(salaryInstant.getTime() >= start.getTime()).toBe(true);
    expect(salaryInstant.getTime() < end.getTime()).toBe(true);
  });

  it('esa misma nómina quedaría FUERA del rango de septiembre (no se cuenta dos veces)', () => {
    const { start, end } = monthRangeLocal(new Date(Date.UTC(2026, 8, 1)));
    const salaryInstant = new Date('2026-09-30T23:00:00.000Z');

    expect(salaryInstant.getTime() < start.getTime() || salaryInstant.getTime() >= end.getTime()).toBe(true);
  });

  it('el rango de enero (CET, UTC+1) empieza en Madrid, no en UTC', () => {
    const { start, end } = monthRangeLocal(new Date(Date.UTC(2027, 0, 1)));

    expect(start.toISOString()).toBe('2026-12-31T23:00:00.000Z');
    expect(end.toISOString()).toBe('2027-01-31T23:00:00.000Z');
  });
});

describe('MonthDataService.calculateFinalBalance', () => {
  const build = (balance: number, income: number, expense: number, market = 0) => {
    const aggregate = jest.fn(({ where }: any) => ({ _sum: { amount: where.type === 'income' ? income : expense } }));
    const prisma: any = {
      wallet: { aggregate: jest.fn().mockResolvedValue({ _sum: { balance } }) },
      transaction: { aggregate },
    };
    const getNonCashChangeSince = jest.fn().mockResolvedValue(market);
    return { service: new MonthDataService(prisma, { getNonCashChangeSince } as any), aggregate, getNonCashChangeSince };
  };

  it('descuenta lo apuntado a partir del fin de mes (nómina de la 01:00 del día 1)', async () => {
    const { service, aggregate } = build(31547.05, 1654.38, 43);
    const { end } = monthRangeLocal(new Date(Date.UTC(2026, 9, 1)));

    // 31.547,05 - (1.654,38 - 43,00) = 29.935,67
    expect(await service.calculateFinalBalance(1, end)).toBeCloseTo(29935.67, 2);
    expect(aggregate.mock.calls[0][0].where.date).toEqual({ gte: end });
  });

  it('descuenta también el resultado de mercado posterior al fin de mes (valoraciones que llegan tarde)', async () => {
    const { service, getNonCashChangeSince } = build(30651.33, 1685.11, 849.76 - 0, 167.99);
    const { end } = monthRangeLocal(new Date(Date.UTC(2026, 10, 1))); // noviembre 2026: end = 30 nov 23:00 UTC

    // 30.651,33 - (1.685,11 - 849,76) - 167,99 = 29.648,...
    expect(await service.calculateFinalBalance(1, end)).toBeCloseTo(30651.33 - 835.35 - 167.99, 2);
    // El resultado se mide desde el 1 de diciembre 00:00 UTC (mismo corte que el snapshot mensual).
    expect(getNonCashChangeSince).toHaveBeenCalledWith(1, new Date(Date.UTC(2026, 11, 1)));
  });

  it('si no se puede calcular el resultado de inversiones, cierra como antes (sin romper el cierre)', async () => {
    const { service, getNonCashChangeSince } = build(1000, 0, 0);
    getNonCashChangeSince.mockRejectedValue(new Error('sin datos'));
    expect(await service.calculateFinalBalance(1, new Date('2026-11-30T23:00:00.000Z'))).toBe(1000);
  });

  it('sin movimientos posteriores devuelve el saldo tal cual', async () => {
    const { service } = build(1000, 0, 0);
    expect(await service.calculateFinalBalance(1, new Date())).toBe(1000);
  });
});

describe('isUntouchedAutoCloseRow', () => {
  // 1 de diciembre 05:00 Madrid (CET, UTC+1) = 04:00 UTC.
  const cronAt = new Date('2026-12-01T04:00:03.000Z');

  it('reconoce la fila creada por el cierre automático (día 1, 05:00 Madrid) y sin editar', () => {
    expect(isUntouchedAutoCloseRow({ createdBy: null, createdAt: cronAt, updatedAt: cronAt })).toBe(true);
  });

  it('las filas marcadas como automáticas (createdBy = 0) se pueden seguir recalculando aunque se hayan actualizado', () => {
    const later = new Date('2026-12-02T18:00:00.000Z');
    expect(isUntouchedAutoCloseRow({ createdBy: AUTO_CLOSE_BY, createdAt: cronAt, updatedAt: later })).toBe(true);
  });

  it('respeta filas editadas, creadas por un usuario o creadas a otra hora', () => {
    expect(isUntouchedAutoCloseRow({ createdBy: null, createdAt: cronAt, updatedAt: new Date('2026-12-01T09:00:00.000Z') })).toBe(false);
    expect(isUntouchedAutoCloseRow({ createdBy: 7, createdAt: cronAt, updatedAt: cronAt })).toBe(false);
    const manual = new Date('2026-12-01T11:30:00.000Z'); // 12:30 Madrid: alguien lo guardó a mano
    expect(isUntouchedAutoCloseRow({ createdBy: null, createdAt: manual, updatedAt: manual })).toBe(false);
    const otherDay = new Date('2026-12-15T04:00:00.000Z');
    expect(isUntouchedAutoCloseRow({ createdBy: null, createdAt: otherDay, updatedAt: otherDay })).toBe(false);
  });

  it('en horario de verano el cierre de las 05:00 Madrid es a las 03:00 UTC', () => {
    const summer = new Date('2026-07-01T03:00:02.000Z');
    expect(isUntouchedAutoCloseRow({ createdBy: null, createdAt: summer, updatedAt: summer })).toBe(true);
  });
});

describe('MonthDataService.upsert / refreshAutoCloseWithCron', () => {
  const nov = new Date(Date.UTC(2026, 10, 1));
  const autoRow = { id: 9, createdBy: AUTO_CLOSE_BY, createdAt: new Date('2026-12-01T04:00:03.000Z'), updatedAt: new Date('2026-12-01T18:00:00.000Z') };

  const build = (existing: any) => {
    const prisma: any = {
      manualMonthData: {
        findUnique: jest.fn().mockResolvedValue(existing),
        update: jest.fn().mockResolvedValue({}),
        create: jest.fn().mockResolvedValue({}),
        upsert: jest.fn().mockResolvedValue({}),
      },
      wallet: { aggregate: jest.fn().mockResolvedValue({ _sum: { balance: 1000 } }) },
      transaction: { aggregate: jest.fn().mockResolvedValue({ _sum: { amount: 0 } }) },
    };
    const getNonCashChangeSince = jest.fn().mockResolvedValue(0);
    return { service: new MonthDataService(prisma, { getNonCashChangeSince } as any), prisma };
  };

  it('repasa un cierre automático y lo deja marcado como automático', async () => {
    const { service, prisma } = build(autoRow);
    await service.refreshAutoCloseWithCron(1, nov);
    expect(prisma.manualMonthData.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 9 }, data: expect.objectContaining({ createdBy: AUTO_CLOSE_BY, finalBalance: 1000 }) }),
    );
  });

  it('no toca un cierre editado a mano', async () => {
    const { service, prisma } = build({ ...autoRow, createdBy: 7 });
    await service.refreshAutoCloseWithCron(1, nov);
    expect(prisma.manualMonthData.update).not.toHaveBeenCalled();
  });

  it('el guardado manual marca el cierre con el usuario para que el proceso automático lo respete', async () => {
    const { service, prisma } = build(null);
    await service.upsert(7, { year: 2026, month: 10, finalBalance: 29815.98 } as any);
    const arg = prisma.manualMonthData.upsert.mock.calls[0][0];
    expect(arg.update.createdBy).toBe(7);
    expect(arg.create.createdBy).toBe(7);
  });
});
