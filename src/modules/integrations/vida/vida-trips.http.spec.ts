import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { PrismaService } from '../../../common/prisma/prisma.service';
import { TripsService } from '../../trips/trips.service';
import { WorldService } from '../../world/world.service';
import { BookingExtractService } from '../../trips/ai-extract/booking-extract.service';
import { McpService } from '../mcp/mcp.service';
import { VidaIntegrationGuard } from './vida-integration.guard';
import { VidaTripsController } from './vida-trips.controller';

const TOKEN = 'v'.repeat(40);
const H = { Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json' };
const call = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_trips', arguments: {} } };

describe('POST /integrations/vida/trips (HTTP)', () => {
  let app: INestApplication;
  const getTrips = jest.fn().mockResolvedValue([{ id: 1, name: 'Roma' }]);
  const findFirst = jest.fn().mockResolvedValue({ id: 42 });

  beforeAll(async () => {
    process.env.VIDA_INTEGRATION_TOKEN = TOKEN;
    process.env.VIDA_INTEGRATION_USER_EMAIL = 'vida@example.com';
    process.env.FINEXA_MCP_TOKEN = 'k'.repeat(40);
    process.env.FINEXA_MCP_USER_EMAIL = 'otro@example.com';
    const mod = await Test.createTestingModule({
      controllers: [VidaTripsController],
      providers: [
        McpService,
        VidaIntegrationGuard,
        { provide: PrismaService, useValue: { user: { findFirst } } },
        { provide: TripsService, useValue: { getTrips } },
        { provide: BookingExtractService, useValue: {} },
        { provide: WorldService, useValue: {} },
      ],
    }).compile();
    app = mod.createNestApplication();
    await app.init();
  });
  afterAll(() => app.close());

  const post = (token?: string) => {
    const r = request(app.getHttpServer()).post('/integrations/vida/trips').set(H);
    return token ? r.set('Authorization', `Bearer ${token}`) : r;
  };

  it('exige el token de la integración (el del MCP no vale)', async () => {
    await post().send(call).expect(401);
    await post('k'.repeat(40)).send(call).expect(401);
  });

  it('actúa como el usuario de la integración, sin sesión previa', async () => {
    const res = await post(TOKEN).send(call).expect(200);
    expect(res.body.result.content[0].text).toContain('Roma');
    expect(findFirst.mock.calls.at(-1)[0].where.email.equals).toBe('vida@example.com');
    expect(getTrips).toHaveBeenCalledWith(42, undefined);
  });

  it('sin usuario configurado → 503', async () => {
    process.env.VIDA_INTEGRATION_USER_EMAIL = '';
    await post(TOKEN).send(call).expect(503);
  });
});
