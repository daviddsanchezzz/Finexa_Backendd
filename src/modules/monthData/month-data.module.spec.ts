import { Test } from '@nestjs/testing';
import { PrismaService } from '../../common/prisma/prisma.service';
import { MonthDataModule } from './month-data.module';
import { MonthDataService } from './month-data.service';

describe('MonthDataModule (grafo real de módulos)', () => {
  it('resuelve las dependencias de MonthDataService, incluido InvestmentsService', async () => {
    const mod = await Test.createTestingModule({ imports: [MonthDataModule] })
      .overrideProvider(PrismaService)
      .useValue({})
      .compile();
    expect(mod.get(MonthDataService)).toBeDefined();
  }, 60000);
});
