import {
  Body,
  Controller,
  Get,
  Post,
  Request,
  UseGuards,
  UnauthorizedException,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiBody,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { AiService } from './ai.service';
import { AiDesignDto } from './dto/ai-design.dto';
import { AiDesignPlanDto } from './dto/ai-design-plan.dto';
import { AiGenerateDesignPlanAssetsDto } from './dto/ai-generate-design-plan-assets.dto';
import { AiLogoDto } from './dto/ai-logo.dto';
import { AiModelPreviewDto } from './dto/ai-model-preview.dto';
import { AiPatternGenerateDto } from './dto/ai-pattern-generate.dto';
import { AiPanelImageDto } from './dto/ai-panel-image.dto';
import { AiPanelDesignDto } from './dto/ai-panel-design.dto';
import { AiRealizeImageDto } from './dto/ai-realize-image.dto';
import { getTypographyCatalog } from './config/typography.catalog';

@ApiTags('AI')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('ai')
export class AiController {
  constructor(private readonly aiService: AiService) {}

  @Get('typography')
  @ApiOperation({
    summary: '获取 AI 文字排版能力目录',
    description: '返回系统支持的字体清单及文字属性约束。前端后续可在初始化时获取并缓存，无需在每次 AI 设计请求中重复传递。',
  })
  getTypography() {
    return getTypographyCatalog();
  }

  @Post('design-plan')
  @ApiOperation({
    summary: '生成结构化服装设计方案（仅规划）',
    description: '只调用智谱生成设计方案并进行独立设计评审，不生成图片、不调用设计修改工具、不扣除积分，也不修改现有 /design 工作流。',
  })
  generateGarmentDesignPlan(@Body() dto: AiDesignPlanDto) {
    return this.aiService.generateGarmentDesignPlan(dto);
  }

  @Post('design-plan/generate-assets')
  @ApiOperation({
    summary: '根据结构化服装设计方案直接生成所需素材',
    description: '直接读取 GarmentDesignPlan 中的 Panel Image、Pattern 和 Decal 元素，顺序调用对应生成器；不进行二次 LLM 编译。',
  })
  generateGarmentDesignPlanAssets(@Request() req, @Body() dto: AiGenerateDesignPlanAssetsDto) {
    return this.aiService.generateGarmentDesignPlanAssets(this.getAuthenticatedUserId(req), dto);
  }

  @Post('design')
  @ApiOperation({
    summary: 'AI 球衣设计',
    description: [
      '支持两种工作流：',
      '1. concept：第一次请求生成 3 套差异化概念方案；第二次请求提交 conversationId + selectedConceptId 选择方案。',
      '2. legacy：直接生成传统设计结果。不传 workflow 时默认使用 legacy。',
      '',
      '需要登录，在 Swagger 右上角 Authorize 中填写 access_token（不需要手动添加 Bearer 前缀）。',
      'concept 首次请求成功后，请保存响应中的 result.conversationId 和 result.concepts[].id；选择方案时将它们分别作为 conversationId 和 selectedConceptId 传回。',
      'prompt 在两种请求中都是必填字段。可选的 availableColorParts、currentColors、availablePatterns 用于提供前端当前模板/颜色/图案信息。',
    ].join('\n'),
  })
  @ApiBody({
    type: AiDesignDto,
    examples: {
      generateConcepts: {
        summary: '① 第一次请求：生成 3 套概念方案',
        description: 'workflow=concept，selectedConceptId 不传。首次 conversationId 可省略。',
        value: {
          workflow: 'concept',
          prompt: '设计一款黑金配色的篮球队服，整体风格未来、速度感强，胸前突出球队名称，侧面加入锐利的斜向分割线。',
          productType: 'basketball',
          primaryText: 'SHARKS 23',
          availableColorParts: [
            { id: 'COLOUR_BASE', name: '基础色', color: '#111827' },
            { id: 'COLOUR_SECONDARY', name: '肩部与袖子', color: '#D4AF37' },
            { id: 'COLOUR_PRIMARY', name: '点缀色', color: '#FFFFFF' },
            { id: 'COLOUR_HEM', name: '下摆色', color: '#D4AF37' },
          ],
          currentColors: {
            COLOUR_BASE: '#111827',
            COLOUR_SECONDARY: '#D4AF37',
            COLOUR_PRIMARY: '#FFFFFF',
            COLOUR_HEM: '#D4AF37',
          },
          availablePatterns: [
            {
              id: 'pattern-stripe-001',
              name: '速度斜纹',
              category: 'stripe',
              keywords: ['速度感', '斜纹', '运动'],
              url: 'https://example.com/patterns/stripe.svg',
            },
          ],
        },
      },
      selectConcept: {
        summary: '② 第二次请求：选择其中一套方案',
        description: '将第一次响应中的 result.conversationId 和 result.concepts[n].id 原样填入。',
        value: {
          workflow: 'concept',
          prompt: '设计一款黑金配色的篮球队服，整体风格未来、速度感强，胸前突出球队名称，侧面加入锐利的斜向分割线。',
          productType: 'basketball',
          conversationId: '替换为第一次响应的 result.conversationId',
          selectedConceptId: '替换为第一次响应中所选方案的 id',
        },
      },
      legacyDesign: {
        summary: '传统模式：直接生成设计结果',
        description: 'workflow=legacy，或直接省略 workflow。generateCustomDecal=true 时尝试生成额外徽章图像。',
        value: {
          workflow: 'legacy',
          prompt: '设计一款红黑配色的足球队服，采用速度感斜纹和肩部拼接，整体简洁有力量感。',
          productType: 'football',
          primaryText: 'DRAGONS 10',
          generateCustomDecal: false,
          availableColorParts: [
            { id: 'COLOUR_BASE', name: '基础色', color: '#B91C1C' },
            { id: 'COLOUR_SECONDARY', name: '肩部与袖子', color: '#111111' },
          ],
          currentColors: {
            COLOUR_BASE: '#B91C1C',
            COLOUR_SECONDARY: '#111111',
          },
        },
      },
    },
  })
  generateDesign(@Request() req, @Body() dto: AiDesignDto) {
    return this.aiService.generateDesign(this.getAuthenticatedUserId(req), dto);
  }

  @Post('realize-image')
  @ApiOperation({
    summary: '按参考图还原可编辑球衣（就按这个做）',
    description: [
      '上传任意参考图（商品平铺图或穿着照片），视觉解析 → 编译成图形库调用 → 设计 Agent 落地 → 复杂图案走图片生成。',
      'analysisOnly=true 时只做视觉解析和编译，不调用 Agent、不扣积分；skipArtwork=true 时跳过复杂图案的图片生成。',
      '返回 design / designDocument，以及 visualAnalysis、compiled、timings 等中间结果，便于评估还原质量。',
    ].join('\n'),
  })
  realizeReferenceImage(@Request() req, @Body() dto: AiRealizeImageDto) {
    return this.aiService.realizeReferenceImage(this.getAuthenticatedUserId(req), dto);
  }

  @Post('panel-design')
  generatePanelDesign(@Request() req, @Body() dto: AiPanelDesignDto) {
    return this.aiService.generatePanelDesign(this.getAuthenticatedUserId(req), dto);
  }

  @Post('panel-image')
  generatePanelImage(@Request() req, @Body() dto: AiPanelImageDto) {
    return this.aiService.generatePanelImage(this.getAuthenticatedUserId(req), dto);
  }

  @Post('patterns/generate')
  generatePattern(@Request() req, @Body() dto: AiPatternGenerateDto) {
    return this.aiService.generatePattern(this.getAuthenticatedUserId(req), dto);
  }

  @Post('logo')
  generateLogo(@Request() req, @Body() dto: AiLogoDto) {
    return this.aiService.generateLogo(this.getAuthenticatedUserId(req), dto);
  }

  @Post('model-preview')
  generateModelPreview(@Request() req, @Body() dto: AiModelPreviewDto) {
    return this.aiService.generateModelPreview(this.getAuthenticatedUserId(req), dto);
  }

  private getAuthenticatedUserId(req: { user?: { id?: number } }): number {
    if (!req.user?.id) {
      throw new UnauthorizedException(
        '未获取到登录用户信息，请先登录，并在 Swagger 的 Authorize 中设置 access_token。',
      );
    }
    return req.user.id;
  }
}
