import { IsObject, IsOptional, IsString, MaxLength } from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class AiDesignVisualReviewDto {
  @ApiProperty({ description: '前端 Fabric 画布导出的 PNG/JPEG Data URL（单张不超过 5MB）。' })
  @IsString()
  @MaxLength(7500000)
  previewImage: string;

  @ApiProperty({ description: '当前设计文档。' })
  @IsObject()
  designDocument: Record<string, any>;

  @ApiProperty({ description: '当前产品类型，例如 jersey。', example: 'jersey' })
  @IsString()
  @MaxLength(100)
  productType: string;

  @ApiPropertyOptional({ description: '客户原始设计需求。', maxLength: 1000 })
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  prompt?: string;
}
