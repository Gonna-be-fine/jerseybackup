import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { randomUUID } from 'crypto';
import { tool } from 'langchain';
import { Repository } from 'typeorm';
import { z } from 'zod';
import { GarmentSetService } from '../agent/garment-set/garment-set.service';
import { getTemplateGraphicsProfile } from '../agent/graphics/template-profiles';
import { JerseyDesignAgent } from '../agent/jersey-design-agent.service';
import { JerseyDesignStateService } from '../agent/jersey-design-state.service';
import { validateDesignDocumentV2, type DesignRuleBoundary, type DesignRuleReport } from '../agent/rules/design-rules';
import type { JerseyDesignDocumentV2 } from '../agent/schemas/jersey-design-document-v2.schema';
import {
  REGION_LABELS,
  carryOverDecalAssets,
  currentDesignColors,
  diffDesignDocuments,
  ensureLayerIds,
  summarizeDesignDocument,
  type DesignChange,
  type DesignSummaryOptions,
} from '../agent/edit/design-summary';
import { buildDecalImagePrompt, describeLogoSlots, positionDecal, type DecalBoundaryInfo } from '../agent/edit/decal-assets';
import { toClientError } from '../ai/ai-client-error';
import { AiTask } from '../ai/entities/ai-task.entity';
import { persistGeneratedImage } from '../common/generated-image-storage';
import { removeFlatBackgroundFromDataUrl } from '../image-generation/background-removal';
import { reportProgress } from '../common/progress-context';
import { ImageGenerationService } from '../image-generation/image-generation.service';
import { PointsService } from '../points/points.service';
import type { AiDesignEditDto } from './dto/ai-design-edit.dto';

/** Points: a small edit is cheap; every generated logo image costs like a pattern. */
export const DESIGN_EDIT_COSTS = { edit: 2, image: 8 } as const;

/** Model rounds for one edit: read summary -> 1-3 mutations -> reply. */
const EDIT_MAX_MODEL_ROUNDS = 6;

/**
 * Built-in tools an edit may use. No get_design_state (full JSON), no
 * set_visual_design_system (an edit keeps the creative direction) and, for
 * now, no generate_panel_overlay (whole-panel artwork = a new design).
 */
const EDIT_TOOL_NAMES = [
  'get_design_summary',
  'get_jersey_boundary',
  'set_region_color',
  'add_graphic',
  'update_graphic',
  'add_panel_overlay',
  'add_text',
  'update_text',
  'add_decal',
  'update_decal',
  'add_pattern',
  'remove_design_layer',
  'check_design_rules',
];

export interface DesignEditHistoryItem {
  role: 'user' | 'assistant';
  content: string;
}

/** A text / logo the customer added by hand in the editor (not in the AI document). */
export interface ManualLayerInfo {
  kind: 'text' | 'logo';
  text?: string;
  regionId?: string | null;
  name?: string;
}

export interface DesignEditRequest {
  message: string;
  /** Product id or alias (jersey / pant / suit / basketball-suit ...). */
  productType?: string;
  /** Piece to edit (jersey, pant ...); defaults to the product's first piece. */
  pieceId?: string;
  /** Current V2 document of that piece (the editor state). */
  document: unknown;
  history?: DesignEditHistoryItem[];
  focusLayerIds?: string[];
  /** Read-only context: what the customer placed by hand. The edit never touches it. */
  manualLayers?: ManualLayerInfo[];
  traceId?: string;
}

export interface DesignEditHooks {
  /** Called before generating N logo images; false = skip them (e.g. not enough points). */
  reserveImages?: (count: number) => Promise<boolean>;
}

