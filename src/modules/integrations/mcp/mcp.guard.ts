import { CanActivate, ExecutionContext, Injectable, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { createHash, timingSafeEqual } from 'node:crypto';

const MIN_TOKEN_LENGTH = 32;
const digest = (value: string) => createHash('sha256').update(value).digest();

/**
 * Protege `/mcp` con un token propio (no es el JWT del usuario).
 *
 * - Desactivado por defecto: sin `FINEXA_MCP_TOKEN` (o con menos de 32 caracteres) responde 404.
 * - Solo se acepta en `Authorization: Bearer …`, nunca en la URL.
 * - Comparación en tiempo constante.
 */
@Injectable()
export class McpGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const expected = (process.env.FINEXA_MCP_TOKEN ?? '').trim();
    if (expected.length < MIN_TOKEN_LENGTH) throw new NotFoundException();

    const request = context.switchToHttp().getRequest<{ headers: Record<string, string | string[] | undefined> }>();
    const header = request.headers['authorization'];
    const raw = Array.isArray(header) ? header[0] : header;
    const given = typeof raw === 'string' && raw.startsWith('Bearer ') ? raw.slice(7).trim() : '';

    if (!given || !timingSafeEqual(digest(given), digest(expected))) throw new UnauthorizedException();
    return true;
  }
}
