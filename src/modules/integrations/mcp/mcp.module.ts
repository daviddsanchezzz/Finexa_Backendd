import { Module } from '@nestjs/common';
import { PrismaModule } from '../../../common/prisma/prisma.module';
import { TripsModule } from '../../trips/trips.module';
import { WorldModule } from '../../world/world.module';
import { McpController } from './mcp.controller';
import { OauthController } from './oauth.controller';
import { McpGuard } from './mcp.guard';
import { McpService } from './mcp.service';

@Module({
  imports: [PrismaModule, TripsModule, WorldModule],
  controllers: [McpController, OauthController],
  providers: [McpService, McpGuard],
  exports: [McpService],
})
export class McpModule {}
