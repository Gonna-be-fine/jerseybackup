import { BadRequestException, Injectable, Logger, Optional } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { InjectRepository } from '@nestjs/typeorm';
import { promises as fs } from 'fs';
import * as path from 'path';
import { Repository } from 'typeorm';
import { ProxyAgent, setGlobalDispatcher, fetch as undiciFetch } from 'undici';
import { describeOutboundProxy, getOutboundDispatcher } from '../common/network';
import { PointsService } from '../points/points.service';
import { ResourcesService } from '../resources/resources.service';
import { JerseyDesignAgent } from '../agent/jersey-design-agent.service';
import { JerseyDesignOutputSchema } from '../agent/schemas/jersey-design.schema';
import { JerseyDesignDocumentSchema } from '../agent/schemas/jersey-design-document.schema';
import { JerseyDesignDocumentV2Schema } from '../agent/schemas/jersey-design-document-v2.schema';
import type { JerseyDesignBlueprint } from '../agent/schemas/jersey-design-blueprint.schema';
import { ImageGenerationService } from '../image-generation/image-generation.service';
import { CloudflareImageProvider } from '../image-generation/providers/cloudflare-image.provider';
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
import { AiRealizeImageDto } from './dto/ai-realize-image.dto';
import { AiTask } from './entities/ai-task.entity';
import { BOUNDARY_TEMPLATE_FILES, COLOR_REGION_METADATA } from '../boundary/boundary.constants';
import { getTemplateGraphicsProfile } from '../agent/graphics/template-profiles';
import { compileReferenceAnalysis } from '../agent/graphics/reference-compiler';
import { buildExtractPrompt, buildSiblingPrompt, EXTRACT_NEGATIVE, inpaintMaskBoxes, orderExtractJobs, planReferenceArtwork, routeReferenceAnalysis, validGarmentBoxes } from '../agent/graphics/reference-artwork';
import { getImageSize } from '../image-generation/image-edit.types';
import { measureFlankSides } from '../agent/graphics/reference-measure';
import { GarmentGraphicsService } from '../agent/graphics/garment-graphics.service';
import type { GraphicSpec } from '../agent/graphics/garment-graphics';
import { prepareExtractInput, prepareInpaintInputs } from '../agent/graphics/reference-prep';
import { GarmentSetService } from '../agent/garment-set/garment-set.service';
import { repairJsonBrackets, repairJsonUnquotedKeys } from '../common/json-repair';
import { buildShortsRealizationPrompt, compileShortsReference, inheritJerseyGraphics, reuseJerseyArtwork } from '../agent/garment-set/shorts-reference';
import { planJerseyLettering, compileShortsLettering, describeTextCalls, readLettering } from '../agent/graphics/reference-lettering';
import type { JerseyTextCall } from '../agent/graphics/reference-lettering';
import {
  buildFallbackJerseyText,
  buildLetteringEditPrompt,
  buildLetteringFallbackPrompt,
  LETTERING_NEGATIVE,
  letteringCropBox,
  letteringOutputSize,
  letteringOverlayPosition,
  pickLetteringBackgroundColor,
} from '../agent/graphics/reference-lettering-image';
import { removeFlatBackground } from '../image-generation/background-removal';
import { toClientError } from './ai-client-error';
import type { PieceLinkInfo } from '../agent/garment-set/garment-set-document.schema';
import type { ProductDefinition, ProductPieceDefinition } from '../boundary/product-definitions';
import type { JerseyDesignDocumentV2 } from '../agent/schemas/jersey-design-document-v2.schema';
import type { DesignRuleReport } from '../agent/rules/design-rules';

/** How one garment piece is designed inside a product (see designProductPieces). */
interface PieceRunContext {
  pieceId?: string;
  pieceLabel?: string;
  /** Set for multi-piece products: the prompt then speaks about the whole set. */
  productLabel?: string;
  /** Start from this document (a linked baseline) instead of an empty one. */
  initialDocumentV2?: JerseyDesignDocumentV2;
  /** Summaries of the product's other, already designed pieces. */
  references?: Array<{ pieceId: string; label: string; summary: string }>;
  /** Notes for a piece other pieces are derived from. */
  sourceNotes?: string[];
  /** Notes for a piece that follows a leading piece. */
  linkNotes?: string[];
  /** The shared visual design system is owned by another piece. */
  fixedVisualSystem?: boolean;
  /** false hides generate_panel_overlay (e.g. a linked piece of a vector-only set). */
  allowImageArtwork?: boolean;
  maxModelRounds?: number;
}

