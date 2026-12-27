import { Body, Controller, Delete, Get, Header, Param, ParseIntPipe, Patch, Post, Query, Req, UseGuards } from '@nestjs/common';
import { Public } from '../../../common/decorators/public.decorator';
import { User } from '../../../common/decorators/user.decorator';
import { VidaIntegrationGuard } from '../vida/vida-integration.guard';
import { VidaIntegrationService } from '../vida/vida-integration.service';
import { BankConnectDto, BankProposalDto, BankProposalsDto, BankVisitorDto, BankWalletDto } from './bank.dto';
import { BankService } from './bank.service';
import { visitorFrom } from './enable-banking.client';

/** Bancos en solo lectura, para la app de Finexa. No hay ninguna ruta que cree movimientos ni que ordene pagos. */
@Controller('bank')
export class BankController {
  constructor(private readonly service: BankService) {}

  /** Contar lo que falta aquí no lo da por visto: solo abrir la lista lo hace. */
  @Get() async status(@User('id') u: number) {
    const status = await this.service.status(u);
    return { ...status, missing: status.connections.length ? (await this.service.proposals(u, false)).proposals.length : 0 };
  }
  @Get('check') check(@User('id') u: number) { return this.service.check(u); }
  @Get('list') banks(@User('id') u: number, @Query('country') country?: string) { return this.service.banks(u, country); }
  @Get('proposals') proposals(@User('id') u: number) { return this.service.proposals(u); }
  @Post('connect') connect(@User('id') u: number, @Body() dto: BankConnectDto) { return this.service.connect(u, dto.bank, dto.country); }
  @Post('sync') sync(@User('id') u: number, @Req() req: any) { return this.service.sync(u, true, visitorFrom(req.headers['x-real-ip'] ?? req.headers['x-forwarded-for'] ?? req.ip, req.headers['user-agent'])); }
  @Patch('accounts/:id') wallet(@User('id') u: number, @Param('id', ParseIntPipe) id: number, @Body() dto: BankWalletDto) { return this.service.setWallet(u, id, dto.walletId ?? null); }
  @Patch('proposals') markMany(@User('id') u: number, @Body() dto: BankProposalsDto) { return this.service.markMany(u, dto.ids, dto.status); }
  @Patch('proposals/:id') mark(@User('id') u: number, @Param('id', ParseIntPipe) id: number, @Body() dto: BankProposalDto) { return this.service.mark(u, id, dto.status, dto.also); }
  @Delete('connections/:id') disconnect(@User('id') u: number, @Param('id', ParseIntPipe) id: number) { return this.service.disconnect(u, id); }
}

/** Para Vida: ver el estado y las propuestas, y quitarlas. Conectar y desconectar se hace en Finexa. */
@Public()
@UseGuards(VidaIntegrationGuard)
@Controller('integrations/vida/bank')
export class VidaBankController {
  constructor(private readonly service: BankService, private readonly vida: VidaIntegrationService) {}

  @Get() async status() { return this.service.status(await this.vida.resolveUserId()); }
  @Get('proposals') async proposals() { return this.service.proposals(await this.vida.resolveUserId()); }
  /** Vida la pide solo cuando tienes la pantalla abierta, y dice desde dónde. */
  @Post('sync') async sync(@Body() dto: BankVisitorDto) { return this.service.sync(await this.vida.resolveUserId(), true, visitorFrom(dto.ip, dto.agent)); }
  @Patch('proposals/:id') async mark(@Param('id', ParseIntPipe) id: number, @Body() dto: BankProposalDto) { return this.service.mark(await this.vida.resolveUserId(), id, dto.status, dto.also); }
}

const page = (title: string, text: string, link: string) =>
  `<!doctype html><html lang="es"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><body style="font:17px/1.5 system-ui;margin:0;min-height:100vh;display:grid;place-items:center;background:#F9FAFB;color:#0F172A"><main style="max-width:24rem;padding:24px;text-align:center"><h1 style="font-size:24px">${title}</h1><p>${text}</p>${link ? `<p><a href="${link}/?bancos=1" style="display:inline-block;padding:12px 22px;border-radius:14px;background:#003cc5;color:#fff;font-weight:600;text-decoration:none">Volver a Finexa</a></p>` : ''}</main></body></html>`;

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
      ? page('Banco conectado', 'Vuelve a Finexa y elige con qué cuenta se corresponde cada una.', this.service.appUrl)
      : page('No se ha conectado', 'El permiso no se dio o la petición ha caducado. Vuelve a Finexa y empieza otra vez.', this.service.appUrl);
  }
}
