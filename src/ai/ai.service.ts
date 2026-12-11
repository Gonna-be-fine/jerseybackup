import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { InjectRepository } from '@nestjs/typeorm';
import { promises as fs } from 'fs';
import * as path from 'path';
import { Repository } from 'typeorm';
import { ProxyAgent, setGlobalDispatcher } from 'undici';
import { PointsService } from '../points/points.service';
import { ResourcesService } from '../resources/resources.service';
import { JerseyDesignAgent } from '../agent/jersey-design-agent.service';
import { JerseyDesignOutputSchema } from '../agent/schemas/jersey-design.schema';
import { JerseyDesignDocumentSchema } from '../agent/schemas/jersey-design-document.schema';
import { JerseyDesignDocumentV2Schema } from '../agent/schemas/jersey-design-document-v2.schema';
import type { JerseyDesignBlueprint } from '../agent/schemas/jersey-design-blueprint.schema';
import { ImageGenerationService } from '../image-generation/image-generation.service';
import { SvgPatternPipelineService } from './services/svg-pattern-pipeline.service';
import { AiDesignDto } from './dto/ai-design.dto';
import { AiDesignPlanDto } from './dto/ai-design-plan.dto';
import { AiGenerateDesignPlanAssetsDto } from './dto/ai-generate-design-plan-assets.dto';
import { GarmentDesignPlanSchema } from '../agent/schemas/garment-design-plan.schema';
import { AiLogoDto } from './dto/ai-logo.dto';
import { AiModelPreviewDto } from './dto/ai-model-preview.dto';
import { AiPatternGenerateDto } from './dto/ai-pattern-generate.dto';
import { AiPanelImageDto } from './dto/ai-panel-image.dto';
import { AiPanelDesignDto } from './dto/ai-panel-design.dto';
import { AiTask } from './entities/ai-task.entity';
import { BOUNDARY_TEMPLATE_FILES, COLOR_REGION_METADATA } from '../boundary/boundary.constants';

const AI_COSTS = {
  design: 8,
  logo: 16,
  modelPreview: 25,
  pattern: 8,
}; 

const GEMINI_TEXT_MODEL = process.env.GEMINI_TEXT_MODEL || 'gemini-3.1-flash-lite';
const GEMINI_VISION_MODEL = process.env.GEMINI_VISION_MODEL || 'gemini-3.6-flash';
const GEMINI_IMAGE_MODEL = process.env.GEMINI_IMAGE_MODEL || 'gemini-2.5-flash-image';
const GEMINI_API_BASE =
  process.env.GEMINI_API_BASE || 'https://generativelanguage.googleapis.com/v1beta';
const GEMINI_PROXY_URL =
  process.env.GEMINI_PROXY_URL ||
  process.env.HTTPS_PROXY ||
  process.env.HTTP_PROXY ||
  process.env.https_proxy ||
  process.env.http_proxy;
const AI_IMAGE_DEBUG_DIR = process.env.AI_IMAGE_DEBUG_DIR || 'debug-ai-images';

if (GEMINI_PROXY_URL) {
  setGlobalDispatcher(new ProxyAgent(GEMINI_PROXY_URL));
}

type GeminiPart = {
  text?: string;
  inlineData?: {
    data: string;
    mimeType: string;
  };
  functionCall?: {
    name: string;
    args?: Record<string, unknown>;
  };
  functionResponse?: {
    name: string;
    response: Record<string, unknown>;
  };
};

type DesignPatternPlan = {
  source: 'preset' | 'generated_svg';
  patternId?: string;
  libraryKeyword?: string;
  brief: string;
  designIdea?: string;
  targetMode: 'all' | 'parts';
  targetPartIds: string[];
  scale: number;
  angle: number;
  opacity: number;
  offsetX?: number;
  offsetY?: number;
  patternColor?: string;
  bgColorMode?: string;
  url?: string | null;
  category?: string;
  name?: string;
  generationAttempts?: number;
  generationError?: string;
  validation?: { valid: boolean; checks: string[]; warnings: string[] };
};

type AvailablePatternOption = {
  id: string;
  name?: string;
  category?: string;
  keywords?: string[];
  url?: string;
};

@Injectable()
export class AiService {
  private readonly logger = new Logger(AiService.name);

  private async traceStep<T>(traceId: string, stage: string, action: () => Promise<T>): Promise<T> {
    const startedAt = Date.now();
    this.logger.log(`[AI Design][${traceId}] START ${stage}`);
    try {
      const result = await action();
      this.logger.log(`[AI Design][${traceId}] DONE ${stage} (${Date.now() - startedAt}ms)`);
      return result;
    } catch (error) {
      this.logger.error(
        `[AI Design][${traceId}] FAIL ${stage} (${Date.now() - startedAt}ms): ${this.getErrorMessage(error)}`,
      );
      throw error;
    }
  }

  constructor(
    private readonly pointsService: PointsService,
    private readonly resourcesService: ResourcesService,
    @InjectRepository(AiTask)
    private readonly aiTaskRepository: Repository<AiTask>,
    private readonly jerseyDesignAgent: JerseyDesignAgent,
    private readonly imageGenerationService: ImageGenerationService,
    private readonly svgPatternPipeline: SvgPatternPipelineService,
  ) {}

  /**
   * Inspect the actual Fabric-rendered garment preview, then let the existing
   * design agent repair concrete visual defects in the editable document.
   */
  /**
   * Generate and review a structured garment plan only. This endpoint is
   * intentionally isolated from billing, image generation and design mutation.
   */
  async generateGarmentDesignPlan(dto: AiDesignPlanDto) {
    return this.jerseyDesignAgent.generateGarmentDesignPlan(
      dto.prompt,
      dto.productType || 'jersey',
      dto.requiredTexts || [],
    );
  }


  /**
   * Generate only the assets explicitly described by a validated GarmentDesignPlan.
   * The plan remains the source of truth; no second LLM translates it into a legacy document.
   * Calls are sequential because local ComfyUI generation is VRAM-constrained.
   */
  async generateGarmentDesignPlanAssets(userId: number, dto: AiGenerateDesignPlanAssetsDto) {
    const plan = GarmentDesignPlanSchema.parse(dto.plan);
    const productType = this.jerseyDesignAgent.resolveProductType(
      dto.productType || plan.productType || 'jersey',
    );
    const boundary = await this.jerseyDesignAgent.getTemplateBoundary(productType);
    const palette = plan.visualSystem.palette;
    const baseColor = palette[0]?.color || '#10131C';
    const accentColor = palette[1]?.color || '#FFFFFF';
    const completedAssetIds = new Set(dto.completedAssetIds || []);
    const generatedAssets: Array<Record<string, unknown>> = [];
    const failedAssets: Array<{ id: string; type: string; error: string }> = [];
    let costPoints = 0;

    const runAsset = async (
      id: string,
      type: string,
      generate: () => Promise<any>,
      mapResult: (response: any) => Record<string, unknown>,
    ) => {
      try {
        const response = await generate();
        costPoints += Number(response?.costPoints || 0);
        const mappedAsset = mapResult(response);
        const assetReference = type === 'pattern' ? mappedAsset.url : mappedAsset.assetUrl;
        if (typeof assetReference !== 'string' || !assetReference) {
          throw new Error('素材生成接口未返回有效的素材地址。');
        }
        generatedAssets.push({ id, type, ...mappedAsset });
      } catch (error) {
        const message = this.getErrorMessage(error);
        failedAssets.push({ id, type, error: message });
        this.logger.warn(
          `[Garment Design Assets] generation failed type=${type} id=${id}: ${message}`,
        );
      }
    };

    for (const region of plan.regions) {
      for (const element of region.elements) {
        if (completedAssetIds.has(element.id)) continue;
        if (element.type === 'panel-image') {
          await runAsset(
            element.id,
            'panel-image',
            () => this.generatePanelImage(userId, {
              prompt: element.implementation.imageBrief,
              targetRegion: region.regionId,
              productType,
            }),
            (response) => ({
              regionId: region.regionId,
              assetUrl: response.result?.assetUrl,
              aspectRatio: response.result?.aspectRatio,
              fit: response.result?.fit || 'cover',
              targetBounds: response.result?.targetBounds,
            }),
          );
        } else if (element.type === 'pattern') {
          await runAsset(
            element.id,
            'pattern',
            () => this.generatePattern(userId, {
              brief: element.implementation.repeatDescription.slice(0, 120),
              designIdea: [
                element.designIntent,
                element.visualDescription,
                element.placement,
              ].filter(Boolean).join('. ').slice(0, 500),
              productType,
              patternColor: accentColor,
            }),
            (response) => ({
              regionId: region.regionId,
              targetMode: 'parts',
              targetPartIds: [region.regionId],
              url: response.result?.url,
              source: response.result?.source || 'generated_svg',
              generationAttempts: response.result?.generationAttempts,
              validation: response.result?.validation,
              scale: 1,
              angle: 0,
              opacity: 0.3,
              patternColor: accentColor,
            }),
          );
        }
      }
    }

    for (const identity of plan.identityElements) {
      if (identity.type !== 'decal' || completedAssetIds.has(identity.id)) continue;
      const slot = boundary.imageSlots.find((item: any) => item.id === identity.targetSlotId);
      const slotBounds = slot?.bounds || slot;
      const viewBox = boundary.viewBox;
      await runAsset(
        identity.id,
        'decal',
        () => this.generateLogo(userId, {
          prompt: identity.imagePrompt,
          style: plan.visualSystem.visualLanguage.join(', ') || plan.concept.name,
          inheritColors: true,
          baseColor,
          accentColor,
          outputFormat: 'png',
        }),
        (response) => {
          const imageUrl = response.result?.imageUrl || null;
          const localFallback = !imageUrl || !imageUrl.startsWith('data:');
          const assetUrl = imageUrl || response.result?.localMatches?.[0]?.svgUrl || null;
          return {
            targetSlotId: identity.targetSlotId,
            designIdea: identity.designIdea,
            removeBackground: identity.removeBackground,
            assetUrl,
            mimeType: assetUrl?.startsWith('data:image/svg+xml') || localFallback
              ? 'image/svg+xml'
              : assetUrl?.match(/^data:([^;]+);base64,/)?.[1] || 'image/png',
            source: localFallback ? 'library-fallback' : 'generated',
            status: assetUrl ? 'completed' : 'failed',
            scale: 0.6,
            leftRatio: slotBounds && viewBox
              ? this.clampNumber(
                  (slotBounds.x + slotBounds.width / 2 - viewBox.x) / viewBox.width,
                  0, 1, 0.5,
                )
              : 0.5,
            topRatio: slotBounds && viewBox
              ? this.clampNumber(
                  (slotBounds.y + slotBounds.height / 2 - viewBox.y) / viewBox.height,
                  0, 1, 0.42,
                )
              : 0.42,
          };
        },
      );
    }

    const balance = await this.pointsService.getBalance(userId);
    return {
      plan,
      generatedAssets,
      failedAssets,
      costPoints,
      pointsBalance: balance.pointsBalance,
    };
  }

  async generateDesign(userId: number, dto: AiDesignDto) {
    this.imageGenerationService.beginDesignRequest();
    try {
      return await this.generateDesignInternal(userId, dto);
    } finally {
      await this.imageGenerationService.endDesignRequest();
    }
  }

  private async generateDesignInternal(userId: number, dto: AiDesignDto) {
    if (dto.workflow === 'concept') {
      return this.generateConceptWorkflow(userId, dto);
    }

    let traceId = randomUUID().slice(0, 8);
    const requestStartedAt = Date.now();
    this.logger.log(`[AI Design][${traceId}] REQUEST received productType=${dto.productType || 'basketball'} workflow=legacy promptLength=${dto.prompt?.length || 0}`);
    const task = await this.traceStep(traceId, 'create task', () =>
      this.createTask(userId, 'ai_design', dto.prompt, AI_COSTS.design),
    );
    traceId = String(task.id);
    this.logger.log(`[AI Design][${traceId}] TASK created`);
    let charged = false;

    try {
      await this.traceStep(traceId, 'charge points', () =>
        this.chargeForTask(userId, AI_COSTS.design, 'ai_design'),
      );
      charged = true;

      const result = await this.traceStep(traceId, 'build design result', () =>
        this.buildDesignResult(dto, userId, String(task.id)),
      );
      await this.traceStep(traceId, 'persist task result', () => this.completeTask(task, result));

      const balance = await this.traceStep(traceId, 'get points balance', () =>
        this.pointsService.getBalance(userId),
      );
      this.logger.log(`[AI Design][${traceId}] REQUEST completed total=${Date.now() - requestStartedAt}ms`);
      return {
        costPoints: AI_COSTS.design + Number(result.additionalCostPoints || 0),
        pointsBalance: balance.pointsBalance,
        result,
      };
    } catch (error) {
      this.logger.error(`[AI Design][${traceId}] REQUEST failed after ${Date.now() - requestStartedAt}ms: ${this.getErrorMessage(error)}`);
      if (charged) {
        await this.traceStep(traceId, 'refund points', () =>
          this.refundForFailedTask(userId, AI_COSTS.design, 'ai_design'),
        );
      }
      await this.traceStep(traceId, 'mark task failed', () => this.failTask(task, error));
      throw error;
    }
  }


