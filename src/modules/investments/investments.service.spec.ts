import { ConflictException } from '@nestjs/common';
import { InvestmentsService, MANUAL_SOURCE } from './investments.service';

jest.mock('src/common/prisma/prisma.service', () => ({ PrismaService: class {} }), { virtual: true });

describe('Investment asset manager name', () => {
  const prisma = {
    investmentAsset: {
      create: jest.fn(async ({ data }) => ({ id: 1, ...data })),
      // La búsqueda por nombre (comprobación de duplicados) no encuentra nada; getAsset sí encuentra el activo.
      findFirst: jest.fn(async ({ where }: any = {}) => (where?.name ? null : { id: 1, userId: 7 })),
      update: jest.fn(async ({ data }) => ({ id: 1, ...data })),
    },
  };
  const service = new InvestmentsService(prisma as any, {} as any);

  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(service, 'recalcInvestmentWalletBalance').mockResolvedValue(undefined);
  });

  it.each(['Fidelity', 'Vanguard', 'iShares'])('preserves %s when creating and editing', async (provider) => {
    const created = await service.createAsset(7, { name: 'Fund', provider: ` ${provider} ` });
    expect(created.provider).toBe(provider);

    const updated = await service.updateAsset(7, 1, { provider: ` ${provider} ` });
    expect(updated.provider).toBe(provider);
  });

  it('allows clearing the manager without changing it on unrelated edits', async () => {
    const cleared = await service.updateAsset(7, 1, { provider: '  ' });
    expect(cleared.provider).toBeNull();

    await service.updateAsset(7, 1, { name: 'New name' });
    expect(prisma.investmentAsset.update.mock.calls.at(-1)?.[0].data).not.toHaveProperty('provider');
  });
});

describe('Origen de las valoraciones', () => {
  const upsert = jest.fn(async ({ create }) => create);
  const tx = { investmentValuationSnapshot: { upsert } };
  const service = new InvestmentsService({} as any, {} as any);
  const base = { assetId: 1, date: new Date('2026-10-15T00:00:00Z'), value: 1 as any, currency: 'EUR' };

  beforeEach(() => upsert.mockClear());

  it('una valoración hecha desde la app queda como Manual (no como cron)', async () => {
    await service.upsertValuationSnapshotTx(tx as any, 7, base);
    const call = upsert.mock.calls[0][0] as any;
    expect(MANUAL_SOURCE).toBe('Manual');
    expect(call.create.source).toBe('Manual');
    expect(call.update.source).toBe('Manual');
  });

  it('un origen explícito se respeta (cron externo, excel_import, eodhd...)', async () => {
    await service.upsertValuationSnapshotTx(tx as any, 7, { ...base, source: 'cron' });
    expect((upsert.mock.calls[0][0] as any).create.source).toBe('cron');
  });
});

