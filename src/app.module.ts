import { Module } from '@nestjs/common';
import { PrismaModule } from './common/prisma/prisma.module';
import { UserModule } from './modules/users/user.module';
import { AuthModule } from './modules/auth/auth.module';
import { WalletsModule } from './modules/wallets/wallets.module';
import { BudgetsModule } from './modules/budgets/budgets.module';
import { DashboardModule } from './modules/dashboard/dashboard.module';
import { CategoriesModule } from './modules/categories/categories.module';
import { TransactionsModule } from './modules/transactions/transactions.module';
import { SubcategoriesModule } from './modules/categories/subcategories/subcategories.module';
import { MonthDataModule } from './modules/monthData/month-data.module';
import { VidaIntegrationModule } from './modules/integrations/vida/vida-integration.module';
import { BankModule } from './modules/integrations/bank/bank.module';
import { ScheduleModule } from '@nestjs/schedule';
import { DebtsModule } from './modules/debts/debts.module';
import { TripsModule } from './modules/trips/trips.module';
import { InvestmentsModule } from './modules/investments/investments.module';
import { ReportsModule } from './modules/reports/reports.module';
import { AllocationPlanModule } from './modules/monthly-allocations/monthly-allocations.module';
import { HealthModule } from './modules/health/health.module';
import { FinancialHealthModule } from './modules/financial-health/financial-health.module';
import { ProjectsModule } from './modules/projects/projects.module';
import { NotificationsModule } from './modules/notifications/notifications.module';
import { WorldModule } from './modules/world/world.module';
import { FriendsModule } from './modules/friends/friends.module';
import { GoalsModule } from './modules/goals/goals.module';
import { McpModule } from './modules/integrations/mcp/mcp.module';
import { WidgetIntegrationModule } from './modules/integrations/widget/widget-integration.module';
import { CurrencyModule } from './modules/currency/currency.module';

@Module({
  imports: [PrismaModule, HealthModule, FinancialHealthModule, UserModule, AllocationPlanModule, ReportsModule, TripsModule, InvestmentsModule, ProjectsModule, DebtsModule, AuthModule, WalletsModule, BudgetsModule,
    DashboardModule, CategoriesModule, TransactionsModule, SubcategoriesModule, MonthDataModule, VidaIntegrationModule, BankModule,
    NotificationsModule, WorldModule, FriendsModule, GoalsModule, CurrencyModule, McpModule, WidgetIntegrationModule, ScheduleModule.forRoot()],
})
export class AppModule {}
