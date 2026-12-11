import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsObject, IsOptional, IsString, MaxLength } from 'class-validator';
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
}