  /**
   * Staged concept workflow. One initial request is charged; selecting a
   * previously generated concept is free and reuses the persisted session.
   */
  private async generateConceptWorkflow(userId: number, dto: AiDesignDto) {
    if (dto.selectedConceptId) {
      return this.selectDesignConcept(userId, dto);
    }

    const conversationId = dto.conversationId || randomUUID();

    // A retry with the same conversationId must not charge or regenerate
    // the concept image a second time.
    if (dto.conversationId) {
      const existingTask = await this.aiTaskRepository.findOne({
        where: {
          userId,
          taskType: 'ai_design_concepts',
          conversationId,
          status: 'success',
        },
        order: { createdAt: 'DESC' },
      });
      if (existingTask?.result && typeof existingTask.result === 'object') {
        const balance = await this.pointsService.getBalance(userId);
        return {
          costPoints: 0,
          pointsBalance: balance.pointsBalance,
          result: existingTask.result,
        };
      }
    }

    const task = await this.createTask(
      userId,
      'ai_design_concepts',
      dto.prompt,
      AI_COSTS.design,
    );
    task.conversationId = conversationId;
    await this.aiTaskRepository.save(task);

    let charged = false;
    try {
      await this.chargeForTask(userId, AI_COSTS.design, 'ai_design');
      charged = true;

      const plan = await this.jerseyDesignAgent.generateConceptPlan(
        dto.prompt,
        dto.productType || 'jersey',
        dto.primaryText,
      );

      if (dto.primaryText && !plan.brief.requiredTexts.includes(dto.primaryText)) {
        plan.brief.requiredTexts.push(dto.primaryText);
      }

      const concepts: Array<Record<string, unknown>> = [];
      for (const concept of plan.concepts) {
        const conceptId = randomUUID();
        const imagePrompt = [
          concept.imagePrompt,
          'Product-only sportswear catalog presentation. Show exactly two views in this single image: front view on the left and back view on the right.',
          'Both views must depict the same garment design, matching panel geometry, colors, trim and stripe placement.',
          'Use a clean light neutral background, soft studio lighting, realistic sports fabric, crisp garment silhouette.',
          'No people, no mannequin, no shorts, no extra garments, no readable text, no numbers, no logos, no watermark.',
        ].join(' ');

        const imageDataUrl = await this.imageGenerationService.generateImage(
          imagePrompt,
          '3:2',
        );
        const imageUrl = await this.persistConceptImage(imageDataUrl);

        concepts.push({
          id: conceptId,
          ...concept,
          imageUrl,
        });
      }

      const result = {
        status: 'concepts_ready' as const,
        conversationId,
        message: '已根据你的需求生成一套球衣设计概念，请确认是否采用。',
        brief: plan.brief,
        concepts,
        selectedConceptId: null,
        designContext: {
          productType: dto.productType || 'jersey',
          primaryText: dto.primaryText || null,
          availableColorParts: dto.availableColorParts || [],
          currentColors: dto.currentColors || {},
        },
      };

      await this.completeTask(task, result);
      const balance = await this.pointsService.getBalance(userId);
      return {
        costPoints: AI_COSTS.design,
        pointsBalance: balance.pointsBalance,
        result,
      };
    } catch (error) {
      if (charged) {
        await this.refundForFailedTask(userId, AI_COSTS.design, 'ai_design');
      }
      await this.failTask(task, error);
      throw error;
    }
  }

  /**
   * Read the exact concept image generated and persisted by this service.
   * Do not send a URL to the model: load the local original file so analysis
   * does not depend on public URL reachability or localhost routing.
   */
  private async loadConceptImagePart(imageUrl: string): Promise<{
    data: string;
    mimeType: string;
  }> {
    let fileName: string;
    try {
      fileName = path.basename(decodeURIComponent(new URL(imageUrl).pathname));
    } catch {
      throw new BadRequestException('所选概念图片地址无效，请重新生成概念图。');
    }

    if (!fileName || fileName === '.' || fileName === path.sep) {
      throw new BadRequestException('所选概念图片文件名无效。');
    }

    const resourceBaseDir =
      process.env.RESOURCE_BASE_DIR || 'E:\\兼职\\svgs-download\\py';
    const outputDir = path.resolve(resourceBaseDir, 'ai-generated', 'concepts');
    const filePath = path.resolve(outputDir, fileName);
    if (!filePath.startsWith(outputDir + path.sep)) {
      throw new BadRequestException('所选概念图片路径不合法。');
    }

    const extension = path.extname(fileName).toLowerCase();
    const mimeType =
      extension === '.jpg' || extension === '.jpeg'
        ? 'image/jpeg'
        : extension === '.webp'
          ? 'image/webp'
          : extension === '.png'
            ? 'image/png'
            : null;
    if (!mimeType) {
      throw new BadRequestException('所选概念图片格式不受支持。');
    }

    const image = await fs.readFile(filePath);
    return {
      data: image.toString('base64'),
      mimeType,
    };
  }

  /**
   * Visually inspect the exact selected concept image before converting it
   * into editable Fabric/SVG operations. The output is descriptive design
   * evidence, not guessed SVG coordinates.
   */
  private async analyzeSelectedConceptImage(imageUrl: string): Promise<Record<string, unknown>> {
    const image = await this.loadConceptImagePart(imageUrl);
    const prompt = [
      'You are a senior sportswear technical designer performing a visual teardown of a selected basketball jersey concept.',
      'Analyze the supplied reference image itself. It contains front view on the left and back view on the right.',
      'Return JSON only. Do not redesign, embellish, simplify, or invent details that are not visible.',
      'Describe the garment separately for front and back. Identify dominant/base colors, secondary colors, accent colors, collar trim, armhole trim, side panels, hem details, large color-block shapes, diagonal bands, chevrons, stripes, and repeated fabric textures.',
      'For each large panel graphic, explain its exact visual path in plain language: where it starts and ends relative to the garment body, its direction, approximate width, edge shape, and whether it crosses the front/back continuously. Also provide normalizedPoints as 3-12 polygon points, each x/y from 0 to 1 relative to the visible torso/body bounding rectangle (x=left to right, y=top to bottom), tracing the color block boundary clockwise. Do not include the garment outside silhouette.',
      'Distinguish true cut-and-sew color panels from printed graphics and from all-over repeat textures.',
      'If the image shows a diagonal sash or large geometric color block, it MUST be listed under majorPanelGraphics, never classified as an all-over pattern.',
      'Do not infer readable text or logos if they are absent. Ignore background decorations and presentation props.',
      'Use this exact JSON structure: {"overallStyle":"...","colorPalette":[{"name":"...","hex":"#112233","usage":"..."}],"front":{"baseColor":"#112233","majorPanelGraphics":[{"description":"...","color":"#112233","shape":"...","placement":"...","direction":"...","edgeTreatment":"...","normalizedPoints":[{"x":0.1,"y":0.2},{"x":0.8,"y":0.3},{"x":0.7,"y":0.5}]}],"trimDetails":["..."],"texture":"..."},"back":{"baseColor":"#112233","majorPanelGraphics":[{"description":"...","color":"#112233","shape":"...","placement":"...","direction":"...","edgeTreatment":"...","normalizedPoints":[{"x":0.1,"y":0.2},{"x":0.8,"y":0.3},{"x":0.7,"y":0.5}]}],"trimDetails":["..."],"texture":"..."},"crossViewConsistency":["..."],"mustPreserve":["..."],"uncertainties":["..."]}.',
      'Keep descriptions concrete and concise. Hex colors must be sampled/estimated from the image, not chosen from a new palette.',
    ].join(' ');

    const visionModelName = GEMINI_VISION_MODEL;
    this.logger.log(
      `Analyzing selected concept image with Gemini vision model: ${visionModelName}`,
    );

    const response = await this.generateGeminiContent(visionModelName, [
      { text: prompt },
      {
        inlineData: {
          data: image.data,
          mimeType: image.mimeType,
        },
      },
    ], {
      responseMimeType: 'application/json',
    });

    return this.parseJsonObject(this.extractText(response));
  }

  private async createDesignDocument(
    design: Record<string, any>,
    productType: string,
  ) {
    const boundary = await this.jerseyDesignAgent.getTemplateBoundary(productType);
    if (design.designDocument) {
      return JerseyDesignDocumentSchema.parse(design.designDocument);
    }
    const document = {
      schemaVersion: 1 as const,
      template: {
        productType,
        sourceFile: BOUNDARY_TEMPLATE_FILES[productType],
        viewBox: boundary.viewBox,
      },
      coordinateSpace: 'template-viewBox' as const,
      layers: {
        colorControls: design.jerseyColors || {},
        regionLayers: design.regionLayers || [],
        panelOverlays: design.panelOverlays || [],
        panelImages: design.panelImages || [],
        patterns: design.patterns || [],
        decals: design.decals || [],
        texts: design.texts || [],
      },
      metadata: {
        explanation: design.explanation,
        colorsRationale: design.colorsRationale,
      },
    };
    return JerseyDesignDocumentSchema.parse(document);
  }

  private async selectDesignConcept(userId: number, dto: AiDesignDto) {
    if (!dto.conversationId) {
      throw new BadRequestException(
        '选择概念方案时必须提供 conversationId。',
      );
    }
    if (!dto.selectedConceptId) {
      throw new BadRequestException('选择概念方案时必须提供 selectedConceptId。');
    }

    const sessionTask = await this.aiTaskRepository.findOne({
      where: {
        userId,
        taskType: 'ai_design_concepts',
        conversationId: dto.conversationId,
      },
      order: { createdAt: 'DESC' },
    });

    if (!sessionTask || !sessionTask.result || typeof sessionTask.result !== 'object') {
      throw new BadRequestException('没有找到该设计会话，请重新生成概念方案。');
    }

    const savedResult = sessionTask.result as {
      status?: string;
      conversationId?: string;
      brief?: {
        theme?: string;
        audience?: string;
        requiredTexts?: string[];
        keywords?: string[];
        visualGoals?: string[];
      };
      concepts?: Array<Record<string, any>>;
      selectedConceptId?: string | null;
      designContext?: {
        productType?: string;
        primaryText?: string | null;
        availableColorParts?: Array<{ id: string; name?: string; color?: string }>;
        currentColors?: Record<string, string>;
      };
      finalDesign?: Record<string, any>;
      designDocument?: Record<string, any>;
    };

    const selectedConcept = savedResult.concepts?.find(
      (concept) => concept.id === dto.selectedConceptId,
    );
    if (!selectedConcept) {
      throw new BadRequestException('所选概念不存在或不属于当前设计会话。');
    }

    // A repeated selection request returns the persisted design instead of
    // invoking the agent again or charging the user a second time.
    if (
      savedResult.status === 'design_ready' &&
      savedResult.selectedConceptId === selectedConcept.id &&
      savedResult.finalDesign
    ) {
      const designDocument = savedResult.designDocument ||
        await this.createDesignDocument(
          savedResult.finalDesign,
          this.jerseyDesignAgent.resolveProductType(
            dto.productType || savedResult.designContext?.productType || 'basketball',
          ),
        );
      if (!savedResult.designDocument) {
        sessionTask.result = { ...savedResult, designDocument };
        await this.aiTaskRepository.save(sessionTask);
      }
      const balance = await this.pointsService.getBalance(userId);
      return {
        costPoints: 0,
        pointsBalance: balance.pointsBalance,
        result: {
          status: 'design_ready',
          conversationId: dto.conversationId,
          selectedConceptId: selectedConcept.id,
          message: '已恢复该概念对应的可编辑设计数据。',
          selectedConcept,
          design: savedResult.finalDesign,
          designDocument,
        },
      };
    }

    const context = savedResult.designContext || {};
    const resolvedProductType = this.jerseyDesignAgent.resolveProductType(
      dto.productType || context.productType || 'basketball',
    );
    const colorParts = dto.availableColorParts || context.availableColorParts || [];
    const currentColors = dto.currentColors || context.currentColors || {};
    const primaryText =
      dto.primaryText ||
      context.primaryText ||
      savedResult.brief?.requiredTexts?.[0] ||
      undefined;

    if (!selectedConcept.imageUrl || typeof selectedConcept.imageUrl !== 'string') {
      throw new BadRequestException('所选概念缺少原始效果图，无法进行视觉还原，请重新生成概念方案。');
    }

    // The visual model inspects the exact image the customer selected. The
    // text-only concept brief is supplementary and must never override it.
    const visualAnalysis = await this.analyzeSelectedConceptImage(selectedConcept.imageUrl);

    const designPrompt = [
      'Original customer request:',
      sessionTask.prompt,
      '',
      'VISUAL SOURCE OF TRUTH — analysis of the exact image selected by the customer:',
      JSON.stringify(visualAnalysis),
      'You MUST preserve the visible front/back composition, major panel graphics, color relationships, trim and texture described above. Do not reinterpret the concept as a different jersey.',
      'Large diagonal bands and geometric color blocks are panel graphics, not repeating patterns. Do not replace them with all-over textures.',
      '',
      'Selected concept text brief (supplementary only; image analysis takes priority):',
      JSON.stringify({
        name: selectedConcept.name,
        designDirection: selectedConcept.designDirection,
        visualFocalPoint: selectedConcept.visualFocalPoint,
        tagline: selectedConcept.tagline,
        designPhilosophy: selectedConcept.designPhilosophy,
        palette: selectedConcept.palette,
        visualLanguage: selectedConcept.visualLanguage,
        panelIdeas: selectedConcept.panelIdeas,
        graphicIdeas: selectedConcept.graphicIdeas,
      }),
      '',
      'Design brief:',
      JSON.stringify(savedResult.brief || {}),
      'Do not create a different concept. Convert the selected image into practical editable colors, text, decals, panelImages, repeating patterns and supported semantic region layers. Use panelImages for large or complex major panel graphics. Use panelOverlays only for a simple, precisely defined vector shape that genuinely needs editable geometry; do not automatically convert every majorPanelGraphic into a panelOverlay. If no such shape is essential, return panelOverlays as an empty array.',
    ].join('\n');

    try {
      const design = await this.buildDesignResult(
        {
          ...dto,
          workflow: 'legacy',
          conversationId: `${dto.conversationId}-final-${selectedConcept.id}`,
          prompt: designPrompt,
          productType: resolvedProductType,
          primaryText,
          availableColorParts: colorParts,
          currentColors,
          generateCustomDecal: dto.generateCustomDecal || false,
        },
        userId,
        String(sessionTask.id),
        true,
      );

      const designDocument = await this.createDesignDocument(
        design,
        resolvedProductType,
      );
      const updatedResult = {
        ...savedResult,
        status: 'design_ready',
        selectedConceptId: selectedConcept.id,
        selectedAt: new Date().toISOString(),
        finalDesign: design,
        designDocument,
        visualAnalysis,
        message: '已根据所选效果图进行视觉解析，并转换为可编辑的球衣设计数据。',
      };

      sessionTask.result = updatedResult;
      await this.aiTaskRepository.save(sessionTask);

      const balance = await this.pointsService.getBalance(userId);
      return {
        costPoints: Number(design.additionalCostPoints || 0),
        pointsBalance: balance.pointsBalance,
        result: {
          status: 'design_ready',
          conversationId: dto.conversationId,
          selectedConceptId: selectedConcept.id,
          message: updatedResult.message,
          selectedConcept,
          design,
          designDocument,
        },
      };
    } catch (error) {
      this.logger.error(
        `Failed to convert selected concept into editable design: ${this.getErrorMessage(error)}`,
      );
      throw error;
    }
  }

