import { ApiProperty } from '@nestjs/swagger';
import { IsOptional, IsString, MaxLength } from 'class-validator';

export class AiPanelImageDto {
  @ApiProperty({
    description: '要生成的独立 2D 印花图案描述，不包含服装或产品效果图。',
    maxLength: 1000,
    example: 'flat 2D electric blue and silver angular speed graphics, abstract full-bleed artwork',
  })
  @IsString()
  @MaxLength(1000)
  prompt: string;

  @ApiProperty({
    description: '现有模板中的物理区域 ID。后端会根据真实模板校验区域及边界。',
    example: 'FRONT_BODY',
    maxLength: 80,
  })
  @IsString()
  @MaxLength(80)
  targetRegion: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  productType?: string;
}
