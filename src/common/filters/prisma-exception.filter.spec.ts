import { Prisma } from '@prisma/client';
import { PrismaExceptionFilter } from './prisma-exception.filter';

const run = (code: string, meta?: Record<string, unknown>) => {
  const json = jest.fn();
  const status = jest.fn(() => ({ json }));
  const host: any = { switchToHttp: () => ({ getResponse: () => ({ status }) }) };
  const error = new Prisma.PrismaClientKnownRequestError('boom', { code, clientVersion: '6.19.0', meta });
  new PrismaExceptionFilter().catch(error, host);
  return { status, json };
};

describe('PrismaExceptionFilter', () => {
  it('convierte P2002 en un 409 con el campo repetido (sin mostrar userId)', () => {
    const { status, json } = run('P2002', { modelName: 'InvestmentAsset', target: ['userId', 'name'] });
    expect(status).toHaveBeenCalledWith(409);
    expect(json).toHaveBeenCalledWith({ statusCode: 409, error: 'Conflict', message: 'Ya existe un registro con ese nombre.' });
  });

  it('sin información del campo, usa un mensaje genérico', () => {
    const { json } = run('P2002');
    expect(json.mock.calls[0][0].message).toBe('Ya existe un registro con ese valor.');
  });

  it('el resto de errores de Prisma siguen siendo un 500', () => {
    const { status, json } = run('P1001');
    expect(status).toHaveBeenCalledWith(500);
    expect(json).toHaveBeenCalledWith({ statusCode: 500, message: 'Internal server error' });
  });
});
