// src/investments/dto/buy-asset.dto.ts
import { IsBoolean, IsNumber, IsOptional, IsString, ValidateIf } from 'class-validator';

export class BuyAssetDto {
  @IsNumber()
  amount: number; // dinero que sale del cash (neto)

  // Aportación externa (p. ej. de la empresa): no sale de ninguna cuenta del usuario.
  @IsOptional()
  @IsBoolean()
  isExternal?: boolean;

  @ValidateIf((dto: BuyAssetDto) => dto.isExternal !== true)
  @IsNumber()
  fromWalletId?: number; // cash wallet; obligatoria salvo en aportaciones externas

  @IsOptional()
  @IsNumber()
  toWalletId?: number; // investment wallet (opcional)

  @IsOptional()
  @IsNumber()
  fee?: number;

  @IsOptional()
  @IsNumber()
  quantity?: number;

  @IsOptional()
  @IsString()
  date?: string;

  @IsOptional()
  @IsString()
  description?: string;
}
