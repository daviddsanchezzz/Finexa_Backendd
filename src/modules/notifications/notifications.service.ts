import { Injectable, Logger, UnauthorizedException } from '@nestjs/common';
import { randomUUID } from 'crypto';
import * as webPush from 'web-push';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../common/prisma/prisma.service';
import { RegisterTokenDto } from './dto/register-token.dto';
import { UpdatePreferencesDto } from './dto/update-preferences.dto';

export interface RecurringNotificationPayload {
  userId: number;
  note?: string;
  category?: string;
  subcategory?: string;
  amount: number;
  type: 'income' | 'expense' | 'transfer';
}

export interface QuickTransactionPayload {
  userId: number;
  amount: number;
  merchant?: string;
  cardName?: string;
  qid?: string;
  rawQuery?: string;
  currency?: string;
}

export interface BudgetThresholdPayload {
  userId: number;
  scopeName: string; // nombre del presupuesto o de la categoría afectada
  kind: 'warning' | 'limit';
  spent: number;
  limit: number;
  budgetId: number;
  categoryId?: number | null;
}

@Injectable()
export class NotificationsService {
  private readonly logger = new Logger(NotificationsService.name);

  constructor(private readonly prisma: PrismaService) {
    // Configurar VAPID para Web Push
    if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) {
      webPush.setVapidDetails(
        `mailto:${process.env.VAPID_EMAIL ?? 'noreply@spendly.app'}`,
        process.env.VAPID_PUBLIC_KEY,
        process.env.VAPID_PRIVATE_KEY,
      );
    }
  }

  // ──────────────────────────────────────────
  // TOKEN REGISTRATION
  // ──────────────────────────────────────────

  async registerToken(userId: number, dto: RegisterTokenDto) {
    await this.prisma.deviceToken.upsert({
      where: { userId_token: { userId, token: dto.token } },
      create: {
        userId,
        token: dto.token,
        platform: dto.platform,
      },
      update: {
        platform: dto.platform,
      },
    });
    return { ok: true };
  }

  async removeToken(userId: number, token: string) {
    await this.prisma.deviceToken
      .delete({ where: { userId_token: { userId, token } } })
      .catch(() => null);
    return { ok: true };
  }

  // ──────────────────────────────────────────
  // PREFERENCES
  // ──────────────────────────────────────────

  async getPreferences(userId: number) {
    const prefs = await this.prisma.notificationPreference.findUnique({
      where: { userId },
    });
    if (!prefs) {
      return { recurringTransactions: false, budgetThresholdAlerts: false, bankAlerts: true };
    }
    return { recurringTransactions: prefs.recurringTransactions, budgetThresholdAlerts: prefs.budgetThresholdAlerts, bankAlerts: prefs.bankAlerts };
  }

  async updatePreferences(userId: number, dto: UpdatePreferencesDto) {
    const prefs = await this.prisma.notificationPreference.upsert({
      where: { userId },
      create: { userId, ...dto },
      update: { ...dto },
    });
    return { recurringTransactions: prefs.recurringTransactions };
  }

  // ──────────────────────────────────────────
  // IN-APP NOTIFICATIONS (historial)
  // ──────────────────────────────────────────

  async getNotifications(userId: number) {
    return this.prisma.notification.findMany({
      where: { userId, active: true },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });
  }

  async markAsRead(userId: number, id: number) {
    return this.prisma.notification.updateMany({
      where: { id, userId },
      data: { read: true },
    });
  }

  async markAllAsRead(userId: number) {
    return this.prisma.notification.updateMany({
      where: { userId, read: false },
      data: { read: true },
    });
  }

  // ──────────────────────────────────────────
  // GENERIC: crea notificación in-app + push
  // (usado por otros módulos, ej. friends)
  // ──────────────────────────────────────────

  async notifyUser(
    userId: number,
    title: string,
    message: string,
    type: string,
    data?: Record<string, unknown>,
  ) {
    await this.prisma.notification.create({
      data: { userId, title, message, type, data: data as Prisma.InputJsonValue | undefined },
    });

    const tokens = await this.prisma.deviceToken.findMany({ where: { userId } });
    if (!tokens.length) return;

    const nativeTokens = tokens.filter((t) => t.platform !== 'web').map((t) => t.token);
    const webTokens = tokens.filter((t) => t.platform === 'web').map((t) => t.token);

    if (nativeTokens.length) await this.sendExpoNotifications(nativeTokens, title, message, { type });
    // Una ruta propia de la app a la que ir al tocar el aviso.
    const url = typeof data?.url === 'string' && data.url.startsWith('/') ? data.url : undefined;
    if (webTokens.length) await this.sendWebPushNotifications(webTokens, title, message, url);
  }

  // ──────────────────────────────────────────
  // QUICK ADD: link de la automatización de Shortcuts
  // (pago con tarjeta → abre la app con amount/merchant/card)
  // ──────────────────────────────────────────

  async createQuickTransactionViaToken(token: string, dto: Omit<QuickTransactionPayload, 'userId'>) {
    const user = await this.prisma.user.findUnique({ where: { quickAddToken: token }, select: { id: true } });
    if (!user) throw new UnauthorizedException('Token inválido');
    return this.createQuickTransactionNotification({ userId: user.id, ...dto });
  }

  async createQuickTransactionNotification(payload: QuickTransactionPayload) {
    const { userId, amount, merchant, cardName, rawQuery } = payload;
    const qid = payload.qid || randomUUID();

    const queryCurrency = new URLSearchParams(rawQuery ?? '').get('currency');
    const currency = [payload.currency, queryCurrency]
      .map(value => value?.trim().toUpperCase())
      .find(value => value && /^[A-Z]{3}$/.test(value)) ?? 'EUR';
    const amountStr = new Intl.NumberFormat('es-ES', {
      style: 'currency', currency,
    }).format(amount);
    const title = 'Nuevo gasto detectado';
    const message = merchant ? `${merchant} · ${amountStr}` : amountStr;

    const notification = await this.prisma.notification.create({
      data: {
        userId,
        title,
        message,
        type: 'quick_transaction',
        data: { amount, currency, merchant, cardName, qid, rawQuery } as Prisma.InputJsonValue,
      },
    });

    const tokens = await this.prisma.deviceToken.findMany({ where: { userId } });
    if (!tokens.length) return notification;

    const nativeTokens = tokens.filter((t) => t.platform !== 'web').map((t) => t.token);
    const webTokens = tokens.filter((t) => t.platform === 'web').map((t) => t.token);

    if (nativeTokens.length) {
      await this.sendExpoNotifications(nativeTokens, title, message, {
        type: 'quick_transaction',
        currency,
        amount,
        merchant,
        cardName,
        qid,
      });
    }

    if (webTokens.length) {
      const qs = new URLSearchParams({
        qa: '1',
        amount: String(amount),
        currency,
        merchant: merchant ?? '',
        ...(cardName ? { card: cardName } : {}),
        nid: qid,
      });
      await this.sendWebPushNotifications(webTokens, title, message, `/?${qs.toString()}`);
    }

    return notification;
  }

  // Se llama en paralelo (no bloqueante) desde la creación de la
  // transacción. La notificación se crea con otra llamada HTTP que va por
  // su cuenta desde el móvil (al abrir el link) — con mala cobertura esa
  // llamada puede tardar más que lo que tarda el usuario en guardar el
  // gasto, así que la notificación puede que TODAVÍA no exista en la BD
  // cuando llegamos aquí. Reintentamos unas veces con pequeño margen antes
  // de rendirnos, en vez de fallar a la primera.
  async resolveQuickTransaction(userId: number, qid: string) {
    for (let attempt = 0; attempt < 5; attempt++) {
      const result = await this.prisma.notification.updateMany({
        where: {
          userId,
          type: 'quick_transaction',
          read: false,
          data: { path: ['qid'], equals: qid },
        },
        data: { read: true },
      });
      if (result.count > 0) return result;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    return { count: 0 };
  }

  // ──────────────────────────────────────────
  // TEST: dispara notificación real al usuario
  // ──────────────────────────────────────────

  async sendTestNotification(userId: number) {
    const tokens = await this.prisma.deviceToken.findMany({ where: { userId } });

    if (!tokens.length) {
      return {
        ok: false,
        message: 'No hay tokens registrados para este usuario. Activa las notificaciones en la app primero.',
      };
    }

    const title = '🔔 Notificación de prueba';
    const body = 'Si ves esto, el sistema de push notifications funciona correctamente.';

    await this.prisma.notification.create({
      data: { userId, title, message: body, type: 'test' },
    });

    const nativeTokens = tokens.filter((t) => t.platform !== 'web').map((t) => t.token);
    const webTokens = tokens.filter((t) => t.platform === 'web').map((t) => t.token);

    if (nativeTokens.length) await this.sendExpoNotifications(nativeTokens, title, body);
    if (webTokens.length) await this.sendWebPushNotifications(webTokens, title, body);

    return {
      ok: true,
      sent: { native: nativeTokens.length, web: webTokens.length },
    };
  }

  // ──────────────────────────────────────────
  // SEND: RECURRING TRANSACTION EXECUTED
  // Llamado por TransactionsService tras el cron
  // ──────────────────────────────────────────

  async notifyRecurringTransactionExecuted(payload: RecurringNotificationPayload) {
    const { userId, note, category, subcategory, amount, type } = payload;

    // 1) Verificar que el usuario tiene esta preferencia activa
    const prefs = await this.getPreferences(userId);
    if (!prefs.recurringTransactions) return;

    // 2) Construir el mensaje
    const sign = type === 'income' ? '+' : type === 'expense' ? '-' : '';
    const amountStr = `${sign}${amount.toFixed(2).replace('.', ',')} €`;
    const title = '💸 Transacción recurrente ejecutada';

    let contextLabel: string;
    if (note && category) {
      contextLabel = `${note} · ${category}`;
    } else if (subcategory && category) {
      contextLabel = `${subcategory} · ${category}`;
    } else if (category) {
      contextLabel = category;
    } else {
      contextLabel = '';
    }
    const body = contextLabel ? `${contextLabel} · ${amountStr}` : amountStr;

    // 3) Guardar notificación in-app
    await this.prisma.notification.create({
      data: {
        userId,
        title,
        message: body,
        type: 'recurring_transaction',
      },
    });

    // 4) Obtener tokens del dispositivo
    const tokens = await this.prisma.deviceToken.findMany({
      where: { userId },
    });
    if (!tokens.length) return;

    const nativeTokens = tokens.filter((t) => t.platform !== 'web').map((t) => t.token);
    const webTokens = tokens.filter((t) => t.platform === 'web').map((t) => t.token);

    // 5a) Enviar a dispositivos nativos vía Expo Push API
    if (nativeTokens.length) {
      await this.sendExpoNotifications(nativeTokens, title, body, {
        type: 'recurring_transaction',
      });
    }

    // 5b) Enviar a suscriptores web push
    if (webTokens.length) {
      await this.sendWebPushNotifications(webTokens, title, body);
    }
  }

  // ──────────────────────────────────────────
  // SEND: BUDGET THRESHOLD REACHED (85% aviso / 100% límite)
  // Llamado por BudgetsService tras crear una transacción de gasto
  // ──────────────────────────────────────────

  async notifyBudgetThresholdReached(payload: BudgetThresholdPayload) {
    const { userId, scopeName, kind, spent, limit, budgetId, categoryId } = payload;

    // 1) Verificar que el usuario tiene esta preferencia activa
    const prefs = await this.getPreferences(userId);
    if (!prefs.budgetThresholdAlerts) return;

    // 2) Construir el mensaje
    const euro = (n: number) => `${n.toFixed(2).replace('.', ',')} €`;
    const pct = limit > 0 ? Math.round((spent / limit) * 100) : 0;
    const isLimit = kind === 'limit';
    const title = isLimit
      ? `⚠️ Límite alcanzado: ${scopeName}`
      : `🔔 Aviso de presupuesto: ${scopeName}`;
    const body = isLimit
      ? `Has llegado al límite de ${euro(limit)}. Gastado: ${euro(spent)}.`
      : `Llevas un ${pct}% de ${scopeName} (${euro(limit)}). Gastado: ${euro(spent)}.`;

    // 3) Guardar notificación in-app
    await this.prisma.notification.create({
      data: {
        userId,
        title,
        message: body,
        type: 'budget_threshold',
        data: { budgetId, categoryId: categoryId ?? null, kind } as Prisma.InputJsonValue,
      },
    });

    // 4) Obtener tokens del dispositivo
    const tokens = await this.prisma.deviceToken.findMany({
      where: { userId },
    });
    if (!tokens.length) return;

    const nativeTokens = tokens.filter((t) => t.platform !== 'web').map((t) => t.token);
    const webTokens = tokens.filter((t) => t.platform === 'web').map((t) => t.token);

    // 5a) Enviar a dispositivos nativos vía Expo Push API
    if (nativeTokens.length) {
      await this.sendExpoNotifications(nativeTokens, title, body, {
        type: 'budget_threshold',
      });
    }

    // 5b) Enviar a suscriptores web push
    if (webTokens.length) {
      await this.sendWebPushNotifications(webTokens, title, body);
    }
  }

  // ──────────────────────────────────────────
  // EXPO PUSH (iOS + Android nativos)
  // ──────────────────────────────────────────

  private async sendExpoNotifications(
    tokens: string[],
    title: string,
    body: string,
    data: Record<string, unknown> = {},
  ) {
    const messages = tokens.map((to) => ({ to, title, body, data, sound: 'default' }));

    try {
      const res = await fetch('https://exp.host/--/api/v2/push/send', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify(messages),
      });

      if (!res.ok) {
        this.logger.warn(`Expo push falló: ${res.status}`);
      }
    } catch (err) {
      this.logger.error('Error enviando Expo push:', err);
    }
  }

  // ──────────────────────────────────────────
  // WEB PUSH (Safari PWA / Chrome / Firefox)
  // Los tokens web son el JSON del PushSubscription
  // ──────────────────────────────────────────

  private async sendWebPushNotifications(subscriptionJsons: string[], title: string, body: string, url?: string) {
    if (!process.env.VAPID_PUBLIC_KEY || !process.env.VAPID_PRIVATE_KEY) {
      this.logger.warn('VAPID keys no configuradas, saltando web push');
      return;
    }

    const payload = JSON.stringify({ title, body, icon: '/icon.png', data: url ? { url } : undefined });

    for (const json of subscriptionJsons) {
      try {
        const subscription = JSON.parse(json) as webPush.PushSubscription;
        await webPush.sendNotification(subscription, payload);
      } catch (err: any) {
        // 410 = suscripción expirada/inválida → limpiar
        if (err?.statusCode === 410) {
          await this.prisma.deviceToken
            .deleteMany({ where: { token: json } })
            .catch(() => null);
        } else {
          this.logger.error('Error enviando web push:', err);
        }
      }
    }
  }
}
