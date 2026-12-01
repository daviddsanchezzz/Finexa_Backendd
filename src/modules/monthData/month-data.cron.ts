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

  // Días 1 a 5 de cada mes a las 19:00 (hora de Madrid), tras la sincronización de precios de las 18:00.
  // El valor liquidativo del último día del mes se publica a la mañana siguiente y, si el mes acaba en fin de
  // semana o festivo, no se guarda hasta el siguiente día hábil. Como el cierre se calcula "a fecha de fin de mes"
  // (ver calculateFinalBalance), repasarlo estos días es seguro y recoge esas valoraciones tardías.
  // Solo recalcula cierres automáticos; los editados a mano se respetan.
  @Cron("0 19 1-5 * *", { timeZone: "Europe/Madrid" })
  async refreshPreviousMonthCloseForAllUsers() {
    const now = new Date();
    const prevMonthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
    const users = await this.prisma.user.findMany({ select: { id: true } });
    for (const user of users) {
      await this.monthDataService.refreshAutoCloseWithCron(user.id, prevMonthStart);
    }
  }
}
