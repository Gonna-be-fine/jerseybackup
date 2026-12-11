import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { ArrayMaxSize, IsArray, IsObject, IsOptional, IsString, MaxLength } from 'class-validator';
import type { GarmentDesignPlan } from '../../agent/schemas/garment-design-plan.schema';

export class AiGenerateDesignPlanAssetsDto {
  @ApiProperty({ description: '由 /ai/design-plan 返回的 GarmentDesignPlan。' })
  @IsObject()
  plan: GarmentDesignPlan;

  @ApiPropertyOptional({ description: '模板类型；默认使用 plan.productType。', maxLength: 100 })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  productType?: string;

  @ApiPropertyOptional({
    description: '本次请求前已经成功生成的素材 ID；这些素材会被跳过，避免重复扣费。',
    type: [String],
    maxItems: 64,
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(64)
  @IsString({ each: true })
  completedAssetIds?: string[];
}
