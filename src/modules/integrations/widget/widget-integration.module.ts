import { Module } from '@nestjs/common';
import { PrismaModule } from '../../../common/prisma/prisma.module';
import { VidaIntegrationModule } from '../vida/vida-integration.module';
import { WidgetIntegrationController } from './widget-integration.controller';
import { WidgetIntegrationGuard } from './widget-integration.guard';
import { WidgetIntegrationService } from './widget-integration.service';

@Module({
  imports: [PrismaModule, VidaIntegrationModule],
  controllers: [WidgetIntegrationController],
  providers: [WidgetIntegrationService, WidgetIntegrationGuard],
})
export class WidgetIntegrationModule {}