  private async persistConceptImage(dataUrl: string, folder = 'concepts'): Promise<string> {
    const match = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/.exec(
      dataUrl,
    );
    if (!match) {
      throw new Error('Image provider returned an unsupported concept image format.');
    }

    const mimeType = match[1];
    const base64Data = match[2];
    const extension =
      mimeType === 'image/jpeg' ? 'jpg' : mimeType === 'image/webp' ? 'webp' : 'png';

    const resourceBaseDir =
      process.env.RESOURCE_BASE_DIR || 'E:\\兼职\\svgs-download\\py';
    const rootDir = path.resolve(resourceBaseDir);
    if (!['concepts', 'panel-images', 'decals'].includes(folder)) {
      throw new Error('Invalid generated image folder.');
    }
    const outputDir = path.resolve(rootDir, 'ai-generated', folder);
    if (!outputDir.startsWith(rootDir + path.sep)) {
      throw new Error('Invalid concept image output directory.');
    }

    await fs.mkdir(outputDir, { recursive: true });
    const fileName = randomUUID() + '.' + extension;
    await fs.writeFile(
      path.join(outputDir, fileName),
      Buffer.from(base64Data, 'base64'),
    );

    const publicBaseUrl = (
      process.env.RESOURCE_BASE_URL || 'http://localhost:3000'
    ).replace(/\/$/, '');
    return publicBaseUrl + '/resources/ai-generated/' + folder + '/' + fileName;
  }

  async generatePanelDesign(userId: number, dto: AiPanelDesignDto) {
    const task = await this.createTask(userId, 'ai_panel_design', dto.prompt, 0);

    try {
      const template = await this.traceStep(String(task.id), 'read available garment regions', () =>
        this.jerseyDesignAgent.getTemplateBoundary('jersey'),
      );
      const availableRegions = template.garmentRegions.map((region) => ({
        id: region.id,
        name: region.name,
        description: region.description,
      }));

      const plannedRegions = await this.traceStep(String(task.id), 'Agent plan artwork regions', () =>
        this.jerseyDesignAgent.planPanelImageRegions(
            dto.prompt,
            availableRegions,
            result.designBlueprint || result.designDocument?.metadata?.designBlueprint,
          ),
      );

      if (!plannedRegions.length) {
        const result = {
          status: 'no_panel_artwork_needed' as const,
          message: 'Agent 判断当前需求不需要生成大面积板片图案；可继续使用颜色、文字、号码或 Logo 工具完成设计。',
          plan: [],
          images: [],
          failedRegions: [],
        };
        await this.completeTask(task, result);
        const balance = await this.pointsService.getBalance(userId);
        return { costPoints: 0, pointsBalance: balance.pointsBalance, result };
      }

      const images: Array<Record<string, unknown>> = [];
      const failedRegions: Array<{ regionId: string; error: string }> = [];

      // Generate sequentially to avoid overwhelming the local ComfyUI queue.
      for (const region of plannedRegions) {
        try {
          const generated = await this.generatePanelImage(userId, {
            prompt: region.prompt,
            targetRegion: region.regionId,
          });
          images.push({
            ...generated.result,
            regionId: region.regionId,
            designPrompt: region.prompt,
          });
        } catch (error) {
          failedRegions.push({
            regionId: region.regionId,
            error: this.getErrorMessage(error),
          });
          this.logger.warn(
            `[AI Panel Design][${task.id}] failed region=${region.regionId}: ${this.getErrorMessage(error)}`,
          );
        }
      }

      const costPoints = images.length * AI_COSTS.pattern;
      const result = {
        status: images.length ? 'panel_artwork_ready' as const : 'panel_artwork_failed' as const,
        plan: plannedRegions,
        images,
        failedRegions,
        costPoints,
      };
      await this.completeTask(task, result);
      const balance = await this.pointsService.getBalance(userId);
      return { costPoints, pointsBalance: balance.pointsBalance, result };
    } catch (error) {
      await this.failTask(task, error);
      throw error;
    }
  }

  async generatePanelImage(userId: number, dto: AiPanelImageDto) {
    const task = await this.createTask(userId, 'ai_panel_image', dto.prompt, AI_COSTS.pattern);
    let charged = false;

    try {
      await this.chargeForTask(userId, AI_COSTS.pattern, 'ai_panel_image');
      charged = true;

      // The backend owns template geometry and generation sizing. The client
      // only identifies the semantic region; never trust a client-supplied ratio.
      const template = await this.traceStep(String(task.id), 'read target panel boundary', () =>
        this.jerseyDesignAgent.getTemplateBoundary(dto.productType || 'jersey'),
      );
      const targetPanel = template.garmentRegions.find(
        (region) => region.id === dto.targetRegion,
      );
      const bounds = targetPanel?.bounds;
      if (!bounds || !Number.isFinite(bounds.width) || !Number.isFinite(bounds.height) ||
          bounds.width <= 0 || bounds.height <= 0) {
        throw new BadRequestException(
          `模板中找不到有效的板片边界：${dto.targetRegion}`,
        );
      }

      const targetRatio = bounds.width / bounds.height;
      const supportedRatios = [
        { value: '1:1', ratio: 1 },
        { value: '3:4', ratio: 3 / 4 },
        { value: '4:3', ratio: 4 / 3 },
        { value: '16:9', ratio: 16 / 9 },
        { value: '9:16', ratio: 9 / 16 },
      ];
      const aspectRatio = supportedRatios.reduce((closest, candidate) => {
        const distance = Math.abs(Math.log(targetRatio / candidate.ratio));
        return distance < closest.distance
          ? { value: candidate.value, distance }
          : closest;
      }, { value: '1:1', distance: Number.POSITIVE_INFINITY }).value;

      this.logger.log(
        `[AI Panel Image][${task.id}] target=${dto.targetRegion} bounds=${bounds.width.toFixed(2)}x${bounds.height.toFixed(2)} ratio=${targetRatio.toFixed(3)} generationAspectRatio=${aspectRatio}`,
      );

      const generationPrompt = [
        'Create a premium, flat 2D abstract graphic-design background on a rectangular digital canvas. This is a standalone background artwork file, NOT an apparel product image.',
        'ABSOLUTE SUBJECT RESTRICTION: the image must contain graphic design only. Do NOT draw, depict, silhouette, suggest, or present any jersey, shirt, basketball uniform, garment, clothing, wearable item, fabric cutout, sewing pattern, garment panel, neckline, armhole, hem, seams, stitches, mannequin, person, hanger, folded apparel, apparel mockup, product photo, or full clothing item. No complete clothing image under any circumstances.',
        'Do NOT compose the artwork in the shape of a shirt or any clothing piece. Do NOT add a frame or outline around the artwork.',
        'Create only an abstract, non-symbolic background composition that fills a plain rectangular canvas edge-to-edge. The canvas is merely a digital image area, not a representation of a physical panel or product. Software will later clip this artwork to the existing template. Do not draw a panel outline, clothing silhouette, or product.',
        'Use a deliberate abstract athletic graphic-design language: strong composition, clear directional flow, intentional negative space, controlled geometric shapes, crisp edges, layered color fields, abstract stripes, gradients, halftone, and mesh. The image must remain non-symbolic and must not contain any identifiable object or icon.',
        dto.targetRegion === 'LEFT_SLEEVE' || dto.targetRegion === 'RIGHT_SLEEVE'
          ? 'SLEEVE-SPECIFIC ART DIRECTION: this is a small, short, narrow supporting area. Create a restrained compact motif only: one clean stripe, a small angled accent block, or a subtle edge detail. Do not create a large focal composition, dense geometry, tiny details, or a scaled-down copy of the torso graphic. Preserve negative space and make the design read clearly at small size.'
          : 'BODY-PANEL ART DIRECTION: create a confident, well-balanced composition with a clear focal direction and enough quiet space for independently rendered team names, player names, numbers, and logos.',
        'Avoid mockup lighting, fabric folds, wrinkles, perspective, shadows, photographic backgrounds, text, letters, numbers, logos, badges, crests, emblems, icons, pictograms, mascots, characters, sports equipment, objects, symbols, trademarks, and recognizable illustrations.',
        'Compose the artwork for this target panel aspect ratio: ' + aspectRatio + '. Keep important visual elements away from the outermost 5% so cover fitting and clipping do not cut off the focal composition.',
        'Design brief:',
        dto.prompt,
        'FINAL NON-NEGOTIABLE OUTPUT RULE: output a flat abstract graphic background only, like a geometric poster background cropped to a plain rectangle. Never output an apparel image, complete garment, jersey, shirt, uniform, clothing mockup, mannequin, person, or product presentation. Absolutely no text, words, letters, numbers, initials, monograms, typography, captions, slogans, labels, pseudo-text, watermarks, logos, badges, crests, emblems, icons, pictograms, mascots, characters, sports equipment, objects, symbols, or recognizable illustrations. Do not depict or imply a team identity. The frontend renders all team names, player names, numbers, and every logo/decal as separate layers. Ignore any conflicting request for text, logos, icons, symbols, or garment imagery in the design brief; preserve clean negative space instead.',
      ].join(' ');

      const dataUrl = await this.traceStep(String(task.id), 'ComfyUI panel image generation', () =>
        this.generateImageDataUrl(generationPrompt, aspectRatio),
      );
      const assetUrl = await this.persistConceptImage(dataUrl, 'panel-images');
      const result = {
        type: 'panel-image' as const,
        assetUrl,
        targetRegion: dto.targetRegion,
        aspectRatio,
        targetBounds: bounds,
        prompt: dto.prompt,
        fit: 'cover' as const,
      };

      await this.completeTask(task, result);
      const balance = await this.pointsService.getBalance(userId);
      return {
        costPoints: AI_COSTS.pattern,
        pointsBalance: balance.pointsBalance,
        result,
      };
    } catch (error) {
      if (charged) {
        await this.refundForFailedTask(userId, AI_COSTS.pattern, 'ai_panel_image');
      }
      await this.failTask(task, error);
      throw error;
    }
  }

  async generatePattern(userId: number, dto: AiPatternGenerateDto) {
    const task = await this.createTask(userId, 'ai_pattern', dto.brief, AI_COSTS.pattern);
    let charged = false;

    try {
      await this.chargeForTask(userId, AI_COSTS.pattern, 'ai_pattern');
      charged = true;

      const generated = await this.svgPatternPipeline.generate(dto);
      const svgDataUrl = `data:image/svg+xml;base64,${Buffer.from(generated.svg, 'utf8').toString('base64')}`;
      const result = {
        source: 'generated_svg' as const,
        svg: generated.svg,
        url: svgDataUrl,
        generationAttempts: generated.attempts,
        validation: generated.validation,
      };
      await this.completeTask(task, result);

      const balance = await this.pointsService.getBalance(userId);
      return {
        costPoints: AI_COSTS.pattern,
        pointsBalance: balance.pointsBalance,
        result,
      };
    } catch (error) {
      if (charged) {
        await this.refundForFailedTask(userId, AI_COSTS.pattern, 'ai_pattern');
      }
      await this.failTask(task, error);
      throw error;
    }
  }

  async generateLogo(userId: number, dto: AiLogoDto) {
    const task = await this.createTask(userId, 'ai_logo', dto.prompt, AI_COSTS.logo);
    let charged = false;

    try {
      await this.chargeForTask(userId, AI_COSTS.logo, 'ai_logo');
      charged = true;

      const result = await this.buildLogoResult(dto);
      await this.completeTask(task, result);

      const balance = await this.pointsService.getBalance(userId);
      return {
        costPoints: AI_COSTS.logo,
        pointsBalance: balance.pointsBalance,
        result,
      };
    } catch (error) {
      if (charged) {
        await this.refundForFailedTask(userId, AI_COSTS.logo, 'ai_logo');
      }
      await this.failTask(task, error);
      throw error;
    }
  }

  async generateModelPreview(userId: number, dto: AiModelPreviewDto) {
    const task = await this.createTask(
      userId,
      'ai_model_preview',
      dto.prompt,
      AI_COSTS.modelPreview,
    );
    let charged = false;

    try {
      await this.chargeForTask(userId, AI_COSTS.modelPreview, 'ai_model_preview');
      charged = true;

      const result = await this.buildModelPreviewResult(dto);
      await this.completeTask(task, result);

      const balance = await this.pointsService.getBalance(userId);
      return {
        costPoints: AI_COSTS.modelPreview,
        pointsBalance: balance.pointsBalance,
        result,
      };
    } catch (error) {
      if (charged) {
        await this.refundForFailedTask(userId, AI_COSTS.modelPreview, 'ai_model_preview');
      }
      await this.failTask(task, error);
      throw error;
    }
  }

