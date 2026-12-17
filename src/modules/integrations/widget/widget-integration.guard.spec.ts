import { ExecutionContext, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { WidgetIntegrationGuard } from './widget-integration.guard';

const TOKEN = 'w'.repeat(40);
const ctx = (authorization?: string) =>
  ({ switchToHttp: () => ({ getRequest: () => ({ headers: authorization ? { authorization } : {} }) }) }) as unknown as ExecutionContext;

describe('WidgetIntegrationGuard', () => {
  const guard = new WidgetIntegrationGuard();
  const original = process.env.FINEXA_WIDGET_TOKEN;
  afterEach(() => {
    if (original === undefined) delete process.env.FINEXA_WIDGET_TOKEN;
    else process.env.FINEXA_WIDGET_TOKEN = original;
  });

  it('404 si no hay token configurado o es demasiado corto (desactivado por defecto)', () => {
    delete process.env.FINEXA_WIDGET_TOKEN;
    expect(() => guard.canActivate(ctx(`Bearer ${TOKEN}`))).toThrow(NotFoundException);
    process.env.FINEXA_WIDGET_TOKEN = 'corto';
    expect(() => guard.canActivate(ctx('Bearer corto'))).toThrow(NotFoundException);
  });

  it('rechaza cabecera ausente, esquema distinto o token incorrecto', () => {
    process.env.FINEXA_WIDGET_TOKEN = TOKEN;
    expect(() => guard.canActivate(ctx())).toThrow(UnauthorizedException);
    expect(() => guard.canActivate(ctx(`Basic ${TOKEN}`))).toThrow(UnauthorizedException);
    expect(() => guard.canActivate(ctx(`Bearer ${'x'.repeat(40)}`))).toThrow(UnauthorizedException);
  });

  it('no acepta el token del MCP ni el de miVida', () => {
    process.env.FINEXA_WIDGET_TOKEN = TOKEN;
    process.env.FINEXA_MCP_TOKEN = 'm'.repeat(40);
    process.env.VIDA_INTEGRATION_TOKEN = 'v'.repeat(40);
    expect(() => guard.canActivate(ctx(`Bearer ${'m'.repeat(40)}`))).toThrow(UnauthorizedException);
    expect(() => guard.canActivate(ctx(`Bearer ${'v'.repeat(40)}`))).toThrow(UnauthorizedException);
    delete process.env.FINEXA_MCP_TOKEN;
    delete process.env.VIDA_INTEGRATION_TOKEN;
  });

  it('acepta el token correcto', () => {
    process.env.FINEXA_WIDGET_TOKEN = TOKEN;
    expect(guard.canActivate(ctx(`Bearer ${TOKEN}`))).toBe(true);
  });
});
