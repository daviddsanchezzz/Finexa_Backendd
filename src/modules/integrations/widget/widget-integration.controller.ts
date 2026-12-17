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

  /** Resumen de todas las inversiones (valor, resultado del mes y del día por activo) para el widget "Inversiones". */
  @Get('investments')
  @Header('Cache-Control', 'no-store')
  investments() {
    return this.service.investmentsOverview();
  }

  @Get('month')
  @Header('Cache-Control', 'no-store')
  month(@Query('month') month?: string) {
    return this.service.month(month);
  }
}
