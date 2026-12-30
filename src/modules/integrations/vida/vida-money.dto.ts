import { IsIn, IsInt, IsISO8601, IsNumber, IsOptional, IsPositive, IsString, Max, MaxLength } from 'class-validator';

/** Un movimiento tal como lo manda miVida. El importe siempre es positivo: el tipo dice hacia dónde va. */
export class VidaMovementDto {
  @IsIn(['income', 'expense', 'transfer']) type: 'income' | 'expense' | 'transfer';
  @IsNumber({ maxDecimalPlaces: 2 }) @IsPositive() @Max(1_000_000) amount: number;
  @IsISO8601() date: string;
  @IsOptional() @IsString() @MaxLength(200) description?: string;
  @IsOptional() @IsInt() walletId?: number | null;
  @IsOptional() @IsInt() fromWalletId?: number | null;
  @IsOptional() @IsInt() toWalletId?: number | null;
  @IsOptional() @IsInt() categoryId?: number | null;
  @IsOptional() @IsInt() subcategoryId?: number | null;
  /** Solo si la subcategoría es de un viaje. Sin esto, al corregir se queda como estaba. */
  @IsOptional() @IsIn(['accommodation', 'transport_local', 'food', 'activities', 'leisure', 'shopping', 'other']) tripExpenseCategory?: string;
}
