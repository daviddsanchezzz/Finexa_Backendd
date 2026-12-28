import { Body, Controller, Delete, Get, Param, ParseIntPipe, Post, Put, UseGuards } from '@nestjs/common';
import { Public } from '../../../common/decorators/public.decorator';
import { VidaIntegrationGuard } from './vida-integration.guard';
import { VidaMovementDto } from './vida-money.dto';
import { VidaMoneyService } from './vida-money.service';
import { VidaPortfolioService } from './vida-portfolio.service';
import { UpsertInvestmentTargetsDto } from '../../investments/dto/upsert-investment-targets.dto';

/** Historial y apuntes de miVida. Mismo token que la lectura; solo toca movimientos normales y el reparto objetivo de la cartera. */
@Public()
@UseGuards(VidaIntegrationGuard)
@Controller('integrations/vida')
export class VidaMoneyController {
  constructor(private readonly service: VidaMoneyService, private readonly portfolios: VidaPortfolioService) {}

  @Get('history') history() { return this.service.history(); }
  @Get('portfolio') portfolio() { return this.portfolios.portfolio(); }
  @Put('portfolio/targets') targets(@Body() dto: UpsertInvestmentTargetsDto) { return this.portfolios.setTargets(dto); }
  @Get('catalog') catalog() { return this.service.catalog(); }
  @Post('movements') create(@Body() dto: VidaMovementDto) { return this.service.create(dto); }
  @Put('movements/:id') update(@Param('id', ParseIntPipe) id: number, @Body() dto: VidaMovementDto) { return this.service.update(id, dto); }
  @Delete('movements/:id') remove(@Param('id', ParseIntPipe) id: number) { return this.service.remove(id); }
}