describe('getAssetSummary (activo vendido y archivado)', () => {
  const asset = { id: 4, name: 'Rock MyInvestor', abbreviation: null, identificator: null, description: null, type: 'fund', riskType: null, currency: 'EUR', quantity: 0, initialInvested: 917.8, createdAt: new Date('2025-12-13T00:00:00Z') };
  const op = (id: number, date: string, amount: number) => ({ id, assetId: 4, type: 'sell', date: new Date(date), amount, fee: 0 });
  const val = (id: number, date: string, value: number) => ({ id, assetId: 4, date: new Date(date), value });
  const prisma = {
    investmentAsset: { findFirst: jest.fn() },
    investmentOperation: { findMany: jest.fn() },
    investmentValuationSnapshot: { findMany: jest.fn() },
  };
  const service = new InvestmentsService(prisma as any, {} as any);

  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers().setSystemTime(new Date('2026-10-20T10:00:00Z'));
    prisma.investmentAsset.findFirst.mockResolvedValue(asset);
    prisma.investmentOperation.findMany.mockResolvedValue([op(1, '2026-06-08T00:00:00Z', 400), op(2, '2026-06-09T00:00:00Z', 710.53)]);
    prisma.investmentValuationSnapshot.findMany.mockResolvedValue([val(1, '2026-06-04T00:00:00Z', 1110.54), val(2, '2026-06-09T00:00:00Z', 0)]);
  });
  afterEach(() => jest.useRealTimers());

  it('vale 0, con el capital aportado y el resultado de la venta; la fecha es la de la última valoración', async () => {
    const r = await service.getAssetSummary(7, 4);
    expect(r.currentValue).toBe(0);
    expect(r.totalContributed).toBeCloseTo(917.8, 6);
    expect(r.totalWithdrawn).toBeCloseTo(1110.53, 6);
    expect(r.pnl).toBeCloseTo(192.73, 6); // 0 + 1110,53 vendido - 917,80 aportado... visto como valor - aportado neto
    expect(String(r.lastValuationDate?.toISOString().slice(0, 10))).toBe('2026-06-09');
    expect(r.dayReturnPct).toBeNull(); // sin valoración de hoy/ayer
  });

  it('un activo que no es del usuario da 404', async () => {
    prisma.investmentAsset.findFirst.mockResolvedValue(null);
    await expect(service.getAssetSummary(7, 99)).rejects.toThrow(/not found/i);
  });
});

describe('nombre de inversión: único solo entre las activas', () => {
  const p2002 = () => Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });

  // activeDup: lo que devuelve la búsqueda de duplicados ACTIVOS; blocker: lo que devuelve la búsqueda sin filtrar
  // por active (tras un P2002). createFails: nº de veces que el create/update falla con P2002 antes de funcionar.
  const build = (opts: { activeDup?: any; blocker?: any; failures?: number; other?: Error } = {}) => {
    let failures = opts.failures ?? 0;
    const write = jest.fn(async ({ data }: any) => {
      if (opts.other) throw opts.other;
      if (failures-- > 0) throw p2002();
      return { id: 99, ...data };
    });
    const prisma = {
      investmentAsset: {
        findFirst: jest.fn(async ({ where }: any) => (where.active === true ? opts.activeDup ?? null : opts.blocker ?? null)),
        update: jest.fn(async (args: any) => (args.where.id === 99 ? write(args) : { id: args.where.id, ...args.data })),
        create: jest.fn(write),
      },
    };
    const service = new InvestmentsService(prisma as any, {} as any);
    jest.spyOn(service, 'recalcInvestmentWalletBalance').mockResolvedValue(undefined);
    jest.spyOn(service, 'getAsset').mockResolvedValue({ id: 99 } as any);
    return { prisma, service };
  };

  it('sin otro activo con ese nombre, lo crea', async () => {
    const { service, prisma } = build();
    const created = await service.createAsset(7, { name: ' Bitcoin ' });
    expect(created.name).toBe('Bitcoin');
    expect(prisma.investmentAsset.create).toHaveBeenCalledTimes(1);
  });

  it('si ya hay una activa con ese nombre responde 409 y no intenta crearla', async () => {
    const { service, prisma } = build({ activeDup: { id: 3, archived: false } });
    await expect(service.createAsset(7, { name: 'Bitcoin' })).rejects.toThrow(/Ya tienes una inversión llamada "Bitcoin"/);
    expect(prisma.investmentAsset.create).not.toHaveBeenCalled();
  });

  it('un archivado sigue siendo activo: bloquea el nombre y se explica cómo restaurarlo', async () => {
    const { service } = build({ activeDup: { id: 3, archived: true } });
    await expect(service.createAsset(7, { name: 'Bitcoin' })).rejects.toThrow(/archivada/);
  });

  it('una eliminada NO cuenta: se crea sin tocarla (índice parcial ya aplicado)', async () => {
    const { service, prisma } = build({ blocker: { id: 3, active: false } });
    await service.createAsset(7, { name: 'Bitcoin' });
    expect(prisma.investmentAsset.update).not.toHaveBeenCalled();
  });

  it('con el índice antiguo (único también para eliminadas), libera el nombre renombrando la eliminada y reintenta', async () => {
    const { service, prisma } = build({ blocker: { id: 3, active: false }, failures: 1 });
    const created = await service.createAsset(7, { name: 'Bitcoin' });
    expect(prisma.investmentAsset.update).toHaveBeenCalledWith({ where: { id: 3 }, data: { name: 'Bitcoin (eliminada #3)' } });
    expect(created.name).toBe('Bitcoin');
  });

  it('dos peticiones a la vez: si el bloqueo es una activa, 409 con el motivo real (no un 500)', async () => {
    const { service } = build({ blocker: { id: 3, active: true }, failures: 5 });
    await expect(service.createAsset(7, { name: 'Bitcoin' })).rejects.toBeInstanceOf(ConflictException);
  });

  it('otros errores de base de datos no se disfrazan de 409', async () => {
    const { service } = build({ other: Object.assign(new Error('boom'), { code: 'P1001' }) });
    await expect(service.createAsset(7, { name: 'Bitcoin' })).rejects.toThrow('boom');
  });

  it('renombrar una inversión a un nombre que ya usa otra activa responde 409', async () => {
    const { service, prisma } = build({ activeDup: { id: 5, archived: false } });
    await expect(service.updateAsset(7, 99, { name: 'Ethereum' })).rejects.toBeInstanceOf(ConflictException);
    expect(prisma.investmentAsset.update).not.toHaveBeenCalled();
    // la búsqueda de duplicados excluye la propia inversión
    expect(prisma.investmentAsset.findFirst.mock.calls[0][0].where.id).toEqual({ not: 99 });
  });

  it('renombrar con el índice antiguo también libera el nombre de una eliminada', async () => {
    const { service, prisma } = build({ blocker: { id: 3, active: false }, failures: 1 });
    const updated = await service.updateAsset(7, 99, { name: 'Ethereum' });
    expect(prisma.investmentAsset.update).toHaveBeenCalledWith({ where: { id: 3 }, data: { name: 'Ethereum (eliminada #3)' } });
    expect(updated.name).toBe('Ethereum');
  });
});