  private async chargeForTask(
    userId: number,
    costPoints: number,
    bizType: string,
  ) {
    await this.pointsService.consumePoints(
      userId,
      costPoints,
      bizType,
      `AI 功能消费 ${costPoints} 积分`,
    );
  }

  private async refundForFailedTask(userId: number, costPoints: number, bizType: string) {
    await this.pointsService.refundPoints(
      userId,
      costPoints,
      bizType,
      `AI 功能生成失败，退回 ${costPoints} 积分`,
    );
  }

  private async completeTask(task: AiTask, result: unknown) {
    task.status = 'success';
    task.result = result;
    await this.aiTaskRepository.save(task);
  }

  private async createTask(
    userId: number,
    taskType: string,
    prompt: string,
    costPoints: number,
  ) {
    const task = this.aiTaskRepository.create({
      userId,
      taskType,
      prompt,
      costPoints,
      status: 'pending',
    });
    return this.aiTaskRepository.save(task);
  }

  private async failTask(task: AiTask, error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    task.status = 'failed';
    task.errorMessage = message;
    await this.aiTaskRepository.save(task);
  }

  private async buildDesignResult(
    dto: AiDesignDto,
    userId: number,
    taskId: string,
    requireAgentResult = false,
  ) {
    let result: any = await this.traceStep(taskId, 'tool-driven Agent path', () =>
      this.tryBuildToolDrivenDesignResult(dto, taskId),
    );
    if (!result) {
      this.logger.warn('[AI Design][' + taskId + '] Tool-driven Agent path unavailable/failed; trying legacy Agent path');
      result = await this.traceStep(taskId, 'legacy Agent fallback path', () =>
        this.tryBuildRealDesignResult(dto, userId, taskId),
      );
    }
    if (!result) {
      if (requireAgentResult) {
        throw new Error(
          '最终设计 Agent 未能生成有效结果，请检查智谱模型配置或 Agent 日志后重试。',
        );
      }
      this.logger.warn('[AI Design][' + taskId + '] Both Agent paths unavailable; using deterministic fallback design');
      result = await this.traceStep(taskId, 'deterministic fallback design', () =>
        this.buildFallbackDesignResult(dto),
      );
    }

    this.logger.log(`[AI Design][${taskId}] Agent output received: texts=${result.texts?.length || 0}, decals=${result.decals?.length || 0}, patterns=${result.patterns?.length || 0}, overlays=${result.panelOverlays?.length || 0}`);
    const generatedPanelAssets = Array.isArray(result._generatedAssets) ? result._generatedAssets : [];
    delete result._generatedAssets;
    const generatedPanelAssetUrls = new Map<string, string>();
    for (const asset of generatedPanelAssets) {
      if (!asset?.id || !asset?.dataUrl) continue;
      try {
        const assetUrl = await this.traceStep(taskId, `persist generated panel overlay [${asset.id}]`, () =>
          this.persistConceptImage(asset.dataUrl, 'panel-overlays'),
        );
        generatedPanelAssetUrls.set(asset.id, assetUrl);
      } catch (error) {
        this.logger.warn(`[AI Design][${taskId}] Could not persist generated panel asset ${asset.id}: ${this.getErrorMessage(error)}`);
      }
    }
    const resolveGeneratedAssetUrl = (url: string) => {
      if (!url?.startsWith('generated://')) return url;
      return generatedPanelAssetUrls.get(url.slice('generated://'.length)) || '';
    };
    if (result.designDocumentV2?.layers?.overlays) {
      result.designDocumentV2.layers.overlays = result.designDocumentV2.layers.overlays.map((overlay: any) => {
        if (!['image', 'svg'].includes(overlay.type) || !overlay.asset?.url?.startsWith('generated://')) return overlay;
        const assetUrl = resolveGeneratedAssetUrl(overlay.asset.url);
        return assetUrl ? { ...overlay, asset: { ...overlay.asset, url: assetUrl } } : null;
      }).filter(Boolean);
    }
    if (result.designDocument?.layers?.panelImages) {
      result.designDocument.layers.panelImages = result.designDocument.layers.panelImages.map((image: any) => {
        if (!image.assetUrl?.startsWith('generated://')) return image;
        const assetUrl = resolveGeneratedAssetUrl(image.assetUrl);
        return assetUrl ? { ...image, assetUrl } : null;
      }).filter(Boolean);
    }


    if (Array.isArray(result.decals)) {
      for (const decal of result.decals) {
        if (decal.libraryKeyword) {
          decal.localMatches = await this.getLocalMatches(decal.libraryKeyword, 3);
        }
      }
    }

    let actualRegionIds = Array.isArray(result._actualRegionIds)
      ? new Set<string>(result._actualRegionIds)
      : new Set<string>();

    // The deterministic fallback path still validates its color keys against
    // the real template, even when no LLM API key is configured.
    if (!actualRegionIds.size) {
      try {
        actualRegionIds = new Set(
          await this.jerseyDesignAgent.getTemplateRegionIds(
            dto.productType || 'sportswear',
          ),
        );
      } catch (error) {
        this.logger.warn(
          `Could not inspect fallback template regions: ${this.getErrorMessage(error)}`,
        );
        actualRegionIds = new Set(Object.keys(result.jerseyColors || {}));
      }
    }
    delete result._actualRegionIds;

    const allowedColorIds = new Set(
      (dto.availableColorParts || []).map((part) => part.id),
    );
    const allowedColorKeys = new Set([
      ...allowedColorIds,
      ...actualRegionIds,
      ...Object.keys(COLOR_REGION_METADATA),
    ]);
    result.jerseyColors = Object.fromEntries(
      Object.entries(result.jerseyColors || {}).filter(([colorId]) =>
        allowedColorKeys.has(colorId),
      ),
    );
    const defaultBaseColorId = allowedColorIds.has('COLOUR_BASE')
      ? 'COLOUR_BASE'
      : allowedColorIds.has('FRONT_BODY')
        ? 'FRONT_BODY'
        : null;
    if (defaultBaseColorId && !result.jerseyColors[defaultBaseColorId]) {
      result.jerseyColors[defaultBaseColorId] = '#f5f5f7';
    }

    const designBlueprint = result.designBlueprint || result.designDocument?.metadata?.designBlueprint;
    const approvedPatternRegionIds = new Set(
      (designBlueprint?.regionTreatments || [])
        .filter((item: any) => item.primaryTreatment === 'pattern')
        .map((item: any) => item.regionId),
    );
    const requestedPatterns = designBlueprint?.regionTreatments?.length
      ? (result.patterns || []).flatMap((pattern: any) => {
          const targets = pattern.targetMode === 'all'
            ? Array.from(approvedPatternRegionIds)
            : (pattern.targetPartIds || []).filter((regionId: string) => approvedPatternRegionIds.has(regionId));
          if (!targets.length) return [];
          return [{ ...pattern, targetMode: 'parts' as const, targetPartIds: targets }];
        })
      : (result.patterns || []);
    if ((result.patterns || []).length !== requestedPatterns.length) {
      this.logger.log(`[AI Design][${taskId}] removed patterns that conflict with blueprint region treatments`);
    }
    result.patterns = await this.traceStep(taskId, 'resolve/generate patterns', () =>
      this.resolveDesignPatterns(
        requestedPatterns,
        dto,
        actualRegionIds,
        taskId,
        designBlueprint,
      ),
    );

    // Generate one independent image for every decal and persist it before
    // returning the design document. Each decal owns its own assetUrl.
    const decalBoundary = await this.traceStep(taskId, 'read decal slot positions', () =>
      this.jerseyDesignAgent.getTemplateBoundary(dto.productType || 'jersey'),
    );
    const decalSlots = decalBoundary.imageSlots || [];
    const decalViewBox = decalBoundary.viewBox;
    const generatedDecals: Array<Record<string, any>> = [];
    for (const [index, decal] of (result.decals || []).entries()) {
      const slot = decalSlots.find((item) => item.id === decal.targetSlotId);
      const positionedDecal = {
        ...decal,
        leftRatio: slot && decalViewBox
          ? this.clampNumber((slot.x + slot.width / 2 - decalViewBox.x) / decalViewBox.width, 0, 1, 0.5)
          : decal.leftRatio ?? 0.5,
        topRatio: slot && decalViewBox
          ? this.clampNumber((slot.y + slot.height / 2 - decalViewBox.y) / decalViewBox.height, 0, 1, 0.42)
          : decal.topRatio ?? 0.42,
      };
      if (!dto.generateCustomDecal) {
        generatedDecals.push({ ...positionedDecal, status: 'not_requested' });
        continue;
      }
      try {
        const decalBlueprint = result.designBlueprint || result.designDocument?.metadata?.designBlueprint;
        const decalPalette = decalBlueprint?.palette?.map((entry: any) => ({
          role: entry.role,
          color: entry.color,
        })) || [];
        const imagePrompt = [
          'Create ONE isolated, standalone sportswear emblem/decal asset on a square digital canvas. The output is the decal artwork itself, not a picture of a jersey or a product wearing the decal.',
          'SUBJECT: ' + (positionedDecal.designIdea || positionedDecal.role || 'team crest'),
          'Use a centered emblem composition occupying approximately 60-75% of the square canvas, with a clean silhouette and generous empty margin around it.',
          'The emblem may be a shield, crest, patch, monogram, mascot head, or other single independent team mark when requested. It must remain a self-contained graphic object that could be placed onto a garment as a separate decal.',
          'ABSOLUTELY DO NOT draw a jersey, shirt, basketball uniform, vest, clothing silhouette, garment outline, torso, sleeves, neckline, armholes, hem, seams, stitches, mannequin, person wearing clothing, folded apparel, apparel mockup, front/back product view, or any complete garment. Do not make the emblem itself shaped like a full shirt.',
          'Transparent background if supported; otherwise a clean plain white background. No scene, no fabric texture, no product photography, no perspective, no cast shadow, no watermark, and no unrelated second logo.',
          'Intentional, legible lettering is allowed INSIDE THE EMBLEM when requested: team initials, monograms, short team-name lettering, badge text, and identity numbers. Do not add unrelated slogans, captions, random words, pseudo-text, or illegible glyphs. Do not independently repeat the jersey team name, player name, or jersey number unless the decal brief explicitly requests it inside the emblem.',
          'Use only this restrained jersey palette when appropriate: ' + JSON.stringify(decalPalette) + '. Do not copy the full garment composition or any panel artwork into the decal.',
          'Decal-specific design brief: ' + positionedDecal.imagenPrompt,
          'FINAL OUTPUT RULE: one isolated emblem/decal only, centered on a plain square canvas. No garment, no clothing, no jersey mockup, no person, no full uniform, and no surrounding product scene. The result must be usable as a transparent or white-background image layer placed independently onto an existing jersey template.',
        ].join(' ');
        const dataUrl = await this.traceStep(taskId, `generate decal image ${index + 1}/${(result.decals || []).length} [${decal.id || decal.role}]`, () =>
          this.generateImageDataUrl(imagePrompt, '1:1'),
        );
        const assetUrl = await this.persistConceptImage(dataUrl, 'decals');
        generatedDecals.push({
          ...positionedDecal,
          assetUrl,
          mimeType: dataUrl.match(/^data:([^;]+);base64,/)?.[1] || 'image/png',
          status: 'completed',
        });
      } catch (error) {
        this.logger.warn(`[AI Design][${taskId}] decal image failed id=${decal.id || decal.role}: ${this.getErrorMessage(error)}`);
        generatedDecals.push({
          ...positionedDecal,
          status: 'failed',
          generationError: this.getErrorMessage(error),
        });
      }
    }
    result.decals = generatedDecals;

    if (result.designDocument) {
      this.logger.log(`[AI Design][${taskId}] Validating returned designDocument`);
      result.designDocument = JerseyDesignDocumentSchema.parse({
        ...result.designDocument,
        layers: {
          ...result.designDocument.layers,
          colorControls: result.jerseyColors,
          patterns: result.patterns || [],
          decals: result.decals || [],
          texts: result.texts || [],
          regionLayers: result.regionLayers || [],
          panelOverlays: result.panelOverlays || [],
          panelImages: result.panelImages || result.designDocument.layers.panelImages || [],
        },
        metadata: {
          ...result.designDocument.metadata,
          explanation: result.explanation || result.designDocument.metadata.explanation,
          colorsRationale: result.colorsRationale || result.designDocument.metadata.colorsRationale,
        },
      });
    } else {
      const resolvedProductType = this.jerseyDesignAgent.resolveProductType(
        dto.productType || 'basketball',
      );
      result.designDocument = await this.traceStep(taskId, 'create designDocument', () =>
        this.createDesignDocument(result, resolvedProductType),
      );
    }

    if (result.designDocumentV2) {
      result.designDocumentV2 = JerseyDesignDocumentV2Schema.parse({
        ...result.designDocumentV2,
        layers: {
          ...result.designDocumentV2.layers,
          colorControls: result.jerseyColors || result.designDocumentV2.layers.colorControls,
          patterns: result.patterns || [],
          decals: result.decals || [],
          texts: result.texts || [],
        },
        metadata: {
          ...result.designDocumentV2.metadata,
          explanation: result.explanation || result.designDocumentV2.metadata.explanation,
          colorsRationale: result.colorsRationale || result.designDocumentV2.metadata.colorsRationale,
        },
      });
    }

    // Generate independent rectangular artwork assets only after the editable
    // text/color/decal layers are ready. Geometry remains owned by the SVG template.
    result.additionalCostPoints = 0;
    if (result.designDocumentV2) {
      result.additionalCostPoints = generatedPanelAssets.length * AI_COSTS.pattern;
      result.panelImages = result.designDocument?.layers?.panelImages || [];
      result.panelArtwork = { status: result.panelImages.length ? 'ready' : 'managed_by_agent' };
    } else if (this.hasZhipuKey()) {
      try {
        const template = await this.traceStep(taskId, 'read panel artwork template regions', () =>
          this.jerseyDesignAgent.getTemplateBoundary(dto.productType || 'jersey'),
        );
        const availableRegions = template.garmentRegions.map((region) => ({
          id: region.id,
          name: region.name,
          description: region.description,
        }));
        const plannedRegions = designBlueprint?.regionTreatments?.length
          ? await this.traceStep(taskId, 'Agent plan panel artwork from approved blueprint', () =>
              this.jerseyDesignAgent.planPanelImageRegions(dto.prompt, availableRegions, designBlueprint),
            )
          : [];
        const panelImages: Array<Record<string, unknown>> = [];
        const failedPanelRegions: Array<{ regionId: string; error: string }> = [];
        for (const region of plannedRegions) {
          try {
            const generated = await this.generatePanelImage(userId, {
              prompt: region.prompt,
              targetRegion: region.regionId,
            });
            panelImages.push({
              id: 'panel-image-' + region.regionId.toLowerCase(),
              regionId: region.regionId,
              assetUrl: generated.result.assetUrl,
              prompt: region.prompt,
              aspectRatio: generated.result.aspectRatio,
              fit: 'cover',
            });
          } catch (error) {
            failedPanelRegions.push({ regionId: region.regionId, error: this.getErrorMessage(error) });
            this.logger.warn(`[AI Design][${taskId}] panel artwork failed region=${region.regionId}: ${this.getErrorMessage(error)}`);
          }
        }
        result.panelImages = panelImages;
        result.panelArtwork = {
          status: panelImages.length ? 'ready' : plannedRegions.length ? 'failed' : 'not_needed',
          plan: plannedRegions,
          failedRegions: failedPanelRegions,
        };
        result.additionalCostPoints = panelImages.length * AI_COSTS.pattern;
        result.designDocument = JerseyDesignDocumentSchema.parse({
          ...result.designDocument,
          layers: {
            ...result.designDocument.layers,
            panelImages,
          },
        });
        this.logger.log(`[AI Design][${taskId}] panel artwork complete generated=${panelImages.length} failed=${failedPanelRegions.length} extraCost=${result.additionalCostPoints}`);
      } catch (error) {
        result.panelImages = [];
        result.panelArtwork = {
          status: 'planning_failed',
          error: this.getErrorMessage(error),
        };
        this.logger.warn(`[AI Design][${taskId}] panel artwork planning skipped: ${this.getErrorMessage(error)}`);
      }
    } else {
      result.panelImages = [];
      result.panelArtwork = { status: 'skipped_no_model_key' };
    }

    this.logger.log(`[AI Design][${taskId}] Design result assembled`);
    return result;
  }

