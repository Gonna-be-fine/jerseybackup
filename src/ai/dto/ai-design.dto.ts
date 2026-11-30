import {
  IsArray,
  IsBoolean,
  IsObject,
  IsOptional,
  IsIn,
  IsString,
  MaxLength,
} from 'class-validator';

export class AiDesignDto {
  /** Opt-in staged design workflow. Omitted requests keep the legacy response contract. */
  @IsOptional()
  @IsIn(['concept', 'legacy'])
  workflow?: 'concept' | 'legacy';

  /** Select one of the concepts previously returned for this conversation. */
  @IsOptional()
  @IsString()
  @MaxLength(100)
  selectedConceptId?: string;

  @IsString()
  @MaxLength(1000)
  prompt: string;

  @IsOptional()
  @IsBoolean()
  generateCustomDecal?: boolean;

  /** Stable conversation key for continuing a design session. */
  @IsOptional()
  @IsString()
  @MaxLength(100)
  conversationId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  productType?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  primaryText?: string;

  @IsOptional()
  @IsArray()
  availableColorParts?: Array<{
    id: string;
    name?: string;
    color?: string;
  }>;

  @IsOptional()
  @IsObject()
  currentColors?: Record<string, string>;

  @IsOptional()
  @IsArray()
  availablePatterns?: Array<{
    id: string;
    name?: string;
    category?: string;
    keywords?: string[];
    url?: string;
  }>;
}