export interface DesignEditResult {
  /** done = document changed, clarify = question for the customer, unchanged = nothing to do. */
  status: 'done' | 'clarify' | 'unchanged';
  reply: string;
  question?: { question: string; options: string[] };
  productType: string;
  pieceId: string;
  designDocumentV2: JerseyDesignDocumentV2;
  changes: DesignChange[];
  /** Default referent of the next turn ("它 / 再…一点"). */
  focusLayerIds: string[];
  images: { requested: number; generated: number; failed: number };
  ruleReport: DesignRuleReport;
  /** Ids given to layers that had none (texts/decals/patterns of older documents). */
  assignedLayerIds: string[];
  /** Template trim regions the renderer must keep above design overlays (pant side stripe...). */
  keepOnTopRegionIds: string[];
}

@Injectable()
export class DesignEditService {
  private readonly logger = new Logger(DesignEditService.name);

  constructor(
    private readonly agent: JerseyDesignAgent,
    private readonly state: JerseyDesignStateService,
    private readonly garmentSet: GarmentSetService,
    private readonly imageGeneration: ImageGenerationService,
    private readonly points: PointsService,
    @InjectRepository(AiTask) private readonly tasks: Repository<AiTask>,
  ) {}

  /** HTTP entry: task record + charge (base, then images) + refund on failure or no change. */
  async runForUser(userId: number, dto: AiDesignEditDto) {
    const task = await this.tasks.save(this.tasks.create({
      userId,
      taskType: 'ai_design_edit',
      prompt: dto.message,
      costPoints: DESIGN_EDIT_COSTS.edit,
      status: 'pending',
      conversationId: dto.conversationId ?? null,
    }));
    const traceId = `edit-${task.id}`;
    let charged = 0;
    const refund = async (amount: number, remark: string) => {
      if (amount <= 0) return;
      await this.points.refundPoints(userId, amount, 'ai_design_edit', remark);
      charged -= amount;
    };

    try {
      await this.points.consumePoints(userId, DESIGN_EDIT_COSTS.edit, 'ai_design_edit', `AI 修改设计消费 ${DESIGN_EDIT_COSTS.edit} 积分`);
      charged += DESIGN_EDIT_COSTS.edit;

      const result = await this.edit({ ...dto, traceId }, {
        reserveImages: async (count) => {
          const cost = count * DESIGN_EDIT_COSTS.image;
          const { pointsBalance } = await this.points.getBalance(userId);
          if (pointsBalance < cost) return false;
          await this.points.consumePoints(userId, cost, 'ai_design_edit', `AI 生成 logo 图片消费 ${cost} 积分`);
          charged += cost;
          return true;
        },
      });

      await refund(result.images.failed * DESIGN_EDIT_COSTS.image, `logo 图片生成失败，退回 ${result.images.failed * DESIGN_EDIT_COSTS.image} 积分`);
      // A question or "nothing to change" is free, like a consultation.
      if (result.status !== 'done') await refund(DESIGN_EDIT_COSTS.edit, '设计未修改，退回积分');

      task.status = 'success';
      task.costPoints = charged;
      task.result = result;
      await this.tasks.save(task);
      const { pointsBalance } = await this.points.getBalance(userId);
      return { costPoints: charged, pointsBalance, result };
    } catch (error) {
      this.logger.error(`[AI Edit][${traceId}] failed: ${error instanceof Error ? error.message : String(error)}`);
      const refunded = charged > 0;
      if (refunded) await refund(charged, `AI 修改失败，退回 ${charged} 积分`);
      task.status = 'failed';
      task.errorMessage = error instanceof Error ? error.message : String(error);
      await this.tasks.save(task);
      throw toClientError(error, { refunded });
    }
  }

