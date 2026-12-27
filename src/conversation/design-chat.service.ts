import { BadRequestException, ConflictException, Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { HumanMessage, SystemMessage } from '@langchain/core/messages';
import { GarmentSetService } from '../agent/garment-set/garment-set.service';
import { getTemplateGraphicsProfile } from '../agent/graphics/template-profiles';
import { ZhipuChatModelProvider } from '../agent/providers/zhipu-chat-model.provider';
import { JerseyDesignStateService } from '../agent/jersey-design-state.service';
import { diffDesignDocuments, restoreGraphicChildOverlays, summarizeDesignDocument, type DesignChange } from '../agent/edit/design-summary';
import type { JerseyDesignDocumentV2 } from '../agent/schemas/jersey-design-document-v2.schema';
import { AiService } from '../ai/ai.service';
import { persistGeneratedImage } from '../common/generated-image-storage';
import { reportProgress, runWithProgress } from '../common/progress-context';
import type { ProductDefinition } from '../boundary/product-definitions';
import { ConversationStore } from './conversation.store';
import { DesignEditService, type ManualLayerInfo } from './design-edit.service';
import type { AiChatDto } from './dto/ai-chat.dto';
import type {
  DesignConversation,
  DesignIntent,
  DesignMessage,
  DesignMessageStatus,
  DesignVersionSource,
  PieceDocuments,
} from './entities/design-conversation.entity';
import { IntentRouter, conceptCountOf, type RouteDecision } from './intent-router';
import { ProgressHub } from './progress-hub';

type Docs = Record<string, JerseyDesignDocumentV2>;

/** What one handler produced. documents = only the pieces it changed. */
interface HandlerResult {
  status: DesignMessageStatus;
  reply: string;
  documents?: Docs;
  source?: DesignVersionSource;
  changes?: Record<string, DesignChange[]>;
  costPoints?: number;
  pointsBalance?: number;
  focus?: Record<string, string[]>;
  payload?: Record<string, unknown>;
}

export interface ChatMessageView {
  id: number;
  role: 'user' | 'assistant';
  content: string;
  intent: DesignIntent | null;
  status: DesignMessageStatus;
  version: number | null;
  costPoints: number;
  /** User messages: the client id, so a reloaded page can reattach to a reply still being made. */
  clientMessageId: string | null;
  payload: Record<string, unknown> | null;
  createdAt: Date;
}

const view = (message: DesignMessage): ChatMessageView => ({
  id: message.id,
  role: message.role,
  content: message.content,
  intent: message.intent,
  status: message.status,
  version: message.version,
  costPoints: message.costPoints,
  clientMessageId: message.clientMessageId ?? null,
  payload: message.payload,
  createdAt: message.createdAt,
});

/**
 * Conversation layer: one chat message -> route -> handler -> (new version).
 * Billing stays inside the handlers (edit / design / realize / concept);
 * undo, revert and questions are free.
 */
@Injectable()
export class DesignChatService {
  private readonly logger = new Logger(DesignChatService.name);

  constructor(
    private readonly store: ConversationStore,
    private readonly router: IntentRouter,
    private readonly designEdit: DesignEditService,
    private readonly aiService: AiService,
    private readonly garmentSet: GarmentSetService,
    private readonly state: JerseyDesignStateService,
    private readonly modelProvider: ZhipuChatModelProvider,
    private readonly progress: ProgressHub,
  ) {}

  // ---------------------------------------------------------------- reads

  async detail(userId: number, conversationId: string) {
    return this.describe(await this.store.get(userId, conversationId));
  }

  async latest(userId: number, productKey: string) {
    const conversation = await this.store.latest(userId, productKey);
    return conversation ? this.describe(conversation) : null;
  }

  async version(userId: number, conversationId: string, version: number) {
    await this.store.get(userId, conversationId);
    const row = await this.store.getVersion(conversationId, version);
    if (!row) throw new BadRequestException(`第 ${version} 版不存在。`);
    return row;
  }

  async archive(userId: number, conversationId: string) {
    await this.store.archive(await this.store.get(userId, conversationId));
    return { archived: true };
  }

  private async describe(conversation: DesignConversation) {
    const product = this.garmentSet.resolveProduct(conversation.productType);
    const current = await this.store.getVersion(conversation.id, conversation.currentVersion);
    return {
      conversation: {
        id: conversation.id,
        productType: conversation.productType,
        productKey: conversation.productKey,
        title: conversation.title,
        currentVersion: conversation.currentVersion,
      },
      messages: (await this.store.listMessages(conversation.id)).map(view),
      versions: await this.store.listVersions(conversation.id),
      documents: current?.documents || {},
      keepOnTop: this.keepOnTop(product),
    };
  }

  // ---------------------------------------------------------------- write

  async revert(userId: number, conversationId: string, version: number) {
    const conversation = await this.store.get(userId, conversationId);
    return this.store.withLock(conversation.id, async () => {
      const product = this.garmentSet.resolveProduct(conversation.productType);
      const result = await this.revertTo(conversation, version);
      const reply = await this.store.addMessage({
        conversationId: conversation.id,
        role: 'assistant',
        content: result.reply,
        intent: 'revert',
        status: result.status,
        payload: { changes: result.changes || null },
      });
      return this.commit(conversation, product, reply, result, null);
    });
  }

  async chat(userId: number, dto: AiChatDto) {
    const product = this.garmentSet.resolveProduct(dto.productType);
    const conversation = dto.conversationId
      ? await this.store.get(userId, dto.conversationId)
      : await this.store.create(userId, product.id, dto.productKey || '', dto.message.slice(0, 40));

    return this.store.withLock(conversation.id, async () => {
      if (dto.clientMessageId) {
        const previous = await this.store.findByClientMessageId(conversation.id, dto.clientMessageId);
        if (previous?.reply) {
          const current = await this.store.getVersion(conversation.id, conversation.currentVersion);
          const documents = current?.documents || {};
          return {
            conversationId: conversation.id,
            version: conversation.currentVersion,
            userMessage: view(previous.user),
            assistantMessage: view(previous.reply),
            documents,
            // A client recovering a lost reply must render the result: the current state of every piece.
            changedPieces: previous.reply.version ? Object.keys(documents) : [],
            keepOnTop: this.keepOnTop(product),
            costPoints: 0,
            replayed: true,
          };
        }
      }
      if (dto.baseVersion !== undefined && dto.baseVersion !== conversation.currentVersion) {
        throw new ConflictException(`设计已经更新到第 ${conversation.currentVersion} 版（你看到的是第 ${dto.baseVersion} 版），请刷新对话后再试。`);
      }

      if (!dto.clientMessageId) return this.run(userId, conversation, product, dto);
      // Progress scope: everything below may call reportProgress(); the stream gets the result too.
      const key = ProgressHub.keyOf(userId, dto.clientMessageId);
      this.progress.start(key);
      try {
        const result = await runWithProgress((event) => this.progress.emit(key, event.text, event.stage), () =>
          this.run(userId, conversation, product, dto),
        );
        this.progress.finish(key, { type: 'done', result });
        return result;
      } catch (error) {
        this.progress.finish(key, {
          type: 'error',
          message: error instanceof Error ? error.message : String(error),
          status: typeof (error as { getStatus?: () => number })?.getStatus === 'function' ? (error as { getStatus: () => number }).getStatus() : undefined,
        });
        throw error;
      }
    });
  }

  /** One message after the checks: store it, route it, run the handler, commit a version. */
  private async run(userId: number, conversation: DesignConversation, product: ProductDefinition, dto: AiChatDto) {
    {
      reportProgress('正在理解你的需求…', 'route');
      await this.absorbClientDocuments(conversation, product, dto.clientDocuments);
      const docs = await this.currentDocs(conversation);
      const history = (await this.store.listMessages(conversation.id, 12))
        .filter((message) => message.status !== 'failed')
        .map((message) => ({ role: message.role, content: message.content }));
      const lastAssistant = [...(await this.store.listMessages(conversation.id, 6))].reverse().find((m) => m.role === 'assistant');

      const previousReferenceTask = conversation.state?.referenceTask;
      const isContinueMessage = /^(继续|重试|接着来|接着做|恢复|继续还原|继续设计)[。！!\s]*$/i.test(dto.message.trim());
      const isFollowUpToFailedRealization = lastAssistant?.intent === 'realize' && lastAssistant.status === 'failed' && /(继续|重试|接着|恢复|换成|改成|重新|那个|正面|背面|有的|刚才|上次|效果|把.{0,20}|按图|参考图)/.test(dto.message);
      const resumeReferenceTask = !dto.imageDataUrl
        && Boolean(previousReferenceTask)
        && previousReferenceTask!.status !== 'completed'
        && (isContinueMessage || isFollowUpToFailedRealization);

      let referenceImageUrl: string | undefined;
      if (dto.imageDataUrl) {
        try {
          referenceImageUrl = await persistGeneratedImage(dto.imageDataUrl, 'references');
        } catch (error) {
          this.logger.error(`[AI Chat] could not store reference image: ${error instanceof Error ? error.message : String(error)}`);
          throw new BadRequestException('参考图片保存失败，请重新上传后再试。');
        }
      } else if (resumeReferenceTask && previousReferenceTask) {
        referenceImageUrl = previousReferenceTask.referenceImageUrl;
        dto.referenceImageUrl = referenceImageUrl;
        dto.referenceTaskPrompt = isContinueMessage ? previousReferenceTask.prompt : `${previousReferenceTask.prompt}\n用户补充要求：${dto.message}`;
        dto.referenceVisualAnalysis = previousReferenceTask.visualAnalysis;
        dto.referenceCompiled = previousReferenceTask.compiled;
        dto.referenceShortsCompiled = previousReferenceTask.shortsCompiled;
        dto.designContext = (previousReferenceTask.designContext || dto.designContext) as Record<string, unknown> | undefined;
      }

      if (referenceImageUrl) {
        dto.referenceImageUrl = referenceImageUrl;
        const existing = resumeReferenceTask ? previousReferenceTask : undefined;
        conversation.state = {
          ...(conversation.state || {}),
          referenceTask: {
            id: existing?.id || randomUUID(),
            referenceImageUrl,
            prompt: resumeReferenceTask && !isContinueMessage ? (dto.referenceTaskPrompt || existing?.prompt || dto.message) : (existing?.prompt || dto.message),
            productType: existing?.productType || product.id,
            pieces: existing?.pieces || (dto.pieceId ? [dto.pieceId] : product.pieces.map((piece) => piece.id)),
            designContext: existing?.designContext || dto.designContext,
            visualAnalysis: existing?.visualAnalysis,
            compiled: existing?.compiled,
            shortsCompiled: existing?.shortsCompiled,
            status: 'running',
            attempts: (existing?.attempts || 0) + 1,
            updatedAt: new Date().toISOString(),
          },
        };
        await this.store.saveConversation(conversation);
      }

      const userMessage = await this.store.addMessage({
        conversationId: conversation.id,
        role: 'user',
        content: dto.message,
        version: conversation.currentVersion,
        clientMessageId: dto.clientMessageId ?? null,
        payload: {
          activePiece: dto.pieceId ?? null,
          ...(referenceImageUrl ? { referenceImageUrl } : {}),
          ...(dto.selectedConceptId ? { selectedConceptId: dto.selectedConceptId } : {}),
        },
      });
      if (referenceImageUrl) await this.store.addAsset({ conversationId: conversation.id, kind: 'reference', url: referenceImageUrl });

      const decision = await this.router.route({
        message: dto.message,
        pieces: product.pieces.map((piece) => ({
          id: piece.id,
          label: piece.label,
          designed: Boolean(docs[piece.id]),
          summary: docs[piece.id] ? this.garmentSet.describeDocument(docs[piece.id]) : undefined,
        })),
        activePieceId: dto.pieceId,
        hasImage: Boolean(referenceImageUrl),
        hasReference: Boolean(previousReferenceTask?.referenceImageUrl),
        referencePrompt: previousReferenceTask?.prompt?.split('\n用户补充要求：')[0],
        referenceSummary: previousReferenceTask?.visualAnalysis
          ? JSON.stringify(previousReferenceTask.visualAnalysis).slice(0, 1500)
          : undefined,
        selectedConceptId: dto.selectedConceptId,
        lastAssistant: lastAssistant
          ? {
              intent: lastAssistant.intent,
              status: lastAssistant.status,
              pieces: (lastAssistant.payload?.pieces as string[] | undefined) || [],
              conceptCount: Array.isArray(lastAssistant.payload?.concepts) ? (lastAssistant.payload!.concepts as unknown[]).length : 0,
            }
          : null,
        history,
      });
      this.logger.log(`[AI Chat][${conversation.id}] route=${decision.intent} pieces=${decision.pieces.join('+')} by=${decision.by}${decision.reason ? ` (${decision.reason})` : ''}`);

      // A follow-up on a reference image uploaded earlier: reuse the stored
      // image and re-run the reference pipeline (fresh vision pass focused on
      // the customer's new instruction) instead of generating new previews.
      if (
        decision.intent === 'realize'
        && !dto.imageDataUrl
        && !resumeReferenceTask
        && previousReferenceTask?.referenceImageUrl
      ) {
        const basePrompt = previousReferenceTask.prompt.split('\n用户补充要求：')[0];
        const followUpPrompt = `${basePrompt}\n用户补充要求：${dto.message}`;
        dto.referenceImageUrl = previousReferenceTask.referenceImageUrl;
        dto.referenceTaskPrompt = followUpPrompt;
        // Fresh analysis so elements missed or misread the first time can be picked up.
        dto.referenceVisualAnalysis = undefined;
        dto.referenceCompiled = undefined;
        dto.referenceShortsCompiled = undefined;
        dto.analysisFocus = dto.message;
        dto.designContext = (dto.designContext || previousReferenceTask.designContext) as Record<string, unknown> | undefined;
        conversation.state = {
          ...(conversation.state || {}),
          referenceTask: {
            ...previousReferenceTask,
            prompt: followUpPrompt,
            status: 'running',
            attempts: (previousReferenceTask.attempts || 0) + 1,
            visualAnalysis: undefined,
            compiled: undefined,
            shortsCompiled: undefined,
            lastError: undefined,
            updatedAt: new Date().toISOString(),
          },
        };
        await this.store.saveConversation(conversation);
        reportProgress(`明白了：按参考图重新识别${this.pieceLabels(product, decision.pieces)}（约 1-2 分钟）`, 'route');
      } else {
        reportProgress(this.routeText(product, decision, dto), 'route');
      }

      try {
        const result = await this.dispatch(userId, conversation, product, docs, dto, decision, history, userMessage);
        if (decision.intent === 'realize' && conversation.state?.referenceTask) {
          conversation.state.referenceTask.status = 'completed';
          conversation.state.referenceTask.updatedAt = new Date().toISOString();
          await this.store.saveConversation(conversation);
        }
        if (Object.keys(result.documents || {}).length) reportProgress('正在保存新版本…', 'save');
        const reply = await this.store.addMessage({
          conversationId: conversation.id,
          role: 'assistant',
          content: result.reply,
          intent: decision.intent,
          status: result.status,
          costPoints: result.costPoints || 0,
          payload: { replyTo: userMessage.id, pieces: decision.pieces, route: decision.by, changes: result.changes || null, ...(result.payload || {}) },
        });
        return { ...(await this.commit(conversation, product, reply, result, userMessage)), userMessage: view(userMessage) };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (decision.intent === 'realize' && conversation.state?.referenceTask) {
          conversation.state.referenceTask.status = 'failed';
          conversation.state.referenceTask.lastError = message.slice(0, 1000);
          conversation.state.referenceTask.updatedAt = new Date().toISOString();
          await this.store.saveConversation(conversation);
        }
        await this.store.addMessage({
          conversationId: conversation.id,
          role: 'assistant',
          content: message.slice(0, 1000),
          intent: decision.intent,
          status: 'failed',
          payload: { replyTo: userMessage.id, pieces: decision.pieces },
        });
        throw error;
      }
    }
  }

  private pieceLabels(product: ProductDefinition, pieces: string[]): string {
    return pieces
      .map((pieceId) => product.pieces.find((piece) => piece.id === pieceId)?.label || pieceId)
      .join('和') || '设计';
  }

  /** What the customer sees right after routing. */
  private routeText(product: ProductDefinition, decision: RouteDecision, dto: AiChatDto): string {
    const labels = this.pieceLabels(product, decision.pieces);
    switch (decision.intent) {
      case 'edit': return `明白了：局部修改${labels}（约 10 秒）`;
      case 'design': return `明白了：重新设计${labels}（约 1 分钟）`;
      case 'realize': return `明白了：按参考图设计${labels}（约 1-2 分钟）`;
      case 'concept': return `明白了：先出 ${conceptCountOf(dto.message)} 张参考图`;
      case 'select_concept': return '明白了：按选中的参考图还原（约 1-2 分钟）';
      case 'undo': return '明白了：撤销上一步';
      case 'revert': return `明白了：回到第 ${decision.version} 版`;
      default: return '正在思考…';
    }
  }

  /** Store the handler's documents as a new version, link it to the reply, update focus. */
  private async commit(
    conversation: DesignConversation,
    product: ProductDefinition,
    reply: DesignMessage,
    result: HandlerResult,
    userMessage: DesignMessage | null,
  ) {
    const changedPieces = Object.keys(result.documents || {});
    let documents: PieceDocuments | undefined;
    if (changedPieces.length) {
      documents = { ...(await this.currentDocs(conversation)), ...result.documents };
      const version = await this.store.addVersion(conversation, {
        source: result.source || 'ai-edit',
        documents,
        changes: result.changes || null,
        messageId: reply.id,
      });
      reply.version = version.version;
      await this.store.saveMessage(reply);
    }
    if (result.focus) {
      conversation.state = { ...(conversation.state || {}), focusByPiece: { ...(conversation.state?.focusByPiece || {}), ...result.focus } };
      await this.store.saveConversation(conversation);
    }
    return {
      conversationId: conversation.id,
      version: conversation.currentVersion,
      ...(userMessage ? { userMessage: view(userMessage) } : {}),
      assistantMessage: view(reply),
      documents: documents || null,
      changedPieces,
      keepOnTop: this.keepOnTop(product),
      costPoints: result.costPoints || 0,
      ...(result.pointsBalance !== undefined ? { pointsBalance: result.pointsBalance } : {}),
    };
  }

  private async dispatch(
    userId: number,
    conversation: DesignConversation,
    product: ProductDefinition,
    docs: Docs,
    dto: AiChatDto,
    decision: RouteDecision,
    history: Array<{ role: 'user' | 'assistant'; content: string }>,
    userMessage: DesignMessage,
  ): Promise<HandlerResult> {
    switch (decision.intent) {
      case 'undo': {
        const current = await this.store.getVersion(conversation.id, conversation.currentVersion);
        if (!current?.parentVersion) return { status: 'unchanged', reply: '已经是最早的版本了，没有可以撤销的修改。' };
        return this.revertTo(conversation, current.parentVersion, '已撤销上一步');
      }
      case 'revert':
        return this.revertTo(conversation, decision.version || 0);
      case 'chat':
        return this.answer(product, docs, dto.message, history, conversation.state?.referenceTask?.visualAnalysis);
      case 'concept':
        return this.concept(userId, conversation, product, dto, userMessage);
      case 'select_concept':
        return this.selectConcept(userId, conversation, product, docs, dto, decision);
      case 'realize':
        return this.realize(userId, conversation, product, docs, dto, decision.pieces);
      case 'design':
        return this.design(userId, product, docs, dto, decision.pieces);
      case 'edit':
      default: {
        const missing = decision.pieces.filter((pieceId) => !docs[pieceId]);
        // Editing a piece that has no design yet = design that piece first.
        if (missing.length === decision.pieces.length) return this.design(userId, product, docs, dto, decision.pieces);
        return this.edit(userId, conversation, product, docs, dto, decision.pieces.filter((pieceId) => docs[pieceId]), history);
      }
    }
  }

  // ------------------------------------------------------------- handlers

  private async edit(
    userId: number,
    conversation: DesignConversation,
    product: ProductDefinition,
    docs: Docs,
    dto: AiChatDto,
    pieces: string[],
    history: Array<{ role: 'user' | 'assistant'; content: string }>,
  ): Promise<HandlerResult> {
    const documents: Docs = {};
    const changes: Record<string, DesignChange[]> = {};
    const focus: Record<string, string[]> = {};
    const replies: string[] = [];
    let costPoints = 0;
    let pointsBalance: number | undefined;
    let question: { question: string; options: string[] } | undefined;
    const label = (pieceId: string) => product.pieces.find((piece) => piece.id === pieceId)?.label || pieceId;

    for (const pieceId of pieces) {
      const response = await this.designEdit.runForUser(userId, {
        message: dto.message,
        productType: product.id,
        pieceId,
        document: docs[pieceId] as unknown as Record<string, unknown>,
        history,
        focusLayerIds: conversation.state?.focusByPiece?.[pieceId] || [],
        manualLayers: this.manualLayersOf(dto, pieceId),
        conversationId: conversation.id,
      });
      costPoints += response.costPoints;
      pointsBalance = response.pointsBalance;
      const result = response.result;
      focus[pieceId] = result.focusLayerIds;
      replies.push(pieces.length > 1 ? `【${label(pieceId)}】${result.reply}` : result.reply);
      if (result.status === 'done') {
        documents[pieceId] = result.designDocumentV2;
        changes[pieceId] = result.changes;
        await this.recordLogos(conversation, pieceId, docs[pieceId], result.designDocumentV2);
      }
      if (result.status === 'clarify') {
        question = result.question;
        break; // answer first, then continue with the other pieces
      }
    }
    const status: DesignMessageStatus = question ? 'clarify' : Object.keys(documents).length ? 'done' : 'unchanged';
    return {
      status,
      reply: replies.join('\n'),
      documents,
      source: 'ai-edit',
      changes,
      costPoints,
      pointsBalance,
      focus,
      payload: { ...(question ? { question } : {}), pieces },
    };
  }

  private async design(userId: number, product: ProductDefinition, docs: Docs, dto: AiChatDto, pieces: string[]): Promise<HandlerResult> {
    const targets = this.targetsOf(product, pieces);
    const context = (dto.designContext || {}) as Record<string, any>;
    const response = await this.aiService.generateDesign(userId, {
      prompt: dto.message,
      productType: product.id,
      pieces: targets.length === product.pieces.length ? undefined : targets,
      currentDocuments: this.othersOf(docs, targets),
      pieceInputs: context.pieceInputs,
      primaryText: typeof context.primaryText === 'string' ? context.primaryText : undefined,
      availableColorParts: context.availableColorParts,
      currentColors: context.currentColors,
      availablePatterns: context.availablePatterns,
      generateCustomDecal: Boolean(context.generateCustomDecal),
    } as any);
    return this.fromDesignResult(product, docs, response, 'ai-design', targets);
  }

  private async realize(userId: number, conversation: DesignConversation, product: ProductDefinition, docs: Docs, dto: AiChatDto, pieces: string[]): Promise<HandlerResult> {
    if (!dto.imageDataUrl && !dto.referenceImageUrl) throw new BadRequestException('请先上传一张参考图片，或从原还原任务继续。');
    const targets = this.targetsOf(product, pieces);
    const context = (dto.designContext || {}) as Record<string, any>;
    reportProgress(dto.referenceVisualAnalysis ? '沿用上次的参考图分析，继续完成设计…' : '正在看图，拆解参考图里的配色和图形…', 'realize');
    const response = await this.aiService.realizeReferenceImage(userId, {
      imageDataUrl: dto.imageDataUrl,
      referenceImageUrl: dto.referenceImageUrl,
      visualAnalysis: dto.referenceVisualAnalysis,
      compiledAnalysis: dto.referenceCompiled,
      shortsCompiledAnalysis: dto.referenceShortsCompiled,
      analysisFocus: dto.analysisFocus,
      prompt: dto.referenceTaskPrompt || dto.message,
      productType: product.id,
      pieces: targets.length === product.pieces.length ? undefined : targets,
      currentDocuments: this.othersOf(docs, targets),
      pieceInputs: context.pieceInputs,
      primaryText: typeof context.primaryText === 'string' ? context.primaryText : undefined,
      availableColorParts: context.availableColorParts,
      currentColors: context.currentColors,
    } as any, async (checkpoint) => {
      const task = conversation.state?.referenceTask;
      if (!task) return;
      conversation.state = {
        ...(conversation.state || {}),
        referenceTask: {
          ...task,
          referenceImageUrl: checkpoint.referenceImageUrl,
          visualAnalysis: checkpoint.visualAnalysis,
          compiled: checkpoint.compiled,
          shortsCompiled: checkpoint.shortsCompiled,
          status: 'running',
          updatedAt: new Date().toISOString(),
        },
      };
      await this.store.saveConversation(conversation);
    });
    const result = response.result as Record<string, any>;
    return this.fromDesignResult(product, docs, { ...response, result: result.design }, 'ai-realize', targets, result.message);
  }

  /** Concept previews exist for the jersey only (the image prompt shows one jersey). */
  private async concept(userId: number, conversation: DesignConversation, product: ProductDefinition, dto: AiChatDto, userMessage: DesignMessage): Promise<HandlerResult> {
    if (!product.pieces.some((piece) => piece.id === 'jersey')) {
      return { status: 'unchanged', reply: '参考效果图目前只支持上衣。可以直接描述你想要的球裤，我来设计。' };
    }
    const context = (dto.designContext || {}) as Record<string, any>;
    const jerseyInput = context.pieceInputs?.jersey || {};
    // The concept planner makes exactly one concept per call: ask once per image,
    // each in its own session, and steer later ones away from the earlier ones.
    const wanted = conceptCountOf(dto.message);
    const concepts: Array<{ id: string; name?: string; imageUrl?: string; session: string }> = [];
    let costPoints = 0;
    let pointsBalance: number | undefined;
    let failure: string | undefined;
    for (let index = 0; index < wanted; index += 1) {
      const session = `${conversation.id}:${userMessage.id}:${index + 1}`;
      reportProgress(`正在生成第 ${index + 1}/${wanted} 张参考图…`, 'concept');
      const avoid = concepts.map((concept) => `「${concept.name || `方案 ${concepts.indexOf(concept) + 1}`}」`).join('、');
      try {
        const response = await this.aiService.generateDesign(userId, {
          workflow: 'concept',
          conversationId: session,
          prompt: avoid
            ? `${dto.message}\n\n（这是第 ${index + 1} 套方案：配色、构图和主视觉要和已经给出的${avoid}明显不同。）`
            : dto.message,
          productType: 'basketball',
          primaryText: typeof context.primaryText === 'string' ? context.primaryText : undefined,
          availableColorParts: jerseyInput.availableColorParts || context.availableColorParts,
          currentColors: jerseyInput.currentColors || context.currentColors,
        } as any);
        costPoints += Number(response.costPoints || 0);
        pointsBalance = response.pointsBalance;
        const result = response.result as Record<string, any>;
        for (const concept of (result.concepts || []) as Array<Record<string, any>>) {
          concepts.push({ id: concept.id, name: concept.name, imageUrl: concept.imageUrl, session });
        }
      } catch (error) {
        // The failed call already refunded itself; keep the previews we have.
        if (!concepts.length) throw error;
        failure = error instanceof Error ? error.message : String(error);
        this.logger.warn(`[AI Chat][${conversation.id}] concept ${index + 1}/${wanted} failed: ${failure}`);
        break;
      }
    }
    for (const concept of concepts) {
      if (concept.imageUrl) await this.store.addAsset({ conversationId: conversation.id, kind: 'concept', url: concept.imageUrl, prompt: concept.name || null });
    }
    const multiPiece = product.pieces.length > 1;
    return {
      status: 'done',
      reply: [
        `给你出了 ${concepts.length} 张上衣参考图，选一张我就按它还原成可编辑的设计${multiPiece ? '（裤子之后可以再让我搭配）' : ''}。`,
        failure ? `另外 ${wanted - concepts.length} 张没能生成（这部分积分已退回）。` : '',
      ].filter(Boolean).join('\n'),
      costPoints,
      pointsBalance,
      payload: { concepts, conceptPrompt: dto.message },
    };
  }

  private async selectConcept(userId: number, conversation: DesignConversation, product: ProductDefinition, docs: Docs, dto: AiChatDto, decision: RouteDecision): Promise<HandlerResult> {
    const messages = await this.store.listMessages(conversation.id, 60);
    const offer = [...messages].reverse().find((message) =>
      message.role === 'assistant' && Array.isArray(message.payload?.concepts)
      && (!dto.selectedConceptId || (message.payload!.concepts as Array<{ id: string }>).some((c) => c.id === dto.selectedConceptId)),
    );
    const concepts = (offer?.payload?.concepts as Array<{ id: string; name?: string; session?: string }> | undefined) || [];
    const chosen = dto.selectedConceptId
      ? concepts.find((concept) => concept.id === dto.selectedConceptId)
      : concepts[decision.conceptIndex ?? -1];
    if (!offer || !chosen) {
      return {
        status: 'clarify',
        reply: concepts.length ? `要选哪一张？一共有 ${concepts.length} 张参考图。` : '还没有可选的参考图，要我先出几张吗？',
        payload: concepts.length ? { question: { question: '选哪一张？', options: concepts.map((_, i) => `第 ${i + 1} 张`) } } : {},
      };
    }
    const context = (dto.designContext || {}) as Record<string, any>;
    const jerseyInput = context.pieceInputs?.jersey || {};
    reportProgress(`正在看「${chosen.name || '参考图'}」并还原成可编辑设计…`, 'realize');
    const response = await this.aiService.generateDesign(userId, {
      workflow: 'concept',
      // Each preview has its own session; older offers kept one shared session.
      conversationId: String(chosen.session || offer.payload!.conceptSession),
      selectedConceptId: chosen.id,
      prompt: String(offer.payload!.conceptPrompt || dto.message),
      productType: 'basketball',
      primaryText: typeof context.primaryText === 'string' ? context.primaryText : undefined,
      availableColorParts: jerseyInput.availableColorParts || context.availableColorParts,
      currentColors: jerseyInput.currentColors || context.currentColors,
      generateCustomDecal: Boolean(context.generateCustomDecal),
    } as any);
    const result = response.result as Record<string, any>;
    const handled = await this.fromDesignResult(product, docs, { ...response, result: result.design }, 'ai-concept', ['jersey'], result.message);
    if (product.pieces.length > 1) handled.reply += '\n裤子还是原来的样子，需要的话说一句"裤子也搭配上衣"。';
    return handled;
  }

  private async answer(product: ProductDefinition, docs: Docs, message: string, history: Array<{ role: 'user' | 'assistant'; content: string }>, referenceAnalysis?: unknown): Promise<HandlerResult> {
    const summaries = product.pieces
      .filter((piece) => docs[piece.id])
      .map((piece) => `## ${piece.label}\n${summarizeDesignDocument(docs[piece.id], { garmentLabel: piece.label })}`);
    let referenceSummary = '';
    if (referenceAnalysis) {
      try {
        referenceSummary = JSON.stringify(referenceAnalysis).slice(0, 3000);
      } catch {
        referenceSummary = '';
      }
    }
    const model = this.modelProvider.createChatModel();
    const response = await model.invoke([
      new SystemMessage([
        '你是球衣定制网站的设计顾问。用 1-4 句简洁的中文回答顾客的问题或给建议。',
        '这一轮不修改设计。如果顾客其实想改设计，告诉他直接说想怎么改就行（例如"斜带换成银色"）。',
        '你能做的：按描述设计、按上传的图片设计、出参考效果图让顾客挑、对现有设计做局部修改（加/删/改 logo、文字、条纹、颜色）、按之前上传的参考图重新识别/还原细节、撤销或回到之前的版本。',
        summaries.length ? `当前设计：\n${summaries.join('\n')}` : '当前还没有设计。',
        referenceSummary ? `顾客之前上传的参考图的视觉解析（回答参考图相关问题时以此为准）：\n${referenceSummary}` : '',
        history.length ? `最近对话：\n${history.slice(-4).map((h) => `${h.role === 'user' ? '顾客' : '设计师'}: ${h.content.slice(0, 200)}`).join('\n')}` : '',
      ].filter(Boolean).join('\n\n')),
      new HumanMessage(message),
    ]);
    const text = typeof response.content === 'string'
      ? response.content
      : (response.content as Array<{ text?: string }>).map((part) => part.text || '').join('');
    return { status: 'unchanged', reply: text.trim() || '我在呢，想怎么改可以直接告诉我。' };
  }

  private async revertTo(conversation: DesignConversation, version: number, verb = '已回到'): Promise<HandlerResult> {
    if (version === conversation.currentVersion) return { status: 'unchanged', reply: `现在就是第 ${version} 版。` };
    const target = await this.store.getVersion(conversation.id, version);
    if (!target) return { status: 'unchanged', reply: `没有找到第 ${version} 版，当前是第 ${conversation.currentVersion} 版。` };
    const current = await this.currentDocs(conversation);
    const documents = target.documents as Docs;
    const changes: Record<string, DesignChange[]> = {};
    for (const [pieceId, document] of Object.entries(documents)) {
      if (current[pieceId]) changes[pieceId] = this.safeDiff(current[pieceId], document);
    }
    return {
      status: 'done',
      reply: verb === '已回到' ? `已回到第 ${version} 版（不扣积分）。` : `${verb}，回到第 ${version} 版（不扣积分）。`,
      documents,
      source: 'revert',
      changes,
      focus: Object.fromEntries(Object.keys(documents).map((pieceId) => [pieceId, []])),
      payload: { revertedTo: version },
    };
  }

  // -------------------------------------------------------------- helpers

  /** Turn an /ai/design-style result (pieces map or a single primary piece) into per-piece documents. */
  private async fromDesignResult(
    product: ProductDefinition,
    docs: Docs,
    response: { costPoints?: number; pointsBalance?: number; result: Record<string, any> },
    source: DesignVersionSource,
    targets: string[],
    lead?: string,
  ): Promise<HandlerResult> {
    const design = response.result || {};
    const documents: Docs = {};
    if (design.pieces && typeof design.pieces === 'object') {
      for (const [pieceId, piece] of Object.entries(design.pieces as Record<string, any>)) {
        if (piece?.designDocumentV2) documents[pieceId] = this.state.parseDocumentV2(piece.designDocumentV2);
      }
    } else if (design.designDocumentV2) {
      documents[targets[0] || product.pieces[0].id] = this.state.parseDocumentV2(design.designDocumentV2);
    }
    if (!Object.keys(documents).length) throw new Error('设计完成了，但没有返回可应用的设计文档。');
    const changes: Record<string, DesignChange[]> = {};
    for (const [pieceId, document] of Object.entries(documents)) {
      if (docs[pieceId]) changes[pieceId] = this.safeDiff(docs[pieceId], document);
    }
    const explanation = typeof design.explanation === 'string' ? design.explanation.trim() : '';
    const errors = Object.entries((design.pieceErrors || {}) as Record<string, string>)
      .map(([pieceId, error]) => `${product.pieces.find((p) => p.id === pieceId)?.label || pieceId}没能生成：${error}`);
    const failedLogos = Object.values(documents).flatMap((doc) => doc.layers.decals).filter((decal) => decal.status === 'failed');
    return {
      status: 'done',
      reply: [lead, explanation.slice(0, 800), ...errors, failedLogos.length ? 'logo 图片没有生成成功，其余设计已完成。' : ''].filter(Boolean).join('\n'),
      documents,
      source,
      changes,
      costPoints: response.costPoints,
      pointsBalance: response.pointsBalance,
      focus: Object.fromEntries(Object.keys(documents).map((pieceId) => [pieceId, []])),
      payload: { pieces: Object.keys(documents) },
    };
  }

  /**
   * The editor may hold a state the server has not seen: a design applied
   * from the old tabs, or canvas tweaks (dragged / deleted AI layers). Store
   * it as a "client" version so AI steps and undo start from what the
   * customer sees.
   */
  private async absorbClientDocuments(conversation: DesignConversation, product: ProductDefinition, raw?: Record<string, unknown>) {
    if (!raw || typeof raw !== 'object') return;
    const incoming = this.garmentSet.readCurrentDocuments(product, raw);
    if (!Object.keys(incoming).length) return;
    const current = await this.currentDocs(conversation);
    const changes: Record<string, DesignChange[]> = {};
    const merged: Docs = { ...current };
    for (const [pieceId, document] of Object.entries(incoming)) {
      const next = current[pieceId]
        ? restoreGraphicChildOverlays(current[pieceId], document)
        : { document, restored: [] as string[] };
      const reconciled = current[pieceId] ? this.state.parseDocumentV2(next.document) : next.document;
      if (next.restored.length) {
        this.logger.warn(
          `[AI Chat][${conversation.id}] client document for ${pieceId} dropped ${next.restored.length} child overlay(s) of retained graphics; restored: ${next.restored.join(', ')}`,
        );
      }
      merged[pieceId] = reconciled;
      const diff = current[pieceId]
        ? this.safeDiff(current[pieceId], reconciled)
        : [{ op: 'add', kind: 'visualSystem', id: 'document' } as DesignChange];
      if (diff.length) changes[pieceId] = diff;
    }
    if (!Object.keys(changes).length) return;
    await this.store.addVersion(conversation, { source: 'client', documents: merged, changes });
  }

  private async currentDocs(conversation: DesignConversation): Promise<Docs> {
    const current = await this.store.getVersion(conversation.id, conversation.currentVersion);
    const docs: Docs = {};
    for (const [pieceId, document] of Object.entries((current?.documents || {}) as Record<string, unknown>)) {
      try {
        docs[pieceId] = this.state.parseDocumentV2(document);
      } catch {
        this.logger.warn(`[AI Chat][${conversation.id}] stored document of ${pieceId} is invalid; ignored.`);
      }
    }
    return docs;
  }

  private async recordLogos(conversation: DesignConversation, pieceId: string, before: JerseyDesignDocumentV2 | undefined, after: JerseyDesignDocumentV2) {
    const known = new Set((before?.layers.decals || []).map((decal) => decal.assetUrl).filter(Boolean));
    for (const decal of after.layers.decals) {
      if (!decal.assetUrl || known.has(decal.assetUrl)) continue;
      await this.store.addAsset({ conversationId: conversation.id, kind: 'logo', url: decal.assetUrl, prompt: decal.imagenPrompt, pieceId, layerId: decal.id || null });
    }
  }

  private manualLayersOf(dto: AiChatDto, pieceId: string): ManualLayerInfo[] {
    const raw = (dto.manualLayers || {})[pieceId];
    if (!Array.isArray(raw)) return [];
    return raw.slice(0, 40).flatMap((item: any) => {
      if (!item || (item.kind !== 'text' && item.kind !== 'logo')) return [];
      return [{
        kind: item.kind,
        text: typeof item.text === 'string' ? item.text.slice(0, 80) : undefined,
        regionId: typeof item.regionId === 'string' ? item.regionId.slice(0, 80) : null,
        name: typeof item.name === 'string' ? item.name.slice(0, 80) : undefined,
      }];
    });
  }

  private targetsOf(product: ProductDefinition, pieces: string[]): string[] {
    const valid = product.pieces.map((piece) => piece.id).filter((id) => pieces.includes(id));
    return valid.length ? valid : product.pieces.map((piece) => piece.id);
  }

  private othersOf(docs: Docs, targets: string[]): Record<string, unknown> {
    return Object.fromEntries(Object.entries(docs).filter(([pieceId]) => !targets.includes(pieceId)));
  }

  private keepOnTop(product: ProductDefinition): Record<string, string[]> {
    return Object.fromEntries(product.pieces.map((piece) => [piece.id, getTemplateGraphicsProfile(piece.template).trimRegionIds || []]));
  }

  private safeDiff(before: JerseyDesignDocumentV2, after: JerseyDesignDocumentV2): DesignChange[] {
    try {
      return diffDesignDocuments(before, after);
    } catch {
      return [];
    }
  }
}
