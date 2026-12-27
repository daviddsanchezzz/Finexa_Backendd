import { Injectable, Logger, NotFoundException } from "@nestjs/common";
import { DateTime } from "luxon";
import { PrismaService } from "src/common/prisma/prisma.service";
import { MonthDataDto } from "./dto/month-data.dto";
import { InvestmentsService } from "../investments/investments.service";

// Todos los usuarios de hoy son de España. Sin un campo de zona horaria por
// usuario, usamos esta como aproximación — mejor que UTC puro, que descuadra
// sistemáticamente cualquier movimiento entre las 00:00 y la 01:00-02:00 hora
// local del día 1 o del último día de mes (se cuenta en el mes equivocado).
const APP_TIMEZONE = "Europe/Madrid";

// `createdBy` de los cierres que crea o recalcula el proceso automático (un usuario real nunca tiene id 0).
// Una edición manual (upsert) lo sustituye por el id del usuario, y desde ese momento el cierre ya no se recalcula.
export const AUTO_CLOSE_BY = 0;

// `monthStart` solo se usa para identificar QUÉ mes calendario es (su año y
// mes en UTC, que el cron ya calcula de forma correcta); el rango real que
// se consulta son los límites de ESE mes en hora local, no en UTC — así una
// transacción a la 1 de la madrugada del día 1 cae en el mes que le toca.
export function monthRangeLocal(monthStart: Date, zone: string = APP_TIMEZONE) {
  const start = DateTime.fromObject(
    { year: monthStart.getUTCFullYear(), month: monthStart.getUTCMonth() + 1, day: 1 },
    { zone },
  ).startOf("day");
  const end = start.plus({ months: 1 });
  return { start: start.toJSDate(), end: end.toJSDate() };
}

/**
 * ¿Es un cierre automático que se puede recalcular? Los creados desde ahora llevan `createdBy = 0`;
 * los anteriores se reconocen por haberse creado el día 1 a las 05:00 (Madrid) sin editar.
 * Solo esas filas se pueden recalcular en la segunda pasada: una fila editada o creada a mano se respeta.
 */
export function isUntouchedAutoCloseRow(
  row: { createdBy: number | null; createdAt: Date; updatedAt: Date },
  zone: string = APP_TIMEZONE,
) {
  if (row.createdBy === AUTO_CLOSE_BY) return true;
  if (row.createdBy !== null) return false;
  if (row.createdAt.getTime() !== row.updatedAt.getTime()) return false;
  const created = DateTime.fromJSDate(row.createdAt, { zone });
  return created.day === 1 && created.hour === 5;
}

@Injectable()
export class MonthDataService {
  private readonly logger = new Logger(MonthDataService.name);

  constructor(
    private prisma: PrismaService,
    private investments: InvestmentsService,
  ) {}

  private toValue(v: any) {
    return v === undefined || v === null ? null : Number(v);
  }

  private isUntouchedLegacyCronRow(row: {
    month: number;
    createdBy: number | null;
    createdAt: Date;
    updatedAt: Date;
  }) {
    if (row.createdBy !== null) return false;
    if (row.createdAt.getTime() !== row.updatedAt.getTime()) return false;
    if (row.createdAt.getUTCDate() !== 1 || row.createdAt.getUTCHours() !== 4) return false;

    // Legacy guardado por cron con +1:
    // month 1..11 creado en ese mismo month (UTC), o month 12 creado en enero (0).
    if (row.month >= 1 && row.month <= 11) {
      return row.createdAt.getUTCMonth() === row.month;
    }
    if (row.month === 12) {
      return row.createdAt.getUTCMonth() === 0;
    }

    return false;
  }

  private normalizeMonthForRead(row: { month: number; createdBy: number | null; createdAt: Date; updatedAt: Date }) {
    if (!this.isUntouchedLegacyCronRow(row)) return row.month;
    return row.month === 12 ? 11 : row.month - 1;
  }

