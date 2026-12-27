import { ArrayMaxSize, ArrayMinSize, IsArray, IsIn, IsInt, IsOptional, IsString, Matches, MaxLength, MinLength } from 'class-validator';

export class BankConnectDto {
  @IsString() @MinLength(2) @MaxLength(80) bank: string;
  @IsOptional() @Matches(/^[A-Z]{2}$/) country?: string;
}
export class BankWalletDto {
  @IsOptional() @IsInt() walletId?: number | null;
}
/** Lo único que se puede hacer con una propuesta: quitarla de la lista o recuperarla. */
export class BankProposalDto {
  @IsIn(['dismissed', 'pending']) status: 'dismissed' | 'pending';
  @IsOptional() @IsInt() also?: number;
}
export class BankProposalsDto {
  @IsIn(['dismissed', 'pending']) status: 'dismissed' | 'pending';
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(1000) @IsInt({ each: true }) ids: number[];
}

export class BankVisitorDto {
  @IsOptional() @IsString() @MaxLength(100) ip?: string;
  @IsOptional() @IsString() @MaxLength(600) agent?: string;
}
