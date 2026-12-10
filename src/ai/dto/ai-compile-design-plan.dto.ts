import { ApiProperty } from '@nestjs/swagger';
import { IsObject, IsString, MaxLength } from 'class-validator';
import type { GarmentDesignPlan } from '../../agent/schemas/garment-design-plan.schema';

export class AiCompileDesignPlanDto {
  @ApiProperty({ description: '由 /design-plan 返回的 GarmentDesignPlan。' })
  @IsObject()
  plan: GarmentDesignPlan;

  @ApiProperty({ description: '生成方案时使用的模板类型，例如 basketball。', maxLength: 100 })
  @IsString()
  @MaxLength(100)
  productType: string;
}