/** Model round budget of a linked piece that starts from a baseline. */
const LINKED_PIECE_MAX_ROUNDS = 8;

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
    @Optional() private readonly garmentGraphics?: GarmentGraphicsService,
    @Optional() private readonly garmentSet?: GarmentSetService,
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
    // A product is a set of garment pieces. Resolve the product and the pieces
    // to design before charging anything, so a bad request costs nothing.
    if (!this.garmentSet) throw new Error('GarmentSetService is not available.');
    const product = this.garmentSet.resolveProduct(dto.productType);
    const targets = this.garmentSet.resolveTargetPieces(product, dto.pieces);
    this.logger.log(`[AI Design][${traceId}] REQUEST received productType=${dto.productType || 'basketball'} product=${product.id} pieces=${targets.map((p) => p.id).join('+')} workflow=legacy promptLength=${dto.prompt?.length || 0}`);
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
        this.designProductPieces(product, targets, dto, userId, String(task.id)),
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
      throw toClientError(error, { refunded: charged });
    }
  }

  /**
   * Design the requested pieces of a product in product order (a leading
   * piece before the pieces linked to it). Pieces not requested keep the
   * client's current document and serve as reference. The first requested
   * piece is primary: its failure fails the request; any later piece fails
   * on its own (pieceErrors) and the rest of the result still ships.
   *
   * Result: the primary piece's fields at top level (backward compatible with
   * single-garment clients), plus pieces / garmentSet / designedPieces.
   */
  private async designProductPieces(
    product: ProductDefinition,
    targets: ProductPieceDefinition[],
    dto: AiDesignDto,
    userId: number,
    taskId: string,
    /**
     * Optional per-piece runner (e.g. the reference-image flow). Returning
     * null falls back to the normal piece design (designOnePiece).
     */
    runPiece?: (
      piece: ProductPieceDefinition,
      documents: Record<string, JerseyDesignDocumentV2>,
      targetIds: string[],
    ) => Promise<{ result: Record<string, any>; info: PieceLinkInfo } | null>,
  ): Promise<Record<string, any>> {
    const garmentSet = this.garmentSet!;
    const documents = garmentSet.readCurrentDocuments(product, dto.currentDocuments);
    const targetIds = targets.map((piece) => piece.id);
    const pieceResults: Record<string, Record<string, any>> = {};
    const pieceInfo: Record<string, PieceLinkInfo> = {};
    const pieceErrors: Record<string, string> = {};
    for (const piece of product.pieces) {
      if (documents[piece.id] && !targetIds.includes(piece.id)) pieceInfo[piece.id] = { source: 'kept', mapped: [], skipped: [] };
    }

    for (const [index, piece] of targets.entries()) {
      try {
        const { result, info } = await this.traceStep(taskId, `design piece [${piece.id}]`, () =>
          (async () => (runPiece ? await runPiece(piece, documents, targetIds) : null)
            ?? this.designOnePiece(product, piece, targetIds, dto, documents, userId, taskId))(),
        );
        pieceResults[piece.id] = { ...result, piece: piece.id, link: info };
        pieceInfo[piece.id] = info;
        const parsed = JerseyDesignDocumentV2Schema.safeParse(result.designDocumentV2);
        if (parsed.success) documents[piece.id] = parsed.data;
      } catch (error) {
        if (index === 0) throw error;
        pieceErrors[piece.id] = this.getErrorMessage(error);
        this.logger.error(`[AI Design][${taskId}] piece ${piece.id} failed, keeping the other pieces: ${pieceErrors[piece.id]}`);
      }
    }

    const primary = pieceResults[targets[0].id];
    const designedPieces = Object.keys(pieceResults);
    const explanation: unknown = designedPieces.length > 1
      ? designedPieces.map((id) => {
          const label = product.pieces.find((piece) => piece.id === id)?.label || id;
          const text: unknown = pieceResults[id].explanation;
          return `【${label}】${typeof text === 'string' ? text : ''}`;
        }).join('\n')
      : primary.explanation;
    return {
      ...primary,
      explanation,
      productType: product.id,
      designedPieces,
      pieces: pieceResults,
      pieceErrors,
      garmentSet: garmentSet.composeSet(product, documents, pieceInfo),
      additionalCostPoints: designedPieces.reduce((sum, id) => sum + Number(pieceResults[id].additionalCostPoints || 0), 0),
    };
  }

  /**
   * One piece. A piece linked to a leading piece that has a document starts
   * from the deterministic baseline and gets a short Agent pass (or only the
   * baseline with linkedDesign=rules); if that pass fails the baseline ships.
   * Any other piece is designed from scratch by the Agent.
   */
  private async designOnePiece(
    product: ProductDefinition,
    piece: ProductPieceDefinition,
    targetIds: string[],
    dto: AiDesignDto,
    documents: Record<string, JerseyDesignDocumentV2>,
    userId: number,
    taskId: string,
  ): Promise<{ result: Record<string, any>; info: PieceLinkInfo }> {
    const garmentSet = this.garmentSet!;
    const multiPiece = product.pieces.length > 1;
    const link = garmentSet.incomingLink(product, piece.id);
    const source = link ? documents[link.from] : undefined;
    const pieceInput = dto.pieceInputs?.[piece.id];
    const pieceDto: AiDesignDto = {
      ...dto,
      productType: piece.template,
      pieces: undefined,
      currentDocuments: undefined,
      pieceInputs: undefined,
      availableColorParts: pieceInput?.availableColorParts ?? (multiPiece ? [] : dto.availableColorParts),
      currentColors: pieceInput?.currentColors ?? (multiPiece ? {} : dto.currentColors),
    };

    let baseline: Awaited<ReturnType<GarmentSetService['buildLinkedBaseline']>> | undefined;
    if (link && source) {
      baseline = await this.traceStep(taskId, `link ${piece.id} from ${link.from}`, () =>
        garmentSet.buildLinkedBaseline(source, link, piece.template, taskId),
      );
      if (dto.linkedDesign === 'rules') {
        return {
          result: this.pieceResultFromDocument(baseline.document, baseline.ruleReport),
          info: { source: 'rules', from: link.from, mapped: baseline.mapped, skipped: baseline.skipped },
        };
      }
    }

    const context: PieceRunContext = {
      pieceId: piece.id,
      pieceLabel: piece.label,
      productLabel: multiPiece ? product.label : undefined,
      initialDocumentV2: baseline?.document,
      references: product.pieces
        .filter((other) => other.id !== piece.id && documents[other.id])
        .map((other) => ({ pieceId: other.id, label: other.label, summary: garmentSet.describeDocument(documents[other.id]) })),
      sourceNotes: garmentSet.outgoingLinks(product, piece.id)
        .filter((outgoing) => targetIds.includes(outgoing.to))
        .map((outgoing) => outgoing.sourceNote),
      linkNotes: baseline && link ? [link.targetNote] : [],
      fixedVisualSystem: Boolean(baseline),
      // A linked piece only gets image artwork when its leader uses artwork too.
      allowImageArtwork: baseline ? garmentSet.hasImageArtwork(source) : true,
      maxModelRounds: baseline ? LINKED_PIECE_MAX_ROUNDS : undefined,
    };

    try {
      const result = (await this.buildDesignResult(pieceDto, userId, taskId, false, context)) as Record<string, unknown>;
      if (baseline && link && result.designDocumentV2) {
        const designed = JerseyDesignDocumentV2Schema.parse(result.designDocumentV2);
        // The shared palette always comes from the leading piece.
        const withPalette = JerseyDesignDocumentV2Schema.parse({
          ...designed,
          visualDesignSystem: source?.visualDesignSystem ?? designed.visualDesignSystem,
        });
        result.designDocumentV2 = withPalette;
        return {
          result,
          info: { source: 'agent', from: link.from, mapped: garmentSet.describeLinkedResult(withPalette), skipped: baseline.skipped },
        };
      }
      return { result, info: { source: 'agent', mapped: [], skipped: [] } };
    } catch (error) {
      if (!baseline || !link) throw error;
      const message = this.getErrorMessage(error);
      this.logger.warn(`[AI Design][${taskId}] ${piece.id} Agent failed, keeping the ${link.from} baseline: ${message}`);
      return {
        result: this.pieceResultFromDocument(baseline.document, baseline.ruleReport),
        info: { source: 'rules', from: link.from, mapped: baseline.mapped, skipped: baseline.skipped, agentError: message },
      };
    }
  }

  /** Result shape of a piece that was not run through the Agent (rules baseline). */
  private pieceResultFromDocument(document: JerseyDesignDocumentV2, ruleReport: DesignRuleReport): Record<string, any> {
    return {
      jerseyColors: document.layers.colorControls,
      colorsRationale: document.metadata.colorsRationale || '',
      texts: document.layers.texts,
      decals: document.layers.decals,
      patterns: document.layers.patterns,
      regionLayers: [],
      panelOverlays: [],
      panelImages: [],
      explanation: document.metadata.explanation || '',
      designDocumentV2: document,
      designRuleReport: ruleReport,
      additionalCostPoints: 0,
    };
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
        // Layout rules first: some providers (CogView) truncate long prompts.
        const imagePrompt = [
          'Flat product catalog image of ONE sleeveless sports jersey shown twice: front view on the left, back view on the right, same design and colors on both.',
          'Clean light grey background, even studio light, no people, no mannequin, no shorts, no text, no numbers, no logos.',
          concept.imagePrompt,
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
      throw toClientError(error, { refunded: charged });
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
    return this.analyzeConceptImagePart(image);
  }

  /**
   * Visual teardown of a preview image, expressed in the parametric graphics
   * vocabulary (sash, side-panel, hem-band, ...) so the design Agent can
   * rebuild it with add_graphic instead of guessed polygons.
   */
  async analyzeConceptImagePart(image: { data: string; mimeType: string }, focus?: string): Promise<Record<string, unknown>> {
    const elementTypes = 'sash | pinstripes | side-panel | flank-sweep | side-shards | side-stripes | hem-band | chevron | shoulder-yoke | chest-band | paint-band | color-split | gradient-fade | slash-strokes | side-symbols | symbol-row | halftone | geometric-mosaic | stripe-fade | wave-lines | scale-pattern | sunburst | ornament-band | custom-shape | complex-artwork';
    const focusNote = focus?.trim()
      ? `Customer follow-up focus (pay extra attention to this detail on the garment, while keeping the JSON structure and rules above): ${focus.trim().slice(0, 300)}`
      : '';
    const prompt = [
      'You are a senior sportswear technical designer. Analyze the jersey in this image so it can be rebuilt as a print design.',
      ...(focusNote ? [focusNote] : []),
      'The image may be a catalog shot (front view left, back view right) OR a photo of a person wearing it (usually only the front is visible). If the back is not visible, set "backVisible": false and leave back.elements empty.',
      'Describe ONLY the garment print. Ignore the person, background, shadows, fabric folds, shorts, watermarks, logos, crests, sponsor marks and any text or numbers: never list them as elements.',
      'CRITICAL: Do NOT discard decorative graphics merely because they touch, surround, overlap, or sit behind lettering, a wordmark, or a crest. Exclude only the actual letters/numbers and the actual logo/crest silhouette. Independently identify every surrounding non-text motif (especially stars, bolts, diamonds, and shards) as garment-print elements. A cluster of stars around a team name is NOT a logo: preserve the stars even when they visually frame the wordmark.',
      'For a cluster of distinct stars or other repeated symbols on the chest, do NOT summarize it as one logo, one crest, or one generic artwork. Emit one custom-shape element per clearly visible symbol, each with its own tight bbox in whole-image coordinates, color, and hints.symbol (for example "star"). If the symbols form a genuinely straight, evenly spaced horizontal row, symbol-row is allowed; for an irregular cluster, individual custom-shape elements are required so their positions and sizes can be reconstructed.',
      'Before returning JSON, perform a dedicated motif audit of the front and back: inspect the chest area around and behind lettering, both side panels, shoulders, and lower hem. Count visible stars/bolts/diamonds separately from letters and logos. If any decorative motifs are visible, they MUST appear in elements with bounding boxes; do not omit them just because the main wordmark is more visually prominent.',
      'Asymmetry check: a bold diagonal band sweeping from the side seam down to the hem, or a white fan-hatched lower-side wedge, may appear on only ONE flank of a view (front-left on the front photo, and the opposite viewer side on the back photo). Look at each flank separately; do not default to "both sides" unless the sweep genuinely appears on both.',
      'Front/back check: when the front has a sash, chest-band, color-split or similar large band/division element, look at the back just as carefully for the same kind of element (often mirrored or in the same style) before concluding the back is plain — a jersey/shorts set with a visible diagonal or divider on the front usually repeats it on the back too.',
      'Shorts are never part of front/back: when the image shows the shorts or pants of the uniform, describe them separately in "shorts" (see below).',
      'baseColor = the color covering the LARGEST area of that body panel (not the trim, not a pattern color). If the panel actually shows TWO distinct body colors in different zones (e.g. a darker color above a diagonal/horizontal line and a different solid color below it), baseColor is only the larger one — you MUST also emit a color-split (or another fitting type) element that places the second color in its zone; do not just add the second color to colorPalette and leave no element that actually draws it, or that color silently disappears from the rebuilt garment.',
      'Break each visible side into a base color plus graphic elements. Classify every element with exactly one type from: ' + elementTypes + '.',
      'Type guide: sash = one diagonal band across the body, straight or curved (an arc or swoosh from a shoulder/armpit down to the hem or waist); pinstripes = several thin parallel VERTICAL or slightly slanted lines of even thickness (horizontal lines are stripe-fade); side-panel = solid color panel along the side seam from armpit to hem, optionally with a column of small ornaments inside it; flank-sweep = ONE bold diagonal band that leaves the side seam at armpit/chest/waist and sweeps inward down to the hem (on the viewer LEFT or RIGHT flank, not crossing from one side to the other), optionally with an outer wedge between the seam and the band (often white/filled with fine fan or diagonal hatch lines radiating from the lower side corner); report it as one element (the fan lines are part of this element, do NOT also list a sunburst) and give its actual sides left|right|both; side-shards = a LAYERED side-seam graphic of nested sharp jagged lightning / crystal shards in 2-6 colors (e.g. green outer silhouette, white middle layer, black core), running from armpit to hem along the flank; unlike side-panel (one solid or blended panel with a shaped inner edge) or side-symbols (a column of separate motifs); hem-band = horizontal band(s) at the bottom hem; chevron = V-shaped band; shoulder-yoke = a solid color BLOCK covering the shoulders/upper chest (a thin line along the collar or armholes is trimColor/collarColor, NOT a yoke); chest-band = a horizontal band (straight or arched) running across the chest from side to side, OR a group of 2-5 thin stacked parallel stripes across the chest, OR a band with a wavy / zigzag / torn edge; when BOTH a shoulder-yoke and a lower chest-band/wordmark band are visible, check carefully whether the base body color actually shows between the bottom of the yoke and the top of the lower band (even a thin strip counts): if it does, they are two separate elements with a real gap, so pick a shoulder-yoke depth shallow enough to leave that gap (never let the yoke reach down to or past the lower band); only report them as touching/merged when the photo genuinely shows no base color between them; paint-band = ONE thick hand-painted brush-stroke band running across the body (usually the chest) with ragged / frayed edges, dry-brush streaks and gaps, optional layered 2-4 paint colors (top to bottom inside the stroke) and paint splatter droplets around it; color-split = the body divided into two LARGE color areas (top vs bottom, or left half vs right half) by one dividing edge that is straight, angled, arched, V-shaped, wavy, zigzag, torn/brushed or spiky (streaks, flames or grass-like spikes shooting from one color into the other); a two-tone body is a color-split, never a gradient or a yoke when the block reaches below the chest; side-stripes = 1-6 THIN parallel lines running down along the side seam(s) (racing stripes, multi-line piping), not a solid panel; gradient-fade = a smooth color transition: one color fading out, OR several colors blending into each other (e.g. cyan to magenta); slash-strokes = a few parallel pointed claw/slash marks; side-symbols = a column of motifs placed along the side seams/flanks: stars, lightning bolts, sawtooth teeth / triangle shards sitting on the seam (triangle), stacked V arrows (chevron), diamonds, diagonal hatching bars (slash) or dots (circle) (a column of small ones, one big partial star, or one tall bolt); symbol-row = a horizontal ROW of small repeated symbols (stars, diamonds, dots...) across the chest or a band; halftone = MANY small, separate, solid motifs (dots, diamonds, squares, hexagons/honeycomb, small stars, crosses, or a checkerboard of squares) on a regular grid with gaps between them, whether they shrink gradually, stay the same size or break up into scattered pixels; geometric-mosaic = an all-over field of LARGER geometric tiles (argyle diamonds, triangles, hexagons, shards) that may overlap, vary in size, be tone-on-tone or translucent, and may fade toward one edge; stripe-fade = HORIZONTAL stripes across the body (often getting thinner or sparser away from the hem or the shoulders), or speed lines that taper to points as they run away from one edge; wave-lines = many parallel wavy, zigzag or topographic contour lines (op-art waves, contour map lines), all-over or fading from one edge; scale-pattern = fish-scale / seigaiha / Japanese wave pattern of overlapping concentric arcs; sunburst = straight radial rays fanning out from one point (the hem centre, a lower corner or both lower corners); ornament-band = a GEOMETRIC tribal / aztec / folk border or pattern built from repeated units (diamond chains, zigzags, triangle rows, stepped pyramids, greek key / meander, arrows, flame rows, four-leaf clovers, houndstooth checks, diagonal slash bars), either as a vertical border along the side seams or as horizontal rows covering the body; custom-shape = ONE single geometric shape (a star, a lightning bolt); complex-artwork = anything else: illustration, camouflage, marble, floral prints, all-over brush/grunge textures, or any all-over texture that is not geometric tiles.',
      'artwork (one per side, REQUIRED): decide whether that side contains ARTWORK, i.e. something that cannot be drawn with the geometric types above: an illustration, mascot or animal, a photographic or painted texture, camouflage, marble, floral / damask / paisley / baroque ornament, all-over brush strokes, grunge or another free-form composition. Gradients, dots/halftone, stripes and pinstripes, horizontal fade stripes, wavy / contour lines, fish-scale waves, straight radial rays, faint tone-on-tone lines, diamonds/triangles/tiles, panels, bands, sashes and chevrons, layered jagged lightning / shard side graphics (side-shards, including multi-color nested shards running along the side seams), two-tone body splits (even with wavy, zigzag, torn or spiky/streak edges), sawtooth teeth, rows of stars, diagonal flank sweeps with an outer fan-hatched wedge (flank-sweep), GEOMETRIC tribal / aztec borders made of repeated diamonds, zigzags, triangles or steps (ornament-band), flame-row / four-leaf-clover / houndstooth / slash borders (ornament-band) and a single painted brush-stroke band across the body with frayed edges, dry-brush gaps, layered paint colors or splatter (paint-band) are NOT artwork: always list them as elements with the closest type, even if the match is imperfect. Exception, these ARE artwork: curvy or figurative ethnic / folk ornament (batik, paisley, floral or animal motifs, songket brocade), camouflage-like fields of irregular multi-colored shards, all-over brush / claw / grunge textures (not one horizontal painted band), and dots or tiles that appear only INSIDE other shapes.',
      'artwork = {"present": false} when there is none; otherwise {"present": true, "description": "what it looks like and where it sits on the panel", "printKind": "repeat"|"placement", "colors": [hex], "bbox": [x0,y0,x1,y1] (0-1 of the WHOLE image, around the artwork on this side)}. Never list artwork as an element (do not use complex-artwork in elements). Logos, crests, lettering and numbers are never artwork.',
      'Give a bbox [x0,y0,x1,y1] (0-1 of the WHOLE image) and a "color" hex for EVERY element.',
      'Hints per type: sash -> from/to anchors left-shoulder, right-shoulder, left-armpit, right-armpit, left-waist, right-waist, left-hem, right-hem, center-hem (viewer perspective), width narrow|medium|wide, curve none|slight|medium|strong (how much the band bends between from and to), bulge down|up (down = the arc sags toward the hem, up = it bulges toward the shoulders), taper (-0.6..0.6: does the band keep a constant width, or does it visibly widen/narrow along its run? >0 narrows from the `from` end toward the `to` end down to a pointed blade tip; <0 widens from the `from` end toward the `to` end, e.g. narrow near the shoulder/armpit and flaring wider toward the hem — look carefully, this is a common look and a constant-width band when the photo actually widens is a visible miss), accentLines 0|1|2 (thin lines following the band); pinstripes -> count, angle (0 = vertical); flank-sweep -> sides left|right|both (inspect EACH flank separately: when only one flank shows the diagonal band + fan wedge, report that viewer side only, not both), startAt armpit|chest|waist, width narrow|medium|wide (band thickness, about 6.5% / 9.5% / 13% of body width), reach (0.3-0.8: how far inward the band centre reaches at the hem as a fraction of body width; 0.5-0.6 = just past the centre), cut straight|angled, taper (-0.6..0.6), curve (-0.3..0.3: bow of the band, >0 toward the body centre), secondaryColor (hex fill of the outer wedge between the seam and the band, usually white), count (number of fine fan / hatch lines across that wedge, 1-40), accentLines 0|1|2 (thin piping along the band edge); side-panel -> width narrow|medium|wide (narrow = about 5% of the body width, medium = 8%, wide = 13% on EACH side), sides left|right|both, cut straight|angled, edge straight|wave|zigzag|flame|brush (profile of the INNER edge of the panel: zigzag = sawtooth teeth, flame = flame tongues / spikes shooting into the body, brush = ragged paint-brush or torn strokes), amplitude small|medium|large (how far those teeth / flames reach into the body), count (number of teeth / flames per side), shape straight|bow|flare|crescent|hourglass (inner edge: bow = smooth arc bulging toward the centre, flare = narrow at the armpit curving wider toward the hem, crescent = wide under the armpit curving narrower toward the hem, hourglass = pinched at the waist; a curved stripe or swoosh running down the flank is a narrow side-panel with that shape), pipingCount 0|1|2 (thin lines following the inner edge), colors (2-5 hex from the top of the panel down to the hem, only when the panel itself changes color; for a banded panel the repeating bar colors in order), bands (only when the panel is made of many short color bars stacked down the seam that repeat, e.g. red / yellow / navy barber bars: count every single bar down ONE side from armpit to hem, each color stripe counts as one bar, usually 15-40; such a column is a side-panel with bands, NOT side-symbols, side-stripes or a gradient), bandAngle (slant of those bars in degrees, 0 = horizontal), edgeColor (hex of a thin piping line along its inner edge, if any), ornament none|circle|medallion|star|diamond|bar|chevron|slash (small motifs in a column inside the panel; bar = short horizontal dashes like a ladder, chevron = stacked V arrows, slash = diagonal hatching bars), ornamentColor (hex), ornamentCount (per side); side-shards -> width narrow|medium|wide (deepest reach into the body: about 9% / 14% / 22% of body width), sides left|right|both, startAt armpit|chest|waist, cut straight|angled, count (2-6 major sharp spikes / shard tips per side), amplitude small|medium|large (how far the teeth pull back toward the seam between sharp tips), taper (-0.6..0.6, >0 widens toward the hem), colors (2-6 hex of the nested layers from the OUTER silhouette inward, e.g. green then white then black), secondaryColor (second layer when only two colors), seed (0-99999); side-stripes -> count (lines per side), thickness thin|medium|thick, colors (hex list from the seam inward), sides left|right|both, startAt armpit|chest|waist; geometric-mosaic -> shape diamond|triangle|hexagon|shard, size large|medium|small (about 5 / 7 / 10 tiles across the chest), proportion tall|regular|wide (tile height vs width), overlap none|slight|heavy, sizeVariation uniform|varied|random, transparency opaque|translucent|very-translucent, colors (2-5 hex of the tiles), fadeFrom top|bottom|left|right|none (edge where the tiles are MOST visible), coverage full|most|half|partial; chest-band -> position upper-chest|chest|mid, thickness thin|medium|wide, shape straight|arched, count (stacked stripes, 1-5), colors (one hex per stripe, top to bottom), edge straight|wave|zigzag|torn; paint-band -> position upper-chest|chest|mid, thickness thin|medium|wide, shape straight|arched, angle (degrees), colors (2-4 hex layered top to bottom inside one stroke), droplets (splatter droplet count, 0-40), dotSize (largest droplet diameter as fraction of the chest width), amplitude small|medium|large (ragged edges); color-split -> solidColorSide top|bottom|left|right (the side of the dividing edge where THIS element color sits), position (0-1 of the body height for top/bottom, of the width for left/right: where the dividing edge sits), edge straight|angled|arc|v|wave|zigzag|torn|spikes, angle (degrees, for angled; positive rises to the right), amplitude small|medium|large (how deep the waves/teeth/bulge are), count (waves across, zigzag teeth or spikes), spikeLength short|medium|long, stripeColors (hex list of thin stripes running along the dividing edge, from the edge outward, if any); hem-band -> count (1-3 stacked bands), colors (one hex per band from the hem upward, only when the bands differ); chevron -> position upper-chest|mid|lower, direction down|up, count; shoulder-yoke -> edgeShape flat|arc|v|wave|zigzag|torn, depth shoulder|upper-chest|chest|armpit (where its lower edge sits; if a chest-band/wordmark band sits lower on the body with base color visible above it, pick a depth shallow enough that the yoke stops above that band, leaving the gap), bulge down|up (arc / v only: down = the lower edge sags toward the hem in the middle like a U; up = the body color arches UP into the yoke in the middle like an inverted U, so the yoke is shallower at the centre than at the sides); gradient-fade -> solidEdge top|bottom|left|right, coverage full|most|half|partial, colors (ordered hex list from solidEdge outward when 2+ colors blend), solidPortion (0-0.9: how much stays fully solid before the fade); side-symbols -> symbol star|bolt|triangle|chevron|diamond|slash|circle, count (per side), size small|medium|large|huge, sides left|right|both, position upper|mid|lower|full, outlineColor (hex if outlined), colors (hex list when the symbols alternate colors); symbol-row -> symbol star|diamond|circle|chevron|triangle|slash|bolt, count, size small|medium|large, position upper-chest|chest|mid|lower, spread narrow|medium|wide, colors, outlineColor; slash-strokes -> count, angle (degrees from horizontal, positive rises to the right), position (e.g. lower-left, lower-right, upper-chest), sides left|right|both, length short|medium|long, thickness thin|medium|thick;',
      'halftone -> motif circle|diamond|square|hexagon|star|cross|checker, largestAt top|bottom|left|right|sides (where the motifs are BIGGEST; sides = along both side seams, shrinking toward the centre; look carefully), sizeChange shrinking|uniform, coverage full|most|half|partial (how much of the body the motifs cover), density sparse|medium|dense (about 9 / 13 / 17 motifs across the chest), dissolve none|some|strong (motifs randomly missing / scattered pixels), yStart / yEnd (0-1 fraction of the body height, only when the field covers a band of the body such as a checkerboard confined to the lower flanks). A checkerboard / pixel-fade band along the lower side seams (squares strongest at the outer lower side seams, shrinking / breaking into scattered pixels toward the centre and upward) is ONE halftone element: motif checker, largestAt sides, dissolve some, yStart where the band begins, and a tight bbox around the printed band (not the whole body).',
      'stripe-fade -> orientation across|along (across = lines parallel to the hem or shoulders, along = speed lines running away from one edge), solidEdge top|bottom|left|right (where the lines are thickest / start), sizeChange shrinking|uniform (shrinking = lines get thinner away from solidEdge), coverage full|most|half|partial, count (lines), thickness thin|medium|thick (the thickest line), colors (when the lines alternate colors); wave-lines -> style wave|contour|zigzag, solidEdge top|bottom|left|right|none (edge where the lines are strongest; none = even all-over), coverage, count (lines), waves (crests across the body, 1-8), amplitude small|medium|large, thickness thin|medium|thick, colors; scale-pattern -> solidEdge top|bottom|none (edge the scales rise from; none = all-over), coverage, size large|medium|small (about 6 / 8 / 11 scales across), rings (2-4 concentric rings per scale), gapColor (hex between the rings); sunburst -> origin center-hem|left-hem|right-hem|both-corners|center-neck, count (rays per fan), rayWidth thin|medium|wide, length short|medium|long, colors; ornament-band -> layout side-bands|rows, motif diamond-chain|zigzag|triangles|stepped|greek-key|arrows|flames|clover|houndstooth|slashes, width narrow|medium|wide (side bands), rowHeight small|medium|large (rows), solidEdge top|bottom (rows: where they start), coverage (rows), sides left|right|both, startAt armpit|chest|waist, backgroundColor (hex of the band background, if the border has its own background), colors (motif colors).',
      'custom-shape / complex-artwork -> printKind repeat|placement (repeat = an all-over texture that can tile, e.g. marble, damask, camouflage; placement = ONE composition over the panel, e.g. a radial burst, a mascot, a scene), colors (hex list), bbox [x0,y0,x1,y1] = 0-1 box in the WHOLE image around a clean, representative area of this artwork on this side (inside the garment, avoid letters, numbers, logos, seams and the other view; if the design has lettering/badges scattered across most of the panel, still find the cleanest available patch and box every nearby letter/logo in textBoxes so it gets masked out, rather than letting the bbox include them; for placement prints cover the whole artwork), panelBox {x,y,width,height} = 0-1 part of that body panel the artwork covers (full panel = {"x":0,"y":0,"width":1,"height":1}).',
      'collarColor = neckline trim color; trimColor = sleeve cuff / armhole trim color (often different from the body). Hex colors must include "#" and be estimated from the pixels.',
      'garmentBox = [x0,y0,x1,y1], 0-1 box in the WHOLE image around the jersey BODY of that view only (shoulders to hem, armpit to armpit). It must NOT include the other view, shorts, a person, logos outside the garment, or the background beyond the garment. If the views overlap, keep the box on the part of this view that is not covered.',
      'occluderTop = if another object (shorts, a brand logo, the other view) is placed OVER the lower part of this jersey, the y (0-1, whole image) where that object starts covering the jersey; otherwise null. Do not shrink garmentBox for it.',
      'textBoxes = list of [x0,y0,x1,y1] boxes (0-1, WHOLE image) around every piece of lettering, number, logo, crest or sponsor mark printed on that view (team name, player name, numbers, brand logos); [] if none. These are NOT elements. Box EVERY one separately, including small corner badges and sponsor/affiliate marks, even when it sits on top of, overlaps, or is tightly surrounded by a continuous all-over pattern or texture (floral, camouflage, damask...): that pattern gets extracted as ONE clean repeating tile, so any number, letter or logo you fail to box here is not masked out and leaks straight into the extracted tile, then gets duplicated everywhere the pattern repeats. When in doubt, box it.',
      'lettering = the readable team name, player name and numbers printed on that view: [{"text": the exact characters as printed (keep the case; join stacked lines with one space), "role": "team-name" | "player-name" | "number" | "other", "color": hex of the letter fill, "outlineColor": hex of an outline or drop shadow around the letters, or null, "style": "block" | "script" | "serif", "angle": tilt in degrees from horizontal (positive rises to the right, 0 when horizontal), "curved": true when the letters follow an arc/curve, "stacked": true when the text is arranged on multiple stacked lines, "stylized": true when the lettering uses a custom/artistic/graffiti/brush/display/3D/decorative typeface that a standard font cannot reproduce (including slanted or distorted sporty wordmarks), otherwise false, "box": [x0,y0,x1,y1] (0-1 of the WHOLE image) around the whole word or number}]; [] if none. Measure angle, curved, stacked and stylized from the actual pixels: tilted, arched, stacked or custom wordmarks are reconstructed from the photo, so report them accurately. Never include brand, manufacturer or league logos (swoosh, league marks) or sponsor marks. Lettering is never an element.',
      'occluders = list of [x0,y0,x1,y1] boxes (0-1, WHOLE image) around every object that is NOT part of this jersey but lies over it: shorts or pants laid over the hem, the other view overlapping it, an arm or hand, a hanger, a price tag or label, a ball, a watermark, any prop. Box only the part that overlaps the jersey; [] if nothing covers it. Shorts covering the hem must be listed here even when occluderTop is also set.',
      'occluders = list of [x0,y0,x1,y1] boxes (0-1, WHOLE image) around every object that is NOT part of this jersey but covers part of it: shorts or pants laid over the hem, the other view overlapping it, an arm or hand, a hanger, a price tag or label, a ball, a watermark, any prop. Box only the part that overlaps the jersey; [] if nothing covers it. Shorts that cover the hem must be listed here even when you also set occluderTop.',
      'shorts = the shorts / pants of the uniform. {"present": false} when no shorts are visible. Otherwise: {"present": true, "box": [x0,y0,x1,y1] (0-1 of the WHOLE image, the shorts only), "baseColor": hex of the largest area, "side": {"type": "none" | "stripes" (thin lines down the outer side seam) | "panel" (one wide contrast insert along the side), "colors": [hex] (stripes from the seam outward / panel top to hem), "count": number of stripe lines, "width": "thin" | "medium" | "wide", "startsAt": "waist" | "hip" | "mid-thigh", "pointedTop": true when the stripe/panel ends in a point at the top, "shape": "straight" | "flare" | "bow" | "crescent" | "hourglass", "edge": "straight" | "wave" | "zigzag" | "flame" | "brush" (profile of the panel / stripe edges: zigzag = sawtooth teeth, flame = flame tongues, brush = ragged paint-brush strokes), "amplitude": "small" | "medium" | "large" (how far those teeth / flames / strokes reach), "pipingColor": hex of a thin edge line along the panel or null, "ornament": {"symbol": "none" | "star" | "diamond" | "circle" | "chevron" | "slash" | "bolt" | "triangle", "color": hex, "count": number per leg} = small motifs printed in a column INSIDE the side panel ({"symbol": "none"} when the panel is plain)}, "waistband": {"present": bool, "colors": [hex], "count": 1-3 bands}, "cuffs": {"present": bool, "colors": [hex], "count": 1-3 bands at the leg opening}, "elements": [{"type": "gradient-fade" | "halftone" | "pinstripes" | "stripe-fade" | "wave-lines" | "scale-pattern" | "color-split" | "geometric-mosaic" | "symbol-row" | "paint-band" (a thick hand-painted brush-stroke band across the leg with frayed edges, dry-brush gaps, layered colors and splatter) | "leg-sash" (one diagonal band crossing the leg through the side seam; "angle" degrees, positive rises to the right, "width" thin|medium|wide, "pipingColor") | "leg-chevron" (V bands with the apex on the side seam; "direction" down|up, "count") | "seam-symbols" (a column of stars / bolts / triangles / diamonds / chevrons / slashes / circles down the side seam; "symbol", "count") | "custom-shape" (any other geometric shape; "bbox" [x0,y0,x1,y1] 0-1 of the WHOLE image), "color": hex, "colors": [hex], "description": "...", "hints": {the SAME hints as the jersey element of that type, read from the shorts themselves: pinstripes -> count, angle (0 = vertical, the slant of diagonal stripes); geometric-mosaic -> shape, size, proportion, overlap, sizeVariation, transparency, colors, fadeFrom, coverage; halftone -> motif, largestAt top|bottom|left|right|sides (sides = a patch centred on the outer side seam / hip, e.g. a checkerboard fade on the upper outer hip; add yStart/yEnd for the band and a bbox around the patch), sizeChange, coverage, density, dissolve; stripe-fade -> orientation, solidEdge, sizeChange, coverage, count, thickness; wave-lines -> style, solidEdge, coverage, count, waves, amplitude, thickness; scale-pattern -> solidEdge, coverage, size, rings, gapColor; gradient-fade -> solidEdge, colors, solidPortion; paint-band -> position, thickness, shape, angle, colors, droplets, dotSize}}], "artwork": {"present": false} or {"present": true, "description": "...", "printKind": "repeat" | "placement", "colors": [hex]} for prints the geometric types cannot draw (camouflage, marble, illustrations), "textBoxes": [[x0,y0,x1,y1]] around lettering, numbers and logos on the shorts, "lettering": [readable numbers and team words on the shorts, same format as the jersey lettering]}. Never list lettering, numbers or logos of the shorts as elements.',
      'Return JSON only, exactly this structure: {"overallStyle":"...","backVisible":true,"colorPalette":[{"name":"...","hex":"#112233","usage":"..."}],"front":{"garmentBox":[0.05,0.08,0.48,0.62],"occluderTop":null,"textBoxes":[[0.15,0.25,0.38,0.33]],"lettering":[{"text":"...","role":"team-name","color":"#112233","outlineColor":null,"style":"block","angle":0,"curved":false,"stacked":false,"stylized":false,"box":[0.15,0.25,0.38,0.33]}],"occluders":[],"artwork":{"present":false},"baseColor":"#112233","collarColor":"#112233","trimColor":"#112233","elements":[{"type":"halftone","color":"#112233","description":"...","hints":{"motif":"diamond","largestAt":"top","sizeChange":"shrinking","coverage":"full","density":"medium"}}]},"back":{"garmentBox":[0.52,0.08,0.95,0.62],"occluderTop":null,"textBoxes":[],"artwork":{"present":false},"baseColor":"#112233","collarColor":"#112233","trimColor":"#112233","elements":[]},"shorts":{"present":false},"uncertainties":["..."]}',
      'The JSON above only shows the STRUCTURE. Every value in it (#112233, boxes, element types, artwork) is a placeholder: estimate every color, box and element from THIS image, never copy the example values. Fill "shorts" with the full structure described above whenever shorts are visible.',
    ].join('\n');

    const provider = (process.env.VISION_PROVIDER || 'gemini').trim().toLowerCase();
    let raw: Record<string, unknown>;
    if (provider === 'zhipu') {
      raw = this.parseJsonObject(await this.generateZhipuVisionText(prompt, image));
    } else {
      this.logger.log(`Analyzing concept image with Gemini vision model: ${GEMINI_VISION_MODEL}`);
      const { body, model } = await this.generateGeminiWithFallback(GEMINI_VISION_MODEL, [
        { text: prompt },
        { inlineData: { data: image.data, mimeType: image.mimeType } },
      ], {
        responseMimeType: 'application/json',
      });
      if (model !== GEMINI_VISION_MODEL) this.logger.warn(`Vision analysis answered by fallback model ${model}`);
      raw = { ...this.parseJsonObject(this.extractText(body)), visionModel: model };
    }

    // Decide per side whether the print is rebuilt as vectors or as one image.
    let imageAspect = 1;
    try {
      const imageBuffer = Buffer.from(image.data, 'base64');
      const size = getImageSize(imageBuffer);
      if (size?.width && size?.height) {
        imageAspect = size.width / size.height;
        // Vision models default side graphics to "both sides"; check the photo
        // so a one-flank diagonal sweep (front-left / back-right) stays one-sided.
        const flankChanges = await measureFlankSides(imageBuffer, raw, size.width, size.height);
        if (flankChanges.length) this.logger.log(`Measured flank sweep sides: ${JSON.stringify(flankChanges)}`);
      }
    } catch {
      // Unknown header: judge boxes as if the image were square.
    }
    const routed = routeReferenceAnalysis(raw, imageAspect);
    this.logger.log(`Reference routing: ${JSON.stringify(routed.routing)}`);
    return routed;
  }

  /**
   * Zhipu GLM vision (free glm-4.6v-flash, falling back to glm-4v-flash when
   * the free tier is rate limited).
   */
  private async generateZhipuVisionText(prompt: string, image: { data: string; mimeType: string }): Promise<string> {
    const apiKey = process.env.ZHIPUAI_API_KEY?.trim();
    if (!apiKey) throw new Error('VISION_PROVIDER=zhipu requires ZHIPUAI_API_KEY.');
    const baseUrl = (process.env.ZHIPU_BASE_URL?.trim() || 'https://open.bigmodel.cn/api/paas/v4').replace(/\/$/, '');
    const models = (process.env.ZHIPU_VISION_MODELS || 'glm-4.6v-flash,glm-4v-flash')
      .split(',').map((item) => item.trim()).filter(Boolean);
    const errors: string[] = [];
    for (const model of models) {
      for (let attempt = 1; attempt <= 2; attempt += 1) {
        const startedAt = Date.now();
        const response = await fetch(`${baseUrl}/chat/completions`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model,
            messages: [{
              role: 'user',
              content: [
                { type: 'image_url', image_url: { url: `data:${image.mimeType};base64,${image.data}` } },
                { type: 'text', text: prompt },
              ],
            }],
            thinking: { type: 'disabled' },
            temperature: 0.2,
          }),
          signal: AbortSignal.timeout(Number(process.env.ZHIPU_TIMEOUT_MS) || 180_000),
        });
        const body: any = await response.json().catch(() => ({}));
        const text = body?.choices?.[0]?.message?.content;
        if (response.ok && typeof text === 'string' && text.trim()) {
          this.logger.log(`Concept image analyzed with Zhipu ${model} (${Date.now() - startedAt}ms)`);
          return text;
        }
        const reason = `${model} HTTP ${response.status}: ${body?.error?.message || 'empty response'}`;
        errors.push(reason);
        this.logger.warn(`Zhipu vision attempt ${attempt} failed: ${reason}`);
        if (response.status !== 429) break; // only rate limits are worth retrying on the same model
        await new Promise((resolve) => setTimeout(resolve, 2000 * attempt));
      }
    }
    throw new Error(`Zhipu vision analysis failed: ${errors.join(' | ')}`);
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

  /**
   * Prompt that turns a selected preview image into an editable design.
   * The visual analysis is expressed in graphics-library terms, so every
   * element maps onto a concrete tool call.
   */
  buildConceptRealizationPrompt(
    originalPrompt: string,
    visualAnalysis: Record<string, unknown>,
    concept: Record<string, any>,
    brief: Record<string, unknown>,
    requiredText?: string,
    options: { letteringImages?: boolean } = {},
  ): string {
    const compiled = compileReferenceAnalysis(visualAnalysis);
    const colorCalls = Object.entries(compiled.colors).map(([regionId, color]) => ({ regionId, color }));
    const artworks = compiled.unresolved.filter((u) => u.type === 'complex-artwork');
    const shapes = compiled.unresolved.filter((u) => u.type !== 'complex-artwork').map(({ hints, ...rest }) => rest);
    const hasRequiredText = Boolean(requiredText?.trim());
    // Only uploaded references: generated concept images carry made-up lettering.
    const isReference = concept?.name === 'reference image';
    const letteringPlan = !hasRequiredText && isReference
      ? planJerseyLettering(visualAnalysis)
      : { calls: [], textCalls: [], imageCalls: [] };
    const canImageLettering = options.letteringImages ?? this.canGenerateLetteringImages();
    const imageLettering = canImageLettering ? letteringPlan.imageCalls : [];
    const referenceText = hasRequiredText || !isReference
      ? []
      : imageLettering.length
        ? letteringPlan.textCalls
        : letteringPlan.calls;
    const imageLetteringNote = imageLettering.length
      ? 'Stylized reference lettering added by the backend as image layers from the reference photo ('
        + imageLettering.map((item) => `"${item.text}"`).join(', ')
        + '): do NOT call add_text for it and do NOT recreate it with overlays or generate_panel_overlay; just mention it in your explanation.'
      : '';
    return [
      'Recreate the reference image the customer selected as an editable jersey. Fidelity to the reference is the goal: do not redesign, add or remove elements.',
      '',
      'Original customer request:',
      originalPrompt,
      '',
      'The reference has already been analysed and compiled into exact tool calls. Make exactly these calls, in this order, with these arguments:',
      '1. set_region_color for each of: ' + JSON.stringify(colorCalls),
      '2. add_graphic for each of: ' + JSON.stringify(compiled.graphics),
      shapes.length
        ? '3. These single shapes are not covered by the graphics library. Build each with add_panel_overlay as a clean polygon: ' + JSON.stringify(shapes)
        : '3. No other shapes need to be built.',
      artworks.length
        ? 'Complex artwork (' + artworks.map((a) => a.description).join('; ') + ') is added by the backend as image layers from the reference photo. Do NOT recreate it with overlays, patterns or generate_panel_overlay; just mention it in your explanation.'
        : '',
      'Call set_visual_design_system first using these colors as the palette. Do not change the arguments above unless a tool rejects them; if it does, fix only the rejected field.',
      'Do not add any other graphic, overlay, pattern or decal.',
      hasRequiredText
        ? 'Text: add the customer text exactly ("' + requiredText + '") with add_text, in a color that contrasts with the base color.'
        : imageLettering.length
          ? [
              referenceText.length
                ? describeTextCalls(referenceText, 'jersey')
                : 'Text: all reference lettering is stylized and added by the backend as image layers from the reference photo, so do NOT call add_text.',
              imageLetteringNote,
            ].join(' ')
          : referenceText.length
            ? describeTextCalls(referenceText, 'jersey')
            : 'Text: the reference has no lettering and the customer gave no required text, so do NOT call add_text.',
      compiled.notes.length ? 'Notes: ' + compiled.notes.join(' ') : '',
      '',
      'Reference analysis (for your explanation only): ' + JSON.stringify(visualAnalysis),
      concept?.name && concept.name !== 'reference image' ? 'Concept name: ' + concept.name + '. Brief: ' + JSON.stringify(brief) : '',
    ].filter(Boolean).join('\n');
  }

  /**
   * The reference was compiled into exact add_graphic specs, but a weaker
   * model sometimes skips or silently loses some of them while still
   * describing them in its summary. Any compiled graphic that is not in the
   * final document is rendered here by the backend instead.
   */
  private async restoreMissingGraphics(
    design: Record<string, any>,
    specs: ReadonlyArray<GraphicSpec> | undefined,
    template: string,
    traceId: string,
  ): Promise<void> {
    const document = design?.designDocumentV2;
    if (!document?.layers || !specs?.length || !this.garmentGraphics) return;
    const have = new Set((document.layers.graphics || []).map((g: { id: string }) => g.id));
    const missing = specs.filter((spec) => !have.has(spec.id));
    if (!missing.length) return;
    const restored: string[] = [];
    for (const spec of missing) {
      try {
        const rendered = await this.garmentGraphics.render(template, spec);
        if ((document.layers.overlays || []).length + rendered.overlays.length > 200) throw new Error('overlay limit (200) reached');
        document.layers.graphics.push(spec);
        document.layers.overlays.push(...rendered.overlays);
        restored.push(`${spec.id}(${spec.primitive})`);
      } catch (error) {
        this.logger.warn(`[AI Design][${traceId}] could not restore graphic ${spec.id} (${spec.primitive}): ${this.getErrorMessage(error)}`);
      }
    }
    if (restored.length) this.logger.warn(`[AI Design][${traceId}] the Agent left out ${missing.length} compiled graphic(s); restored ${restored.join(', ')}`);
  }

  /** Reference lettering can be turned into an image layer only when the provider accepts reference pixels. */
  private canGenerateLetteringImages(): boolean {
    return this.imageGenerationService.isEnabled()
      && typeof this.imageGenerationService.supportsReferenceEdit === 'function'
      && this.imageGenerationService.supportsReferenceEdit();
  }

  /**
   * Reproduce stylized / tilted reference lettering as transparent image
   * overlays: crop the lettering from the reference photo, have the image
   * provider isolate it on a flat key color, remove that background and place
   * the PNG at the mapped panel position. Failures are reported, never fatal:
   * missing lettering is restored as editable add_text by reconcileReferenceLettering.
   */
  async buildReferenceLetteringOverlays(
    image: { data: string; mimeType: string },
    visualAnalysis: Record<string, unknown>,
    traceId: string,
  ): Promise<{
    overlays: Array<Record<string, any>>;
    generated: number;
    skipped: Array<{ description: string; reason: string }>;
    previews: Record<string, string>;
    jobs: Array<Record<string, any>>;
    coveredTargetPathIds: string[];
  }> {
    const empty = {
      overlays: [] as Array<Record<string, any>>,
      generated: 0,
      skipped: [] as Array<{ description: string; reason: string }>,
      previews: {} as Record<string, string>,
      jobs: [] as Array<Record<string, any>>,
      coveredTargetPathIds: [] as string[],
    };
    const plan = planJerseyLettering(visualAnalysis);
    if (!plan.imageCalls.length) return empty;
    if (!this.canGenerateLetteringImages()) {
      return {
        ...empty,
        skipped: plan.imageCalls.map((item) => ({ description: item.text, reason: 'image generation or reference editing disabled' })),
      };
    }

    let imageSize: { width: number; height: number } | undefined;
    let imageAspect = 1;
    try {
      const size = getImageSize(Buffer.from(image.data, 'base64'));
      if (size?.width && size?.height) {
        imageSize = size;
        imageAspect = size.width / size.height;
      }
    } catch {
      // Unknown header: judge boxes as if the image were square.
    }
    const referenceDataUrl = `data:${image.mimeType};base64,${image.data}`;
    const overlays: Array<Record<string, any>> = [];
    const skipped: Array<{ description: string; reason: string }> = [];
    const previews: Record<string, string> = {};
    const jobs: Array<Record<string, any>> = [];
    const coveredTargetPathIds: string[] = [];
    let generated = 0;

    for (const item of plan.imageCalls) {
      const startedAt = Date.now();
      const crop = letteringCropBox(item.box);
      const size = letteringOutputSize(crop, imageSize);
      const background = pickLetteringBackgroundColor(item.fill, item.stroke);
      const prompt = buildLetteringEditPrompt(item, background);
      const fallbackPrompt = buildLetteringFallbackPrompt(item, background);
      const position = letteringOverlayPosition(item, visualAnalysis as Record<string, any>, imageAspect);
      try {
        const dataUrl = await this.traceStep(traceId, `reference lettering [${item.id}]`, () =>
          this.imageGenerationService.editImage({
            referenceDataUrl,
            prompt,
            negativePrompt: LETTERING_NEGATIVE,
            width: size.width,
            height: size.height,
            crop,
            fallbackPrompt,
          }),
        );
        const base64 = dataUrl.replace(/^data:[^;]+;base64,/, '');
        const cut = await removeFlatBackground(Buffer.from(base64, 'base64'), { removeEnclosed: true });
        let pngDataUrl: string;
        let mimeType = 'image/png';
        if (cut.removed) {
          pngDataUrl = `data:image/png;base64,${cut.buffer.toString('base64')}`;
        } else if (cut.reason === 'already transparent') {
          pngDataUrl = dataUrl;
          mimeType = dataUrl.match(/^data:([^;]+);/)?.[1] || 'image/png';
        } else {
          throw new Error(`could not isolate the lettering (${cut.reason || 'background removal skipped'})`);
        }
        const url = await this.persistConceptImage(pngDataUrl, 'panel-overlays');
        generated += 1;
        previews[url] = pngDataUrl;
        for (const regionId of item.regionIds) {
          overlays.push({
            id: `${item.id}-${regionId === 'FRONT_BODY' ? 'f' : 'b'}`,
            groupId: item.id,
            type: 'image',
            regionId,
            asset: { url, mimeType },
            position,
            fit: 'contain',
            rotation: 0,
            opacity: 1,
            // Above the base color, artwork and every vector graphic; editable texts stay above it.
            zIndex: 10,
          });
        }
        coveredTargetPathIds.push(...item.targetPathIds);
        jobs.push({
          id: item.id,
          text: item.text,
          side: item.side,
          regionIds: item.regionIds,
          targetPathIds: item.targetPathIds,
          crop,
          box: item.box,
          position,
          angle: item.angle,
          curved: item.curved,
          stacked: item.stacked,
          stylized: item.stylized,
          fill: item.fill,
          stroke: item.stroke ?? null,
          background,
          prompt,
          fallbackPrompt,
          size,
          url,
          error: null,
          elapsedMs: Date.now() - startedAt,
        });
        this.logger.log(`[AI Design][${traceId}] reference lettering ${item.id} -> ${url} ("${item.text}", side=${item.side}, bg=${background})`);
      } catch (error) {
        const reason = this.getErrorMessage(error);
        skipped.push({ description: item.text, reason });
        jobs.push({
          id: item.id,
          text: item.text,
          side: item.side,
          regionIds: item.regionIds,
          targetPathIds: item.targetPathIds,
          crop,
          box: item.box,
          position,
          background,
          prompt,
          fallbackPrompt,
          size,
          url: null,
          error: reason,
          elapsedMs: Date.now() - startedAt,
        });
        this.logger.warn(`[AI Design][${traceId}] reference lettering ${item.id} failed: ${reason}`);
      }
    }
    return { overlays, generated, skipped, previews, jobs, coveredTargetPathIds };
  }

  /** Add image overlays to V2 and the V1 projection without running the pipeline. */
  private mergeImageOverlays(design: Record<string, any>, overlays: Array<Record<string, any>>) {
    if (!overlays.length) return;
    if (design.designDocumentV2?.layers) {
      design.designDocumentV2 = JerseyDesignDocumentV2Schema.parse({
        ...design.designDocumentV2,
        layers: { ...design.designDocumentV2.layers, overlays: [...overlays, ...design.designDocumentV2.layers.overlays] },
      });
    }
    const panelImages = overlays.map((o) => ({
      id: o.id,
      regionId: o.regionId,
      assetUrl: o.asset.url,
      prompt: '',
      fit: o.fit,
      position: o.position,
      rotation: o.rotation,
      opacity: o.opacity,
      zIndex: o.zIndex,
    }));
    if (design.designDocument?.layers) {
      // The V1 projection only knows jersey regions: a shorts print lives in V2 only.
      const v1 = JerseyDesignDocumentSchema.safeParse({
        ...design.designDocument,
        layers: { ...design.designDocument.layers, panelImages: [...panelImages, ...(design.designDocument.layers.panelImages || [])] },
      });
      if (v1.success) design.designDocument = v1.data;
    }
    design.panelImages = [...panelImages, ...(design.panelImages || [])];
  }

  /**
   * Merge generated lettering image overlays and keep the text layers
   * consistent: image-covered lettering removes any fixed-font duplicate,
   * while lettering without an image layer is restored as editable add_text.
   */
  private mergeReferenceLettering(
    design: Record<string, any>,
    lettering: {
      overlays: Array<Record<string, any>>;
      generated: number;
      skipped: Array<{ description: string; reason: string }>;
      jobs?: Array<Record<string, any>>;
      coveredTargetPathIds?: string[];
    },
    visualAnalysis: Record<string, unknown>,
    traceId: string,
  ) {
    this.mergeImageOverlays(design, lettering.overlays);
    if (lettering.generated) {
      design.additionalCostPoints = Number(design.additionalCostPoints || 0) + lettering.generated * AI_COSTS.pattern;
    }
    design.referenceLettering = {
      generated: lettering.generated,
      skipped: lettering.skipped,
      jobs: lettering.jobs || [],
      coveredTargetPathIds: lettering.coveredTargetPathIds || [],
    };
    this.reconcileReferenceLettering(design, visualAnalysis, lettering.coveredTargetPathIds || [], traceId, lettering.skipped);
  }

  /**
   * Ensure every compiled reference lettering call has a layer: either its
   * generated image overlay or an editable text fallback. Fixes the Agent
   * describing lettering in its summary without creating the matching layers.
   */
  private reconcileReferenceLettering(
    design: Record<string, any>,
    visualAnalysis: Record<string, unknown>,
    coveredTargetPathIds: string[],
    traceId: string,
    skipped: Array<{ description: string; reason: string }> = [],
  ): void {
    const document = design?.designDocumentV2;
    if (!document?.layers) return;
    const plan = planJerseyLettering(visualAnalysis);
    const calls = plan.calls;
    if (!calls.length) return;
    const covered = new Set(coveredTargetPathIds);
    const normalizeText = (value: unknown) => String(value ?? '').replace(/\s+/g, ' ').trim().toUpperCase();
    // A weak Agent may ignore the prompt and still add the image-covered word as
    // free CUSTOM text (wrong path id): drop same-text duplicates on covered panels.
    const coveredLetterings = plan.imageCalls
      .filter((item) => item.targetPathIds.some((id) => covered.has(id)))
      .map((item) => ({
        text: normalizeText(item.text),
        regions: new Set<string>(item.regionIds),
      }));
    const isCoveredText = (text: Record<string, any> | undefined): boolean => {
      if (!text) return false;
      if (covered.has(String(text.targetPathId || ''))) return true;
      const value = normalizeText(text.text);
      if (!value) return false;
      return coveredLetterings.some((item) => item.text === value
        && (!text.targetRegion || item.regions.has(String(text.targetRegion))));
    };
    const current: Array<Record<string, any>> = Array.isArray(document.layers.texts) ? document.layers.texts : [];
    // Image overlays replace fixed-font layers for the lettering they reproduce.
    const kept = current.filter((text) => !isCoveredText(text));
    const removed = current.length - kept.length;
    const restored: string[] = [];
    for (const call of calls as JerseyTextCall[]) {
      if (covered.has(call.targetPathId)) continue;
      if (kept.some((text) => text?.targetPathId === call.targetPathId)) continue;
      kept.push(buildFallbackJerseyText(call));
      restored.push(`${call.targetPathId}("${call.text}")`);
    }
    if (!removed && !restored.length) return;
    const parsed = JerseyDesignDocumentV2Schema.parse({
      ...document,
      layers: { ...document.layers, texts: kept },
    });
    document.layers.texts = parsed.layers.texts;
    design.texts = parsed.layers.texts;
    if (design.designDocument?.layers) {
      const v1 = JerseyDesignDocumentSchema.safeParse({
        ...design.designDocument,
        layers: { ...design.designDocument.layers, texts: parsed.layers.texts },
      });
      if (v1.success) design.designDocument = v1.data;
    }
    if (removed) {
      this.logger.log(`[AI Design][${traceId}] removed ${removed} fixed-font text layer(s) covered by reference lettering image overlays`);
    }
    if (restored.length) {
      this.logger.warn(
        `[AI Design][${traceId}] reference lettering had no layer; restored editable text ${restored.join(', ')}`
        + (skipped.length ? ` (image lettering skipped: ${skipped.map((item) => item.reason).join('; ')})` : ''),
      );
    }
  }

  /**
   * Image fallback for reference elements the graphics library cannot draw.
   * Each job crops its element from the reference photo, the image provider
   * flattens it into print artwork (text-only providers use the description),
   * and the result becomes an image overlay on the panel. Failures are
   * reported, never fatal: the vector part of the design still ships.
   */
  async buildReferenceArtworkOverlays(
    image: { data: string; mimeType: string },
    visualAnalysis: Record<string, unknown>,
    traceId: string,
    productType = 'basketball',
  ): Promise<{
    overlays: Array<Record<string, any>>;
    generated: number;
    skipped: Array<{ description: string; reason: string }>;
    previews: Record<string, string>;
    jobs: Array<Record<string, any>>;
  }> {
    let imageAspect = 1;
    try {
      const size = getImageSize(Buffer.from(image.data, 'base64'));
      if (size?.width && size?.height) imageAspect = size.width / size.height;
    } catch {
      // Unknown header: judge boxes as if the image were square.
    }
    const boxCheck = validGarmentBoxes(visualAnalysis as Record<string, any>, imageAspect);
    for (const r of boxCheck.rejected) {
      this.logger.warn(`[AI Design][${traceId}] garmentBox ${r.side} ignored: ${r.reason}`);
    }
    const compiled = compileReferenceAnalysis(visualAnalysis);
    const jobs = planReferenceArtwork(compiled, visualAnalysis as Record<string, any>, undefined, imageAspect);
    const empty = { overlays: [], generated: 0, skipped: [] as Array<{ description: string; reason: string }>, previews: {}, jobs: [] as Array<Record<string, any>> };
    if (!jobs.length) return empty;
    if (!this.imageGenerationService.isEnabled()) {
      return { ...empty, skipped: jobs.map((j) => ({ description: j.description, reason: 'image generation disabled' })) };
    }
    const referenceDataUrl = `data:${image.mimeType};base64,${image.data}`;
    const referenceBuffer = Buffer.from(image.data, 'base64');
    // REFERENCE_ARTWORK_STRATEGY: auto (default) = inpaint / reference edit when
    // the provider supports it; text = always generate from the vision
    // description (no reference pixels, nothing composited back);
    // text-repeat = text for repeat prints, auto for placement prints.
    // extract (default, every provider) = the image model redraws the whole
    // garment crop as a flat print file (non-print areas smoothed away first);
    // nothing of the photo is composited back, so no wrinkles or shading.
    // REFERENCE_ARTWORK_STRATEGY=auto keeps the old masked inpaint + composite.
    const provider = (process.env.IMAGE_GENERATION_PROVIDER || 'gemini').trim().toLowerCase();
    const strategy = (process.env.REFERENCE_ARTWORK_STRATEGY || 'extract').trim().toLowerCase();
    // A hole this large (share of the canvas to repaint) is drawn from the
    // description instead: whole-image edit + composite leaves a hard-edged
    // flat block there. REFERENCE_INPAINT_MAX_RATIO (0-1); default 0.6 on
    // Cloudflare (no mask input), off for providers with real inpainting.
    const ratioEnv = Number(process.env.REFERENCE_INPAINT_MAX_RATIO);
    const maxInpaintRatio = Number.isFinite(ratioEnv) && ratioEnv > 0 ? ratioEnv : provider === 'cloudflare' ? 0.6 : 1;
    const largeHoles = new Map<string, number>();
    const textOnly = (job: (typeof jobs)[number]) => strategy === 'text' || (strategy === 'text-repeat' && job.printKind === 'repeat') || largeHoles.has(job.id);
    const providerCanEdit = this.imageGenerationService.supportsReferenceEdit();
    const canEditJob = (job: (typeof jobs)[number]) => providerCanEdit && !textOnly(job);
    for (const job of jobs) {
      this.logger.log(`[AI Design][${traceId}] reference artwork plan ${job.id} side=${job.side} kind=${job.printKind} strategy=${strategy} mode=${canEditJob(job) && job.crop ? 'edit' : 'text-only'} cropSource=${job.cropSource} crop=${JSON.stringify(job.crop || null)} panelBox=${JSON.stringify(job.panelBox)} desc="${job.description}"`);
    }

    // Whole-garment crops are inpainted: a mask covers everything that is not
    // printed body fabric (background, collar, trims, vector side panels,
    // lettering, a hidden hem) and only that mask is repainted from the
    // surrounding print. Nothing is copied or mirrored.
    const prepared = new Map<string, { imageDataUrl: string; maskDataUrl: string; width: number; height: number; inputUrl?: string; maskedRatio: number }>();
    const extracted = new Map<string, { imageDataUrl: string; width: number; height: number; inputUrl?: string; fabricMaskedRatio: number }>();
    const canInpaint = this.imageGenerationService.supportsInpaint();
    if (strategy === 'extract' ? providerCanEdit : canInpaint) {
      for (const job of jobs) {
        if (job.cropSource !== 'garment' || !job.crop || textOnly(job)) continue;
        try {
          const regionId = job.side === 'back' ? 'BACK_BODY' : 'FRONT_BODY';
          const outline = this.garmentGraphics
            ? (await this.garmentGraphics.getRegionShape(productType, regionId).catch(() => null))?.outline
            : undefined;
          const sidePanels = compiled.graphics
            .filter((g) => g.primitive === 'side-panel' && (g.regionId === regionId || (g.counterpart && g.counterpart !== 'none')))
            .map((g) => {
              const sides = g.sides || 'both';
              const flipped = g.regionId !== regionId && g.counterpart === 'mirror';
              return { width: Math.max(g.width ?? 0.08, (g.width ?? 0.08) * (1 + Math.max(0, g.taper ?? 0))), sides: flipped ? (sides === 'left' ? 'right' : sides === 'right' ? 'left' : sides) : sides } as const;
            });
          const textBoxes = inpaintMaskBoxes((visualAnalysis as Record<string, any>)?.[job.side]);
          // Only the letters are repainted (not their whole boxes) when their colors are known.
          const letterColors = Array.from(new Set(readLettering((visualAnalysis as Record<string, any>)?.[job.side])
            .flatMap((l) => [l.fill, l.stroke].filter((c): c is string => Boolean(c)))));
          if (strategy === 'extract') {
            // The model redraws the whole canvas and removes the lettering
            // itself: only background, trims, vector side panels and objects
            // lying on the jersey are smoothed away (a smoothed name + number
            // box came back as a flat block on small models).
            const extractBoxes = inpaintMaskBoxes((visualAnalysis as Record<string, any>)?.[job.side], { includeText: false });
            const ex = await prepareExtractInput(referenceBuffer, { crop: job.crop, outline, visibleFraction: job.visibleFraction, sidePanels, textBoxes: extractBoxes });
            const inputUrl = await this.persistConceptImage(ex.imageDataUrl, 'panel-overlays').catch(() => undefined);
            extracted.set(job.id, { ...ex, inputUrl });
            this.logger.log(`[AI Design][${traceId}] extract input ${job.id}: ${ex.width}x${ex.height}, smoothed ${(ex.fabricMaskedRatio * 100).toFixed(0)}% of the fabric, ${sidePanels.length} side panel(s), ${extractBoxes.length} masked box(es), lettering left to the model`);
            continue;
          }
          const inputs = await prepareInpaintInputs(referenceBuffer, { crop: job.crop, outline, visibleFraction: job.visibleFraction, sidePanels, textBoxes, letterColors });
          if (inputs.fabricMaskedRatio > maxInpaintRatio) {
            largeHoles.set(job.id, inputs.fabricMaskedRatio);
            this.logger.log(`[AI Design][${traceId}] ${job.id}: repaint ${(inputs.fabricMaskedRatio * 100).toFixed(0)}% of the fabric > ${(maxInpaintRatio * 100).toFixed(0)}%, generating from the description instead`);
            continue;
          }
          const inputUrl = await this.persistConceptImage(inputs.previewDataUrl, 'panel-overlays').catch(() => undefined);
          prepared.set(job.id, { ...inputs, inputUrl });
          this.logger.log(`[AI Design][${traceId}] inpaint inputs ${job.id}: ${inputs.width}x${inputs.height}, repaint ${(inputs.maskedRatio * 100).toFixed(0)}% (fabric ${(inputs.fabricMaskedRatio * 100).toFixed(0)}%, ${letterColors.length ? 'letter-shaped' : 'box'} text holes), ${sidePanels.length} side panel(s), ${textBoxes.length} masked box(es), outline=${outline ? 'template' : 'generic'}`);
        } catch (error) {
          this.logger.warn(`[AI Design][${traceId}] ${strategy === 'extract' ? 'extract' : 'inpaint'} inputs ${job.id} failed, using a plain reference edit: ${this.getErrorMessage(error)}`);
        }
      }
    }

    // Text-only artwork is generated at the template panel's own ratio
    // (front 1415x2282, back 1415x2388 on the basketball template, times the
    // panelBox it covers), so fit:'cover' crops almost nothing when it is laid
    // on the panel. Providers with a fixed ratio list snap to the closest one.
    const textAspect = new Map<string, string>();
    const textAspectOf = async (job: (typeof jobs)[number]): Promise<string> => {
      const fallback = job.printKind === 'placement' ? '2:3' : '1:1';
      const regionId = job.regionIds[0] || (job.side === 'back' ? 'BACK_BODY' : 'FRONT_BODY');
      const shape = this.garmentGraphics ? await this.garmentGraphics.getRegionShape(productType, regionId).catch(() => null) : null;
      if (!shape?.width || !shape?.height) return fallback;
      const box = job.panelBox || { width: 1, height: 1 };
      const w = Math.round(shape.width * Math.max(0.05, box.width));
      const h = Math.round(shape.height * Math.max(0.05, box.height));
      return w > 0 && h > 0 ? `${w}:${h}` : fallback;
    };

    const colorsOf = (job: (typeof jobs)[number]) => {
      const view = ((visualAnalysis as Record<string, any>)?.[job.side] || {}) as Record<string, any>;
      const hex = (v: unknown) => (typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v.trim()) ? v.trim().toUpperCase() : null);
      const baseColor = hex(view.baseColor) || undefined;
      const palette = Array.isArray((visualAnalysis as Record<string, any>)?.colorPalette) ? (visualAnalysis as Record<string, any>).colorPalette : [];
      const motifColors = Array.from(new Set([...(Array.isArray(view.artwork?.colors) ? view.artwork.colors : []), ...palette.map((c: any) => c?.hex)]
        .map(hex).filter((c): c is string => Boolean(c) && c !== baseColor)));
      return { baseColor, motifColors };
    };
    const extractPromptOf = (job: (typeof jobs)[number]) => buildExtractPrompt({ description: job.description, ...colorsOf(job), occluded: job.occluded });

    // A side with too much smoothed away (huge lettering, a crest, the
    // collar) comes back mostly blank: redraw it from the other side's
    // extracted print. Light sides run first. REFERENCE_EXTRACT_MAX_RATIO (0-1).
    const extractMaxEnv = Number(process.env.REFERENCE_EXTRACT_MAX_RATIO);
    const maxExtractRatio = Number.isFinite(extractMaxEnv) && extractMaxEnv > 0 ? extractMaxEnv : 0.65;
    const extractOrder = orderExtractJobs(
      jobs.filter((j) => extracted.has(j.id)).map((j) => ({ id: j.id, side: j.side, ratio: extracted.get(j.id)!.fabricMaskedRatio })),
      maxExtractRatio,
    );
    const heavyJobs = new Map(extractOrder.filter((o) => o.heavy).map((o) => [o.id, o.siblings]));
    const orderedJobs = [...jobs].sort((a, b) => {
      const rank = (id: string) => { const i = extractOrder.findIndex((o) => o.id === id); return i < 0 ? -1 : i; };
      return rank(a.id) - rank(b.id);
    });
    const doneDataUrls = new Map<string, string>();
    const jobModes = new Map<string, { mode: string; from?: string; prompt?: string }>();
    const textOnlyRun = async (job: (typeof jobs)[number]) => {
      if (!textAspect.has(job.id)) textAspect.set(job.id, await textAspectOf(job));
      return this.imageGenerationService.generateImage(job.fallbackPrompt, textAspect.get(job.id)!);
    };

    const runJob = async (job: (typeof jobs)[number]) => {
      const ex = extracted.get(job.id);
      if (ex && heavyJobs.has(job.id)) {
        const siblingId = (heavyJobs.get(job.id) || []).find((id) => doneDataUrls.has(id));
        const sibling = siblingId ? jobs.find((j) => j.id === siblingId) : undefined;
        if (!sibling || !siblingId) {
          jobModes.set(job.id, { mode: 'text-only', prompt: job.fallbackPrompt });
          this.logger.log(`[AI Design][${traceId}] ${job.id}: ${(ex.fabricMaskedRatio * 100).toFixed(0)}% smoothed and no other side to follow, generating from the description`);
          return textOnlyRun(job);
        }
        const prompt = buildSiblingPrompt({ side: job.side, otherSide: sibling.side, description: job.description, ...colorsOf(job) });
        jobModes.set(job.id, { mode: 'from-other-side', from: siblingId, prompt });
        this.logger.log(`[AI Design][${traceId}] ${job.id}: ${(ex.fabricMaskedRatio * 100).toFixed(0)}% smoothed > ${(maxExtractRatio * 100).toFixed(0)}%, redrawing from ${siblingId}`);
        try {
          return await this.imageGenerationService.editImage({
            referenceDataUrl: doneDataUrls.get(siblingId)!,
            prompt,
            negativePrompt: EXTRACT_NEGATIVE,
            width: ex.width,
            height: ex.height,
            fallbackPrompt: job.fallbackPrompt,
          });
        } catch (error) {
          if (/429|rate|quota|速率|频率/i.test(this.getErrorMessage(error))) throw error;
          // Same print on both sides beats a blank one.
          jobModes.set(job.id, { mode: 'reuse-other-side', from: siblingId });
          this.logger.warn(`[AI Design][${traceId}] ${job.id}: redraw from ${siblingId} failed (${this.getErrorMessage(error)}), reusing its print`);
          return doneDataUrls.get(siblingId)!;
        }
      }
      if (ex) {
        jobModes.set(job.id, { mode: 'extract', prompt: extractPromptOf(job) });
        return this.imageGenerationService.editImage({
          referenceDataUrl: ex.imageDataUrl,
          prompt: extractPromptOf(job),
          negativePrompt: EXTRACT_NEGATIVE,
          width: ex.width,
          height: ex.height,
          fallbackPrompt: job.fallbackPrompt,
        });
      }
      const prep = prepared.get(job.id);
      if (prep) {
        return this.imageGenerationService.inpaintImage({
          imageDataUrl: prep.imageDataUrl,
          maskDataUrl: prep.maskDataUrl,
          prompt: job.inpaintPrompt,
          negativePrompt: job.negativePrompt,
          width: prep.width,
          height: prep.height,
        });
      }
      return canEditJob(job) && job.crop
        ? this.imageGenerationService.editImage({
            referenceDataUrl,
            prompt: job.prompt,
            negativePrompt: job.negativePrompt,
            width: job.width,
            height: job.height,
            crop: job.crop,
            fallbackPrompt: job.fallbackPrompt,
          })
        : textOnlyRun(job);
    };
    // Sequential: ComfyUI queues anyway and free-tier APIs rate-limit parallel calls.
    const results: Array<{ job: (typeof jobs)[number]; url?: string; mimeType?: string; dataUrl?: string; error?: string; elapsedMs: number }> = [];
    for (const job of orderedJobs) {
      const jobStartedAt = Date.now();
      try {
        const dataUrl = await this.traceStep(traceId, `reference artwork [${job.id}] ${job.printKind}`, async () => {
          try {
            return await runJob(job);
          } catch (error) {
            if (!/429|rate|quota|速率|频率/i.test(this.getErrorMessage(error))) throw error;
            const waitMs = Number(process.env.REFERENCE_ARTWORK_RETRY_MS) || 5000;
            this.logger.warn(`[AI Design][${traceId}] reference artwork ${job.id} rate limited, retrying in ${waitMs}ms`);
            await new Promise((resolve) => setTimeout(resolve, waitMs));
            return runJob(job);
          }
        });
        const url = await this.persistConceptImage(dataUrl, 'panel-overlays');
        const mimeType = dataUrl.match(/^data:([^;]+);/)?.[1] || 'image/png';
        doneDataUrls.set(job.id, dataUrl);
        results.push({ job, url, mimeType, dataUrl, elapsedMs: Date.now() - jobStartedAt });
      } catch (error) {
        this.logger.warn(`[AI Design][${traceId}] reference artwork ${job.id} failed: ${this.getErrorMessage(error)}`);
        results.push({ job, error: this.getErrorMessage(error), elapsedMs: Date.now() - jobStartedAt });
      }
    }
    // Report in plan order (front first), whatever order the jobs ran in.
    results.sort((a, b) => jobs.indexOf(a.job) - jobs.indexOf(b.job));

    const overlays: Array<Record<string, any>> = [];
    const skipped: Array<{ description: string; reason: string }> = [];
    const previews: Record<string, string> = {};
    let generated = 0;
    for (const r of results) {
      if (!r.url || !r.dataUrl) {
        skipped.push({ description: r.job.description, reason: String(r.error || 'failed') });
        continue;
      }
      generated += 1;
      previews[r.url] = r.dataUrl;
      for (const regionId of r.job.regionIds) {
        overlays.push({
          id: `${r.job.id}-${regionId === 'FRONT_BODY' ? 'f' : 'b'}`,
          groupId: r.job.id,
          type: 'image',
          regionId,
          asset: { url: r.url, mimeType: r.mimeType },
          position: r.job.panelBox,
          fit: 'cover',
          rotation: 0,
          opacity: 1,
          // Above the base color, below every vector graphic and text.
          zIndex: -1,
        });
      }
    }
    // Per-job report so a bad result can be traced to the crop, the mode or the model.
    const jobReport = results.map((r) => {
      const prep = prepared.get(r.job.id);
      const ex = extracted.get(r.job.id);
      const ran = jobModes.get(r.job.id);
      return {
        id: r.job.id,
        side: r.job.side,
        printKind: r.job.printKind,
        mode: ran?.mode || (ex ? 'extract' : prep ? 'inpaint' : canEditJob(r.job) && r.job.crop ? 'edit' : 'text-only'),
        fromJob: ran?.from || null,
        regionIds: r.job.regionIds,
        crop: r.job.crop || null,
        cropSource: r.job.cropSource,
        occluded: r.job.occluded,
        panelBox: r.job.panelBox,
        size: { width: r.job.width, height: r.job.height },
        description: r.job.description,
        prompt: ran?.prompt || (ex ? extractPromptOf(r.job) : prep ? r.job.inpaintPrompt : canEditJob(r.job) && r.job.crop ? r.job.prompt : r.job.fallbackPrompt),
        inputUrl: ex?.inputUrl || prep?.inputUrl || null,
        maskedRatio: ex ? Math.round(ex.fabricMaskedRatio * 100) / 100 : prep ? Math.round(prep.maskedRatio * 100) / 100 : largeHoles.has(r.job.id) ? Math.round(largeHoles.get(r.job.id)! * 100) / 100 : null,
        aspectRatio: textAspect.get(r.job.id) || null,
        textReason: largeHoles.has(r.job.id) ? 'large-hole' : heavyJobs.has(r.job.id) ? 'heavy-occlusion' : strategy !== 'auto' && textOnly(r.job) ? `strategy=${strategy}` : null,
        url: r.url || null,
        error: r.error || null,
        elapsedMs: r.elapsedMs,
      };
    });
    return { overlays, generated, skipped, previews, jobs: jobReport };
  }

  /** Add reference artwork overlays to both the V2 document and the V1 projection. */
  private mergeReferenceArtwork(
    design: Record<string, any>,
    artwork: { overlays: Array<Record<string, any>>; generated: number; skipped: Array<{ description: string; reason: string }>; jobs?: Array<Record<string, any>> },
  ) {
    this.mergeImageOverlays(design, artwork.overlays);
    if (artwork.overlays.length) {
      design.additionalCostPoints = Number(design.additionalCostPoints || 0) + artwork.generated * AI_COSTS.pattern;
    }
    design.referenceArtwork = { generated: artwork.generated, skipped: artwork.skipped, jobs: artwork.jobs || [] };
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

    const designPrompt = this.buildConceptRealizationPrompt(
      sessionTask.prompt,
      visualAnalysis,
      selectedConcept,
      savedResult.brief || {},
      primaryText,
    );

    try {
      const referenceImage = await this.loadConceptImagePart(selectedConcept.imageUrl);
      const artworkPromise = this.buildReferenceArtworkOverlays(referenceImage, visualAnalysis, String(sessionTask.id), resolvedProductType);
      const emptyLettering = () => ({
        overlays: [] as Array<Record<string, any>>,
        generated: 0,
        skipped: [] as Array<{ description: string; reason: string }>,
        previews: {} as Record<string, string>,
        jobs: [] as Array<Record<string, any>>,
        coveredTargetPathIds: [] as string[],
      });
      const letteringPromise = !primaryText?.trim() && selectedConcept.name === 'reference image'
        ? (this.canGenerateLetteringImages()
            ? this.buildReferenceLetteringOverlays(referenceImage, visualAnalysis, String(sessionTask.id))
                .catch((error) => ({
                  ...emptyLettering(),
                  skipped: [{ description: 'reference lettering', reason: this.getErrorMessage(error) }],
                }))
            : Promise.resolve(emptyLettering()))
        : Promise.resolve(null);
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
      const [artwork, lettering] = await Promise.all([artworkPromise, letteringPromise]);
      this.mergeReferenceArtwork(design, artwork);
      if (lettering) this.mergeReferenceLettering(design, lettering, visualAnalysis, String(sessionTask.id));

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

  /**
   * "就按这张图做" as a standalone tool: rebuild ANY reference image (user
   * upload or an earlier preview) as an editable design. Same pipeline as
   * selectDesignConcept (vision -> compiler -> design Agent + reference
   * artwork) but not tied to a concept session, and it returns the
   * intermediate results so the reconstruction quality can be inspected.
   */
  async realizeReferenceImage(
    userId: number,
    dto: AiRealizeImageDto,
    onAnalysisReady?: (checkpoint: { visualAnalysis: unknown; compiled: unknown; shortsCompiled: unknown; referenceImageUrl: string }) => Promise<void>,
  ) {
    const match = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/.exec(dto.imageDataUrl || '');
    let image: { mimeType: string; data: string };
    if (match) {
      image = { mimeType: match[1], data: match[2] };
    } else if (dto.referenceImageUrl) {
      const parsedUrl = new URL(dto.referenceImageUrl);
      const fileName = path.basename(parsedUrl.pathname);
      if (!parsedUrl.pathname.includes('/ai-generated/references/') || !/^[a-zA-Z0-9-]+\.(png|jpg|webp)$/.test(fileName)) {
        throw new BadRequestException('保存的参考图地址无效，请重新上传图片。');
      }
      const rootDir = path.resolve(process.env.RESOURCE_BASE_DIR || 'E:\\兼职\\svgs-download\\py');
      const imagePath = path.resolve(rootDir, 'ai-generated', 'references', fileName);
      if (!imagePath.startsWith(path.resolve(rootDir, 'ai-generated', 'references') + path.sep)) {
        throw new BadRequestException('保存的参考图路径无效。');
      }
      const buffer = await fs.readFile(imagePath);
      const extension = path.extname(fileName).toLowerCase();
      image = { mimeType: extension === '.jpg' ? 'image/jpeg' : extension === '.webp' ? 'image/webp' : 'image/png', data: buffer.toString('base64') };
    } else {
      throw new BadRequestException('请上传 PNG / JPG / WEBP 格式的参考图片。');
    }
    // A product is a set of pieces: the jersey is rebuilt from the photo's
    // jersey exactly as before, the shorts from the photo's shorts (or, when
    // the photo shows none, derived from the jersey like /ai/design does).
    if (!this.garmentSet) throw new Error('GarmentSetService is not available.');
    const garmentSet = this.garmentSet;
    const product = garmentSet.resolveProduct(dto.productType || 'jersey');
    const targets = garmentSet.resolveTargetPieces(product, dto.pieces);
    const isJerseyPiece = (piece: ProductPieceDefinition) => (getTemplateGraphicsProfile(piece.template).promptKind ?? 'jersey') === 'jersey';
    const isShortsPiece = (piece: ProductPieceDefinition) => Boolean(getTemplateGraphicsProfile(piece.template).seamLines);
    const multiPiece = product.pieces.length > 1;
    const primaryText = dto.primaryText?.trim() || undefined;
    const prompt = dto.prompt?.trim() || 'Recreate the uploaded reference jersey as an editable design.';
    const analysisOnly = Boolean(dto.analysisOnly);
    const cost = analysisOnly ? 0 : AI_COSTS.design;

    const task = await this.createTask(userId, 'ai_design_reference', prompt, cost);
    const traceId = `reference-${task.id}`;
    const startedAt = Date.now();
    const timings: Record<string, number> = {};
    const timed = async <T>(stage: string, action: () => Promise<T>): Promise<T> => {
      const stageStartedAt = Date.now();
      try {
        return await this.traceStep(traceId, stage, action);
      } finally {
        timings[stage] = Date.now() - stageStartedAt;
      }
    };

    let charged = false;
    this.imageGenerationService.beginDesignRequest();
    try {
      const referenceImageUrl = dto.referenceImageUrl || await timed('persist reference image', () =>
        this.persistConceptImage(dto.imageDataUrl!, 'concepts'),
      );
      const visualAnalysis: any = dto.visualAnalysis || await timed('vision analysis', () => this.analyzeConceptImagePart(image, dto.analysisFocus));
      const compiled = (dto.compiledAnalysis as ReturnType<typeof compileReferenceAnalysis> | undefined) || compileReferenceAnalysis(visualAnalysis as any);
      const shortsAnalysis = (visualAnalysis as any).shorts;
      const shortsCompiled: ReturnType<typeof compileShortsReference> = (dto.shortsCompiledAnalysis as ReturnType<typeof compileShortsReference> | undefined) || compileShortsReference(shortsAnalysis);
      if (onAnalysisReady) {
        await onAnalysisReady({ visualAnalysis, compiled, shortsCompiled, referenceImageUrl });
      }

      if (analysisOnly) {
        timings.total = Date.now() - startedAt;
        const result = {
          status: 'analysis_ready' as const,
          referenceImageUrl,
          message: '已完成视觉解析和编译（未调用设计 Agent，未扣积分）。',
          visualAnalysis,
          compiled,
          shortsCompiled,
          timings,
        };
        await this.completeTask(task, result);
        const balance = await this.pointsService.getBalance(userId);
        return { costPoints: 0, pointsBalance: balance.pointsBalance, result };
      }

      // Shorts need shorts in the photo or a jersey to derive them from; fail before charging.
      const currentDocuments = garmentSet.readCurrentDocuments(product, dto.currentDocuments);
      for (const piece of targets.filter(isShortsPiece)) {
        const link = garmentSet.incomingLink(product, piece.id);
        const canDerive = Boolean(link && (targets.some((t) => t.id === link.from) || currentDocuments[link.from]));
        if (!shortsCompiled.present && !canDerive) {
          throw new BadRequestException('参考图里没有识别到短裤，无法还原球裤。请换一张包含短裤的图片。');
        }
      }

      await timed('charge points', () => this.chargeForTask(userId, cost, 'ai_design'));
      charged = true;

      const allowLetteringImages = !primaryText && !dto.skipArtwork && this.canGenerateLetteringImages();
      const designPrompt = this.buildConceptRealizationPrompt(
        prompt,
        visualAnalysis,
        { name: 'reference image' },
        {},
        primaryText,
        { letteringImages: allowLetteringImages },
      );
      const noArtwork = { overlays: [], generated: 0, skipped: [] as Array<{ description: string; reason: string }>, previews: {} };
      const noLettering = {
        overlays: [] as Array<Record<string, any>>,
        generated: 0,
        skipped: [] as Array<{ description: string; reason: string }>,
        previews: {} as Record<string, string>,
        jobs: [] as Array<Record<string, any>>,
        coveredTargetPathIds: [] as string[],
      };
      const colorInputs = (pieceId: string) => {
        const input = dto.pieceInputs?.[pieceId];
        return {
          availableColorParts: input?.availableColorParts ?? (multiPiece ? [] : dto.availableColorParts || []),
          currentColors: input?.currentColors ?? (multiPiece ? {} : dto.currentColors || {}),
        };
      };

      const runPiece = async (
        piece: ProductPieceDefinition,
        documents: Record<string, JerseyDesignDocumentV2>,
        targetIds: string[],
      ): Promise<{ result: Record<string, any>; info: PieceLinkInfo } | null> => {
        const references = product.pieces
          .filter((other) => other.id !== piece.id && documents[other.id])
          .map((other) => ({ pieceId: other.id, label: other.label, summary: garmentSet.describeDocument(documents[other.id]) }));

        if (isJerseyPiece(piece)) {
          // Linked pieces the photo does not show follow this jersey.
          const sourceNotes = garmentSet.outgoingLinks(product, piece.id)
            .filter((link) => targetIds.includes(link.to))
            .filter((link) => {
              const target = product.pieces.find((p) => p.id === link.to);
              return !(target && isShortsPiece(target) && shortsCompiled.present);
            })
            .map((link) => link.sourceNote);
          // A single jersey runs with no context: the exact previous prompt.
          const context: PieceRunContext = sourceNotes.length || references.length
            ? { pieceId: piece.id, pieceLabel: piece.label, productLabel: multiPiece ? product.label : undefined, sourceNotes, references }
            : {};
          // Complex prints run alongside the Agent; a failure there must never
          // sink the vector part of the design.
          const artworkPromise = dto.skipArtwork
            ? Promise.resolve(noArtwork)
            : timed('reference artwork', () => this.buildReferenceArtworkOverlays(image, visualAnalysis, traceId, piece.template))
              .catch((error) => ({
                ...noArtwork,
                skipped: [{ description: 'reference artwork', reason: this.getErrorMessage(error) }],
              }));
          const letteringPromise = allowLetteringImages
            ? timed('reference lettering', () => this.buildReferenceLetteringOverlays(image, visualAnalysis, traceId))
              .catch((error) => ({
                ...noLettering,
                skipped: [{ description: 'reference lettering', reason: this.getErrorMessage(error) }],
              }))
            : Promise.resolve(noLettering);
          const design = (await timed('design agent', () => this.buildDesignResult(
            {
              workflow: 'legacy',
              conversationId: traceId,
              prompt: designPrompt,
              productType: piece.template,
              primaryText,
              ...colorInputs(piece.id),
              generateCustomDecal: false,
            },
            userId,
            traceId,
            true,
            context,
          ))) as Record<string, any>;
          const [artwork, lettering] = await Promise.all([artworkPromise, letteringPromise]);
          this.mergeReferenceArtwork(design, artwork);
          // With customer-required text the prompt adds only that text, not the reference lettering.
          if (!primaryText) this.mergeReferenceLettering(design, lettering, visualAnalysis, traceId);
          await this.restoreMissingGraphics(design, compiled.graphics, piece.template, traceId);
          if (dto.skipArtwork && design.referenceArtwork) {
            design.referenceArtwork.disabledByRequest = true;
          }
          if (dto.skipArtwork && design.referenceLettering) {
            design.referenceLettering.disabledByRequest = true;
          }
          return { result: design, info: { source: 'agent', mapped: [], skipped: [] } };
        }

        if (isShortsPiece(piece) && shortsCompiled.present) {
          // In a set the customer text belongs to the jersey.
          const pieceText = multiPiece ? undefined : primaryText;
          // Same texture as the jersey of this set -> same parameters.
          const leader = garmentSet.incomingLink(product, piece.id)?.from;
          const pieceCompiled = inheritJerseyGraphics(shortsCompiled, leader ? documents[leader] : undefined);
          // A shorts print that repeats the jersey print reuses the jersey's
          // extracted artwork on both legs: one print for the set, no extra image.
          const jerseyArtwork = pieceCompiled.artwork && !dto.skipArtwork && leader
            ? reuseJerseyArtwork(documents[leader])
            : [];
          const allowArtwork = Boolean(pieceCompiled.artwork) && !jerseyArtwork.length && !dto.skipArtwork && this.imageGenerationService.isEnabled();
          const lettering = pieceText ? [] : compileShortsLettering(shortsAnalysis);
          const shortsPrompt = buildShortsRealizationPrompt({
            originalPrompt: prompt,
            compiled: pieceCompiled,
            shortsAnalysis,
            requiredText: pieceText,
            lettering,
            allowArtwork,
            artworkProvided: jerseyArtwork.length > 0,
          });
          const context: PieceRunContext = {
            pieceId: piece.id,
            pieceLabel: piece.label,
            productLabel: multiPiece ? product.label : undefined,
            references,
            allowImageArtwork: allowArtwork,
          };
          const result = (await timed(`design agent [${piece.id}]`, () => this.buildDesignResult(
            {
              workflow: 'legacy',
              conversationId: traceId,
              prompt: shortsPrompt,
              productType: piece.template,
              primaryText: pieceText,
              ...colorInputs(piece.id),
              generateCustomDecal: false,
            },
            userId,
            traceId,
            true,
            context,
          ))) as Record<string, any>;
          if (jerseyArtwork.length) this.mergeReferenceArtwork(result, { overlays: jerseyArtwork, generated: 0, skipped: [] });
          await this.restoreMissingGraphics(result, pieceCompiled.graphics, piece.template, traceId);
          return { result, info: { source: 'agent', mapped: [
            '按参考图还原：' + pieceCompiled.summary.join('，'),
            ...(jerseyArtwork.length ? ['印花沿用上衣同款，铺满两条裤腿'] : []),
            ...(lettering.length ? ['文字：' + lettering.map((l) => l.text).join('、')] : []),
          ], skipped: [] } };
        }
        // Not in the photo: the normal piece design (linked baseline + Agent).
        return null;
      };

      const designDto: AiDesignDto = {
        workflow: 'legacy',
        conversationId: traceId,
        prompt,
        productType: product.id,
        pieces: targets.map((piece) => piece.id),
        currentDocuments: dto.currentDocuments,
        pieceInputs: dto.pieceInputs,
        primaryText,
        availableColorParts: dto.availableColorParts || [],
        currentColors: dto.currentColors || {},
        generateCustomDecal: false,
      };
      const design = await timed('design pieces', () =>
        this.designProductPieces(product, targets, designDto, userId, traceId, runPiece),
      );

      // The V1 projection only exists for jersey templates.
      const designDocument = isJerseyPiece(targets[0])
        ? await this.createDesignDocument(design, targets[0].template)
        : undefined;
      timings.total = Date.now() - startedAt;
      const restoredShorts = shortsCompiled.present && targets.some(isShortsPiece);
      const result = {
        status: 'design_ready' as const,
        referenceImageUrl,
        message: !targets.some(isJerseyPiece)
          ? '已根据参考图完成视觉解析，并转换为可编辑的球裤设计数据。'
          : restoredShorts
            ? '已根据参考图完成视觉解析，并转换为可编辑的上衣和球裤设计数据。'
            : '已根据参考图完成视觉解析，并转换为可编辑的球衣设计数据。',
        design,
        designDocument,
        visualAnalysis,
        compiled,
        shortsCompiled,
        designPrompt,
        timings,
      };
      await this.completeTask(task, result);
      const balance = await this.pointsService.getBalance(userId);
      return {
        costPoints: cost + Number(design.additionalCostPoints || 0),
        pointsBalance: balance.pointsBalance,
        result,
      };
    } catch (error) {
      this.logger.error(`[AI Design][${traceId}] reference realization failed: ${this.getErrorMessage(error)}`);
      if (charged) {
        await this.refundForFailedTask(userId, cost, 'ai_design');
      }
      await this.failTask(task, error);
      throw toClientError(error, { refunded: charged });
    } finally {
      await this.imageGenerationService.endDesignRequest();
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
    if (!['concepts', 'panel-images', 'panel-overlays', 'decals'].includes(folder)) {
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
      throw toClientError(error);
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
      throw toClientError(error, { refunded: charged });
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
      throw toClientError(error, { refunded: charged });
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
      throw toClientError(error, { refunded: charged });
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
      throw toClientError(error, { refunded: charged });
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
    _requireAgentResult = false,
    options: PieceRunContext = {},
  ) {
    // V2 is the only execution path. A failure must reach the request handler.
    let result: any = await this.traceStep(taskId, 'V2 design Agent', () =>
      this.tryBuildToolDrivenDesignResult(dto, taskId, options),
    );
    if (!result) {
      throw new Error('V2 design Agent returned no design result.');
    }

    this.logger.log(`[AI Design][${taskId}] Agent output received: texts=${result.texts?.length || 0}, decals=${result.decals?.length || 0}, patterns=${result.patterns?.length || 0}, overlays=${result.panelOverlays?.length || 0}`);
    const generatedPanelAssets = Array.isArray(result._generatedAssets) ? result._generatedAssets : [];
    delete result._generatedAssets;
    const generatedPanelAssetUrls = new Map<string, string>();
    for (const asset of generatedPanelAssets) {
      if (!asset?.id || !asset?.dataUrl) {
        throw new Error('V2 Agent returned a generated panel asset without an ID or image payload.');
      }
      try {
        const assetUrl = await this.traceStep(taskId, `persist generated panel overlay [${asset.id}]`, () =>
          this.persistConceptImage(asset.dataUrl, 'panel-overlays'),
        );
        generatedPanelAssetUrls.set(asset.id, assetUrl);
      } catch (error) {
        this.logger.error(`[AI Design][${taskId}] Could not persist generated panel asset ${asset.id}: ${this.getErrorMessage(error)}`);
        throw error;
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
        if (!assetUrl) {
          throw new Error(`Generated V2 overlay asset "${overlay.asset.url}" was not persisted.`);
        }
        return { ...overlay, asset: { ...overlay.asset, url: assetUrl } };
      });
    }
    if (result.designDocument?.layers?.panelImages) {
      result.designDocument.layers.panelImages = result.designDocument.layers.panelImages.map((image: any) => {
        if (!image.assetUrl?.startsWith('generated://')) return image;
        const assetUrl = resolveGeneratedAssetUrl(image.assetUrl);
        if (!assetUrl) {
          throw new Error(`Generated panel image asset "${image.assetUrl}" was not persisted.`);
        }
        return { ...image, assetUrl };
      });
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

    if (!actualRegionIds.size) {
      throw new Error('V2 Agent result is missing the physical region IDs required for template validation.');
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
      // Templates without logo slots place decals by region + normalized x/y.
      const placement = decal as { targetRegion?: string; x?: number; y?: number; leftRatio?: number; topRatio?: number };
      const regionBounds = !slot && placement.targetRegion
        ? decalBoundary.garmentRegions.find((region) => region.id === placement.targetRegion)?.bounds
        : null;
      const regionCenter = regionBounds && decalViewBox
        ? {
            left: this.clampNumber((regionBounds.x + regionBounds.width * (placement.x ?? 0.5) - decalViewBox.x) / decalViewBox.width, 0, 1, 0.5),
            top: this.clampNumber((regionBounds.y + regionBounds.height * (placement.y ?? 0.5) - decalViewBox.y) / decalViewBox.height, 0, 1, 0.5),
          }
        : null;
      const positionedDecal = {
        ...decal,
        leftRatio: slot && decalViewBox
          ? this.clampNumber((slot.x + slot.width / 2 - decalViewBox.x) / decalViewBox.width, 0, 1, 0.5)
          : regionCenter?.left ?? placement.leftRatio ?? 0.5,
        topRatio: slot && decalViewBox
          ? this.clampNumber((slot.y + slot.height / 2 - decalViewBox.y) / decalViewBox.height, 0, 1, 0.42)
          : regionCenter?.top ?? placement.topRatio ?? 0.42,
      };
      if (!dto.generateCustomDecal || !this.imageGenerationService.isEnabled()) {
        if (dto.generateCustomDecal) {
          this.logger.warn(`[AI Design][${taskId}] decal image skipped (image generation disabled) id=${decal.id || decal.role}`);
        }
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
        // A decal is optional decoration: a refused or failed image (e.g. the
        // provider's content filter on a trademarked character) must not throw
        // away the finished design. The decal ships as failed with the reason.
        const message = this.getErrorMessage(error);
        this.logger.error(`[AI Design][${taskId}] decal image generation failed id=${decal.id || decal.role}: ${message}`);
        const flagged = /flagged|safety|policy|blocked|content|违规|敏感/i.test(message);
        generatedDecals.push({
          ...positionedDecal,
          status: 'failed',
          generationError: (flagged
            ? '图片服务拒绝了这个队徽内容（可能涉及版权角色或品牌形象），请换成原创描述再试'
            : '队徽图片生成失败：' + message).slice(0, 500),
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
   * V2 tool-driven execution. Failures propagate instead of invoking another design path.
   */
  private async tryBuildToolDrivenDesignResult(dto: AiDesignDto, traceId: string, options: PieceRunContext = {}) {
    const startedAt = Date.now();
    this.logger.log('[AI Design][' + traceId + '] START tool-driven Agent path');
    if (!this.hasZhipuKey()) {
      throw new Error('V2 design Agent is unavailable: Zhipu API key/model is not configured.');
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

    const graphicsProfile = getTemplateGraphicsProfile(this.jerseyDesignAgent.resolveProductType(productType));
    const graphicRegions = Object.entries(graphicsProfile.graphicRegions)
      .map(([regionId, primitives]) => `${regionId}: ${primitives.join('/')}`)
      .join('; ');
    // The generic prompt and tool set follow what this template can carry:
    // text / decals on regions that allow them (or on real text paths / logo slots).
    const textRegionIds = boundary.garmentRegions.filter((region) => region.allowedOperations?.includes('text')).map((region) => region.id);
    const decalRegionIds = boundary.garmentRegions.filter((region) => region.allowedOperations?.includes('decal')).map((region) => region.id);
    const hasText = (boundary.textPaths || []).length > 0 || textRegionIds.length > 0;
    const hasSlots = (boundary.imageSlots || []).length > 0 || decalRegionIds.length > 0;
    // The leading piece of a set owns the customer's required text and the crest.
    const followsLeader = Boolean(options.linkNotes?.length);
    const fixedVisualSystem = Boolean(options.fixedVisualSystem);
    const allowImageArtwork = options.allowImageArtwork !== false && this.imageGenerationService.isEnabled();
    const excludedTools = [
      ...(hasText ? [] : ['add_text']),
      ...(hasSlots ? [] : ['add_decal', 'search_jersey_assets']),
      ...(fixedVisualSystem ? ['set_visual_design_system'] : []),
      ...(allowImageArtwork ? [] : ['generate_panel_overlay']),
    ];
    const pairs = Array.from(new Set(Object.entries(graphicsProfile.pairedRegions)
      .map(([a, b]) => [a, b].sort().join(' <-> '))));
    const textRegions = Array.from(new Set(boundary.textPaths.map((item) => item.pathId)));
    const pieceLabel = options.pieceLabel || graphicsProfile.garmentLabel;
    // Jersey-style templates keep the exact prompt the jersey Agent was tuned
    // with; other templates (shorts...) get a prompt built from their
    // capabilities.
    const useJerseyPrompt = (graphicsProfile.promptKind ?? 'jersey') === 'jersey' && !options.initialDocumentV2 && !fixedVisualSystem;
    const jerseyPrompt = [
      '# Role',
      'You are a senior sportswear designer editing a ' + graphicsProfile.garmentLabel + ' design document through tools. All changes happen via tool calls. Your final reply is only a concise Chinese explanation of the design: never output JSON, SVG or path data.',
      'Critical: your final reply may only describe colors, graphics, trims and layers that you have ALREADY created in this conversation via a successful tool call (set_region_color, add_graphic, add_text, add_decal, add_pattern, add_panel_overlay, generate_panel_overlay). A plan is not a result. If you decide on an element, call its tool before writing about it — never describe something you intended to do, or still mean to do, as if it were already on the garment. Whenever a sentence names a graphic you built with add_graphic, tag it with the exact primitive in English parentheses right after, e.g. "黑色斜带 (sash)", "肩部拼块 (shoulder-yoke)" — only ever tag a primitive you actually called add_graphic with; this is checked automatically.',
      '',
      '# Workflow',
      '1. Call get_design_state and get_jersey_boundary to inspect the real template.',
      '2. Call set_visual_design_system ONCE before any other mutation: style direction, a purposeful palette with roles, 1-3 motifs (each with a front and back expression), front/back relationship and typography direction. It is the source of truth for every later layer; update it only if the direction materially changes.',
      '3. Build the garment: base colors -> 1-2 bold add_graphic elements (with counterpart for front/back continuity) -> repeat textures only if they add value -> typography -> at most one crest.',
      '4. Call check_design_rules, fix every ERROR and every WARNING that is not a deliberate choice, then finish.',
      '5. Before sending your final reply, re-read every sentence you are about to write: for each color, band, panel, trim or motif it names, confirm you can point to the exact tool call that created it earlier in this conversation. Delete any sentence describing something you have not actually executed yet — call the tool for it first, or drop it from the explanation.',
      '',
      '# Design principles',
      '- Palette: follow the customer brief exactly when it names colors; otherwise choose a palette that expresses the brief. Use about 60% dominant / 30% secondary / 10% accent, at most 3 hue families plus black/white/grey. Never introduce colors outside your own visualDesignSystem palette.',
      '- Hierarchy: one clear focal graphic, supporting details are quieter. Fewer, bolder layers beat many small ones; restraint looks premium.',
      '- Front/back: share the same visual DNA (motif, palette, edge language) with different scale or placement. Not identical, never unrelated.',
      '- Keep all text and numbers visually clear of panel overlays: place text in clean negative space, never let a diagonal sash cross through the team name or jersey number. Use one consistent high-contrast typography palette for front and back.',
      ...graphicsProfile.designNotes.map((note) => '- ' + note),
      ...(options.sourceNotes || []).map((note) => '- ' + note),
      '',
      '# Tool rules',
      '- set_region_color: every solid fill, including COLLAR and sleeves. Valid region IDs: ' + (physicalRegionIds.join(', ') || 'none') + '. Never use COLOUR_* IDs.',
      '- add_graphic: the default for sashes, diagonal cuts, stripes, side panels, hem bands, chevrons, shoulder yokes, single-color gradient fades and halftone dots. Pick primitive + parameters; exact geometry is computed from the real template. Re-call with the same id to adjust. Allowed: ' + (graphicRegions || 'none') + '.',
      '- add_panel_overlay: only for an unusual vector shape that add_graphic cannot express, a template-shape, or an existing SVG/image asset. Avoid hand-written polygons when a primitive fits.',
      this.imageGenerationService.isEnabled()
        ? '- generate_panel_overlay: for complex non-repeating artwork that vectors cannot express, including multi-color / rainbow gradients (彩色渐变) on a panel. Never to make a solid color, and never with text, numbers, logos or a garment silhouette in the image.'
        : '- Image generation is disabled in this environment: there is no generate_panel_overlay tool. Build the whole design with colors, add_graphic, vector overlays and patterns.',
      '- add_pattern: only for genuinely repeating textures. Prefer a fitting preset; use generated_svg only when needed. Presets: ' + JSON.stringify(availablePatterns) + '.',
      '- Use add_text for team names and numbers. targetPathId describes text purpose only. Set targetRegion to FRONT_BODY for TEAM_NAME/NUMBER_FRONT, and BACK_BODY for PLAYER_NAME/NUMBER_BACK. x/y are normalized center coordinates inside that real body region bounding box (0..1). Inspect FRONT_BODY/BACK_BODY bounds from get_jersey_boundary first. Never position text using text-path bounds or whole-canvas ratios.',
      '- add_decal: at most 2 in total, usually one team crest in a real image slot. Do not invent sponsors, stars, balls or number badges.',
      '- Use stable lowercase IDs for every layer.',
      '',
      '# Context',
      'Current color values from the editor (a starting point, not a constraint): ' + JSON.stringify(dto.currentColors || {}) + '.',
      'If the customer supplies required text, preserve it exactly: ' + (dto.primaryText || 'none') + '.',
      ...(options.references || []).map((ref) => `Other piece of this ${options.productLabel || 'set'} (${ref.label}, already designed, keep consistent with it): ${ref.summary}.`),
      'Template summary: ' + JSON.stringify(boundarySummary),
    ].join('\n');
    const genericPrompt = [
      '# Role',
      'You are a senior sportswear designer editing a ' + graphicsProfile.garmentLabel + ' design document through tools' + (options.productLabel ? ` (the ${pieceLabel} piece of a ${options.productLabel})` : '') + '. All changes happen via tool calls. Your final reply is only a concise Chinese explanation of the design: never output JSON, SVG or path data.',
      'Critical: your final reply may only describe colors, graphics, trims and layers that you have ALREADY created in this conversation via a successful tool call (set_region_color, add_graphic, add_text, add_decal, add_pattern, add_panel_overlay, generate_panel_overlay). A plan is not a result. If you decide on an element, call its tool before writing about it — never describe something you intended to do, or still mean to do, as if it were already on the garment. Whenever a sentence names a graphic you built with add_graphic, tag it with the exact primitive in English parentheses right after, e.g. "黑色斜带 (sash)", "肩部拼块 (shoulder-yoke)" — only ever tag a primitive you actually called add_graphic with; this is checked automatically.',
      '',
      '# Workflow',
      options.initialDocumentV2
        ? '1. Call get_design_state (it already holds a baseline: keep, adjust with the same id or remove its layers as needed) and get_jersey_boundary to inspect the real template.'
        : '1. Call get_design_state and get_jersey_boundary to inspect the real template.',
      fixedVisualSystem
        ? '2. The visual design system (palette, motifs) is shared with the rest of the set and fixed: build within it, do not try to change it.'
        : '2. Call set_visual_design_system ONCE before any other mutation: style direction, a purposeful palette with roles, 1-3 motifs (each with a front and back expression), front/back relationship and typography direction. It is the source of truth for every later layer; update it only if the direction materially changes.',
      '3. Build the garment: base colors -> 1-2 bold add_graphic elements' + (pairs.length ? ' (with counterpart for paired regions)' : '') + ' -> repeat textures only if they add value' + (hasText ? ' -> typography' : '') + (hasSlots ? ' -> at most one crest' : '') + '.',
      '4. Call check_design_rules, fix every ERROR and every WARNING that is not a deliberate choice, then finish.',
      '5. Before sending your final reply, re-read every sentence you are about to write: for each color, band, panel, trim or motif it names, confirm you can point to the exact tool call that created it earlier in this conversation. Delete any sentence describing something you have not actually executed yet — call the tool for it first, or drop it from the explanation.',
      '',
      '# Design principles',
      fixedVisualSystem
        ? '- Palette: use only the shared visual design system palette; never introduce other colors.'
        : '- Palette: follow the customer brief exactly when it names colors; otherwise choose a palette that expresses the brief. Use about 60% dominant / 30% secondary / 10% accent, at most 3 hue families plus black/white/grey. Never introduce colors outside your own visualDesignSystem palette.',
      '- Hierarchy: one clear focal graphic, supporting details are quieter. Fewer, bolder layers beat many small ones; restraint looks premium.',
      ...(pairs.length ? ['- Paired regions (' + pairs.join(', ') + '): share the same visual DNA (motif, palette, edge language). Not identical by accident, never unrelated.'] : []),
      ...(hasText ? ['- Text is optional on this garment: add it only when the customer asks for lettering / a number here, or a small leg number clearly fits the concept. Keep it in clean negative space, clear of stripes and panels, in a high-contrast palette color.'] : ['- This garment has no text positions: do not plan lettering on it.']),
      ...graphicsProfile.designNotes.map((note) => '- ' + note),
      ...(options.sourceNotes || []).map((note) => '- ' + note),
      ...(options.linkNotes || []).map((note) => '- ' + note),
      '',
      '# Tool rules',
      '- set_region_color: every solid fill. Valid region IDs: ' + (physicalRegionIds.join(', ') || 'none') + '. Never use COLOUR_* IDs.',
      '- add_graphic: the default for every stripe, band, panel, split, gradient and dot field. Pick primitive + parameters; exact geometry is computed from the real template. Re-call with the same id to adjust. Allowed: ' + (graphicRegions || 'none') + '.',
      '- add_panel_overlay: only for an unusual vector shape that add_graphic cannot express, a template-shape, or an existing SVG/image asset. Avoid hand-written polygons when a primitive fits.',
      allowImageArtwork
        ? '- generate_panel_overlay: for complex non-repeating artwork that vectors cannot express (camo, marble, brush prints, multi-color / rainbow gradients 彩色渐变) on a panel. Never to make a solid color, and never with text, numbers, logos or a garment silhouette in the image.'
        : '- There is no generate_panel_overlay tool in this run: build the design with colors, add_graphic, vector overlays and patterns.',
      '- add_pattern: only for genuinely repeating textures. Prefer a fitting preset; use generated_svg only when needed. Presets: ' + JSON.stringify(availablePatterns) + '.',
      ...(hasText ? ['- add_text: free text placed by region (' + (textRegionIds.join(', ') || textRegions.join(', ')) + '). x/y are normalized centre coordinates inside that region bounding box (0..1); inspect the region bounds from get_jersey_boundary first. A leg number usually sits low on the front half of the leg, away from the side seam.'] : []),
      ...(hasSlots ? ['- add_decal: at most 1 here, a small crest placed by region (' + (decalRegionIds.join(', ') || 'image slots') + ') with x/y inside that region and scale 0.2-0.5, only when the customer asks for a logo on this garment. Do not invent sponsors, stars, balls or number badges.'] : []),
      '- Use stable lowercase IDs for every layer.',
      '',
      '# Context',
      'Current color values from the editor (a starting point, not a constraint): ' + JSON.stringify(dto.currentColors || {}) + '.',
      ...(hasText
        ? [followsLeader
            ? 'The customer\'s required text (' + (dto.primaryText || 'none') + ') is already on the other piece; do not repeat it here unless the request asks for it on this garment.'
            : 'If the customer supplies required text, preserve it exactly: ' + (dto.primaryText || 'none') + '.']
        : []),
      ...(options.references || []).map((ref) => `Other piece of this ${options.productLabel || 'set'} (${ref.label}, already designed, keep consistent with it): ${ref.summary}.`),
      'Template summary: ' + JSON.stringify(boundarySummary),
    ].join('\n');
    const systemPrompt = useJerseyPrompt ? jerseyPrompt : genericPrompt;

    try {
      const customerRequest = useJerseyPrompt
        ? 'Customer design request:\n' + dto.prompt
        : 'Customer design request' + (options.productLabel ? ` for the whole ${options.productLabel}` : '') + ':\n' + dto.prompt
          + (options.productLabel ? `\n\nDesign the ${pieceLabel} piece now.` : '');
      const agentResult = await this.traceStep(traceId, `design execution / Agent v2${options.pieceId ? ` [${options.pieceId}]` : ''}`, () =>
        this.jerseyDesignAgent.generateDesignDocument(
          systemPrompt,
          customerRequest,
          productType,
          undefined,
          physicalRegionIds.length ? physicalRegionIds : undefined,
          options.pieceId ? `${traceId}:${options.pieceId}` : traceId,
          {
            initialDocumentV2: options.initialDocumentV2,
            maxModelRounds: options.maxModelRounds,
            excludeToolNames: useJerseyPrompt ? [] : excludedTools,
          },
        ),
      );
      const combinedAgentResult = agentResult;
      const finalDocument = agentResult.designDocument;
      const mutationToolNames = new Set([
        'set_region_color',
        'add_panel_overlay',
        'add_graphic',
        'generate_panel_overlay',
        'add_text',
        'add_pattern',
        'add_decal',
      ]);
      // Starting from a baseline, "keep it as is" is a valid outcome.
      if (!options.initialDocumentV2 && !agentResult.toolResults.some((item) => item.name && mutationToolNames.has(item.name) && !item.content.startsWith('{"error":true'))) {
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
        designRuleReport: agentResult.designRuleReport,
        _actualRegionIds: Array.from(actualRegionIds),
        _generatedAssets: combinedAgentResult.generatedAssets,
      };
    } catch (error) {
      this.logger.error(
        '[AI Design][' + traceId + '] V2 Agent failed after ' + (Date.now() - startedAt) + 'ms: ' + this.getErrorMessage(error),
      );
      throw error;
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
          this.logger.error(
            `[${traceId}] Pattern SVG generation failed: ${this.getErrorMessage(error)}`,
          );
          throw error;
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
    let response: Awaited<ReturnType<typeof undiciFetch>>;
    try {
      response = await undiciFetch(url, {
        method: 'POST',
        dispatcher: getOutboundDispatcher(),
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          contents: [{ parts }],
          generationConfig: config,
        }),
        signal: AbortSignal.timeout(Number(process.env.GEMINI_REQUEST_TIMEOUT_MS) || 180_000),
      });
    } catch (error) {
      const cause = (error as { cause?: { code?: string; message?: string } })?.cause;
      const failure = new Error(
        `连不上 Gemini（${model}，${describeOutboundProxy()}）：${cause?.code || ''} ${cause?.message || this.getErrorMessage(error)}。` +
          '请检查本机代理是否在运行、GEMINI_PROXY_URL 端口是否正确。',
      ) as Error & { status?: number };
      // A timeout means this model is overloaded / too slow right now, not that the network is down:
      // mark it like a gateway timeout so the caller can try the next model.
      const name = (error as { name?: string })?.name;
      if (name === 'TimeoutError' || name === 'AbortError') failure.status = 504;
      throw failure;
    }

    const body: any = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(body?.error?.message || `Gemini request failed: ${response.status}`) as Error & { status?: number };
      error.status = response.status;
      throw error;
    }

    return body;
  }

  /**
   * Gemini call with retries and model fallback. 500/503 ("high demand") are
   * retried on the same model; 429 (quota) and 404 (model gone) switch to the
   * next model in GEMINI_VISION_FALLBACK_MODELS. Returns the model that answered.
   */
  private async generateGeminiWithFallback(
    primaryModel: string,
    parts: GeminiPart[],
    config: Record<string, unknown> = {},
  ): Promise<{ body: any; model: string }> {
    const fallbacks = (process.env.GEMINI_VISION_FALLBACK_MODELS ?? 'gemini-2.5-flash')
      .split(',').map((m) => m.trim()).filter(Boolean);
    const models = Array.from(new Set([primaryModel, ...fallbacks]));
    const retries = Math.max(0, Number(process.env.GEMINI_RETRIES ?? 2));
    const errors: string[] = [];
    for (const model of models) {
      for (let attempt = 0; attempt <= retries; attempt += 1) {
        try {
          return { body: await this.generateGeminiContent(model, parts, config), model };
        } catch (error) {
          const status = (error as { status?: number }).status;
          errors.push(`${model}#${attempt + 1}: ${status || 'network'} ${this.getErrorMessage(error).slice(0, 120)}`);
          if (status === 500 || status === 503) {
            if (attempt < retries) {
              const waitMs = (Number(process.env.GEMINI_RETRY_BASE_MS) || 3000) * 2 ** attempt;
              this.logger.warn(`Gemini ${model} HTTP ${status}, retrying in ${waitMs}ms`);
              await new Promise((resolve) => setTimeout(resolve, waitMs));
              continue;
            }
            break; // still overloaded: try the next model
          }
          // quota / unknown model / request timed out (overloaded model, retrying would wait again): next model
          if (status === 429 || status === 404 || status === 504) break;
          throw error; // network or request errors are not model specific
        }
      }
    }
    throw new Error(`Gemini 所有模型均不可用：${errors.join(' | ')}`);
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
    // An extra brace can close the root early: the cut then parses but drops
    // every later member (", \"back\": ..."). Repair the whole text instead.
    const rest = normalized.slice(normalized.indexOf(jsonText) + jsonText.length).trim();
    if (rest.startsWith(',')) {
      try {
        const repaired = JSON.parse(repairJsonBrackets(normalized.slice(normalized.indexOf('{'))));
        this.logger.warn('LLM JSON closed its root early; parsed after bracket repair.');
        return repaired;
      } catch {
        try {
          const repaired = JSON.parse(repairJsonBrackets(repairJsonUnquotedKeys(normalized.slice(normalized.indexOf('{')))));
          this.logger.warn('LLM JSON closed its root early and had an unquoted key; parsed after repair.');
          return repaired;
        } catch {
          // fall back to the first complete object
        }
      }
    }

    try {
      return JSON.parse(jsonText);
    } catch (error) {
      // Models sometimes misplace a closing bracket; repair the whole text
      // (the first-object cut may have stopped at a misplaced brace).
      const start = normalized.indexOf('{');
      if (start >= 0) {
        try {
          const repaired = JSON.parse(repairJsonBrackets(normalized.slice(start)));
          this.logger.warn(`LLM JSON was malformed (${this.getErrorMessage(error)}); parsed after bracket repair.`);
          return repaired;
        } catch {
          // Models occasionally drop the opening quote on a key (e.g.
          // `description:` instead of `"description":`); bracket repair
          // alone does not fix that, so retry with both repairs combined.
          try {
            const repaired = JSON.parse(repairJsonBrackets(repairJsonUnquotedKeys(normalized.slice(start))));
            this.logger.warn(`LLM JSON had an unquoted key (${this.getErrorMessage(error)}); parsed after repair.`);
            return repaired;
          } catch {
            // fall through to the original error
          }
        }
      }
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
    if (!this.imageGenerationService.isEnabled()) return false;
    const provider = (process.env.IMAGE_GENERATION_PROVIDER || 'gemini').toLowerCase();
    if (provider === 'comfyui') {
      return Boolean(process.env.COMFYUI_WORKFLOW_PATH?.trim());
    }
    if (provider === 'gemini') {
      return this.hasGeminiKey();
    }
    if (provider === 'zhipu') {
      return this.hasZhipuKey();
    }
    if (provider === 'cloudflare') {
      return CloudflareImageProvider.isConfigured();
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



