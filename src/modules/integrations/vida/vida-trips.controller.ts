import { Body, Controller, HttpCode, Post, Req, Res, UseGuards } from '@nestjs/common';
import type { Request, Response } from 'express';
import { Public } from '../../../common/decorators/public.decorator';
import { McpService } from '../mcp/mcp.service';
import { VidaIntegrationGuard } from './vida-integration.guard';

/**
 * Viajes para miVida, en lectura y escritura: las mismas herramientas (y validaciones) que `/mcp`, solo de viajes,
 * con el token de la integración y como el usuario de `VIDA_INTEGRATION_USER_EMAIL`.
 * El dinero sigue siendo de solo lectura en `VidaIntegrationController`.
 */
@Public()
@UseGuards(VidaIntegrationGuard)
@Controller('integrations/vida')
export class VidaTripsController {
  constructor(private readonly mcp: McpService) {}

  @Post('trips')
  @HttpCode(200)
  handle(@Req() req: Request, @Res() res: Response, @Body() body: unknown) {
    return this.mcp.handle(req, res, body, process.env.VIDA_INTEGRATION_USER_EMAIL ?? '');
  }
}
