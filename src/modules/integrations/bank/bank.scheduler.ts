import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { readBankConfig } from './bank.config';
import { BankService } from './bank.service';

@Injectable()
export class BankScheduler {
  private readonly logger = new Logger(BankScheduler.name);
  constructor(private readonly service: BankService) {}

  // Tres al día: muchos bancos admiten cuatro sin que estés delante y así queda una para pedirla a mano.
  @Cron('0 20 7,14,21 * * *', { timeZone: 'Europe/Madrid' })
  async read() {
    if (!readBankConfig()) return;
    try {
      await this.service.syncEveryone();
    } catch {
      this.logger.error('No se han podido leer los bancos.');
    }
  }
}
