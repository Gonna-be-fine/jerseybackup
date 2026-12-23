import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsInt, IsObject, IsOptional, IsString, Matches, MaxLength, Min, MinLength } from 'class-validator';

/** One chat message: the backend decides edit / design / realize / concept / undo / chat. */
export class AiChatDto {
  @ApiPropertyOptional({ description: '会话 ID；不传 = 新建会话', maxLength: 40 })
  @IsOptional()
  @IsString()
  @MaxLength(40)
  conversationId?: string;

  @ApiProperty({ description: '产品类型（jersey / pant / suit 等，同 /ai/design）', example: 'suit', maxLength: 100 })
  @IsString()
  @MaxLength(100)
  productType: string;

  @ApiPropertyOptional({ description: '编辑器页面标识（路由 productId），刷新后按它找回最近的会话', maxLength: 120 })
  @IsOptional()
  @IsString()
  @MaxLength(120)
  productKey?: string;

  @ApiProperty({ description: '用户这一轮说的话', example: '上衣加一个可爱的小兔子 logo', maxLength: 1000 })
  @IsString()
  @MinLength(1)
  @MaxLength(1000)
  message: string;

  @ApiPropertyOptional({ description: '面板当前选中的部件（没提到部件时默认改它）', example: 'jersey', maxLength: 40 })
  @IsOptional()
  @IsString()
  @MaxLength(40)
  pieceId?: string;

  @ApiPropertyOptional({ description: '前端所基于的版本号；与服务端当前版本不一致时返回 409', example: 3 })
  @IsOptional()
  @IsInt()
  @Min(0)
  baseVersion?: number;

  @ApiPropertyOptional({ description: '前端各部件当前的 V2 文档（含画布上的手动调整）；和服务端不同时先存为"用户编辑"版本', type: 'object', additionalProperties: true })
  @IsOptional()
  @IsObject()
  clientDocuments?: Record<string, unknown>;

  @ApiPropertyOptional({ description: '各部件手动添加的文字/logo（只读上下文），key 为部件 ID', type: 'object', additionalProperties: true })
  @IsOptional()
  @IsObject()
  manualLayers?: Record<string, unknown>;

  @ApiPropertyOptional({ description: '新设计用的编辑器上下文：pieceInputs、availableColorParts、currentColors、availablePatterns、primaryText、generateCustomDecal', type: 'object', additionalProperties: true })
  @IsOptional()
  @IsObject()
  designContext?: Record<string, unknown>;

  @ApiPropertyOptional({ description: '参考图（data URL，PNG/JPG/WEBP）。带图 = 按图设计' })
  @IsOptional()
  @IsString()
  @MaxLength(20 * 1024 * 1024)
  @Matches(/^data:image\/(png|jpeg|webp);base64,/, { message: 'imageDataUrl 必须是 PNG / JPG / WEBP 的 data URL。' })
  imageDataUrl?: string;

  @ApiPropertyOptional({ description: '选择的参考方案 ID（点"就按这个做"）', maxLength: 100 })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  selectedConceptId?: string;

  /** Internal resume context populated by DesignChatService; never supplied by clients. */
  referenceImageUrl?: string;
  referenceTaskPrompt?: string;
  referenceVisualAnalysis?: unknown;
  referenceCompiled?: unknown;
  referenceShortsCompiled?: unknown;
  analysisFocus?: string;

  @ApiPropertyOptional({ description: '前端生成的消息 ID，重复提交返回同一结果', maxLength: 64 })
  @IsOptional()
  @IsString()
  @MaxLength(64)
  clientMessageId?: string;
}

export class AiRevertDto {
  @ApiProperty({ description: '要回到的版本号', example: 2 })
  @IsInt()
  @Min(1)
  version: number;
}
