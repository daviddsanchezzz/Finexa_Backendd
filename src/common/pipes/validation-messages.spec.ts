import { ValidationError } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { CreateInvestmentAssetDto } from '../../modules/investments/dto/create-investment-asset.dto';
import { buildValidationException, fieldLabel } from './validation-messages';

const messageOf = async (cls: any, body: object) => {
  const errors = await validate(plainToInstance(cls, body), { whitelist: true });
  return buildValidationException(errors as ValidationError[]).getResponse() as any;
};

describe('buildValidationException', () => {
  it('el caso real: descripción null ya NO es un error (es opcional)', async () => {
    const errors = await validate(plainToInstance(CreateInvestmentAssetDto, { name: 'Fondo', description: null, currency: 'USD' }));
    expect(errors).toHaveLength(0);
  });

  it('un tipo incorrecto muestra solo el error de tipo, en español y con el nombre del campo', async () => {
    const r = await messageOf(CreateInvestmentAssetDto, { name: 'Fondo', description: 123 });
    expect(r.statusCode).toBe(400);
    // En el formulario de inversión, el campo `description` se ve como "Broker".
    expect(r.message).toBe('Broker: debe ser un texto.');
  });

  it('longitud excedida', async () => {
    const r = await messageOf(CreateInvestmentAssetDto, { name: 'x'.repeat(81), description: 'ok' });
    expect(r.message).toBe('Nombre: no puede tener más de 80 caracteres.');
  });

  it('varios campos a la vez se separan con ". " y quedan detallados en errors', async () => {
    const r = await messageOf(CreateInvestmentAssetDto, { name: 'Fondo', quantity: 'mucho', initialInvested: -5 });
    expect(r.message).toContain('Participaciones: debe ser un número');
    expect(r.message).toContain('Aportado previamente: no puede ser menor que 0');
    expect(r.errors.map((e: any) => e.field).sort()).toEqual(['initialInvested', 'quantity']);
  });

  it('enum: lista los valores permitidos', async () => {
    const r = await messageOf(CreateInvestmentAssetDto, { name: 'Fondo', type: 'otro' });
    expect(r.message).toMatch(/^Tipo: debe ser uno de estos valores: .*crypto/);
  });

  it('la respuesta sigue siendo una cadena en `message` (las pantallas la muestran tal cual)', async () => {
    const r = await messageOf(CreateInvestmentAssetDto, { description: 5 });
    expect(typeof r.message).toBe('string');
  });
});

describe('fieldLabel', () => {
  it('traduce los conocidos, ignora índices de listas y humaniza el resto', () => {
    expect(fieldLabel('initialInvested')).toBe('Aportado previamente');
    expect(fieldLabel('items.0.name')).toBe('Nombre');
    expect(fieldLabel('someNewField')).toBe('Some new field');
    // Fuera del formulario de inversión, `description` sigue siendo "Descripción".
    expect(fieldLabel('description')).toBe('Descripción');
    expect(fieldLabel('description', 'CreateInvestmentAssetDto')).toBe('Broker');
  });
});

// Extremo a extremo: la configuración real de main.ts (ValidationPipe + exceptionFactory) devuelve el mensaje en español.
import { Body, Controller, INestApplication, Post, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';

@Controller('probe')
class ProbeController {
  @Post() create(@Body() dto: CreateInvestmentAssetDto) { return { ok: true, description: dto.description ?? null }; }
}

describe('POST con ValidationPipe real', () => {
  let app: INestApplication;
  beforeAll(async () => {
    const mod = await Test.createTestingModule({ controllers: [ProbeController] }).compile();
    app = mod.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true, exceptionFactory: buildValidationException }));
    await app.init();
  });
  afterAll(() => app.close());

  it('el body del screenshot (descripción null) ahora se acepta', async () => {
    const res = await request(app.getHttpServer()).post('/probe').send({ name: 'Fondo USD', description: null, currency: 'USD', initialInvested: 0 }).expect(201);
    expect(res.body.description).toBeNull();
  });

  it('un error de validación llega como 400 con un mensaje en español', async () => {
    const res = await request(app.getHttpServer()).post('/probe').send({ name: 'Fondo', description: 'x'.repeat(121) }).expect(400);
    expect(res.body.message).toBe('Broker: no puede tener más de 120 caracteres.');
  });
});
