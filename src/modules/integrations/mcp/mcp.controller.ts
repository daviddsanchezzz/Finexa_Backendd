import { Body, Controller, Delete, Get, HttpCode, Post, Req, Res, UseGuards } from '@nestjs/common';
import type { Request, Response } from 'express';
import { Public } from '../../../common/decorators/public.decorator';
import { McpGuard } from './mcp.guard';
import { McpService } from './mcp.service';

/**
 * Servidor MCP (Streamable HTTP, sin estado) de Finexa. Autenticación propia con `FINEXA_MCP_TOKEN`;
 * las herramientas actúan como el usuario de `FINEXA_MCP_USER_EMAIL`.
 */
@Public()
@UseGuards(McpGuard)
@Controller('mcp')
export class McpController {
  constructor(private readonly mcp: McpService) {}

  @Post()
  @HttpCode(200)
  handle(@Req() req: Request, @Res() res: Response, @Body() body: unknown) {
    return this.mcp.handle(req, res, body);
  }

  // Modo sin estado: no hay streams SSE ni sesiones que cerrar.
  @Get()
  methodNotAllowedGet(@Res() res: Response) {
    return this.mcp.methodNotAllowed(res);
  }

  @Delete()
  methodNotAllowedDelete(@Res() res: Response) {
    return this.mcp.methodNotAllowed(res);
  }
}
