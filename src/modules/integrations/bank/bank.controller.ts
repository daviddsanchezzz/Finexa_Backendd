import { Body, Controller, Delete, Get, Header, Param, ParseIntPipe, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { Public } from '../../../common/decorators/public.decorator';
import { VidaIntegrationGuard } from '../vida/vida-integration.guard';
import { BankConnectDto, BankProposalDto, BankWalletDto } from './bank.dto';
import { BankService } from './bank.service';

/** Bancos en solo lectura. No hay ninguna ruta que cree movimientos ni que ordene pagos. */
@Public()
@UseGuards(VidaIntegrationGuard)
@Controller('integrations/vida/bank')
export class BankController {
  constructor(private readonly service: BankService) {}

  @Get() status() { return this.service.status(); }
  @Get('check') check() { return this.service.check(); }
  @Get('list') banks(@Query('country') country?: string) { return this.service.banks(country); }
  @Get('proposals') proposals() { return this.service.proposals(); }
  @Post('connect') connect(@Body() dto: BankConnectDto) { return this.service.connect(dto.bank, dto.country); }
  @Post('sync') sync() { return this.service.sync(true); }
  @Patch('accounts/:id') wallet(@Param('id', ParseIntPipe) id: number, @Body() dto: BankWalletDto) { return this.service.setWallet(id, dto.walletId ?? null); }
  @Patch('proposals/:id') mark(@Param('id', ParseIntPipe) id: number, @Body() dto: BankProposalDto) { return this.service.mark(id, dto.status); }
  @Delete('connections/:id') disconnect(@Param('id', ParseIntPipe) id: number) { return this.service.disconnect(id); }
}

const page = (title: string, text: string) =>
  `<!doctype html><html lang="es"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><body style="font:17px/1.5 system-ui;margin:0;min-height:100vh;display:grid;place-items:center;background:#f6e6d2;color:#33241c"><main style="max-width:24rem;padding:24px;text-align:center"><h1 style="font-size:24px">${title}</h1><p>${text}</p></main></body></html>`;

/** A donde vuelve tu navegador desde el banco. Es pública, pero solo sirve con una petición que hayas empezado tú. */
@Public()
@Controller('integrations/bank')
export class BankCallbackController {
  constructor(private readonly service: BankService) {}

  @Get('callback')
  @Header('Content-Type', 'text/html; charset=utf-8')
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  @Header('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'")
  async callback(@Query('state') state?: string, @Query('code') code?: string) {
    const ok = await this.service.finish(typeof state === 'string' ? state : undefined, typeof code === 'string' ? code : undefined);
    return ok
      ? page('Banco conectado', 'Ya puedes cerrar esta ventana y volver a Vida.')
      : page('No se ha conectado', 'El permiso no se dio o la petición ha caducado. Vuelve a Vida y empieza otra vez.');
  }
}