  /** One conversational edit of one garment piece. Pure with respect to points and storage of tasks. */
  async edit(request: DesignEditRequest, hooks: DesignEditHooks = {}): Promise<DesignEditResult> {
    const traceId = request.traceId || `edit-${randomUUID().slice(0, 8)}`;
    const startedAt = Date.now();
    const product = this.garmentSet.resolveProduct(request.productType);
    const piece = request.pieceId
      ? product.pieces.find((item) => item.id === request.pieceId)
      : product.pieces[0];
    if (!piece) {
      throw new BadRequestException(`Piece "${request.pieceId}" does not exist on product "${product.id}". Available: ${product.pieces.map((p) => p.id).join(', ')}.`);
    }
    const template = piece.template;

    const parsed = this.state.parseDocumentV2(request.document);
    reportProgress(`正在修改${piece.label}…`, 'edit');
    await this.state.assertTemplateMatchesV2(parsed, template);

    const boundary = await this.agent.getTemplateBoundary(template);
    const profile = getTemplateGraphicsProfile(this.agent.resolveProductType(template));
    const jerseyPlacement = (profile.promptKind ?? 'jersey') === 'jersey';
    const decalBoundary = boundary as unknown as DecalBoundaryInfo;
    // Normalize once (ids for every layer, canvas positions for every logo) so
    // the diff below only reports what the Agent really changed.
    const withIds = ensureLayerIds(parsed);
    const assigned = withIds.assigned;
    const before = this.positionDecals(withIds.document, decalBoundary);
    const summaryOptions: DesignSummaryOptions = {
      garmentLabel: piece.label,
      slotLabels: jerseyPlacement && boundary.imageSlots?.length ? describeLogoSlots(decalBoundary, REGION_LABELS) : undefined,
    };
    const focusLayerIds = (request.focusLayerIds || []).slice(0, 12);
    const keepOnTopRegionIds = profile.trimRegionIds || [];

    let question: DesignEditResult['question'];
    const askUser = tool(
      async ({ question: text, options }) => {
        question = { question: text, options: options.slice(0, 4) };
        return JSON.stringify({ recorded: true, instruction: 'Stop now. Do not call any other tool. Reply with the question in Chinese only.' });
      },
      {
        name: 'ask_user',
        description: 'Ask the customer a short clarifying question instead of guessing. Use it when the request is ambiguous (e.g. two layers could be meant), impossible on this garment, or would need a complete redesign. Make NO design change in the same turn.',
        schema: z.object({
          question: z.string().min(2).max(200),
          options: z.array(z.string().min(1).max(40)).min(2).max(4).describe('2-4 short Chinese answer options'),
        }),
      },
    );

    const systemPrompt = this.buildSystemPrompt({
      garmentLabel: piece.label,
      productLabel: product.pieces.length > 1 ? product.label : undefined,
      summary: summarizeDesignDocument(before, { ...summaryOptions, focusLayerIds }),
      boundary,
      graphicRegions: profile.graphicRegions,
      jerseyPlacement,
      focusLayerIds,
      manualLayers: request.manualLayers || [],
    });
    const userPrompt = this.buildUserPrompt(request.message, request.history);

    this.imageGeneration.beginDesignRequest();
    try {
      this.logger.log(`[AI Edit][${traceId}] START product=${product.id} piece=${piece.id} message="${request.message.slice(0, 80)}"`);
      const agentResult = await this.agent.generateDesignDocument(
        systemPrompt,
        userPrompt,
        template,
        undefined,
        undefined,
        traceId,
        {
          initialDocumentV2: before,
          maxModelRounds: EDIT_MAX_MODEL_ROUNDS,
          includeToolNames: EDIT_TOOL_NAMES,
          extraTools: [askUser],
          enableEditTools: true,
          focusLayerIds,
          summaryOptions,
          ruleRepair: 'off',
        },
      );
      const ruleBoundary = boundary as unknown as DesignRuleBoundary;

      if (question) {
        return {
          status: 'clarify',
          reply: question.question,
          question,
          productType: product.id,
          pieceId: piece.id,
          designDocumentV2: before,
          changes: [],
          focusLayerIds,
          images: { requested: 0, generated: 0, failed: 0 },
          ruleReport: validateDesignDocumentV2(before, ruleBoundary),
          assignedLayerIds: assigned,
          keepOnTopRegionIds,
        };
      }

      const generatedOverlay = agentResult.designDocumentV2.layers.overlays.find(
        (overlay) => (overlay.type === 'image' || overlay.type === 'svg') && overlay.asset.url.startsWith('generated://'),
      );
      if (generatedOverlay) {
        throw new Error(`Edit produced an unpersisted generated overlay "${generatedOverlay.id}".`);
      }

      const { document: carried, needsImage } = carryOverDecalAssets(before, agentResult.designDocumentV2);
      const images = await this.generateDecalImages(carried, needsImage, hooks, traceId);
      const finalDocument = this.positionDecals(images.document, decalBoundary);

      const changes = diffDesignDocuments(before, finalDocument);
      const changedIds = changes.filter((change) => change.op !== 'remove' && change.kind !== 'color').map((change) => change.id);
      const ruleReport = validateDesignDocumentV2(finalDocument, ruleBoundary);
      this.logger.log(`[AI Edit][${traceId}] DONE ${Date.now() - startedAt}ms changes=${JSON.stringify(changes)} images=${JSON.stringify(images.stats)} ruleScore=${ruleReport.score}`);

      const reply = changes.length
        ? this.composeReply(agentResult.text, images.notes)
        : '我检查了当前设计文档，没有检测到实际变化，所以这次不能算完成。请明确指出要修改的图层或区域，我再按当前设计重新处理。';

      return {
        status: changes.length ? 'done' : 'unchanged',
        reply,
        productType: product.id,
        pieceId: piece.id,
        designDocumentV2: finalDocument,
        changes,
        // Only removals: the old focus may be gone; "它" has no referent any more.
        focusLayerIds: changedIds.length ? changedIds : changes.length ? [] : focusLayerIds,
        images: images.stats,
        ruleReport,
        assignedLayerIds: assigned,
        keepOnTopRegionIds,
      };
    } finally {
      await this.imageGeneration.endDesignRequest();
    }
  }

