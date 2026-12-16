-- El nombre de una inversión debe ser único por usuario SOLO entre las activas (active = true).
-- Antes el índice era único también para las eliminadas (active = false), que las listas ocultan: no se podía volver
-- a crear una inversión con el nombre de una eliminada y la API respondía 500 (P2002).
--
-- Un índice único parcial no se puede expresar en schema.prisma: aquí se declara solo un índice normal
-- (@@index([userId, name])) y el único parcial vive en esta migración. Un `prisma db push` lo eliminaría
-- (la app sigue protegida por la comprobación de InvestmentsService.assertAssetNameFree).
--
-- Idempotente (IF [NOT] EXISTS): se puede haber aplicado a mano antes de que `prisma migrate deploy` la registre.

-- DropIndex
DROP INDEX IF EXISTS "InvestmentAsset_userId_name_key";

-- CreateIndex (normal, para las búsquedas por usuario y nombre)
CREATE INDEX IF NOT EXISTS "InvestmentAsset_userId_name_idx" ON "InvestmentAsset"("userId", "name");

-- CreateIndex (único solo entre activas)
CREATE UNIQUE INDEX IF NOT EXISTS "InvestmentAsset_userId_name_active_key" ON "InvestmentAsset"("userId", "name") WHERE "active" = true;
