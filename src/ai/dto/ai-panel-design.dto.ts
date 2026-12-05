import { ApiProperty } from '@nestjs/swagger';
import { IsString, MaxLength } from 'class-validator';

export class AiPanelDesignDto {
  @ApiProperty({
    description: '用户对整件球衣图案设计的自然语言描述。Agent 会根据模板可用板片自动拆分区域任务。',
    maxLength: 1000,
    example: '黑金未来科技风，前片做速度感斜向图形，后片使用低对比暗纹，左右袖增加简洁金色装饰。',
  })
  @IsString()
  @MaxLength(1000)
  prompt: string;
}
