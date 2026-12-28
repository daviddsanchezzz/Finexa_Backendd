import { Module } from '@nestjs/common';
import { PrismaModule } from '../../../common/prisma/prisma.module';
import { DashboardModule } from '../../dashboard/dashboard.module';
import { InvestmentsModule } from '../../investments/investments.module';
import { BudgetsModule } from '../../budgets/budgets.module';
import { GoalsModule } from '../../goals/goals.module';
import { DebtsModule } from '../../debts/debts.module';
import { MonthDataModule } from '../../monthData/month-data.module';
import { VidaIntegrationController } from './vida-integration.controller';
import { VidaIntegrationGuard } from './vida-integration.guard';
import { VidaIntegrationService } from './vida-integration.service';
import { VidaTripsController } from './vida-trips.controller';
import { VidaMoneyController } from './vida-money.controller';
import { VidaMoneyService } from './vida-money.service';
import { VidaPortfolioService } from './vida-portfolio.service';
import { TransactionsModule } from '../../transactions/transactions.module';
import { McpModule } from '../mcp/mcp.module';

@Module({
  imports: [PrismaModule, DashboardModule, InvestmentsModule, BudgetsModule, GoalsModule, DebtsModule, MonthDataModule, TransactionsModule, McpModule],
  controllers: [VidaIntegrationController, VidaTripsController, VidaMoneyController],
  providers: [VidaIntegrationService, VidaMoneyService, VidaPortfolioService, VidaIntegrationGuard],
  exports: [VidaIntegrationService],
})
export class VidaIntegrationModule {}
