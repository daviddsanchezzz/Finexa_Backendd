export type InvestmentOperationKind =
  | 'transfer_in'
  | 'transfer_out'
  | 'buy'
  | 'sell'
  | 'swap_in'
  | 'swap_out';

export type PerformanceAsset = {
  id: number;
  createdAt: Date;
  initialInvested: number;
  /** Lo aportado previamente lo puso un tercero (p. ej. la empresa). */
  initialIsExternal?: boolean;
};

export type PerformanceOperation = {
  id: number;
  assetId: number;
  type: InvestmentOperationKind | string;
  date: Date;
  amount: number;
  fee?: number | null;
  /** Aportación de un tercero (p. ej. la empresa): cuenta como capital aportado, pero no sale de una cuenta del usuario. */
  isExternal?: boolean;
};

export type PerformanceValuation = {
  id: number;
  assetId: number;
  date: Date;
  value: number;
};

export type PortfolioPerformancePoint = {
  date: string;
  equity: number;
  totalCurrentValue: number;
  externalFlow: number;
  /** Parte de externalFlow que puso un tercero (aportaciones externas). */
  thirdPartyFlow: number;
  netContributions: number;
  result: number;
  dailyReturn: number | null;
  twr: number;
};

export const EXTERNAL_IN_OPERATION_TYPES = new Set<InvestmentOperationKind>(['buy', 'transfer_in']);

export const EXTERNAL_OUT_OPERATION_TYPES = new Set<InvestmentOperationKind>([
  'sell',
  'transfer_out',
]);

export function externalFlowForOperation(operation: PerformanceOperation): number {
  const amount = Math.abs(Number(operation.amount || 0));
  const fee = Math.abs(Number(operation.fee || 0));
  const type = operation.type as InvestmentOperationKind;

  // Las compras/aportaciones consumen principal + comisión de la wallet de
  // efectivo. La comisión no entra en cartera y, por tanto, queda reflejada
  // como coste de rendimiento. Las ventas/retiradas almacenan el neto recibido.
  if (EXTERNAL_IN_OPERATION_TYPES.has(type)) return amount + fee;
  if (EXTERNAL_OUT_OPERATION_TYPES.has(type)) return -amount;
  return 0;
}

export function bookValueDeltaForOperation(operation: PerformanceOperation): number {
  const amount = Math.abs(Number(operation.amount || 0));
  const fee = Math.abs(Number(operation.fee || 0));

  switch (operation.type as InvestmentOperationKind) {
    case 'buy':
    case 'transfer_in':
    case 'swap_in':
      return amount;
    case 'sell':
    case 'transfer_out':
    case 'swap_out':
      // sell/transfer_out guardan el importe neto; en swap la comisión vive
      // en la pata de salida. En ambos casos la cartera soporta ese coste.
      return -(amount + fee);
    default:
      return 0;
  }
}

