import { Test } from '@nestjs/testing';
import { PrismaService } from '../../../common/prisma/prisma.service';
import { McpModule } from './mcp.module';
import { McpService } from './mcp.service';

describe('McpModule (grafo real de módulos)', () => {
  it('resuelve todas las dependencias de McpService', async () => {
    const mod = await Test.createTestingModule({ imports: [McpModule] })
      .overrideProvider(PrismaService)
      .useValue({})
      .compile();
    expect(mod.get(McpService)).toBeDefined();
  }, 60000);
});
