import {
  IsArray,
  IsBoolean,
  IsIn,
  IsObject,
  IsOptional,
  IsString,
  MaxLength,
} from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class AiDesignDto {
  @ApiPropertyOptional({
    description: '设计工作流。concept：先生成 3 套概念图；legacy：直接生成传统设计结果。不传时默认为 legacy。',
    enum: ['concept', 'legacy'],
    example: 'concept',
    default: 'legacy',
  })
  @IsOptional()
  @IsIn(['concept', 'legacy'])
  workflow?: 'concept' | 'legacy';

  @ApiPropertyOptional({
    description: '选择概念阶段返回的某个方案 ID。仅在 workflow=concept 的第二次请求中填写。',
    maxLength: 100,
    example: '9a23c8a1-4a1d-4cc4-bdc2-6b0e7e1a5d22',
  })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  selectedConceptId?: string;

  @ApiProperty({
    description: '用户的设计需求。必填，最多 1000 个字符。选择概念时也需要传入（可沿用第一次请求的 prompt）。',
    maxLength: 1000,
    example: '设计一款黑金配色的篮球队服，整体风格未来、速度感强，胸前突出球队名称，侧面加入锐利的斜向分割线。',
  })
  @IsString()
  @MaxLength(1000)
  prompt: string;

  @ApiPropertyOptional({
    description: '是否额外生成可用作胸前徽章/装饰贴图的图像素材。仅影响 legacy 工作流。',
    type: Boolean,
    example: false,
    default: false,
  })
  @IsOptional()
  @IsBoolean()
  generateCustomDecal?: boolean;

  @ApiPropertyOptional({
    description: '设计会话 ID。首次 concept 请求可不传，服务端会生成并返回；后续选择方案时必须传回同一个值。重试首次请求时复用它可避免重复生成和扣费。',
    maxLength: 100,
    example: 'design-session-2026-12-02-001',
  })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  conversationId?: string;

  @ApiPropertyOptional({
    description: '产品类型（见 product-definitions）：basketball-jersey（别名 basketball / jersey）、basketball-pant（别名 pant / shorts）、basketball-suit（别名 suit）。产品由一个或多个部件组成；结果中 pieces / garmentSet 按部件返回，顶层字段仍是第一个设计的部件。未传时为 basketball-jersey。',
    maxLength: 100,
    example: 'basketball',
  })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  productType?: string;

  @ApiPropertyOptional({
    description: '本次要设计的部件 ID（jersey、pant…）。不传 = 产品的全部部件。其余部件保持不变，可通过 currentDocuments 作为参照。',
    type: [String],
    example: ['pant'],
  })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  pieces?: string[];

  @ApiPropertyOptional({
    description: '前端当前各部件的 V2 设计文档（key 为部件 ID）。未在 pieces 中的部件作为参照和保留内容；模板不匹配或格式错误的文档会被忽略。',
    type: 'object',
    additionalProperties: true,
  })
  @IsOptional()
  @IsObject()
  currentDocuments?: Record<string, unknown>;

  @ApiPropertyOptional({
    description: '按部件提供的编辑器上下文（key 为部件 ID）：availableColorParts / currentColors。未提供时，只有单部件产品使用顶层 availableColorParts / currentColors。',
    type: 'object',
    additionalProperties: true,
  })
  @IsOptional()
  @IsObject()
  pieceInputs?: Record<string, {
    availableColorParts?: Array<{ id: string; name?: string; color?: string }>;
    currentColors?: Record<string, string>;
  }>;

  @ApiPropertyOptional({
    description: '跟随部件（如套装裤子，参照上衣）的设计方式。agent：先按联动规则出底稿，再由 AI 设计款式；rules：只用联动规则，不额外调用模型。默认 agent。',
    enum: ['agent', 'rules'],
    default: 'agent',
  })
  @IsOptional()
  @IsIn(['agent', 'rules'])
  linkedDesign?: 'agent' | 'rules';

  @ApiPropertyOptional({
    description: '必须出现在设计中的球队名称、号码文字或其他指定文字。concept 工作流会将其加入方案的 requiredTexts。',
    maxLength: 100,
    example: 'SHARKS 23',
  })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  primaryText?: string;

  @ApiPropertyOptional({
    description: '前端当前支持修改的颜色区域列表。每项的 id 应使用模板真实区域 ID，例如 COLOUR_BASE、COLOUR_SECONDARY、COLOUR_PRIMARY、COLOUR_HEM。',
    type: 'array',
    items: {
      type: 'object',
      properties: {
        id: { type: 'string', example: 'COLOUR_BASE', description: '颜色区域 ID，必填' },
        name: { type: 'string', example: '基础色', description: '区域名称' },
        color: { type: 'string', example: '#111827', description: '当前颜色，HEX 格式' },
      },
      required: ['id'],
    },
    example: [
      { id: 'COLOUR_BASE', name: '基础色', color: '#111827' },
      { id: 'COLOUR_SECONDARY', name: '肩部与袖子', color: '#D4AF37' },
      { id: 'COLOUR_PRIMARY', name: '点缀色', color: '#FFFFFF' },
      { id: 'COLOUR_HEM', name: '下摆色', color: '#D4AF37' },
    ],
  })
  @IsOptional()
  @IsArray()
  availableColorParts?: Array<{
    id: string;
    name?: string;
    color?: string;
  }>;

  @ApiPropertyOptional({
    description: '前端当前球衣各颜色区域的颜色映射。key 为真实区域 ID，value 为 HEX 颜色。',
    type: 'object',
    additionalProperties: { type: 'string' },
    example: {
      COLOUR_BASE: '#111827',
      COLOUR_SECONDARY: '#D4AF37',
      COLOUR_PRIMARY: '#FFFFFF',
      COLOUR_HEM: '#D4AF37',
    },
  })
  @IsOptional()
  @IsObject()
  currentColors?: Record<string, string>;

  @ApiPropertyOptional({
    description: '前端可选的现有图案库。Agent 会参考这些图案进行推荐；没有图案库时可不传。',
    type: 'array',
    items: {
      type: 'object',
      properties: {
        id: { type: 'string', example: 'pattern-stripe-001', description: '图案 ID，必填' },
        name: { type: 'string', example: '速度斜纹' },
        category: { type: 'string', example: 'stripe' },
        keywords: { type: 'array', items: { type: 'string' }, example: ['速度感', '斜纹', '运动'] },
        url: { type: 'string', example: 'https://example.com/patterns/stripe.svg' },
      },
      required: ['id'],
    },
    example: [
      {
        id: 'pattern-stripe-001',
        name: '速度斜纹',
        category: 'stripe',
        keywords: ['速度感', '斜纹', '运动'],
        url: 'https://example.com/patterns/stripe.svg',
      },
    ],
  })
  @IsOptional()
  @IsArray()
  availablePatterns?: Array<{
    id: string;
    name?: string;
    category?: string;
    keywords?: string[];
    url?: string;
  }>;
}