describe('swapAssets entre monedas distintas', () => {
  const build = (currencies: Record<number, string>) => {
    const created: any[] = [];
    const tx = { investmentOperation: { create: jest.fn(async ({ data }: any) => { created.push(data); return { id: created.length, ...data }; }) } };
    const prisma: any = {
      investmentAsset: {
        findFirst: jest.fn(async ({ where }: any) => ({ id: where.id })),
        findMany: jest.fn(async ({ where }: any) => where.id.in.map((id: number) => ({ id, currency: currencies[id] }))),
      },
      $transaction: jest.fn(async (fn: any) => fn(tx)),
    };
    const service = new InvestmentsService(prisma, {} as any);
    jest.spyOn(service, 'recalcInvestmentWalletBalance').mockResolvedValue(undefined);
    return { service, created };
  };

  it('USD -> EUR sin amountIn se rechaza (no se asume 1:1)', async () => {
    const { service, created } = build({ 1: 'USD', 2: 'EUR' });
    await expect(service.swapAssets(7, { fromAssetId: 1, toAssetId: 2, amountOut: 1000 })).rejects.toThrow(/monedas distintas \(USD → EUR\)/);
    expect(created).toHaveLength(0);
  });

  it('USD -> EUR con amountIn guarda cada pata en la moneda de su activo', async () => {
    const { service, created } = build({ 1: 'USD', 2: 'EUR' });
    await service.swapAssets(7, { fromAssetId: 1, toAssetId: 2, amountOut: 1000, amountIn: 940, fee: 2 });
    expect(created.find((o) => o.type === 'swap_out')).toMatchObject({ assetId: 1, amount: 1000, fee: 2 });
    expect(created.find((o) => o.type === 'swap_in')).toMatchObject({ assetId: 2, amount: 940, fee: 0 });
  });

  it('misma moneda sin amountIn sigue siendo 1:1', async () => {
    const { service, created } = build({ 1: 'EUR', 2: 'EUR' });
    await service.swapAssets(7, { fromAssetId: 1, toAssetId: 2, amountOut: 500 });
    expect(created.find((o) => o.type === 'swap_in')?.amount).toBe(500);
  });
});