  private normalizeRowsForRead<T extends { year: number; month: number; createdBy: number | null; createdAt: Date; updatedAt: Date }>(rows: T[]) {
    const byKey = new Map<string, T & { month: number }>();

    for (const row of rows) {
      const normalizedMonth = this.normalizeMonthForRead(row);
      if (normalizedMonth < 0 || normalizedMonth > 11) continue;

      const key = `${row.year}-${normalizedMonth}`;
      const candidate = { ...row, month: normalizedMonth };
      const current = byKey.get(key);

      if (!current) {
        byKey.set(key, candidate);
        continue;
      }

      // Preferimos el más recientemente actualizado para resolver conflictos.
      if (candidate.updatedAt.getTime() >= current.updatedAt.getTime()) {
        byKey.set(key, candidate);
      }
    }

    return Array.from(byKey.values()).sort(
      (a, b) => a.year - b.year || a.month - b.month,
    );
  }

async findOneByMonthAndYear(
  userId: number,
  year: number,
  month: number,
): Promise<number | null> {
  const finalMonth = month - 1
  const row = await this.prisma.manualMonthData.findFirst({
    where: {
      userId,
      year,
      month: finalMonth,
      active: true, // coherente con el resto del servicio
    },
    select: {
      finalBalance: true,
    },
  });

  return row?.finalBalance ?? null;
}


  /**
   * Crea o actualiza un override mensual
   */
  async upsert(userId: number, dto: MonthDataDto) {
    const { year, month, income, expense, finalBalance } = dto;

    return await this.prisma.manualMonthData.upsert({
      where: {
        userId_year_month: { userId, year, month },
      },
      // createdBy = quien lo editó: así el cierre automático ya no lo recalcula.
      update: {
        income: this.toValue(income),
        expense: this.toValue(expense),
        finalBalance: this.toValue(finalBalance),
        createdBy: userId,
      },
      create: {
        userId,
        year,
        month,
        income: this.toValue(income),
        expense: this.toValue(expense),
        finalBalance: this.toValue(finalBalance),
        createdBy: userId,
      },
    });
  }

  /**
   * Obtener todos los overrides activos del usuario
   */
  async findAll(userId: number) {
    const rows = await this.prisma.manualMonthData.findMany({
      where: { userId, active: true },
      orderBy: [{ year: "asc" }, { month: "asc" }],
    });
    return this.normalizeRowsForRead(rows);
  }

  /**
   * Obtener overrides de un aÃƒÆ’Ã‚Â±o
   */
  async findByYear(userId: number, year: number) {
    const rows = await this.prisma.manualMonthData.findMany({
      where: { userId, year, active: true },
      orderBy: { month: "asc" },
    });
    return this.normalizeRowsForRead(rows);
  }