  /**
   * Default design path: the model edits the canonical document through tools.
   * The old JSON-producing agent remains a fallback while this path is tested.
   */
  private async tryBuildToolDrivenDesignResult(dto: AiDesignDto, traceId: string) {
    const startedAt = Date.now();
    this.logger.log('[AI Design][' + traceId + '] START tool-driven Agent path');
    if (!this.hasZhipuKey()) {
      this.logger.warn('[AI Design][' + traceId + '] Zhipu key/model missing; skipping tool-driven Agent path');
      return null;
    }

    const productType = dto.productType || 'basketball';
    const boundary = await this.traceStep(traceId, 'read jersey template boundary', () =>
      this.jerseyDesignAgent.getTemplateBoundary(productType),
    );
    const physicalRegionIds = (boundary.garmentRegions || []).map((region) => region.id);
    const availablePatterns = (dto.availablePatterns || []).map((pattern) => ({
      id: pattern.id,
      name: pattern.name || pattern.id,
      category: pattern.category || '',
      keywords: pattern.keywords || [],
    }));
    const boundarySummary = {
      viewBox: boundary.viewBox,
      garmentRegions: boundary.garmentRegions.map((region) => ({
        id: region.id,
        side: region.side,
        bounds: region.bounds,
        allowedOperations: region.allowedOperations,
      })),
      imageSlots: boundary.imageSlots,
      textPaths: boundary.textPaths.map((item) => ({
        pathId: item.pathId,
        purpose: item.purpose,
        bounds: item.bounds,
      })),
    };

    const systemPrompt = [
      'You are a professional basketball jersey designer and a careful design-document editing agent.',
      'You MUST make all design changes by calling the provided design-state tools. Never output JSON, SVG, path data, or a proposed document in your final response.',
      'First call get_design_state and get_jersey_boundary. Inspect the real template before editing.',
      'Before making ANY region color, overlay, pattern, decal or text mutation, make one whole-garment creative-direction decision and call set_visual_design_system. This is part of the SAME Agent conversation and SAME design document, not a separate planner or model.',
      'The visualDesignSystem must be derived from the customer brief and should describe a distinctive overall style direction, a purposeful color palette with roles, a small set of meaningful visual motifs, typography direction, and the relationship between front and back. Choose these creatively; do not default to a fixed motif or panel layout.',
      'For each selected motif, explicitly describe how it appears on FRONT_BODY and BACK_BODY. These expressions should share recognizable visual DNA but may differ in scale, placement, density, orientation or treatment to suit each panel. The front and back must read as two views of one designed garment, not unrelated compositions.',
      'Treat the visualDesignSystem as the persistent source of truth throughout all subsequent tool calls. Re-read get_design_state when needed and keep every color, generated artwork prompt, vector overlay, pattern and text treatment consistent with it. If you materially change the creative direction, update the visualDesignSystem before continuing.',
      'Do not make the front and back identical merely for consistency. Create a deliberate visual hierarchy and balance: preserve appropriate negative space for team name and numbers, and distribute visual weight intentionally across both sides. Shared motifs may be subtle or selectively omitted where a panel shape or typography requires it; coherence does not mean repeating every element everywhere.',
      'The immutable source SVG is the only geometry authority. Use only semantic garment region IDs, text anchor IDs, and image slot IDs returned by boundary tools.',
      'Use set_region_color for every plain solid fill, including COLLAR. Its regionId must be an exact physical region ID from the template: ' + (physicalRegionIds.join(', ') || 'none') + '. Do not use regionLayers for a plain color change.',
      'Physical regions and color controls are separate. Patterns target semantic garment regions, never COLOUR_* IDs.',
      'Use add_panel_overlay for editable vector geometry, SVG assets, image assets or template-shape treatments. Use generate_panel_overlay when a region needs complex non-repeating artwork: it generates the image and inserts it directly into the v2 overlays collection. You decide whether a region needs artwork based on the customer brief and professional composition; do not force overlays or images when solid color, pattern or typography is sufficient. Every overlay is clipped to its existing physical region and uses normalized region coordinates.',
      'Patterns are independent repeat layers and may coexist with other overlays when the composition benefits from layered surface design. Use add_pattern only for genuinely repeating textures. Prefer an available preset when it fits; use generated_svg only when a custom repeat is genuinely needed. Available presets: ' + JSON.stringify(availablePatterns) + '.',
      'Use add_text for team names and numbers. targetPathId describes text purpose only. Set targetRegion to FRONT_BODY for TEAM_NAME/NUMBER_FRONT, and BACK_BODY for PLAYER_NAME/NUMBER_BACK. x/y are normalized center coordinates inside that real body region bounding box (0..1). Inspect FRONT_BODY/BACK_BODY bounds from get_jersey_boundary first. Never position text using text-path bounds or whole-canvas ratios.',
      'Use at most TWO decals for the entire jersey. Usually create one primary team crest; add one secondary brand mark only if the customer explicitly supplied or requested that brand. Never invent sponsor logos, decorative stars, basketball icons, duplicate crests, or number badges just to fill slots. Numbers and names belong exclusively to editable text. Select a real image slot returned by get_jersey_boundary. The backend generates one image for each approved decal.',
      'The COLLAR base color is handled exactly like FRONT_BODY and sleeves through set_region_color({ regionId: "COLLAR", color }). The template boundary validates the physical region ID. Do not create a regionLayers entry for a plain collar recolor.',
      'A solid-color treatment on ANY existing garment area (front body, back body, sleeves, collar, hem or trim) must be implemented with the matching existing editable SVG color-control or region-color layer whenever the template exposes one. The chosen color is determined by the customer’s brief; there is NO fixed black-only rule for the back or any other area. Do not call ComfyUI just to produce a flat solid-color fill.',
      'Treat sleeves as short horizontal strips. If the brief asks for a solid sleeve color, set the corresponding existing sleeve/shoulder color control when available; if it asks for a small graphic, use a simple horizontal trim or restrained artwork adapted to the real sleeve bounds. Do not force sleeves to black or generate an image for a plain color fill.',
      'Do not generate a panel image for any region merely to create a solid color. Set that region to the exact requested solid color using its existing editable color control/layer. This applies equally to BACK_BODY, FRONT_BODY, LEFT_SLEEVE, RIGHT_SLEEVE, COLLAR and trim. The back is NOT required to be black: follow the customer’s requested color. Generate an image only for complex artwork that cannot be represented as a solid fill, editable geometric overlay or repeat pattern.',
      'Keep all text and numbers visually clear of panel overlays: place text in clean negative space, never let a diagonal sash cross through the team name or jersey number. Use one consistent high-contrast typography palette for front and back.',
      'Respect the exact customer palette. Do not introduce red, pink, orange, gold or any other unrequested color family when the brief specifies black, electric blue, silver and white. Reuse those colors consistently for body, sleeves, collar, text and trim. Current color values: ' + JSON.stringify(dto.currentColors || {}) + '.',
      'Supported physical color region IDs from the actual template: ' + (physicalRegionIds.join(', ') || 'none') + '. Use only these IDs for set_region_color.',
      'Authoritative template summary: ' + JSON.stringify(boundarySummary),
      'If the customer supplies required text, preserve it exactly: ' + (dto.primaryText || 'none') + '.',
      'Before finishing, inspect get_design_state and compare every panel treatment against visualDesignSystem. Resolve obvious front/back palette, motif, contrast or visual-weight conflicts by editing the relevant layers; do not leave a white word on a white base or a motif isolated on one side without a deliberate compositional reason. Make a coherent complete design, but avoid unnecessary layers. Use stable lowercase IDs for every text, decal, pattern and overlay. Finish with a concise Chinese explanation of the design decisions.',
    ].join('\n');

    try {
      const customerRequest = 'Customer design request:\n' + dto.prompt;
      const agentResult = await this.traceStep(traceId, 'design execution / Agent v2', () =>
        this.jerseyDesignAgent.generateDesignDocument(
          systemPrompt,
          customerRequest,
          productType,
          undefined,
          physicalRegionIds.length ? physicalRegionIds : undefined,
          traceId,
        ),
      );
      const combinedAgentResult = agentResult;
      const finalDocument = agentResult.designDocument;
      const mutationToolNames = new Set([
        'set_region_color',
        'add_panel_overlay',
        'generate_panel_overlay',
        'add_text',
        'add_pattern',
        'add_decal',
      ]);
      if (!agentResult.toolResults.some((item) => item.name && mutationToolNames.has(item.name))) {
        throw new Error('Agent completed without making any design-state changes.');
      }
      const actualRegionIds = new Set(boundary.garmentRegions.map((region) => region.id));
      const designDocument = JerseyDesignDocumentSchema.parse({
        ...finalDocument,
        metadata: {
          ...finalDocument.metadata,
          explanation: finalDocument.metadata.explanation || combinedAgentResult.text,
        },
      });

      return {
        jerseyColors: designDocument.layers.colorControls,
        colorsRationale: designDocument.metadata.colorsRationale || '',
        texts: designDocument.layers.texts,
        decals: designDocument.layers.decals,
        patterns: designDocument.layers.patterns,
        regionLayers: designDocument.layers.regionLayers,
        panelOverlays: designDocument.layers.panelOverlays,
        explanation: designDocument.metadata.explanation || combinedAgentResult.text,
        designDocument,
        designDocumentV2: agentResult.designDocumentV2,
        _actualRegionIds: Array.from(actualRegionIds),
        _generatedAssets: combinedAgentResult.generatedAssets,
      };
    } catch (error) {
      this.logger.error(
        '[AI Design][' + traceId + '] Tool-driven Agent path failed after ' + (Date.now() - startedAt) + 'ms: ' + this.getErrorMessage(error),
      );
      return null;
    }
  }