  private async generateDecalImages(
    document: JerseyDesignDocumentV2,
    decalIds: string[],
    hooks: DesignEditHooks,
    traceId: string,
  ) {
    const stats = { requested: decalIds.length, generated: 0, failed: 0 };
    const notes: string[] = [];
    if (!decalIds.length) return { document, stats, notes };

    const next = JSON.parse(JSON.stringify(document)) as JerseyDesignDocumentV2;
    const targets = next.layers.decals.filter((decal) => decal.id && decalIds.includes(decal.id));
    const markAll = (status: 'not_requested' | 'failed', reason: string) => {
      for (const decal of targets) {
        decal.status = status;
        decal.generationError = reason;
      }
      notes.push(reason);
    };

    if (!this.imageGeneration.isEnabled()) {
      markAll('not_requested', '当前环境未开启图片生成，logo 只保存了设计描述，图片暂未生成。');
      return { document: next, stats, notes };
    }
    if (hooks.reserveImages && !(await hooks.reserveImages(targets.length))) {
      markAll('failed', `积分不足，logo 图片未生成（每张 ${DESIGN_EDIT_COSTS.image} 积分）。`);
      return { document: next, stats, notes };
    }

    // The garment's current colors: an edit may have recolored it since the first design.
    const palette = currentDesignColors(next).map((color, index) => ({ role: index === 0 ? 'dominant' : 'accent', color }));
    for (const [index, decal] of targets.entries()) {
      reportProgress(`正在生成 logo 图片${targets.length > 1 ? ` ${index + 1}/${targets.length}` : ''}…`, 'image');
      try {
        const generated = await this.imageGeneration.generateImage(buildDecalImagePrompt(decal, palette), '1:1');
        // A logo sits on the garment: cut the plain background out on the server.
        let dataUrl = generated;
        try {
          reportProgress('正在去除 logo 背景…', 'image');
          const cutout = await removeFlatBackgroundFromDataUrl(generated);
          dataUrl = cutout.dataUrl;
          if (cutout.removed) decal.removeBackground = false; // already transparent, no client pass
          else this.logger.warn(`[AI Edit][${traceId}] logo background kept id=${decal.id}: ${cutout.reason}`);
        } catch (error) {
          this.logger.warn(`[AI Edit][${traceId}] logo background removal failed id=${decal.id}: ${error instanceof Error ? error.message : String(error)}`);
          decal.removeBackground = true; // let the editor try its own white-background pass
        }
        decal.assetUrl = await persistGeneratedImage(dataUrl, 'decals');
        decal.mimeType = dataUrl.match(/^data:([^;]+);base64,/)?.[1] || 'image/png';
        decal.status = 'completed';
        delete decal.generationError;
        stats.generated += 1;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.logger.error(`[AI Edit][${traceId}] decal image failed id=${decal.id}: ${message}`);
        const flagged = /flagged|safety|policy|blocked|content|违规|敏感/i.test(message);
        decal.status = 'failed';
        decal.generationError = (flagged
          ? '图片服务拒绝了这个 logo 内容（可能涉及版权角色或品牌形象），请换成原创描述再试'
          : 'logo 图片生成失败：' + message).slice(0, 500);
        notes.push(flagged ? 'logo 图片被图片服务拒绝了，可以换个原创描述再试。' : 'logo 图片生成失败，积分已退回，可以稍后重试。');
        stats.failed += 1;
      }
    }
    return { document: next, stats, notes };
  }

