import { ExecutionContext, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { McpGuard } from './mcp.guard';

const TOKEN = 'a'.repeat(40);
const ctx = (authorization?: string) =>
  ({ switchToHttp: () => ({ getRequest: () => ({ headers: authorization ? { authorization } : {} }) }) }) as unknown as ExecutionContext;

describe('McpGuard', () => {
  const guard = new McpGuard();
  const original = process.env.FINEXA_MCP_TOKEN;
  afterEach(() => {
    if (original === undefined) delete process.env.FINEXA_MCP_TOKEN;
    else process.env.FINEXA_MCP_TOKEN = original;
  });

  it('responde 404 si no hay token configurado o es demasiado corto', () => {
    delete process.env.FINEXA_MCP_TOKEN;
    expect(() => guard.canActivate(ctx(`Bearer ${TOKEN}`))).toThrow(NotFoundException);
    process.env.FINEXA_MCP_TOKEN = 'corto';
    expect(() => guard.canActivate(ctx('Bearer corto'))).toThrow(NotFoundException);
  });

  it('rechaza cabecera ausente, esquema distinto o token incorrecto', () => {
    process.env.FINEXA_MCP_TOKEN = TOKEN;
    expect(() => guard.canActivate(ctx())).toThrow(UnauthorizedException);
    expect(() => guard.canActivate(ctx(`Basic ${TOKEN}`))).toThrow(UnauthorizedException);
    expect(() => guard.canActivate(ctx(`Bearer ${'b'.repeat(40)}`))).toThrow(UnauthorizedException);
  });

  it('acepta el token correcto', () => {
    process.env.FINEXA_MCP_TOKEN = TOKEN;
    expect(guard.canActivate(ctx(`Bearer ${TOKEN}`))).toBe(true);
  });
});