  private async tryBuildRealDesignResult(dto: AiDesignDto, userId: number, taskId: string) {
    if (!this.hasZhipuKey()) return null;

    const productType = dto.productType || 'sportswear';
    // Resolve the actual SVG template before asking the LLM. This makes the
    // template anchors deterministic even if the model skips its boundary tool.
    const templateBoundary = await this.jerseyDesignAgent.getTemplateBoundary(productType);
    const templateAnchorSummary = {
      viewBox: templateBoundary.viewBox,
      garmentRegions: templateBoundary.garmentRegions.map((region) => ({
        id: region.id,
        side: region.side,
        bounds: region.bounds,
        allowedOperations: region.allowedOperations,
      })),
      imageSlots: templateBoundary.imageSlots,
      textPaths: templateBoundary.textPaths.map((item) => ({
        pathId: item.pathId,
        purpose: item.purpose,
        bounds: item.bounds,
      })),
    };
    const patternSummary = (dto.availablePatterns || [])
      .map((pattern) => {
        const keywords = Array.isArray(pattern.keywords) ? pattern.keywords.join('/') : '';
        return `${pattern.id}: ${pattern.name || pattern.id}${pattern.category ? ` [${pattern.category}]` : ''}${keywords ? ` keywords(${keywords})` : ''}`;
      })
      .join('; ');
    const physicalRegionIds = (templateBoundary.garmentRegions || []).map((region) => region.id);

    const systemInstruction = `You are a high-end athletic sportswear fashion designer.
Given a design intent/concept described by a client, formulate a professional "Design Catalog Sketch Proposal".
Return strict JSON only. No markdown.
Do not include double quote characters inside string values unless they are valid JSON escapes.
Keep every string value short and single-line.
You must recommend jersey colors, a Chinese colorsRationale, 0-2 typographic elements, 0-2 purposeful decorative badge decal specifications when genuinely needed; use only purposeful, non-redundant placements, and 0-2 pattern specifications.
Do NOT invent typography coordinates. Assign each text element to the matching exact SVG text anchor using targetPathId: TEAM_NAME, NUMBER_FRONT, PLAYER_NAME, or NUMBER_BACK. The backend calculates its canvas position from the SVG path bounds. Do NOT output leftRatio/topRatio.
Fonts must be one of: American Captain, Athletic, Komikazoom, Hardsign, summber-bike.
The garment productType is "${productType}".
Physical garment regions are defined ONLY by the pure SVG template. You MUST inspect them with get_jersey_boundary. Color-control IDs such as COLOUR_* are editable fill groups, not physical garment panels; never use them as semantic region geometry.
Authoritative SVG template anchors (already parsed from the real boundary file): ${JSON.stringify(templateAnchorSummary)}. Use only these exact text path IDs and logo slot IDs. The backend will calculate final coordinates from their bounds. You may call get_jersey_boundary for additional details. Use only semantic IDs returned by that tool. When you need the exact outline of a region to plan a detailed overlay or clip, call get_garment_region for that one region; do not request every region's geometry. For any proposed decal placement, call validate_image_placement and revise invalid placements.
IMPORTANT: jerseyColors stores plain solid base colors keyed by physical region IDs from the actual template. Use ONLY these exact IDs: ${physicalRegionIds.join(', ') || 'none'}. This includes COLLAR when present. Do not use legacy COLOUR_* IDs as physical regions. Use current color values as context: ${JSON.stringify(dto.currentColors || {})}. Never invent a region ID or color family; when the customer specifies black, electric blue, silver and white, all garment regions and typography must stay within those colors. Do not let a diagonal overlay cross team names or numbers. Sleeves are short horizontal strips: set their plain base color with the corresponding physical region ID; do not generate a torso-style graphic for them. Do not generate a back panel image for a plain solid base color or subtle repeat texture.
Physical garment regions are a separate system. Use only semantic IDs returned by get_jersey_boundary for patterns.targetPartIds and regionLayers. Never put COLOUR_* IDs into targetPartIds.

Primary text already on garment: ${dto.primaryText || 'none'}.
Available reusable preset patterns: ${patternSummary || 'none, AI may choose generated_svg when a custom repeat pattern is needed'}.
Do not emit regionLayers for plain colors. Keep regionLayers reserved for future region-specific special artwork only when a supported asset/layer operation is available; current plain solid fills always belong in jerseyColors.\nUse patterns for repeating body textures such as camo, stripes, lightning textures, geometry, mesh, halftone, or subtle all-over motifs.
Use decals for badges, mascots, crests, emblems, sponsors, and symbolic chest graphics.
Patterns must include source, patternId when using source preset, libraryKeyword, brief, designIdea in Chinese, targetMode, targetPartIds, scale, angle, opacity, offsetX, offsetY, patternColor, bgColorMode.
If a custom repeat texture is required and presets are not a good match, use source generated_svg.
When targetMode is all, targetPartIds must be an empty array. When targetMode is parts, targetPartIds must be chosen only from semantic garment region IDs returned by get_jersey_boundary.
Decals must include role, libraryKeyword, designIdea in Chinese, imagenPrompt, targetSlotId, scale, removeBackground. Decide removeBackground per decal: set true only when the artwork should have no visible rectangular/solid backdrop (for example an isolated crest, mascot, emblem, or standalone mark on a plain white/near-white generated background); set false when a designed badge plate, shield fill, colored circle, gradient, texture, or other intentional background is part of the artwork and must be preserved. Do not blindly remove every white area: the frontend algorithm removes edge-connected light backgrounds, so use true only when that treatment is appropriate. Keep decals compact and professional: use scale between 0.25 and 0.55 (normally 0.35-0.45 for chest crests and small marks; only a primary team crest may approach 0.55). Never use scale above 0.65. The frontend already applies a conservative fit-to-canvas size. For a standard team basketball jersey, normally return ONE primary team crest. Add at most ONE secondary mark only when it has a real identity or functional purpose and is supported by the customer brief. Never invent sponsor marks or decorative filler. Player names and jersey numbers normally belong to editable text layers; do not duplicate them in decals unless explicitly requested as part of the crest design. Decal crests may include intentional team initials, monograms, lettering, badge text, or identity numbers. Never exceed 2 decals. Give each decal a unique id and a distinct appropriate targetSlotId where possible; do not collapse several requested marks into one decal and do not duplicate the same mark across slots without a design reason. Choose targetSlotId only from the returned imageSlots IDs (LOGO_TEAM, LOGO_TOP_LEFT, LOGO_TOP_RIGHT, LOGO_BACK, LOGO_BOTTOM). Never invent logo coordinates or use leftRatio/topRatio. You may call search_jersey_assets to find reusable library artwork. Custom decal image generation: ${dto.generateCustomDecal ? 'ENABLED - backend will generate one independent image for every returned decal after planning' : 'DISABLED - return decal specifications only; do not generate images'}.
The JSON shape must be:
{
  "jerseyColors": {"COLOUR_BASE":"#hex","COLOUR_SECONDARY":"#hex","COLOUR_PRIMARY":"#hex"},
  "colorsRationale": "Chinese sentence",
  "texts": [{"text":"...","targetPathId":"TEAM_NAME","fill":"#hex","fontFamily":"...","fontSize":44,"isCurved":true,"curveValue":30}],
  "decals": [{"role":"primary_badge","targetSlotId":"LOGO_TOP_LEFT","libraryKeyword":"star","designIdea":"...","imagenPrompt":"...","scale":0.4,"removeBackground":true}],
  "patterns": [{"source":"preset","patternId":"stripes_diag","libraryKeyword":"stripes","brief":"fast diagonal stripe repeat","designIdea":"...","targetMode":"parts","targetPartIds":["FRONT_BODY","BACK_BODY"],"scale":1.0,"angle":0,"opacity":0.28,"offsetX":0,"offsetY":0,"patternColor":"#ffffff","bgColorMode":"use_part_color"}],\n  "regionLayers": [{"regionId":"COLLAR","layers":[{"id":"collar-continuous","fill":"#1677FF","scale":1.0}]}],
  "panelOverlays": [{"id":"front-diagonal-sash","regionId":"FRONT_BODY","fill":"#F55A14","description":"Diagonal orange chest sash","points":[{"x":0.08,"y":0.35},{"x":0.92,"y":0.16},{"x":0.92,"y":0.34},{"x":0.08,"y":0.56}]}],
  "explanation": "Chinese paragraph"
}`;

    try {
      const threadId = dto.conversationId
        ? `user-${userId}-design-${dto.conversationId}`
        : `user-${userId}-design-${taskId}`;
      const agentResult = await this.jerseyDesignAgent.generateDesign(
        systemInstruction,
        `Design Request: ${dto.prompt}`,
        threadId,
      );
      const rawDesign = this.parseJsonObject(agentResult.text);
      let validation = JerseyDesignOutputSchema.safeParse(rawDesign);

      if (!validation.success) {
        this.logger.warn(
          'Design agent output failed schema validation; requesting one constrained repair: ' +
            JSON.stringify(validation.error.issues),
        );
        const repairedText = await this.jerseyDesignAgent.repairDesignOutput(
          agentResult.text,
          validation.error.issues,
        );
        validation = JerseyDesignOutputSchema.safeParse(
          this.parseJsonObject(repairedText),
        );
      }

      if (!validation.success) {
        throw new Error(
          '设计 Agent 输出修复后仍未通过 Schema 校验：' +
            validation.error.issues
              .map((issue) => `${issue.path.join('.')} - ${issue.message}`)
              .join('; '),
        );
      }

      const parsedDesign = validation.data;
      const boundaryData = templateBoundary;
      const allowedRegionIds = new Set<string>(
        (boundaryData.garmentRegions || []).map((region) => region.id),
      );
      const allowedColorIds = new Set(
        (dto.availableColorParts || []).map((part) => part.id),
      );
      const normalized = this.normalizeDesignResult(
        parsedDesign,
        allowedRegionIds,
        allowedColorIds.size ? allowedColorIds : undefined,
        boundaryData,
      );
      return {
        ...normalized,
        // regionLayers is a declarative frontend operation payload.
        // FabricEditor creates editable objects and applies ClipPath on the client.
        _actualRegionIds: allowedRegionIds ? Array.from(allowedRegionIds) : Object.keys(normalized.jerseyColors),
        _generatedAssets: agentResult.generatedAssets,
      };
    } catch (error) {
      this.logger.warn(`Zhipu LangGraph design agent failed, fallback will be used: ${this.getErrorMessage(error)}`);
      return null;
    }
  }

  private async buildLogoResult(dto: AiLogoDto) {
    const keyword = this.pickKeyword(dto.prompt);
    const matches = await this.getLocalMatches(keyword, 9);
    const outputFormat = dto.outputFormat || 'png';
    const imageUrl =
      outputFormat === 'svg'
        ? await this.tryBuildRealLogoSvg(dto)
        : await this.tryBuildRealLogoImage(dto);

    return {
      keyword,
      outputFormat,
      imageUrl: imageUrl || matches[0]?.svgUrl || null,
      localMatches: matches,
    };
  }

  private async tryBuildRealLogoSvg(dto: AiLogoDto) {
    if (!this.hasGeminiKey()) return null;

    const stylePrompt = dto.style ? `Logo style preset: ${dto.style}. ` : '';
    const colorContext = dto.inheritColors
      ? `Use jersey colors: base ${dto.baseColor || '#ffffff'}, accent ${dto.accentColor || '#111111'}. `
      : '';
    try {
      return await this.generateSvgDataUrl(
        `${stylePrompt}Central subject is: "${dto.prompt}". ${colorContext}Modern detailed sportswear vector emblem with layered mascot/logo illustration.`,
        'logo',
      );
    } catch (error) {
      this.logger.warn(`Gemini logo SVG generation failed, fallback will be used: ${this.getErrorMessage(error)}`);
      return null;
    }
  }

  private async tryBuildRealLogoImage(dto: AiLogoDto) {
    if (!this.hasImageGenerationConfig()) return null;

    const stylePrompt = dto.style ? `Logo style preset: ${dto.style}. ` : '';
    const colorContext = dto.inheritColors
      ? `The primary colors must match jersey colors: base ${dto.baseColor || '#ffffff'}, accent ${dto.accentColor || '#111111'}. `
      : '';
    try {
      return await this.generateImageDataUrl(
        `${stylePrompt}Central subject is: "${dto.prompt}". ${colorContext}Clean outline, no complex gradients or busy photo textures, isolated on pure solid white background, sharp vector sportswear sticker feel.`,
        '1:1',
      );
    } catch (error) {
      this.logger.warn(`Image provider logo generation failed, fallback will be used: ${this.getErrorMessage(error)}`);
      return null;
    }
  }

  private async buildModelPreviewResult(dto: AiModelPreviewDto) {
    if (!this.hasGeminiKey()) {
      return { accepted: true, imageUrl: null, usedGemini: false };
    }

    const prompt = `${dto.prompt}

Critical icon placement rule: every logo, crest, badge, emblem, and decorative icon must stay in the exact same relative position, scale, spacing, and alignment as shown in the reference preview. Do not move icons to a different chest, sleeve, shoulder, collar, hem, or torso zone.`;
    const parts: GeminiPart[] = [{ text: prompt }];
    this.appendDataUrlPart(parts, dto.snap3d, 'Reference Image 1: 3D WebGL Mockup');
    this.appendDataUrlPart(parts, dto.snap2d, 'Reference Image 2: 2D Layout Blueprint');

    try {
      const imageUrl = await this.generateImageDataUrlFromParts(parts, '1:1');
      return { accepted: true, imageUrl, usedGemini: true };
    } catch (error) {
      this.logger.warn(`Gemini model preview failed: ${this.getErrorMessage(error)}`);
      return { accepted: true, imageUrl: null, usedGemini: false };
    }
  }

