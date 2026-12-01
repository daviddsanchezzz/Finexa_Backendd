// src/reports/reports.module.ts
import { Module } from '@nestjs/common';
import { ReportsController } from './reports.controller';
import { ReportsService } from './reports.service';
import { PdfService } from './pdf.service';
import { PrismaService } from 'src/common/prisma/prisma.service';
import { MonthDataModule } from '../monthData/month-data.module';

@Module({
  // MonthDataService se importa del módulo que lo exporta (con sus dependencias), no se vuelve a declarar aquí.
  imports: [MonthDataModule],
  controllers: [ReportsController],
  providers: [ReportsService, PdfService, PrismaService],
})
export class ReportsModule {}
