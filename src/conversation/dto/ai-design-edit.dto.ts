import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsIn,
  IsObject,
  IsOptional,
  IsString,
  MaxLength,
  MinLength,
  ValidateNested,
} from 'class-validator';

export class DesignEditHistoryItemDto {
  @ApiProperty({ enum: ['user', 'assistant'] })
  @IsIn(['user', 'assistant'])
  role: 'user' | 'assistant';

  @ApiProperty({ maxLength: 2000 })
  @IsString()
  @MaxLength(2000)
  content: string;
}

export class ManualLayerDto {
  @ApiProperty({ enum: ['text', 'logo'] })
  @IsIn(['text', 'logo'])
  kind: 'text' | 'logo';

  @ApiPropertyOptional({ maxLength: 80 })
  @IsOptional()
  @IsString()
  @MaxLength(80)
  text?: string;

  @ApiPropertyOptional({ maxLength: 80, nullable: true })
  @IsOptional()
  @IsString()
  @MaxLength(80)
  regionId?: string | null;

  @ApiPropertyOptional({ maxLength: 80 })
  @IsOptional()
  @IsString()
  @MaxLength(80)
  name?: string;
}

/** One conversational edit of one garment piece ("上衣加一个兔子 logo"). */
export class AiDesignEditDto {
  @ApiProperty({ description: '用户这一轮说的话', example: '上衣胸口加一个可爱的小兔子 logo', maxLength: 1000 })
  @IsString()
  @MinLength(1)
  @MaxLength(1000)
  message: string;

  @ApiPropertyOptional({ description: '产品类型（同 /ai/design）：jersey / pant / suit 等', example: 'suit', maxLength: 100 })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  productType?: string;

  @ApiPropertyOptional({ description: '要修改的部件 ID（jersey / pant），不传 = 产品的第一个部件', example: 'jersey', maxLength: 40 })
  @IsOptional()
  @IsString()
  @MaxLength(40)
  pieceId?: string;

  @ApiProperty({ description: '该部件当前的 V2 设计文档（designDocumentV2）', type: 'object', additionalProperties: true })
  @IsObject()
  document: Record<string, unknown>;

  @ApiPropertyOptional({ description: '上一轮改过的图层 ID（"再密一点""它换个颜色"默认指它们）', type: [String] })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(40)
  @IsString({ each: true })
  focusLayerIds?: string[];

  @ApiPropertyOptional({ description: '最近几轮对话（只作上下文）', type: [DesignEditHistoryItemDto] })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @ValidateNested({ each: true })
  @Type(() => DesignEditHistoryItemDto)
  history?: DesignEditHistoryItemDto[];

  @ApiPropertyOptional({ description: '用户在编辑器里手动加的文字/logo（不在 AI 文档里，AI 只读，不会修改）', type: [ManualLayerDto] })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(40)
  @ValidateNested({ each: true })
  @Type(() => ManualLayerDto)
  manualLayers?: ManualLayerDto[];

  @ApiPropertyOptional({ description: '会话 ID（仅用于审计关联，会话表接入前可不传）', maxLength: 100 })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  conversationId?: string;
}
