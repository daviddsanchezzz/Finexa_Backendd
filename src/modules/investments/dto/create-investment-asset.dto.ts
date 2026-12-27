import { IsBoolean, IsEnum, IsNumber, IsOptional, IsString, MaxLength, Min} from 'class-validator';

export enum InvestmentAssetType {
  crypto = 'crypto',
  etf = 'etf',
  stock = 'stock',
  fund = 'fund',
  custom = 'custom',
}

export enum InvestmentRiskType {
fixed_income =   'fixed_income',
  variable_income = 'variable_income',
}

export class CreateInvestmentAssetDto {
  @IsString()
  @MaxLength(80)
  name: string;

  // Opcional: la app manda null/vacío si no hay descripción (el servicio ya guarda null en ese caso).
  @IsOptional()
  @IsString()
  @MaxLength(120)
  description?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(24)
  abbreviation?: string;

  @IsOptional()
  @IsString()
  @MaxLength(32)
  identificator?: string;

  @IsOptional()
  @IsNumber()
  @Min(0)
  quantity?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  initialInvested?: number;

  // Lo aportado previamente lo puso un tercero (p. ej. la empresa).
  @IsOptional()
  @IsBoolean()
  initialIsExternal?: boolean;


  @IsOptional()
  @IsEnum(InvestmentAssetType)
  type?: InvestmentAssetType;

  @IsOptional()
  @IsEnum(InvestmentRiskType)
  riskType?: InvestmentRiskType;


  @IsOptional()
  @IsString()
  @MaxLength(8)
  currency?: string; // default EUR si no viene

  @IsOptional()
  @IsString()
  @MaxLength(32)
  provider?: string;

  @IsOptional()
  @IsString()
  @MaxLength(400)
  metadataUrl?: string;
}