  private composeReply(agentText: string, notes: string[]): string {
    return [agentText.trim(), ...Array.from(new Set(notes))].filter(Boolean).join('\n');
  }

  /** leftRatio/topRatio from the current slot / region placement of every logo. */
  private positionDecals(document: JerseyDesignDocumentV2, boundary: DecalBoundaryInfo): JerseyDesignDocumentV2 {
    return this.state.parseDocumentV2({
      ...document,
      layers: {
        ...document.layers,
        decals: document.layers.decals.map((decal) => positionDecal(decal, boundary)),
      },
    });
  }

  private buildUserPrompt(message: string, history: DesignEditHistoryItem[] = []): string {
    const recent = history.slice(-6).map((item) =>
      `${item.role === 'user' ? '顾客' : '设计师'}: ${String(item.content || '').replace(/\s+/g, ' ').slice(0, 400)}`,
    );
    return [
      ...(recent.length ? ['Recent conversation (context only, already applied):', ...recent, ''] : []),
      'Customer request now:',
      message.trim(),
    ].join('\n');
  }

  private buildSystemPrompt(input: {
    garmentLabel: string;
    productLabel?: string;
    summary: string;
    boundary: Awaited<ReturnType<JerseyDesignAgent['getTemplateBoundary']>>;
    graphicRegions: Record<string, string[]>;
    jerseyPlacement: boolean;
    focusLayerIds: string[];
    manualLayers: ManualLayerInfo[];
  }): string {
    const { boundary } = input;
    const regionsWith = (operation: string) => boundary.garmentRegions
      .filter((region) => region.allowedOperations?.includes(operation))
      .map((region) => region.id);
    const regionLines = boundary.garmentRegions.map((region) =>
      `- ${region.id} (${REGION_LABELS[region.id] || region.name || region.id}): ${(region.allowedOperations || []).join('/')}`
      + (input.graphicRegions[region.id]?.length ? `; graphics: ${input.graphicRegions[region.id].join('/')}` : ''),
    );
    const placementRules = input.jerseyPlacement
      ? [
          '- add_text on this jersey: targetPathId TEAM_NAME / NUMBER_FRONT use targetRegion FRONT_BODY; PLAYER_NAME / NUMBER_BACK use BACK_BODY; x/y = normalized centre inside that region. Required fields: text, fill, fontSize, isCurved, curveValue.',
          '- add_decal on this jersey: targetSlotId must be a logo slot (prefer a free one listed in the summary). Required: role, designIdea, imagenPrompt, scale (0.2-0.5).',
        ]
      : [
          `- add_text: targetRegion one of ${regionsWith('text').join(', ') || 'none'}, x/y = normalized centre inside that region (0..1). Required: text, fill, fontSize, isCurved, curveValue.`,
          `- add_decal: targetRegion one of ${regionsWith('decal').join(', ') || 'none'} with x/y inside that region; scale 0.2-0.5 keeps it small. Required: role, designIdea, imagenPrompt, scale.`,
        ];

    const manualLines = input.manualLayers.slice(0, 20).map((layer) => {
      const where = layer.regionId ? ` on ${layer.regionId}(${REGION_LABELS[layer.regionId] || layer.regionId})` : '';
      return layer.kind === 'text'
        ? `- text "${String(layer.text || '').slice(0, 40)}"${where}`
        : `- logo/image${layer.name ? ` "${String(layer.name).slice(0, 40)}"` : ''}${where}`;
    });

    return [
      '# Role',
      `You are a sportswear designer making a SMALL, targeted change to an existing ${input.garmentLabel} design${input.productLabel ? ` (one piece of a ${input.productLabel})` : ''} through tools.`,
      'The customer is chatting with you. Your final reply is 1-3 short Chinese sentences saying exactly what you changed (or why nothing changed). Never output JSON, SVG or path data.',
      '',
      '# Current design (one line per layer, exact ids in brackets)',
      input.summary,
      ...(manualLines.length
        ? [
            '',
            '# Added by hand by the customer in the editor (NOT in the document, you cannot change them)',
            ...manualLines,
            'If the request is about one of these hand-made items (e.g. delete / recolor that text), make no change and reply that it was added manually and can be edited or deleted directly in the editor. Keep new layers clear of them.',
          ]
        : []),
      '',
      '# Edit rules',
      '- Change ONLY what the customer asks for. Every layer the request does not mention must stay exactly as it is: do not recolor, move, re-create or "improve" anything else.',
      '- Address layers by their exact id. Adjust with update_graphic / update_text / update_decal passing only the changed fields. Replace a graphic completely with add_graphic using the same id. Delete with remove_design_layer.',
      `- Words like 它 / 这个 / 再…一点 refer to the focus layers${input.focusLayerIds.length ? ` (${input.focusLayerIds.join(', ')})` : ''} unless the customer names another part.`,
      '- New layers get new short lowercase ids that do not collide with existing ones.',
      '- Colors the customer names are allowed even outside the palette. Do not try to change the overall style or palette.',
      '- Logos: add_decal / update_decal only write the logo spec; the backend generates the image after you finish. Write imagenPrompt in English: subject, style, colors, "isolated emblem on a plain background". No team names or numbers inside unless asked. At most 2 logos per garment: if 2 exist and the customer adds one without saying which to replace, ask.',
      '- Changing a logo\'s artwork (换个图标 / 换成…) = update_decal with a new designIdea and imagenPrompt on the same id; keep its position. If the customer does not say what the new icon should be, choose a fitting original subject yourself (palette colors, clearly different from the old one) and name it in your reply; do not ask. Ask only when several logos exist and it is unclear which one is meant.',
      '- Texts: 胸口 / 胸前文字 can mean the team name or the front number. If both exist and the request does not say which, ask. Delete with remove_design_layer.',
      '- If the request is ambiguous, impossible on this garment, or really asks for a completely new design, call ask_user (question + 2-4 short Chinese options) and make NO other change.',
      '- Use as few calls as possible (usually 1-3). The summary above is current: call get_design_summary only to re-check after your changes. Call check_design_rules only after adding a new graphic.',
      ...placementRules,
      '',
      '# Template regions (allowed operations)',
      ...regionLines,
    ].join('\n');
  }
}