describe('traspaso (swap) y participaciones', () => {
  const build = (opts: { outQty?: number; legs?: any[] } = {}) => {
    const created: any[] = [];
    const updateMany = jest.fn(async ({ where }: any) => ({ count: where.quantity && opts.outQty !== undefined && opts.outQty < Number(where.quantity.gte) ? 0 : 1 }));
    const tx: any = {
      investmentOperation: {
        create: jest.fn(async ({ data }: any) => { created.push(data); return { id: created.length, ...data }; }),
        updateMany: jest.fn(async () => ({ count: 2 })),
      },
      investmentAsset: { updateMany },
    };
    const prisma: any = {
      investmentAsset: {
        findFirst: jest.fn(async ({ where }: any) => ({ id: where.id })),
        findMany: jest.fn(async ({ where }: any) => where.id.in.map((id: number) => ({ id, currency: 'EUR' }))),
      },
      investmentOperation: { findMany: jest.fn(async () => opts.legs ?? []) },
      $transaction: jest.fn(async (fn: any) => fn(tx)),
    };
    const service = new InvestmentsService(prisma, {} as any);
    jest.spyOn(service, 'recalcInvestmentWalletBalance').mockResolvedValue(undefined);
    return { service, created, updateMany, tx };
  };

  it('guarda las participaciones de cada pata y las mueve entre inversiones', async () => {
    const { service, created, updateMany } = build({ outQty: 100 });
    await service.swapAssets(7, { fromAssetId: 1, toAssetId: 2, amountOut: 500, quantityOut: 12.5, quantityIn: 3 });
    expect(Number(created.find((o) => o.type === 'swap_out').quantity)).toBe(12.5);
    expect(Number(created.find((o) => o.type === 'swap_in').quantity)).toBe(3);
    // salida: decrement con protección; entrada: increment
    expect(updateMany.mock.calls[0][0].data.quantity).toHaveProperty('decrement');
    expect(updateMany.mock.calls[1][0].data.quantity).toHaveProperty('increment');
  });

  it('si el origen no tiene tantas participaciones, falla con un mensaje claro', async () => {
    const { service } = build({ outQty: 1 });
    await expect(service.swapAssets(7, { fromAssetId: 1, toAssetId: 2, amountOut: 500, quantityOut: 50 })).rejects.toThrow('No tienes tantas participaciones');
  });

  it('sin participaciones el traspaso funciona como siempre (no toca cantidades)', async () => {
    const { service, updateMany } = build();
    await service.swapAssets(7, { fromAssetId: 1, toAssetId: 2, amountOut: 500 });
    expect(updateMany).not.toHaveBeenCalled();
  });

  it('eliminar el traspaso devuelve las participaciones: vuelven al origen y se retiran del destino', async () => {
    const legs = [
      { id: 1, assetId: 1, type: 'swap_out', quantity: '12.5' },
      { id: 2, assetId: 2, type: 'swap_in', quantity: '3' },
    ];
    const { service, updateMany } = build({ legs, outQty: 100 });
    await service.deleteSwap(7, 'swap_x');
    const byAsset = Object.fromEntries(updateMany.mock.calls.map(([a]: any) => [a.where.id, a.data.quantity]));
    expect(byAsset[1]).toHaveProperty('increment');
    expect(byAsset[2]).toHaveProperty('decrement');
  });
});

