import { Injectable } from "@nestjs/common";
import { Cron } from "@nestjs/schedule";
import { PrismaService } from "src/common/prisma/prisma.service";
import { MonthDataService } from "./month-data.service";

@Injectable()
export class MonthDataCron {
  constructor(
    private prisma: PrismaService,
    private monthDataService: MonthDataService,
  ) {}

  // 1 de cada mes a las 05:00 (hora de Madrid), después del cierre de inversiones (04:00).
@Cron("0 5 1 * *", { timeZone: "Europe/Madrid" })
async closePreviousMonthForAllUsers() {
  const now = new Date();

  const prevMonthStart = new Date(Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth() - 1,
    1,
  ));

  const users = await this.prisma.user.findMany({
    select: { id: true },
  });

  for (const user of users) {
    await this.monthDataService.closeMonthWithCron(
      user.id,
      prevMonthStart,
    );
  }
}

  // 1 de cada mes a las 19:00 (hora de Madrid): después de la sincronización de precios de fondos de las
  // 18:00, que guarda el valor liquidativo del último día del mes (se publica por la mañana). Recalcula el
  // cierre automático de las 05:00 para que incluya esas valoraciones.
  @Cron("0 19 1 * *", { timeZone: "Europe/Madrid" })
  async refreshPreviousMonthCloseForAllUsers() {
    const now = new Date();
    const prevMonthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
    const users = await this.prisma.user.findMany({ select: { id: true } });
    for (const user of users) {
      await this.monthDataService.refreshAutoCloseWithCron(user.id, prevMonthStart);
    }
  }
}