export function startOfUtcDay(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

export function addUtcDays(date: Date, days: number): Date {
  const next = new Date(date);
  next.setUTCDate(next.getUTCDate() + days);
  return next;
}

export function toUtcDayKey(date: Date): string {
  return startOfUtcDay(date).toISOString().slice(0, 10);
}

type TimelineEvent =
  | { kind: 'initial'; assetId: number; date: Date; id: number; amount: number; thirdParty: boolean }
  | { kind: 'operation'; assetId: number; date: Date; id: number; operation: PerformanceOperation }
  | { kind: 'valuation'; assetId: number; date: Date; id: number; value: number };

const eventPriority = (event: TimelineEvent) =>
  event.kind === 'initial' ? 0 : event.kind === 'operation' ? 1 : 2;

export function buildPortfolioPerformanceSeries(input: {
  assets: PerformanceAsset[];
  operations: PerformanceOperation[];
  valuations: PerformanceValuation[];
  asOf: Date;
}): { points: PortfolioPerformancePoint[]; assetValues: Map<number, number> } {
  const asOf = new Date(input.asOf);
  const assetIds = new Set(input.assets.map((asset) => asset.id));
  const events: TimelineEvent[] = [];

  // Si el activo tiene operaciones o valoraciones anteriores a su propia
  // fecha de alta en la app (p. ej. se importó un histórico de valoraciones
  // por Excel para un activo recién creado), el capital inicial se imputa en
  // la fecha del dato más antiguo, no en "createdAt". Si no, el aporte
  // inicial se cuenta como cashflow del mes en que se dio de alta el activo
  // aunque ya tuviera años de histórico real importado.
  const earliestDataDateByAsset = new Map<number, Date>();
  const considerEarliestDate = (assetId: number, date: Date) => {
    const prev = earliestDataDateByAsset.get(assetId);
    if (!prev || date < prev) earliestDataDateByAsset.set(assetId, date);
  };
  input.operations.forEach((operation) => considerEarliestDate(operation.assetId, operation.date));
  input.valuations.forEach((valuation) => considerEarliestDate(valuation.assetId, valuation.date));

  input.assets.forEach((asset) => {
    const initial = Number(asset.initialInvested || 0);
    if (!initial) return;

    const earliestData = earliestDataDateByAsset.get(asset.id);
    const initialDate = earliestData && earliestData < asset.createdAt ? earliestData : asset.createdAt;

    if (initialDate <= asOf) {
      events.push({
        kind: 'initial',
        assetId: asset.id,
        date: initialDate,
        id: -asset.id,
        amount: initial,
        thirdParty: !!asset.initialIsExternal,
      });
    }
  });

  input.operations.forEach((operation) => {
    if (assetIds.has(operation.assetId) && operation.date <= asOf) {
      events.push({
        kind: 'operation',
        assetId: operation.assetId,
        date: operation.date,
        id: operation.id,
        operation,
      });
    }
  });

  input.valuations.forEach((valuation) => {
    if (assetIds.has(valuation.assetId) && valuation.date <= asOf) {
      events.push({
        kind: 'valuation',
        assetId: valuation.assetId,
        date: valuation.date,
        id: valuation.id,
        value: Number(valuation.value || 0),
      });
    }
  });

  events.sort(
    (a, b) =>
      a.date.getTime() - b.date.getTime() || eventPriority(a) - eventPriority(b) || a.id - b.id,
  );

  const eventsByDay = new Map<string, TimelineEvent[]>();
  events.forEach((event) => {
    const key = toUtcDayKey(event.date);
    const dayEvents = eventsByDay.get(key) ?? [];
    dayEvents.push(event);
    eventsByDay.set(key, dayEvents);
  });
  eventsByDay.forEach((dayEvents) => {
    // Las valoraciones del modelo son cierres consolidados del día aunque su
    // timestamp esté normalizado a 00:00. Por eso sustituyen el book value
    // después de aplicar las operaciones de esa fecha; de otro modo una compra
    // ya contenida en el cierre se sumaría dos veces.
    dayEvents.sort(
      (a, b) =>
        eventPriority(a) - eventPriority(b) || a.date.getTime() - b.date.getTime() || a.id - b.id,
    );
  });

  const firstEventDate = events[0]?.date ?? asOf;
  const firstDay = addUtcDays(startOfUtcDay(firstEventDate), -1);
  const lastDay = startOfUtcDay(asOf);
  const assetValues = new Map<number, number>(input.assets.map((asset) => [asset.id, 0]));
  const points: PortfolioPerformancePoint[] = [];
  let netContributions = 0;
  let growthFactor = 1;
  let previousEquity = 0;

  for (let cursor = firstDay; cursor <= lastDay; cursor = addUtcDays(cursor, 1)) {
    const date = toUtcDayKey(cursor);
    let externalFlow = 0;
    let thirdPartyFlow = 0;

    for (const event of eventsByDay.get(date) ?? []) {
      if (event.kind === 'initial') {
        assetValues.set(event.assetId, (assetValues.get(event.assetId) ?? 0) + event.amount);
        externalFlow += event.amount;
        if (event.thirdParty) thirdPartyFlow += event.amount;
      } else if (event.kind === 'operation') {
        assetValues.set(
          event.assetId,
          (assetValues.get(event.assetId) ?? 0) + bookValueDeltaForOperation(event.operation),
        );
        const flow = externalFlowForOperation(event.operation);
        externalFlow += flow;
        if (event.operation.isExternal) thirdPartyFlow += flow;
      } else {
        // Orden date + id: si hay varias valoraciones el mismo día gana la
        // última cronológicamente y, a igualdad de timestamp, la de mayor id.
        assetValues.set(event.assetId, event.value);
      }
    }

    const equity = [...assetValues.values()].reduce((sum, value) => sum + value, 0);
    netContributions += externalFlow;

    let dailyReturn: number | null = null;
    if (previousEquity > 1e-9) {
      dailyReturn = (equity - externalFlow) / previousEquity - 1;
    } else if (externalFlow > 1e-9) {
      // Inicio de cartera: el flujo del día es la base. Esto mantiene neutra
      // una aportación pura y permite que una comisión aparezca como coste.
      dailyReturn = equity / externalFlow - 1;
    }

    if (dailyReturn != null && Number.isFinite(dailyReturn)) growthFactor *= 1 + dailyReturn;

    points.push({
      date,
      equity,
      totalCurrentValue: equity,
      externalFlow,
      thirdPartyFlow,
      netContributions,
      result: equity - netContributions,
      dailyReturn,
      twr: growthFactor - 1,
    });
    previousEquity = equity;
  }

  return { points, assetValues };
}

export function calculatePeriodPerformance(
  points: PortfolioPerformancePoint[],
  from: Date,
  toExclusive: Date,
) {
  const fromKey = toUtcDayKey(from);
  const toKey = toUtcDayKey(toExclusive);
  const before = points.filter((point) => point.date < fromKey).at(-1);
  const periodPoints = points.filter((point) => point.date >= fromKey && point.date < toKey);
  const last = periodPoints.at(-1) ?? before;
  const startValue = before?.equity ?? 0;
  const endValue = last?.equity ?? startValue;
  const costBasisAtStart = before?.netContributions ?? 0;
  const cashflowNet = periodPoints.reduce((sum, point) => sum + point.externalFlow, 0);
  // Aportaciones externas del periodo: ya están dentro de cashflowNet, pero suben el patrimonio sin salir de una cuenta.
  const externalContributions = periodPoints.reduce((sum, point) => sum + point.thirdPartyFlow, 0);
  const profit = endValue - startValue - cashflowNet;

  // Mismo criterio que la rentabilidad total de la cartera (PnL / dinero neto
  // aportado): la base es el coste acumulado hasta el inicio del periodo, no
  // el valor de mercado ese día. Así "total" y "por periodo" (mes/año/gráfica)
  // cuentan siempre la misma historia y encajan entre sí.
  const returnBase = costBasisAtStart + cashflowNet;
  const returnPct = returnBase > 1e-9 ? profit / returnBase : null;

  return {
    startValue,
    endValue,
    costBasisAtStart,
    cashflowNet,
    externalContributions,
    profit,
    returnPct,
  };
}

export type AssetPeriodReturn = { returnPct: number | null; profit: number };
export type AssetPeriodReturns = {
  month: AssetPeriodReturn;
  ytd: AssetPeriodReturn;
  /**
   * Variación del último día valorado (cierre de la última valoración frente al cierre anterior), solo si esa
   * valoración es de hoy o de ayer y existe un cierre previo con el que comparar; si no, null.
   */
  day: AssetPeriodReturn | null;
};

/**
 * Rentabilidad de cada activo en el mes natural en curso y en lo que va de año
 * (hasta `asOf`), con el mismo criterio que la rentabilidad total y la pestaña
 * "Rentabilidad" (calculatePeriodPerformance): las aportaciones y retiradas del
 * periodo no cuentan como ganancia ni como pérdida. Cada activo se calcula por
 * separado, así las operaciones de uno no afectan al otro.
 */
export function calculateAssetPeriodReturns(input: {
  assets: PerformanceAsset[];
  operations: PerformanceOperation[];
  valuations: PerformanceValuation[];
  asOf: Date;
}): Map<number, AssetPeriodReturns> {
  const asOfDay = startOfUtcDay(input.asOf);
  const monthStart = new Date(Date.UTC(asOfDay.getUTCFullYear(), asOfDay.getUTCMonth(), 1));
  const yearStart = new Date(Date.UTC(asOfDay.getUTCFullYear(), 0, 1));
  const toExclusive = addUtcDays(asOfDay, 1);
  const pick = (m: ReturnType<typeof calculatePeriodPerformance>): AssetPeriodReturn => ({
    returnPct: m.returnPct,
    profit: m.profit,
  });

  const out = new Map<number, AssetPeriodReturns>();
  for (const asset of input.assets) {
    const { points } = buildPortfolioPerformanceSeries({
      assets: [asset],
      operations: input.operations.filter((o) => o.assetId === asset.id),
      valuations: input.valuations.filter((v) => v.assetId === asset.id),
      asOf: input.asOf,
    });
    // Última fecha valorada de este activo (la que cuenta como "hoy" si es de hoy o ayer).
    const lastValuation = input.valuations
      .filter((v) => v.assetId === asset.id && v.date <= input.asOf)
      .reduce<Date | null>((best, v) => (!best || v.date > best ? v.date : best), null);
    let day: AssetPeriodReturn | null = null;
    if (lastValuation) {
      const lastDay = startOfUtcDay(lastValuation);
      const ageDays = Math.round((asOfDay.getTime() - lastDay.getTime()) / 86_400_000);
      const lastKey = toUtcDayKey(lastDay);
      const hasPrevious = points.some((point) => point.date < lastKey);
      if (ageDays >= 0 && ageDays <= 1 && hasPrevious) {
        day = pick(calculatePeriodPerformance(points, lastDay, addUtcDays(lastDay, 1)));
        if (day.returnPct == null) day = null;
      }
    }

    out.set(asset.id, {
      month: pick(calculatePeriodPerformance(points, monthStart, toExclusive)),
      ytd: pick(calculatePeriodPerformance(points, yearStart, toExclusive)),
      day,
    });
  }
  return out;
}
