import { Controller, Get, Header, Query, UseGuards } from '@nestjs/common';
import { Public } from '../../../common/decorators/public.decorator';
import { WidgetIntegrationGuard } from './widget-integration.guard';
import { WidgetIntegrationService } from './widget-integration.service';

/** Resumen del mes para el widget de iPhone. Token propio (FINEXA_WIDGET_TOKEN), solo lectura, solo GET. */
@Public()
@UseGuards(WidgetIntegrationGuard)
@Controller('integrations/widget')
export class WidgetIntegrationController {
  constructor(private readonly service: WidgetIntegrationService) {}

  @Get('month')
  @Header('Cache-Control', 'no-store')
  month(@Query('month') month?: string) {
    return this.service.month(month);
  }
}
