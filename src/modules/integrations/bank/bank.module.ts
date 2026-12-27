import { Module } from '@nestjs/common';
import { PrismaModule } from '../../../common/prisma/prisma.module';
import { VidaIntegrationGuard } from '../vida/vida-integration.guard';
import { VidaIntegrationModule } from '../vida/vida-integration.module';
import { BankCallbackController, BankController } from './bank.controller';
import { BankScheduler } from './bank.scheduler';
import { BankService } from './bank.service';
import { EnableBankingClient } from './enable-banking.client';

@Module({
  imports: [PrismaModule, VidaIntegrationModule],
  controllers: [BankController, BankCallbackController],
  providers: [BankService, BankScheduler, EnableBankingClient, VidaIntegrationGuard],
})
export class BankModule {}
