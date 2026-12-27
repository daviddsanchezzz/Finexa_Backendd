-- Aportaciones externas: dinero que entra en una inversión sin salir de una cuenta del usuario (p. ej. lo que aporta su
-- empresa). Cuentan como capital aportado para la rentabilidad, pero no como ahorro, gasto ni resultado.
-- Solo añade columnas con valor por defecto: las filas existentes no cambian y el backend anterior sigue funcionando.
ALTER TABLE "InvestmentOperation" ADD COLUMN IF NOT EXISTS "isExternal" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "InvestmentAsset" ADD COLUMN IF NOT EXISTS "initialIsExternal" BOOLEAN NOT NULL DEFAULT false;
