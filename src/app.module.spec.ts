import { Test } from '@nestjs/testing';
import { PrismaService } from './common/prisma/prisma.service';

// El render de PDF (react-pdf, ESM) no es relevante para comprobar la inyección de dependencias.
jest.mock('./modules/reports/pdf.service', () => ({ PdfService: class PdfService {} }), { virtual: true });
jest.mock('@react-pdf/renderer', () => ({}), { virtual: true });

import { AppModule } from './app.module';

// Una dependencia nueva en un servicio compartido que algún módulo declara a mano rompe el arranque en producción
// aunque los tests unitarios pasen. Este test compila TODO el grafo de módulos (sin base de datos) para detectarlo.
describe('AppModule (grafo completo de módulos)', () => {
  it('resuelve todas las dependencias de todos los módulos', async () => {
    process.env.JWT_SECRET = process.env.JWT_SECRET || 'secreto-solo-para-tests';
    const mod = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(PrismaService)
      .useValue({})
      .compile();
    expect(mod).toBeDefined();
  }, 120000);
});
