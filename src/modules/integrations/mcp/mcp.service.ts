import { Injectable, Logger } from '@nestjs/common';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { Request, Response } from 'express';
import { PrismaService } from '../../../common/prisma/prisma.service';
import { TripsService } from '../../trips/trips.service';
import { BookingExtractService } from '../../trips/ai-extract/booking-extract.service';
import { registerTripTools } from './trips.tools';

const jsonRpcError = (res: Response, status: number, code: number, message: string) =>
  res.status(status).json({ jsonrpc: '2.0', error: { code, message }, id: null });

@Injectable()
export class McpService {
  private readonly logger = new Logger(McpService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly trips: TripsService,
    private readonly bookingExtract: BookingExtractService,
  ) {}

  /** Usuario en cuyo nombre actúa el MCP: el de FINEXA_MCP_USER_EMAIL. */
  async resolveUserId(): Promise<number | null> {
    const email = (process.env.FINEXA_MCP_USER_EMAIL ?? '').trim().toLowerCase();
    if (!email) return null;
    const user = await this.prisma.user.findFirst({
      where: { email: { equals: email, mode: 'insensitive' } },
      select: { id: true },
    });
    return user?.id ?? null;
  }

  async handle(req: Request, res: Response, body: unknown) {
    const userId = await this.resolveUserId();
    if (userId == null) return jsonRpcError(res, 503, -32000, 'MCP sin usuario configurado (FINEXA_MCP_USER_EMAIL).');

    const server = new McpServer({ name: 'finexa-trips', version: '1.0.0' });
    registerTripTools(server, { userId, trips: this.trips, bookingExtract: this.bookingExtract });

    // Sin estado: un servidor + transporte por petición, respuesta JSON simple.
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch (e: any) {
      this.logger.error(`MCP falló: ${e?.message ?? e}`);
      if (!res.headersSent) jsonRpcError(res, 500, -32603, 'Error interno del servidor MCP');
    }
  }

  methodNotAllowed(res: Response) {
    return jsonRpcError(res, 405, -32000, 'Método no permitido: usa POST.');
  }
}
