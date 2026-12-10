import { ApiProperty } from '@nestjs/swagger';
import { IsObject, IsString, MaxLength } from 'class-validator';
import type { GarmentDesignPlan } from '../../agent/schemas/garment-design-plan.schema';

export class AiGarmentRenderPlanDto {
  @ApiProperty({ description: '由 /design-plan 返回的完整结构化设计方案。' })
  @IsObject()
  plan: GarmentDesignPlan;

  @ApiProperty({ description: '模板类型，例如 basketball。', maxLength: 80 })
  @IsString()
  @MaxLength(80)
  productType: string;
}
