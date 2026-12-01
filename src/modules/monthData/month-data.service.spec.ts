import { MonthDataService, isUntouchedAutoCloseRow, monthRangeLocal } from './month-data.service';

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
  const build = (balance: number, income: number, expense: number) => {
    const aggregate = jest.fn(({ where }: any) => ({ _sum: { amount: where.type === 'income' ? income : expense } }));
    const prisma: any = {
      wallet: { aggregate: jest.fn().mockResolvedValue({ _sum: { balance } }) },
      transaction: { aggregate },
    };
    return { service: new MonthDataService(prisma), aggregate };
  };

  it('descuenta lo apuntado a partir del fin de mes (nómina de la 01:00 del día 1)', async () => {
    const { service, aggregate } = build(31547.05, 1654.38, 43);
    const { end } = monthRangeLocal(new Date(Date.UTC(2026, 9, 1)));

    // 31.547,05 - (1.654,38 - 43,00) = 29.935,67
    expect(await service.calculateFinalBalance(1, end)).toBeCloseTo(29935.67, 2);
    expect(aggregate.mock.calls[0][0].where.date).toEqual({ gte: end });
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
