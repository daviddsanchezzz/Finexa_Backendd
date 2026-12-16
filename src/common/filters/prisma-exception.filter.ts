import { ArgumentsHost, Catch, ExceptionFilter, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';

const FIELD_LABELS: Record<string, string> = {
  name: 'nombre',
  email: 'email',
  title: 'título',
  date: 'fecha',
};

/**
 * Un choque con una restricción única de la base de datos (P2002) llega a la app como "Internal server error" y
 * no dice qué pasó. Se responde un 409 con el motivo; el resto de errores de Prisma se siguen devolviendo como
 * un 500 (y se registran) para no ocultar fallos reales.
 */
@Catch(Prisma.PrismaClientKnownRequestError)
export class PrismaExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(PrismaExceptionFilter.name);

  catch(exception: Prisma.PrismaClientKnownRequestError, host: ArgumentsHost) {
    const res = host.switchToHttp().getResponse<{ status: (code: number) => { json: (body: unknown) => void } }>();

    if (exception.code === 'P2002') {
      const target = exception.meta?.target;
      const fields = (Array.isArray(target) ? target : target ? [String(target)] : [])
        .filter((f) => f !== 'userId')
        .map((f) => FIELD_LABELS[f] ?? f);
      const what = fields.length ? fields.join(', ') : 'valor';
      this.logger.warn(`Restricción única (${exception.meta?.modelName ?? 'modelo'}: ${String(target)})`);
      res.status(409).json({
        statusCode: 409,
        error: 'Conflict',
        message: `Ya existe un registro con ese ${what}.`,
      });
      return;
    }

    this.logger.error(`${exception.code}: ${exception.message}`);
    res.status(500).json({ statusCode: 500, message: 'Internal server error' });
  }
}
