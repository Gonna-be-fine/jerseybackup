import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { ArrayMaxSize, IsArray, IsOptional, IsString, MaxLength } from 'class-validator';

export class AiDesignPlanDto {
  @ApiProperty({ description: '设计需求，仅生成结构化设计方案，不生成图片或修改设计图层。', maxLength: 1000 })
  @IsString()
  @MaxLength(1000)
  prompt: string;

  @ApiPropertyOptional({ description: '现有模板类型，例如 basketball 或 jersey。', maxLength: 100 })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  productType?: string;

  @ApiPropertyOptional({ description: '必须出现在设计中的文字内容。', type: [String], maxItems: 12 })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(12)
  @IsString({ each: true })
  requiredTexts?: string[];
}
