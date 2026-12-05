import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsOptional, IsString, MaxLength } from 'class-validator';

export class AiPanelImageDto {
  @ApiProperty({
    description: '要生成的球衣图案素材描述。只生成独立平面图案，不生成球衣、模特、文字或产品效果图。',
    maxLength: 1000,
    example: 'electric blue and silver angular speed streaks, premium sportswear graphic, dark navy accents',
  })
  @IsString()
  @MaxLength(1000)
  prompt: string;

  @ApiProperty({
    description: '要裁剪应用的现有模板板片 ID。',
    enum: ['FRONT_BODY', 'BACK_BODY', 'LEFT_SLEEVE', 'RIGHT_SLEEVE'],
    example: 'FRONT_BODY',
  })
  @IsString()
  @IsIn(['FRONT_BODY', 'BACK_BODY', 'LEFT_SLEEVE', 'RIGHT_SLEEVE'])
  targetRegion: string;

  @ApiPropertyOptional({
    description: '生成图片宽高比，默认 1:1。',
    enum: ['1:1', '3:4', '4:3', '16:9', '9:16'],
    default: '1:1',
  })
  @IsOptional()
  @IsString()
  @IsIn(['1:1', '3:4', '4:3', '16:9', '9:16'])
  aspectRatio?: string;
}