  private async buildFallbackDesignResult(dto: AiDesignDto) {
    const lowerPrompt = dto.prompt.toLowerCase();
    const isFire =
      lowerPrompt.includes('fire') ||
      lowerPrompt.includes('red') ||
      dto.prompt.includes('火') ||
      dto.prompt.includes('红') ||
      lowerPrompt.includes('phoenix');
    const isMinimal =
      lowerPrompt.includes('minimal') ||
      lowerPrompt.includes('white') ||
      dto.prompt.includes('极简') ||
      dto.prompt.includes('白');

    const palette = isFire
      ? {
          base: '#9a1010',
          secondary: '#130c0c',
          primary: '#ffbb00',
          hem: '#130c0c',
          text: 'PHOENIX',
          number: '08',
          keyword: 'flame',
          rationale: '高饱和烈焰红与炭黑形成强对抗视觉，适合强调速度、爆发和团队斗志。',
        }
      : isMinimal
        ? {
            base: '#f5f5f7',
            secondary: '#1c1c1e',
            primary: '#651fff',
            hem: '#1c1c1e',
            text: 'NEO-GRID',
            number: '01',
            keyword: 'hexagon',
            rationale: '冷白底色搭配深灰结构线和电光紫点缀，呈现克制、科技和高级运动感。',
          }
        : {
            base: '#1e3a8a',
            secondary: '#0f172a',
            primary: '#22c55e',
            hem: '#0f172a',
            text: 'AURORA',
            number: '23',
            keyword: 'star',
            rationale: '深蓝主色稳重清晰，荧光绿作为速度线点亮整体，让球衣更适合赛场识别。',
          };

    return {
      jerseyColors: {
        FRONT_BODY: palette.base,
        BACK_BODY: palette.base,
        COLLAR: palette.secondary,
        LEFT_SLEEVE: palette.secondary,
        RIGHT_SLEEVE: palette.secondary,
      },
      colorsRationale: palette.rationale,
      texts: [
        {
          text: palette.text,
          targetPathId: 'TEAM_NAME',
          fill: palette.secondary,
          fontFamily: 'American Captain',
          fontSize: 44,
          isCurved: true,
          curveValue: 30,
          leftRatio: 0.5,
          topRatio: 0.54,
        },
        {
          text: palette.number,
          targetPathId: 'NUMBER_FRONT',
          fill: palette.primary,
          fontFamily: 'Athletic',
          fontSize: 66,
          isCurved: false,
          curveValue: 0,
          leftRatio: 0.5,
          topRatio: 0.72,
        },
      ],
      decals: [
        {
          role: 'primary_badge',
          targetSlotId: 'LOGO_TOP_LEFT',
          libraryKeyword: palette.keyword,
          designIdea: '核心徽章用于强化球队精神符号，建议放在左胸或中心偏上位置。',
          imagenPrompt: `A clean sports emblem featuring ${palette.keyword}`,
          leftRatio: 0.33,
          topRatio: 0.42,
          scale: 0.65,
        },
        {
          role: 'brand_logo',
          targetSlotId: 'LOGO_TOP_RIGHT',
          libraryKeyword: 'shield',
          designIdea: '盾牌元素适合作为品牌识别，传递防守、秩序和团队凝聚力。',
          imagenPrompt: 'A minimalist high tech sportswear shield logo',
          leftRatio: 0.67,
          topRatio: 0.42,
          scale: 0.45,
        },
        {
          role: 'sponsor',
          targetSlotId: 'LOGO_TEAM',
          libraryKeyword: 'star',
          designIdea: '星形横向标识适合胸前赞助位，增强冠军感和纪念属性。',
          imagenPrompt: 'A clean horizontal sports award motif featuring a tiny star',
          leftRatio: 0.5,
          topRatio: 0.33,
          scale: 0.55,
        },
      ],
      patterns: [
        {
          source: isMinimal ? 'preset' : 'generated_svg',
          patternId: isMinimal ? 'carbon_hexagon' : '',
          libraryKeyword: isMinimal ? 'hexagon' : 'flame',
          brief: isMinimal ? 'subtle technical hex mesh repeat' : 'flame speed shards repeat texture',
          designIdea: isMinimal
            ? '主身片加入轻量科技六边形暗纹，增强质感但不过分抢戏。'
            : '主身片叠加火焰速度碎片重复纹理，强化爆发感与进攻气质。',
          targetMode: 'parts',
          targetPartIds: ['FRONT_BODY'],
          scale: isMinimal ? 0.95 : 1.1,
          angle: isMinimal ? 0 : 18,
          opacity: isMinimal ? 0.18 : 0.3,
          offsetX: 0,
          offsetY: 0,
          patternColor: isMinimal ? palette.primary : '#ffffff',
          bgColorMode: 'use_part_color',
        },
      ],
      explanation: `基于“${dto.prompt}”生成的球衣方案：先确定主色情绪，再用胸前文字、号码、底纹与徽章建立团队识别。`,
    };
  }

  private normalizeDesignResult(
    result: any,
    allowedRegionIds?: Set<string>,
    allowedColorIds?: Set<string>,
    boundaryData?: {
      viewBox?: { x: number; y: number; width: number; height: number };
      textPaths?: Array<{ pathId: string; bounds: { x: number; y: number; width: number; height: number } }>;
      imageSlots?: Array<{ id: string; x: number; y: number; width: number; height: number }>;
    },
  ) {
    if (
      !result?.jerseyColors ||
      !Array.isArray(result.texts) ||
      !Array.isArray(result.decals) ||
      !Array.isArray(result.patterns)
    ) {
      throw new BadRequestException('AI 返回的设计结构不完整');
    }

    const allowedColorKeys = new Set([
      ...(allowedColorIds || []),
      ...(allowedRegionIds || []),
    ]);
    const jerseyColors = Object.fromEntries(
      Object.entries(result.jerseyColors).filter(([colorId, color]) =>
        this.isHexColor(String(color)) &&
        (!allowedColorKeys.size || allowedColorKeys.has(colorId)),
      ),
    );
    if (
      !Object.keys(jerseyColors).length &&
      (!allowedColorKeys.size || allowedColorKeys.has('COLOUR_BASE'))
    ) {
      jerseyColors.COLOUR_BASE = '#f5f5f7';
    }

    return {
      jerseyColors,
      colorsRationale: result.colorsRationale || '',
      texts: result.texts.slice(0, 12).map((text) => {
        const anchor = boundaryData?.textPaths?.find((item) => item.pathId === text.targetPathId);
        if (!anchor) {
          throw new BadRequestException(`SVG text anchor "${text.targetPathId}" was not found in the active jersey template.`);
        }
        const viewBox = boundaryData?.viewBox;
        const centerX = anchor ? anchor.bounds.x + anchor.bounds.width / 2 : undefined;
        const centerY = anchor ? anchor.bounds.y + anchor.bounds.height / 2 : undefined;
        return {
          text: String(text.text || 'TEAM').slice(0, 20),
          targetPathId: anchor?.pathId || undefined,
          fill: text.fill || '#111111',
          fontFamily: text.fontFamily || 'American Captain',
          fontSize: Number(text.fontSize) || 44,
          isCurved: Boolean(text.isCurved),
          curveValue: Number(text.curveValue) || 0,
          leftRatio: viewBox && centerX !== undefined
            ? this.clampNumber((centerX - viewBox.x) / viewBox.width, 0, 1, 0.5)
            : 0.5,
          topRatio: viewBox && centerY !== undefined
            ? this.clampNumber((centerY - viewBox.y) / viewBox.height, 0, 1, 0.6)
            : 0.6,
        };
      }),
      decals: result.decals.slice(0, 8).map((decal, index) => {
        const slot = boundaryData?.imageSlots?.find((item) => item.id === decal.targetSlotId);
        if (!slot) {
          throw new BadRequestException(`SVG logo slot "${decal.targetSlotId}" was not found in the active jersey template.`);
        }
        const viewBox = boundaryData?.viewBox;
        const role = decal.role || 'primary_badge';
        const generatedId = `${String(role).toLowerCase().replace(/[^a-z0-9_-]/g, '-')}-${index + 1}`;
        return {
          id: String(decal.id || generatedId).slice(0, 40),
          role,
          targetSlotId: slot?.id || undefined,
          libraryKeyword: decal.libraryKeyword || 'star',
          designIdea: decal.designIdea || '',
          imagenPrompt: decal.imagenPrompt || `A clean sports emblem featuring ${decal.libraryKeyword || 'star'}`,
          leftRatio: slot && viewBox
            ? this.clampNumber((slot.x + slot.width / 2 - viewBox.x) / viewBox.width, 0, 1, 0.5)
            : 0.5,
          topRatio: slot && viewBox
            ? this.clampNumber((slot.y + slot.height / 2 - viewBox.y) / viewBox.height, 0, 1, 0.42)
            : 0.42,
          scale: Number(decal.scale) || 0.6,
        };
      }),
      panelOverlays: Array.isArray(result.panelOverlays)
        ? result.panelOverlays
            .filter((overlay) =>
              overlay &&
              /^[a-z0-9_-]{1,40}$/.test(String(overlay.id || '')) &&
              ['FRONT_BODY', 'BACK_BODY', 'COLLAR', 'LEFT_SLEEVE', 'RIGHT_SLEEVE'].includes(overlay.regionId) &&
              (!allowedRegionIds || allowedRegionIds.has(overlay.regionId)) &&
              this.isHexColor(overlay.fill) &&
              Array.isArray(overlay.points) &&
              overlay.points.length >= 3 &&
              overlay.points.length <= 12,
            )
            .slice(0, 30)
            .map((overlay) => ({
              id: String(overlay.id),
              regionId: overlay.regionId,
              fill: overlay.fill,
              description: String(overlay.description || '').slice(0, 240),
              points: overlay.points.map((point) => ({
                x: this.clampNumber(point.x, 0, 1, 0),
                y: this.clampNumber(point.y, 0, 1, 0),
              })),
            }))
        : [],
      regionLayers: Array.isArray(result.regionLayers)
        ? result.regionLayers
            .filter((regionPlan) =>
              regionPlan?.regionId === 'COLLAR' &&
              (!allowedRegionIds || allowedRegionIds.has(regionPlan.regionId)),
            )
            .slice(0, 1)
            .map((regionPlan) => ({
              regionId: regionPlan.regionId,
              layers: (Array.isArray(regionPlan.layers) ? regionPlan.layers : [])
                .filter((layer) =>
                  /^[a-z0-9_-]{1,40}$/.test(String(layer?.id || '')) &&
                  this.isHexColor(layer?.fill),
                )
                .slice(0, 3)
                .map((layer) => ({
                  id: String(layer.id),
                  fill: layer.fill,
                  scale: this.clampNumber(layer.scale, 0.55, 1, 1),
                })),
            }))
            .filter((regionPlan) => regionPlan.layers.length >= 2)
        : [],
      patterns: result.patterns.slice(0, 2).map((pattern) => ({
        source: pattern.source === 'generated_svg' ? 'generated_svg' : 'preset',
        patternId: pattern.patternId || '',
        libraryKeyword: pattern.libraryKeyword || '',
        brief: String(pattern.brief || pattern.libraryKeyword || 'sports repeat texture').slice(
          0,
          120,
        ),
        designIdea: pattern.designIdea || '',
        targetMode: pattern.targetMode === 'parts' ? 'parts' : 'all',
        targetPartIds: Array.isArray(pattern.targetPartIds)
          ? pattern.targetPartIds.map((partId) => String(partId)).slice(0, 6)
          : [],
        scale: this.clampNumber(pattern.scale, 0.2, 3, 1),
        angle: this.clampNumber(pattern.angle, 0, 360, 0),
        opacity: this.clampNumber(pattern.opacity, 0.1, 1, 0.3),
        offsetX: this.clampNumber(pattern.offsetX, -200, 200, 0),
        offsetY: this.clampNumber(pattern.offsetY, -200, 200, 0),
        patternColor: pattern.patternColor || '#ffffff',
        bgColorMode: pattern.bgColorMode || 'use_part_color',
        url: pattern.url || null,
        name: pattern.name || '',
        category: pattern.category || '',
      })),
      explanation: result.explanation || '',
    };
  }

  private async resolveDesignPatterns(
    patterns: DesignPatternPlan[],
    dto: AiDesignDto,
    inferredPartIds: Set<string> = new Set(),
    traceId = 'untracked',
    blueprint?: JerseyDesignBlueprint,
  ): Promise<DesignPatternPlan[]> {
    if (!Array.isArray(patterns) || !patterns.length) {
      return [];
    }

    const requestedPartIds = new Set((dto.availableColorParts || []).map((part) => part.id));
    // The pure template's semantic region registry is authoritative. Legacy
    // availableColorParts may still contain COLOUR_* IDs and must not override it.
    const availablePartIds = inferredPartIds.size ? inferredPartIds : requestedPartIds;
    const availablePatterns = Array.isArray(dto.availablePatterns) ? dto.availablePatterns : [];
    const resolvedPatterns: DesignPatternPlan[] = [];

    for (const rawPattern of patterns) {
      const normalized = this.normalizePatternPlan(rawPattern, availablePartIds);
      if (!normalized) {
        continue;
      }

      if (normalized.source === 'preset') {
        const preset = this.findBestPatternPreset(
          availablePatterns,
          normalized.patternId,
          normalized.libraryKeyword,
          normalized.brief,
        );
        if (preset?.url) {
          normalized.patternId = preset.id;
          normalized.name = preset.name;
          normalized.category = preset.category;
          normalized.url = preset.url;
          if (!normalized.libraryKeyword) {
            normalized.libraryKeyword = preset.keywords?.[0] || preset.name || preset.id;
          }
        } else {
          normalized.source = 'generated_svg';
        }
      }

      if (normalized.source === 'generated_svg') {
        try {
          const patternStartedAt = Date.now();
          this.logger.log(`[AI Design][${traceId}] START SVG pattern generation brief="${normalized.brief.slice(0, 80)}"`);
          const blueprintContext = blueprint
            ? [
                'Uniform concept: ' + blueprint.concept,
                'Style: ' + blueprint.style,
                'Visual language: ' + blueprint.visualLanguage.join(', '),
                'Graphic rules: ' + blueprint.graphicRules.join('; '),
              ].join('. ')
            : '';
          const generated = await this.svgPatternPipeline.generate({
            brief: normalized.brief,
            designIdea: [blueprintContext, normalized.designIdea].filter(Boolean).join('. '),
            productType: dto.productType || 'sportswear',
            patternColor: normalized.patternColor,
          });
          this.logger.log(`[AI Design][${traceId}] DONE SVG pattern generation (${Date.now() - patternStartedAt}ms), attempts=${generated.attempts}, valid=${generated.validation?.valid}`);
          normalized.url = `data:image/svg+xml;base64,${Buffer.from(generated.svg, 'utf8').toString('base64')}`;
          normalized.generationAttempts = generated.attempts;
          normalized.validation = generated.validation;
        } catch (error) {
          this.logger.warn(
            `[${traceId}] Pattern SVG generation failed, trying preset fallback: ${this.getErrorMessage(error)}`,
          );
          const fallbackPreset = this.findBestPatternPreset(
            availablePatterns,
            normalized.patternId,
            normalized.libraryKeyword,
            normalized.brief,
          );
          if (fallbackPreset?.url) {
            normalized.source = 'preset';
            normalized.patternId = fallbackPreset.id;
            normalized.name = fallbackPreset.name;
            normalized.category = fallbackPreset.category;
            normalized.url = fallbackPreset.url;
          } else {
            normalized.generationError = this.getErrorMessage(error);
          }
        }
      }

      if (normalized.url || normalized.generationError) {
        resolvedPatterns.push(normalized);
      }
    }

    return resolvedPatterns.slice(0, 2);
  }

