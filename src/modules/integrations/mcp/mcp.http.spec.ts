import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { PrismaService } from '../../../common/prisma/prisma.service';
import { TripsService } from '../../trips/trips.service';
import { WorldService } from '../../world/world.service';
import { BookingExtractService } from '../../trips/ai-extract/booking-extract.service';
import { McpController } from './mcp.controller';
import { McpGuard } from './mcp.guard';
import { McpService } from './mcp.service';

const TOKEN = 'k'.repeat(40);
const H = { Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json' };

describe('POST /mcp (HTTP)', () => {
  let app: INestApplication;
  const getTrips = jest.fn().mockResolvedValue([{ id: 1, name: 'Roma' }]);

  beforeAll(async () => {
    process.env.FINEXA_MCP_TOKEN = TOKEN;
    process.env.FINEXA_MCP_USER_EMAIL = 'yo@example.com';
    const mod = await Test.createTestingModule({
      controllers: [McpController],
      providers: [
        McpService,
        McpGuard,
        { provide: PrismaService, useValue: { user: { findFirst: jest.fn().mockResolvedValue({ id: 42 }) } } },
        { provide: TripsService, useValue: { getTrips } },
        { provide: BookingExtractService, useValue: {} },
        { provide: WorldService, useValue: {} },
      ],
    }).compile();
    app = mod.createNestApplication();
    await app.init();
  });
  afterAll(() => app.close());

  it('sin token → 401; GET → 405 con token', async () => {
    await request(app.getHttpServer()).post('/mcp').set(H).send({}).expect(401);
    await request(app.getHttpServer()).get('/mcp').set('Authorization', `Bearer ${TOKEN}`).expect(405);
  });

  it('lista herramientas y ejecuta list_trips como el usuario configurado', async () => {
    const auth = { ...H, Authorization: `Bearer ${TOKEN}` };
    const init = await request(app.getHttpServer()).post('/mcp').set(auth).send({
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } },
    }).expect(200);
    expect(init.body.result.serverInfo.name).toBe('finexa-trips');

    const list = await request(app.getHttpServer()).post('/mcp').set(auth).send({ jsonrpc: '2.0', id: 2, method: 'tools/list' }).expect(200);
    expect(list.body.result.tools.length).toBeGreaterThan(40);

    const res = await request(app.getHttpServer()).post('/mcp').set(auth).send({
      jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_trips', arguments: {} },
    }).expect(200);
    expect(res.body.result.content[0].text).toContain('Roma');
    expect(getTrips).toHaveBeenCalledWith(42, undefined);
  });
});
