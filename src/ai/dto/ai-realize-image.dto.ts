import {
  IsArray,
  IsBoolean,
  IsObject,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
} from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

/**
 * "就按这张图做": rebuild an arbitrary reference image (uploaded by the user,
 * or a preview generated earlier) as an editable jersey design.
 */
export class AiRealizeImageDto {
  @ApiPropertyOptional({
    description: '参考图片，data URL 格式（PNG / JPG / WEBP）；重试时可使用已保存的参考图地址。',
    example: 'data:image/png;base64,iVBORw0KGgo...',
  })
  @IsOptional()
  @IsString()
  @MaxLength(20 * 1024 * 1024)
  @Matches(/^data:image\/(png|jpeg|webp);base64,/, {
    message: 'imageDataUrl 必须是 PNG / JPG / WEBP 的 data URL。',
  })
  imageDataUrl?: string;

  /** Internal-only resume fields supplied by DesignChatService. */
  referenceImageUrl?: string;
  visualAnalysis?: unknown;
  compiledAnalysis?: unknown;
  shortsCompiledAnalysis?: unknown;
  /** Extra focus from a follow-up chat message, appended to the vision prompt. */
  analysisFocus?: string;

  @ApiPropertyOptional({
    description: '可选的补充说明，例如“参考快船队主场球衣”。只作为 Agent 的背景信息，不会覆盖图片内容。',
    maxLength: 1000,
  })
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  prompt?: string;

  @ApiPropertyOptional({ description: '产品类型（同 /ai/design）：jersey / pant / suit，或 basketball-jersey / basketball-pant / basketball-suit。', example: 'jersey', maxLength: 100 })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  productType?: string;

  @ApiPropertyOptional({ description: '本次还原的部件 ID（jersey、pant…）。不传 = 产品的全部部件。', type: [String], example: ['pant'] })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  pieces?: string[];

  @ApiPropertyOptional({ description: '前端当前各部件的 V2 设计文档（key 为部件 ID），未还原的部件保留并作为参照。', type: 'object', additionalProperties: true })
  @IsOptional()
  @IsObject()
  currentDocuments?: Record<string, unknown>;

  @ApiPropertyOptional({ description: '按部件提供的编辑器颜色上下文（key 为部件 ID）。', type: 'object', additionalProperties: true })
  @IsOptional()
  @IsObject()
  pieceInputs?: Record<string, {
    availableColorParts?: Array<{ id: string; name?: string; color?: string }>;
    currentColors?: Record<string, string>;
  }>;

  @ApiPropertyOptional({ description: '需要加到设计里的文字（队名/号码）。不传则不加文字。', maxLength: 100 })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  primaryText?: string;

  @ApiPropertyOptional({
    description: '只做视觉解析和编译，不调用设计 Agent、不生成图片、不扣积分。用于单独测试“看图拆解”的准确度。',
    default: false,
  })
  @IsOptional()
  @IsBoolean()
  analysisOnly?: boolean;

  @ApiPropertyOptional({
    description: '跳过复杂图案（迷彩、大理石等）的图片生成，只还原矢量部分。没有 ComfyUI 时可以打开。',
    default: false,
  })
  @IsOptional()
  @IsBoolean()
  skipArtwork?: boolean;

  @ApiPropertyOptional({
    description: '前端当前可修改的颜色区域。',
    type: 'array',
    items: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '颜色区域 ID，必填' },
        name: { type: 'string', description: '区域名称' },
        color: { type: 'string', description: '当前颜色，HEX 格式' },
      },
      required: ['id'],
    },
  })
  @IsOptional()
  @IsArray()
  availableColorParts?: Array<{ id: string; name?: string; color?: string }>;

  @ApiPropertyOptional({
    description: '前端当前各颜色区域的颜色。key 为区域 ID，value 为 HEX 颜色。',
    type: 'object',
    additionalProperties: { type: 'string' },
  })
  @IsOptional()
  @IsObject()
  currentColors?: Record<string, string>;
}