  private normalizePatternPlan(
    pattern: DesignPatternPlan,
    availablePartIds: Set<string>,
  ): DesignPatternPlan | null {
    if (!pattern || !pattern.brief) {
      return null;
    }

    const targetMode = pattern.targetMode === 'parts' ? 'parts' : 'all';
    const requestedPartIds = Array.isArray(pattern.targetPartIds)
      ? pattern.targetPartIds
      : [];
    const filteredPartIds =
      targetMode === 'parts'
        ? requestedPartIds.filter((partId) => availablePartIds.has(partId))
        : [];

    // Never broaden a region-specific pattern to the whole garment when the
    // model supplies invalid or unavailable region IDs.
    if (
      targetMode === 'parts' &&
      (!requestedPartIds.length || filteredPartIds.length !== requestedPartIds.length)
    ) {
      return null;
    }

    return {
      source: pattern.source === 'generated_svg' ? 'generated_svg' : 'preset',
      patternId: pattern.patternId || '',
      libraryKeyword: pattern.libraryKeyword || '',
      brief: String(pattern.brief).slice(0, 120),
      designIdea: pattern.designIdea || '',
      targetMode,
      targetPartIds: filteredPartIds.length > 0 ? filteredPartIds : [],
      scale: this.clampNumber(pattern.scale, 0.2, 3, 1),
      angle: this.clampNumber(pattern.angle, 0, 360, 0),
      opacity: this.clampNumber(pattern.opacity, 0.1, 1, 0.3),
      offsetX: this.clampNumber(pattern.offsetX, -200, 200, 0),
      offsetY: this.clampNumber(pattern.offsetY, -200, 200, 0),
      patternColor: this.isHexColor(pattern.patternColor) ? pattern.patternColor : '#ffffff',
      bgColorMode: pattern.bgColorMode || 'use_part_color',
    };
  }

  private findBestPatternPreset(
    patterns: AvailablePatternOption[],
    patternId?: string,
    libraryKeyword?: string,
    brief?: string,
  ) {
    if (!Array.isArray(patterns) || !patterns.length) {
      return null;
    }

    const normalizedId = (patternId || '').toLowerCase();
    if (normalizedId) {
      const directMatch = patterns.find((pattern) => pattern.id.toLowerCase() === normalizedId);
      if (directMatch) {
        return directMatch;
      }
    }

    const haystack = `${libraryKeyword || ''} ${brief || ''}`.toLowerCase();
    if (!haystack.trim()) {
      return patterns[0];
    }

    let best: AvailablePatternOption | null = null;
    let bestScore = -1;
    for (const pattern of patterns) {
      const terms = [
        pattern.id,
        pattern.name || '',
        pattern.category || '',
        ...(Array.isArray(pattern.keywords) ? pattern.keywords : []),
      ]
        .filter(Boolean)
        .map((term) => term.toLowerCase());
      const score = terms.reduce((acc, term) => (haystack.includes(term) ? acc + 1 : acc), 0);
      if (score > bestScore) {
        best = pattern;
        bestScore = score;
      }
    }
    return bestScore > 0 ? best : null;
  }

  private clampNumber(value: unknown, min: number, max: number, fallback: number) {
    const num = Number(value);
    if (!Number.isFinite(num)) {
      return fallback;
    }
    return Math.min(max, Math.max(min, num));
  }

  private isHexColor(value?: string) {
    return typeof value === 'string' && /^#([0-9a-fA-F]{6}|[0-9a-fA-F]{3})$/.test(value);
  }

  private pickKeyword(prompt: string) {
    const lowerPrompt = prompt.toLowerCase();
    if (lowerPrompt.includes('lion') || prompt.includes('狮')) return 'lion';
    if (lowerPrompt.includes('eagle') || prompt.includes('鹰')) return 'eagle';
    if (lowerPrompt.includes('dragon') || prompt.includes('龙')) return 'dragon';
    if (lowerPrompt.includes('wolf') || prompt.includes('狼')) return 'wolf';
    if (lowerPrompt.includes('fire') || prompt.includes('火')) return 'flame';
    if (lowerPrompt.includes('shield') || prompt.includes('盾')) return 'shield';
    if (lowerPrompt.includes('star') || prompt.includes('星')) return 'star';
    return 'star';
  }

  private async getLocalMatches(keyword: string, limit: number) {
    const queryResult = await this.resourcesService.findAll({
      search: keyword,
      limit,
      page: 1,
    });

    return queryResult.items.map((item) => ({
      id: item.id,
      name: item.name,
      svgContent: item.svgContent,
      relativePath: item.relativePath,
      svgUrl: `${process.env.RESOURCE_BASE_URL || 'http://localhost:3000'}/resources/${item.relativePath}`,
    }));
  }

  private async generateImageDataUrl(prompt: string, aspectRatio: string) {
    return this.imageGenerationService.generateImage(prompt, aspectRatio);
  }

  private async generateImageDataUrlFromParts(parts: GeminiPart[], aspectRatio: string) {
    const response = await this.generateGeminiContent(GEMINI_IMAGE_MODEL, parts, {
      imageConfig: { aspectRatio },
    });
    const imagePart = this.extractImagePart(response);
    await this.saveDebugImage(imagePart.data, imagePart.mimeType);
    return `data:${imagePart.mimeType};base64,${imagePart.data}`;
  }

  private async generateSvgDataUrl(subjectPrompt: string, kind: 'badge' | 'logo') {
    const prompt = `Act as an expert SVG designer. Generate a responsive, modern, and highly detailed SVG ${kind} for sportswear printing.

Subject:
${subjectPrompt}

Constraints & Code Requirements:
- Output ONLY valid, raw, unwrapped XML SVG code. No explanations, no markdown wrapper, no \`\`\`xml.
- Use a single <svg> root with xmlns="http://www.w3.org/2000/svg", viewBox="0 0 800 800", width="800", height="800", preserveAspectRatio="xMidYMid meet".
- Transparent background: do not draw a background rectangle, checkerboard, white square, or solid backdrop.
- Use clean semantic elements: <defs>, <linearGradient>, <radialGradient>, <g>, <path>, <circle>, <ellipse>, <polygon>, <line>, and <text> only.
- Group logical parts using <g> with clean id attributes such as id="outer-shield", id="main-mascot", id="accent-lines", id="highlights", id="typography".
- Use vector-friendly math: precise cubic bezier curves for smooth organic shapes and dynamic sports-logo silhouettes.
- Create a rich layered emblem, not a simple icon: include 12 to 30 visible vector elements, layered highlights, contour strokes, internal detail lines, and 2 to 4 gradient definitions.
- Keep it practical for Fabric.js and jersey printing: no raster images, no embedded base64, no external links, no scripts, no animations, no CSS imports, no filters, no masks.
- Use the provided jersey colors when present, plus darker/lighter accent variants. Keep contrast strong on fabric.
- Center the artwork with padding and make it look like a professional badge/logo decal for the chest of a jersey.`;

    const response = await this.generateGeminiContent(GEMINI_TEXT_MODEL, [{ text: prompt }], {
      maxOutputTokens: 8192,
    });
    const svg = this.sanitizeSvg(this.extractText(response));
    const base64 = Buffer.from(svg, 'utf8').toString('base64');
    return `data:image/svg+xml;base64,${base64}`;
  }

  private sanitizeSvg(text: string) {
    const svg = this.extractSvgMarkup(text);
    if (!svg) {
      throw new Error('Gemini did not return SVG markup');
    }

    let sanitized = svg
      .replace(/<script[\s\S]*?<\/script>/gi, '')
      .replace(/\son\w+="[^"]*"/gi, '')
      .replace(/\son\w+='[^']*'/gi, '')
      .replace(/\s(?:href|xlink:href)=["'](?:https?:|data:|javascript:)[^"']*["']/gi, '')
      .trim();

    if (!/xmlns=/.test(sanitized)) {
      sanitized = sanitized.replace('<svg', '<svg xmlns="http://www.w3.org/2000/svg"');
    }

    return sanitized;
  }

  private extractSvgMarkup(text: string) {
    const normalized = text
      .trim()
      .replace(/^```(?:svg|xml)?\s*/i, '')
      .replace(/\s*```$/i, '')
      .trim();
    const match = normalized.match(/<svg[\s\S]*?<\/svg>/i);
    return match?.[0] || null;
  }

  private async saveDebugImage(base64Data: string, mimeType: string) {
    try {
      const extension = this.getImageExtension(mimeType);
      const safeModel = GEMINI_IMAGE_MODEL.replace(/[^\w.-]/g, '_');
      const fileName = `${new Date().toISOString().replace(/[:.]/g, '-')}-${safeModel}.${extension}`;
      const debugDir = path.resolve(process.cwd(), AI_IMAGE_DEBUG_DIR);
      const filePath = path.join(debugDir, fileName);

      await fs.mkdir(debugDir, { recursive: true });
      await fs.writeFile(filePath, Buffer.from(base64Data, 'base64'));
      this.logger.log(`Saved Gemini image debug file: ${filePath}`);
    } catch (error) {
      this.logger.warn(`Failed to save Gemini image debug file: ${this.getErrorMessage(error)}`);
    }
  }

  private getImageExtension(mimeType: string) {
    if (mimeType === 'image/jpeg') return 'jpg';
    if (mimeType === 'image/webp') return 'webp';
    return 'png';
  }

  private async generateGeminiContent(model: string, parts: GeminiPart[], config: Record<string, unknown> = {}) {
    if (!this.hasGeminiKey()) {
      throw new BadRequestException('后端未配置 GEMINI_API_KEY');
    }

    const url = `${GEMINI_API_BASE}/models/${model}:generateContent?key=${process.env.GEMINI_API_KEY}`;
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        contents: [{ parts }],
        generationConfig: config,
      }),
    });

    const body = await response.json();
    if (!response.ok) {
      throw new Error(body?.error?.message || `Gemini request failed: ${response.status}`);
    }

    return body;
  }

  private extractText(response: any) {
    const text = response?.candidates?.[0]?.content?.parts
      ?.map((part) => part.text || '')
      .join('')
      .trim();

    if (!text) {
      throw new Error('Gemini 未返回文本结果');
    }

    return text;
  }

  private parseJsonObject(text: string) {
    const normalized = text
      .trim()
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/\s*```$/i, '')
      .trim();

    const jsonText = this.extractFirstJsonObject(normalized) || normalized;

    try {
      return JSON.parse(jsonText);
    } catch (error) {
      const preview = jsonText.replace(/\s+/g, ' ').slice(0, 1500);
      throw new Error(`${this.getErrorMessage(error)}. LLM JSON preview: ${preview}`);
    }
  }

  private extractFirstJsonObject(text: string) {
    const start = text.indexOf('{');
    if (start === -1) return null;

    let depth = 0;
    let inString = false;
    let escaped = false;

    for (let index = start; index < text.length; index += 1) {
      const char = text[index];

      if (escaped) {
        escaped = false;
        continue;
      }

      if (char === '\\') {
        escaped = true;
        continue;
      }

      if (char === '"') {
        inString = !inString;
        continue;
      }

      if (inString) continue;

      if (char === '{') depth += 1;
      if (char === '}') depth -= 1;

      if (depth === 0) {
        return text.slice(start, index + 1);
      }
    }

    return null;
  }

  private extractImagePart(response: any) {
    const parts = response?.candidates?.[0]?.content?.parts || [];
    const imagePart = parts.find((part) => part.inlineData?.data);
    if (!imagePart?.inlineData?.data) {
      throw new Error('Gemini 未返回图片结果');
    }

    return {
      data: imagePart.inlineData.data,
      mimeType: imagePart.inlineData.mimeType || 'image/png',
    };
  }

  private appendDataUrlPart(parts: GeminiPart[], dataUrl: string | undefined, label: string) {
    if (!dataUrl) return;
    const base64Index = dataUrl.indexOf(';base64,');
    if (base64Index === -1) return;

    const mimeType = dataUrl.substring(5, base64Index) || 'image/png';
    const data = dataUrl.substring(base64Index + 8);
    parts.push({ text: `[${label}]` });
    parts.push({ inlineData: { data, mimeType } });
  }

  private hasGeminiKey() {
    return Boolean(process.env.GEMINI_API_KEY?.trim());
  }

  private hasImageGenerationConfig() {
    const provider = (process.env.IMAGE_GENERATION_PROVIDER || 'gemini').toLowerCase();
    if (provider === 'comfyui') {
      return Boolean(process.env.COMFYUI_WORKFLOW_PATH?.trim());
    }
    if (provider === 'gemini') {
      return this.hasGeminiKey();
    }
    return true;
  }

  private hasZhipuKey() {
    return Boolean(process.env.ZHIPUAI_API_KEY?.trim() && process.env.ZHIPU_MODEL?.trim());
  }

  private getErrorMessage(error: unknown) {
    return error instanceof Error ? error.message : String(error);
  }
}