  /**
   * Eliminar override (desactivar o borrar)
   */
  async delete(userId: number, year: number, month: number) {
    const existing = await this.prisma.manualMonthData.findUnique({
      where: { userId_year_month: { userId, year, month } },
    });

    if (!existing) {
      throw new NotFoundException("No existe ese registro manual");
    }

    // Si prefieres desactivarlo:
    return this.prisma.manualMonthData.update({
      where: { userId_year_month: { userId, year, month } },
      data: { active: false },
    });

    // Si prefieres borrar completamente:
    // return this.prisma.manualMonthData.delete({
    //   where: { userId_year_month: { userId, year, month } }
    // });
  }

async calculateIncome(
  userId: number,
  start: Date,
  end: Date,
): Promise<number> {
  const res = await this.prisma.transaction.aggregate({
    where: {
      userId,
      active: true,
      type: "income",
      date: { gte: start, lt: end },

      // filtros equivalentes al frontend
      isRecurring: false,
      OR: [
        { excludeFromStats: false },
      ],
    },
    _sum: { amount: true },
  });

  return res._sum.amount ?? 0;
}

async calculateExpense(
  userId: number,
  start: Date,
  end: Date,
): Promise<number> {
  const res = await this.prisma.transaction.aggregate({
    where: {
      userId,
      active: true,
      type: "expense",
      date: { gte: start, lt: end },

      // filtros equivalentes al frontend
      isRecurring: false,
      OR: [
        { excludeFromStats: false },
      ],
    },
    _sum: { amount: true },
  });

  return res._sum.amount ?? 0;
}

async calculateFinalBalance(
  userId: number,
  end: Date,
): Promise<number> {
  const wallets = await this.prisma.wallet.aggregate({
    where: { userId, active: true },
    _sum: { balance: true },
  });

  // El saldo de las carteras es el de AHORA, no el de fin de mes. Se descuenta lo que ha cambiado desde entonces:
  //  1) ingresos y gastos apuntados desde el fin de mes (p. ej. una nómina a las 01:00 del día 1). Las transferencias
  //     suman 0 en el total y las plantillas recurrentes no tocan saldos.
  //  2) el resultado de mercado de las inversiones (y las aportaciones externas) desde el fin de mes: los precios de los fondos se publican a la
  //     mañana siguiente y se guardan con la fecha de ayer (o del último día hábil), así que llegan después y suben
  //     la cartera sin que haya ningún movimiento. Así el cierre es siempre el saldo a fecha de fin de mes, se calcule
  //     el día 1 o el 5.
  const afterEnd = (type: "income" | "expense") =>
    this.prisma.transaction.aggregate({
      where: {
        userId,
        active: true,
        isRecurring: false,
        type,
        date: { gte: end },
        wallet: { active: true },
      },
      _sum: { amount: true },
    });
  const [income, expense, marketAfterEnd] = await Promise.all([
    afterEnd("income"),
    afterEnd("expense"),
    this.marketResultAfter(userId, end),
  ]);

  return (wallets._sum.balance ?? 0) - ((income._sum.amount ?? 0) - (expense._sum.amount ?? 0)) - marketAfterEnd;
}

/** Resultado de mercado y aportaciones externas de las inversiones desde el primer día del mes siguiente (00:00 UTC); 0 si no se puede calcular. */
private async marketResultAfter(userId: number, end: Date): Promise<number> {
  try {
    const local = DateTime.fromJSDate(end, { zone: APP_TIMEZONE });
    const from = new Date(Date.UTC(local.year, local.month - 1, local.day));
    return await this.investments.getNonCashChangeSince(userId, from);
  } catch (e: any) {
    this.logger.warn(`No se pudo calcular el resultado de inversiones posterior al cierre (user=${userId}): ${e?.message ?? e}`);
    return 0;
  }
}

/**
 * Segunda pasada del cierre (día 1, 19:00): el cierre de las 05:00 fija el saldo de ese momento, pero
 * los precios de fondos del último día del mes se publican por la mañana y se guardan a las 10:00 y
 * 18:00 con la fecha de AYER. Ese aumento está ya en las carteras y no en el cierre; sin esta pasada
 * aparecía en "Ajustes y conciliación". Solo recalcula filas creadas por el cierre automático y sin tocar.
 */
async refreshAutoCloseWithCron(userId: number, monthStart: Date) {
  const year = monthStart.getUTCFullYear();
  const month = monthStart.getUTCMonth();

  const existing = await this.prisma.manualMonthData.findUnique({
    where: { userId_year_month: { userId, year, month } },
  });
  if (!existing) return this.closeMonthWithCron(userId, monthStart);
  if (!isUntouchedAutoCloseRow(existing)) return existing;

  const { start, end } = monthRangeLocal(monthStart);
  const [income, expense, finalBalance] = await Promise.all([
    this.calculateIncome(userId, start, end),
    this.calculateExpense(userId, start, end),
    this.calculateFinalBalance(userId, end),
  ]);

  // createdBy = AUTO_CLOSE_BY: una fila automática antigua (createdBy null) pasa a estar marcada, y así se puede
  // seguir repasando los días siguientes mientras nadie la edite a mano.
  return this.prisma.manualMonthData.update({
    where: { id: existing.id },
    data: { income, expense, finalBalance, active: true, createdBy: AUTO_CLOSE_BY },
  });
}

async closeMonthWithCron(userId: number, monthStart: Date) {
  const year = monthStart.getUTCFullYear();
  const month = monthStart.getUTCMonth(); // 0-11, coherente con frontend/DTO

  const existing = await this.prisma.manualMonthData.findUnique({
    where: { userId_year_month: { userId, year, month } },
  });

  const canAutoRepairLegacy =
    !!existing &&
    existing.createdBy === null &&
    existing.createdAt.getTime() === existing.updatedAt.getTime() &&
    existing.createdAt.getUTCDate() === 1 &&
    existing.createdAt.getUTCHours() === 4 &&
    existing.createdAt.getUTCMonth() === month;

  if (existing && !canAutoRepairLegacy) {
    return existing; // idempotente en registros validos o editados manualmente
  }
  const { start, end } = monthRangeLocal(monthStart);

  const [income, expense, finalBalance] = await Promise.all([
    this.calculateIncome(userId, start, end),
    this.calculateExpense(userId, start, end),
    this.calculateFinalBalance(userId, end),
  ]);

  if (existing && canAutoRepairLegacy) {
    return this.prisma.manualMonthData.update({
      where: { id: existing.id },
      data: {
        income,
        expense,
        finalBalance,
        active: true,
      },
    });
  }

  return this.prisma.manualMonthData.create({
    data: {
      userId,
      year,
      month,
      income,
      expense,
      finalBalance,
      createdBy: AUTO_CLOSE_BY,
    },
  });
}

}