describe('aportaciones externas (p. ej. de la empresa)', () => {
  const build = (existing?: any) => {
    const created: any[] = [];
    const tx: any = {
      investmentOperation: {
        create: jest.fn(async ({ data }: any) => { created.push(data); return { id: 1, ...data }; }),
        update: jest.fn(async () => ({})),
      },
      investmentAsset: { updateMany: jest.fn(async () => ({ count: 1 })) },
      transaction: { create: jest.fn(async ({ data }: any) => ({ id: 9, ...data })), update: jest.fn() },
      wallet: { update: jest.fn(), updateMany: jest.fn(async () => ({ count: 1 })) },
    };
    const prisma: any = {
      investmentAsset: { findFirst: jest.fn(async ({ where }: any) => ({ id: where.id })) },
      investmentOperation: { findFirst: jest.fn(async () => existing ?? null) },
      wallet: { findFirst: jest.fn(async () => null) },
      $transaction: jest.fn(async (fn: any) => fn(tx)),
    };
    const service = new InvestmentsService(prisma, {} as any);
    jest.spyOn(service, 'recalcInvestmentWalletBalance').mockResolvedValue(undefined);
    return { service, tx, created };
  };
  const externalOp = { id: 5, assetId: 3, type: 'buy', amount: 1000, fee: 0, quantity: null, date: new Date('2026-01-10T00:00:00Z'), isExternal: true, transaction: null };

  it('se guarda sin cuenta de origen: ni transacción ni cambio de efectivo, pero suma participaciones', async () => {
    const { service, tx, created } = build();
    await service.buyAsset(7, 3, { amount: 1000, quantity: 2, isExternal: true });
    expect(created[0]).toMatchObject({ type: 'buy', amount: 1000, isExternal: true, assetId: 3 });
    expect(created[0].transactionId).toBeUndefined();
    expect(tx.transaction.create).not.toHaveBeenCalled();
    expect(tx.wallet.update).not.toHaveBeenCalled();
    expect(tx.wallet.updateMany).not.toHaveBeenCalled();
    expect(tx.investmentAsset.updateMany.mock.calls[0][0].data.quantity).toHaveProperty('increment');
  });

  it('una compra normal sigue exigiendo cuenta de origen', async () => {
    await expect(build().service.buyAsset(7, 3, { amount: 1000 })).rejects.toThrow('fromWalletId');
  });

  it('al editarla sigue siendo externa aunque no se indique', async () => {
    const { service, created } = build(externalOp);
    await service.updateOperation(7, 5, { amount: 1200 });
    expect(created[0]).toMatchObject({ amount: 1200, isExternal: true });
  });

  it('pasarla a propia sin cuenta válida falla SIN borrar la original', async () => {
    const { service, tx } = build(externalOp);
    await expect(service.updateOperation(7, 5, { isExternal: false })).rejects.toThrow();
    await expect(service.updateOperation(7, 5, { isExternal: false, fromWalletId: 99 })).rejects.toThrow();
    expect(tx.investmentOperation.update).not.toHaveBeenCalled();
  });

  it('el resumen da rentabilidad sobre lo aportado por la empresa y lo desglosa', async () => {
    const prisma: any = {
      investmentAsset: { findFirst: jest.fn(async () => ({ id: 3, name: 'Plan empresa', type: 'fund', currency: 'EUR', quantity: 0, initialInvested: 2000, initialIsExternal: true, createdAt: new Date('2025-01-01T00:00:00Z') })) },
      investmentOperation: { findMany: jest.fn(async () => [
        { id: 1, assetId: 3, type: 'buy', date: new Date('2026-01-10T00:00:00Z'), amount: 1000, fee: 0, isExternal: true },
        { id: 2, assetId: 3, type: 'buy', date: new Date('2026-01-11T00:00:00Z'), amount: 500, fee: 0, isExternal: false },
      ]) },
      investmentValuationSnapshot: { findMany: jest.fn(async () => [{ id: 1, assetId: 3, date: new Date('2026-02-01T00:00:00Z'), value: 3850 }]) },
    };
    const r = await new InvestmentsService(prisma, {} as any).getAssetSummary(7, 3);
    expect(r).toMatchObject({ totalContributed: 3500, externalContributed: 3000, invested: 3500, pnl: 350 });
    expect(r.returnPct).toBeCloseTo(0.1);
  });
});
