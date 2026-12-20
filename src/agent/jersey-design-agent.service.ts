import { Injectable, Logger } from '@nestjs/common';
import {
  AIMessage,
  HumanMessage,
  SystemMessage,
  ToolMessage,
} from '@langchain/core/messages';
import {
  END,
  MemorySaver,
  MessagesAnnotation,
  START,
  StateGraph,
} from '@langchain/langgraph';
import { JerseyBoundaryTools } from '../ai/tools/jersey-boundary.tools';
import { JerseyDesignTools, GeneratedDesignAsset } from './tools/jersey-design.tools';
import { JerseyDesignStateTools } from './tools/jersey-design-state.tools';
import { JerseyDesignStateService } from './jersey-design-state.service';
import { JerseyDesignDocument } from './schemas/jersey-design-document.schema';
import type { JerseyDesignDocumentV2 } from './schemas/jersey-design-document-v2.schema';

/** Optional knobs for one Agent v2 run (used by the suit pant pass). */
export interface DesignAgentRunOptions {
  /** Start from this document instead of an empty one (it must match the template). */
  initialDocumentV2?: JerseyDesignDocumentV2;
  /** Model round budget before the rule-repair pass (default 20). */
  maxModelRounds?: number;
  /** Tools the Agent must not see in this run (e.g. text/decal tools on a pant). */
  excludeToolNames?: string[];
  /** When set, the Agent sees only these built-in tools (extraTools are always added). */
  includeToolNames?: string[];
  /** Request-scoped tools added to this run (e.g. ask_user in the chat edit flow). */
  extraTools?: unknown[];
  /** Adds get_design_summary and the update_* patch tools (conversational edits). */
  enableEditTools?: boolean;
  /** Layers the previous chat turn touched; shown in get_design_summary. */
  focusLayerIds?: string[];
  summaryOptions?: DesignSummaryOptions;
  /**
   * auto (default) = one extra Agent pass that fixes repairable rule issues.
   * off = never: an edit must not "fix" the palette the customer just asked for.
   */
  ruleRepair?: 'auto' | 'off';
}
import { ZhipuChatModelProvider } from './providers/zhipu-chat-model.provider';
import type { DesignSummaryOptions } from './edit/design-summary';
import { reportProgress } from '../common/progress-context';
import { describeToolCall, pieceLabelOfTemplate } from './progress-labels';
import { JerseyConceptPlanSchema } from './schemas/jersey-concept.schema';
import { JerseyDesignBlueprintSchema } from './schemas/jersey-design-blueprint.schema';
import type { JerseyDesignBlueprint } from './schemas/jersey-design-blueprint.schema';
import { GarmentDesignPlanSchema, type GarmentDesignPlan } from './schemas/garment-design-plan.schema';
import { z } from 'zod';
import {
  REPAIRABLE_ISSUE_CODES,
  formatDesignRuleIssues,
  validateDesignDocumentV2,
  checkExplanationGraphicClaims,
  type DesignRuleBoundary,
  type DesignRuleReport,
} from './rules/design-rules';

export interface JerseyDesignAgentResult {
  text: string;
  toolResults: Array<{ name?: string; content: string }>;
  generatedAssets: GeneratedDesignAsset[];
}

@Injectable()
export class JerseyDesignAgent {
  private readonly logger = new Logger(JerseyDesignAgent.name);
  private graph: any;

  constructor(
    private readonly modelProvider: ZhipuChatModelProvider,
    private readonly boundaryTools: JerseyBoundaryTools,
    private readonly designTools: JerseyDesignTools,
    private readonly designStateTools: JerseyDesignStateTools,
    private readonly designState: JerseyDesignStateService,
  ) {}

  /**
   * Normalize common Zhipu tool-call serialization quirks before LangChain/Zod
   * validation. The model-facing JSON Schema remains unchanged; parsed values
   * still pass through the original strict tool schema.
   */
  private normalizeV2ToolArgs(toolName: string, args: unknown): unknown {
    if (!args || typeof args !== 'object' || Array.isArray(args)) return args;

    const normalized: Record<string, unknown> = {
      ...(args as Record<string, unknown>),
    };
    const changedFields: string[] = [];

    if (toolName === 'ask_user' && Array.isArray(normalized.options)) {
      // The model sometimes sends options as {id, title} objects.
      normalized.options = normalized.options.map((option) => {
        if (!option || typeof option !== 'object') return option;
        const record = option as Record<string, unknown>;
        const label = [record.title, record.label, record.text, record.name, record.value].find((item) => typeof item === 'string');
        return label ?? option;
      });
      return normalized;
    }

    if (/^update_(graphic|text|decal)$/.test(toolName) && typeof normalized.patch === 'string') {
      // Zhipu sometimes serializes the patch object as a JSON string.
      try {
        normalized.patch = JSON.parse(normalized.patch);
        return normalized;
      } catch {
        return args;
      }
    }

    if (toolName === 'set_visual_design_system') {
      const source = normalized.visualDesignSystem;
      if (!source || typeof source !== 'object' || Array.isArray(source)) return args;

      const visual = { ...(source as Record<string, unknown>) };
      const asText = (value: unknown): string =>
        typeof value === 'string' ? value.trim() : '';
      const styleDirection = asText(visual.styleDirection);
      const description = asText(visual.description);
      const frontExpression = asText(visual.frontExpression);
      const backExpression = asText(visual.backExpression);
      const motifId = asText(visual.id)
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 40) || 'primary-visual-motif';

      // Older model outputs describe one motif with flat front/back fields.
      // Adapt that shape to the current V2 contract without weakening Zod.
      if (!asText(visual.designIntent) && (description || styleDirection)) {
        visual.designIntent = [styleDirection, description].filter(Boolean).join(' — ').slice(0, 500);
        changedFields.push('visualDesignSystem.designIntent');
      }

      if (!Array.isArray(visual.visualMotifs) && frontExpression && backExpression) {
        const colors = Array.isArray(visual.colors)
          ? visual.colors.filter((color): color is string => typeof color === 'string').slice(0, 4)
          : [];
        visual.visualMotifs = [{
          id: motifId,
          description: (description || styleDirection || 'Primary jersey visual motif').slice(0, 240),
          colors,
          frontExpression: frontExpression.slice(0, 240),
          backExpression: backExpression.slice(0, 240),
          ...(asText(visual.sleeveExpression)
            ? { sleeveExpression: asText(visual.sleeveExpression).slice(0, 180) }
            : {}),
        }];
        changedFields.push('visualDesignSystem.visualMotifs');
      }

      if (!asText(visual.frontBackRelationship) && (frontExpression || backExpression)) {
        visual.frontBackRelationship = [
          frontExpression ? `Front: ${frontExpression}` : '',
          backExpression ? `Back: ${backExpression}` : '',
        ].filter(Boolean).join(' | ').slice(0, 400);
        changedFields.push('visualDesignSystem.frontBackRelationship');
      }

      if (!Array.isArray(visual.notes)) visual.notes = [];
      normalized.visualDesignSystem = visual;

      if (changedFields.length) {
        this.logger.warn(
          `[AI Design] Adapted legacy set_visual_design_system fields: ${changedFields.join(', ')}`,
        );
      }
      return normalized;
    }

    if (toolName === 'add_graphic') {
      // Zhipu occasionally serializes numbers as strings.
      for (const field of ['opacity', 'zIndex', 'width', 'taper', 'accentLines', 'count', 'angle', 'xStart', 'xEnd', 'height', 'gap', 'offset', 'y', 'depth', 'curve', 'extent', 'steps', 'columns', 'rows', 'dotSize']) {
        const value = normalized[field];
        if (typeof value === 'string' && /^-?(?:\d+\.?\d*|\.\d+)$/.test(value.trim())) {
          normalized[field] = Number(value);
          changedFields.push(field);
        }
        if (value === null) delete normalized[field];
      }
      if (typeof normalized.color === 'string' && /^[0-9a-fA-F]{6}$/.test(normalized.color)) {
        normalized.color = `#${normalized.color}`;
      }
      return changedFields.length ? normalized : args;
    }

    if (toolName !== 'add_panel_overlay') return args;

    const parseJsonField = (field: 'position' | 'points') => {
      const value = normalized[field];
      if (typeof value !== 'string') return;
      try {
        normalized[field] = JSON.parse(value);
        changedFields.push(field);
      } catch {
        // Keep malformed input unchanged so the strict Zod schema rejects it.
      }
    };

    const parseNumericString = (value: unknown): unknown => {
      if (typeof value !== 'string' || !/^-?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(value.trim())) {
        return value;
      }
      const parsed = Number(value);
      return Number.isFinite(parsed) ? parsed : value;
    };

    parseJsonField('position');
    parseJsonField('points');

    for (const field of ['rotation', 'opacity', 'zIndex', 'strokeWidth'] as const) {
      const parsed = parseNumericString(normalized[field]);
      if (parsed !== normalized[field]) {
        normalized[field] = parsed;
        changedFields.push(field);
      }
    }

    const normalizeCoordinateObject = (value: unknown): unknown => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
      const point = value as Record<string, unknown>;
      const next = { ...point };
      for (const field of ['x', 'y', 'width', 'height'] as const) {
        const parsed = parseNumericString(next[field]);
        if (parsed !== next[field]) next[field] = parsed;
      }
      return next;
    };

    if (normalized.position && typeof normalized.position === 'object') {
      normalized.position = normalizeCoordinateObject(normalized.position);
    }
    if (Array.isArray(normalized.points)) {
      normalized.points = normalized.points.map((point) => normalizeCoordinateObject(point));
    }
    // Zhipu sometimes omits the discriminant even when the remaining
    // arguments unambiguously describe an editable polygon overlay.
    // Infer only this safe case; do not guess image/svg/template-shape.
    if (
      normalized.type === undefined &&
      normalized.shape === 'polygon' &&
      Array.isArray(normalized.points) &&
      typeof normalized.fill === 'string'
    ) {
      normalized.type = 'shape';
      changedFields.push('type');
    }

    if (normalized.type === 'shape' && normalized.shape === undefined) {
      normalized.shape = 'polygon';
      changedFields.push('shape');
    }

    if (changedFields.length) {
      this.logger.debug(
        `Normalized add_panel_overlay tool args fields: ${[...new Set(changedFields)].join(', ')}`,
      );
    }
    return JSON.stringify(normalized) === JSON.stringify(args) ? args : normalized;
  }

  private getGraph() {
    if (this.graph) {
      return this.graph;
    }

    const tools = [
      ...this.boundaryTools.getLangChainTools(),
      ...this.designTools.getLangChainTools(),
    ];
    const toolsByName = new Map<string, any>(
      tools.map((item) => [item.name, item] as [string, any]),
    );
    const modelWithTools = this.modelProvider.createChatModel().bindTools(tools);

    const callModel = async (state: typeof MessagesAnnotation.State) => {
      const response = await modelWithTools.invoke(state.messages);
      return { messages: [response] };
    };

    const executeTools = async (state: typeof MessagesAnnotation.State) => {
      const lastMessage = state.messages[state.messages.length - 1] as AIMessage;
      const calls = lastMessage.tool_calls || [];

      const results = await Promise.all(
        calls.map(async (call, index) => {
          const selectedTool = toolsByName.get(call.name);
          if (!selectedTool) {
            return new ToolMessage({
              content: `Tool "${call.name}" is not registered.`,
              tool_call_id: call.id || `${call.name}-${index}`,
              name: call.name,
              status: 'error',
            });
          }

          try {
            const result = await selectedTool.invoke(call.args);
            return new ToolMessage({
              content:
                typeof result === 'string' ? result : JSON.stringify(result),
              tool_call_id: call.id || `${call.name}-${index}`,
              name: call.name,
            });
          } catch (error) {
            const message =
              error instanceof Error ? error.message : String(error);
            this.logger.warn(`Tool ${call.name} failed: ${message}`);
            return new ToolMessage({
              content: `Tool execution failed: ${message}`,
              tool_call_id: call.id || `${call.name}-${index}`,
              name: call.name,
              status: 'error',
            });
          }
        }),
      );

      return { messages: results };
    };

    const routeAfterModel = (state: typeof MessagesAnnotation.State) => {
      const lastMessage = state.messages[state.messages.length - 1] as AIMessage;
      return lastMessage.tool_calls?.length ? 'tools' : END;
    };

    const workflow = new StateGraph(MessagesAnnotation)
      .addNode('agent', callModel)
      .addNode('tools', executeTools)
      .addEdge(START, 'agent')
      .addConditionalEdges('agent', routeAfterModel)
      .addEdge('tools', 'agent');

    this.graph = workflow.compile({
      // In-memory checkpointing is suitable for local development.
      // Replace with a durable Postgres checkpointer before multi-instance production.
      checkpointer: new MemorySaver(),
    });

    return this.graph;
  }

  resolveProductType(productType: string): string {
    return this.boundaryTools.resolveProductType(productType);
  }

  async getTemplateRegionIds(productType: string): Promise<string[]> {
    const boundary = await this.boundaryTools.getJerseyBoundary({ productType });
    return boundary.garmentRegions.map((region) => region.id);
  }

  async getTemplateBoundary(productType: string) {
    return this.boundaryTools.getJerseyBoundary({ productType });
  }

  /**
   * Make one constrained repair attempt when an otherwise valid JSON response
   * violates the editable-design Zod schema. The caller must validate again.
   */
  async repairDesignOutput(rawOutput: string, validationIssues: unknown): Promise<string> {
    const response = await this.modelProvider.createChatModel().invoke([
      new SystemMessage([
        'You are a strict JSON repair assistant for an editable sports jersey design.',
        'Return one complete JSON object only. Do not use markdown or explanations.',
        'Preserve the original design intent and all valid fields.',
        'Fix only the schema violations described by the validation issues.',
        'The output may contain up to 24 texts, at most 2 purposeful decals, 20 patterns, 1 regionLayers entry, and 30 panelOverlays. Each panel overlay may use 3-32 normalized points within FRONT_BODY or BACK_BODY. Prefer purposeful composition over arbitrary layer accumulation. Never add a panelOverlay unless the approved blueprint explicitly requires that exact vector shape.',
        'Do not invent physical garment region IDs or color-control IDs.',
      ].join(' ')),
      new HumanMessage([
        'Original JSON:',
        rawOutput,
        '',
        'Zod validation issues:',
        JSON.stringify(validationIssues),
        '',
        'Return the corrected complete JSON object.',
      ].join('\n')),
    ]);

    const content = response.content;
    const text = typeof content === 'string'
      ? content.trim()
      : Array.isArray(content)
        ? content
            .filter((part: any) => typeof part === 'object' && part !== null && 'text' in part)
            .map((part: any) => part.text)
            .join('')
            .trim()
        : '';

    const jsonText = this.extractFirstJsonObject(text);
    if (!jsonText) {
      throw new Error('Design output repair did not return a JSON object.');
    }

    try {
      JSON.parse(jsonText);
      return jsonText;
    } catch {
      const repairedJson = this.removeTrailingCommas(jsonText);
      JSON.parse(repairedJson);
      return repairedJson;
    }
  }

  async generateDesign(
    systemPrompt: string,
    userPrompt: string,
    threadId: string,
  ): Promise<JerseyDesignAgentResult> {
    const result = await this.getGraph().invoke(
      {
        messages: [
          new SystemMessage(systemPrompt),
          new HumanMessage(userPrompt),
        ],
      },
      {
        configurable: { thread_id: threadId },
        recursionLimit: 24,
      },
    );

    const lastMessage = result.messages[result.messages.length - 1];
    if (!lastMessage || !(lastMessage instanceof AIMessage)) {
      throw new Error('Design agent did not return a final AI message.');
    }

    const content = lastMessage.content;
    const text =
      typeof content === 'string'
        ? content.trim()
        : content
            .filter((part) => typeof part === 'object' && part !== null && 'text' in part)
            .map((part: any) => part.text)
            .join('')
            .trim();

    if (!text) {
      throw new Error('Design agent returned an empty response.');
    }

    const toolResults = result.messages
      .filter((message) => message instanceof ToolMessage)
      .map((message: ToolMessage) => ({
        name: message.name,
        content:
          typeof message.content === 'string'
            ? message.content
            : JSON.stringify(message.content),
      }));

    // Binary image payloads never enter the LLM conversation. Tools return a
    // compact asset ID, and the backend attaches the image after the graph ends.
    const generatedAssets: GeneratedDesignAsset[] = [];
    for (const toolResult of toolResults) {
      if (toolResult.name !== 'generate_jersey_badge') continue;
      try {
        const parsed = JSON.parse(toolResult.content);
        if (typeof parsed.assetId === 'string') {
          const asset = this.designTools.consumeGeneratedAsset(parsed.assetId);
          if (asset) generatedAssets.push(asset);
        }
      } catch (error) {
        this.logger.warn('Could not resolve generated badge asset from tool result.');
      }
    }

    return { text, toolResults, generatedAssets };
  }

  /**
   * Convert a customer brief into a concise, actionable garment design plan.
   * This phase is deliberately read-only: it does not mutate the design document.
   */
  /**
   * Decide which existing physical garment regions need generated panel artwork.
   * The model can only select supported IDs supplied by the real SVG template.
   */
  /**
   * Create a composable, template-aware garment design plan without invoking
   * production tools or generating any image assets.
   */
  async generateGarmentDesignPlan(
    userPrompt: string,
    productType: string,
    requiredTexts: string[] = [],
  ): Promise<GarmentDesignPlan> {
    const boundary = await this.getTemplateBoundary(productType);
    const allowedRegionIds = new Set(
      boundary.garmentRegions.map((region: { id: string }) => region.id),
    );
    const templateContext = {
      productType: boundary.productType,
      viewBox: boundary.viewBox,
      garmentRegions: boundary.garmentRegions.map((region: any) => ({
        id: region.id,
        name: region.name,
        description: region.description,
        side: region.side,
        bounds: region.bounds,
        allowedOperations: region.allowedOperations,
      })),
      imageSlots: boundary.imageSlots.map((slot: any) => ({
        id: slot.id,
        bounds: slot.bounds,
      })),
      textPaths: boundary.textPaths.map((item: any) => ({
        pathId: item.pathId,
        purpose: item.purpose,
        bounds: item.bounds,
      })),
    };

    // Zhipu supports JSON Object mode, not strict JSON Schema response_format.
    // We therefore provide the exact generated schema in the prompt and still
    // validate locally. No free-form format normalization is used here.
    const outputSchema = z.toJSONSchema(GarmentDesignPlanSchema);
    const schemaText = JSON.stringify(outputSchema);
    const jsonModel = this.modelProvider.createChatModel(undefined, {
      response_format: { type: 'json_object' },
    });
    const plannerSystemPrompt = [
      'You are a senior professional sportswear creative director and garment graphic designer.',
      'Create one complete design plan for the existing immutable physical garment template.',
      'Think independently like a professional designer. Do not follow a fixed visual recipe or force recurring motifs.',
      'A region may combine a base color with multiple overlay, panel-image, and pattern surface elements.',
      'Keep team names, player names, numbers, and badges exclusively in identityElements.',
      'Panel-image briefs describe abstract surface artwork only; never include typography, team identity, logos, badges, or numbers.',
      'Decals are independent badge/logo assets and must target a supplied image slot.',
      'Never invent or alter physical garment regions, SVG geometry, seams, neckline, armholes, UV layout, text paths, or image slots.',
      'Use only IDs supplied in the template context.',
      'Placement is a concise natural-language relative description, not fabricated numeric coordinates.',
      'Front and back must share a coherent visual system without simply duplicating the same composition. Sleeves and trim should feel intentionally related; asymmetry is allowed when justified.',
      'Output one JSON object matching this JSON Schema exactly. Do not add wrapper keys, alternate field names, markdown, or commentary.',
      'If optional information is unknown, use an allowed empty array or omit only fields explicitly marked optional. Never replace required arrays or objects with another shape.',
      'JSON Schema:',
      schemaText,
    ].join('\n');

    const plannerMessages = [
      new SystemMessage(plannerSystemPrompt),
      new HumanMessage([
        'Customer brief:',
        userPrompt,
        '',
        'Required text content (include each item as a text identity element when a matching template text path exists):',
        JSON.stringify(requiredTexts),
        '',
        'Actual immutable template context:',
        JSON.stringify(templateContext),
        '',
        'Return the GarmentDesignPlan JSON object directly. Do not include generated URLs or claim assets have already been generated.',
      ].join('\n')),
    ];

    const getMessageText = (message: any): string => {
      const value = message?.content;
      return typeof value === 'string'
        ? value.trim()
        : Array.isArray(value)
          ? value
              .filter((part: any) => typeof part === 'object' && part !== null && 'text' in part)
              .map((part: any) => part.text)
              .join('')
              .trim()
          : '';
    };

    let candidateText = getMessageText(await jsonModel.invoke(plannerMessages));
    let lastIssues: unknown[] = [];
    let parsedPlan: GarmentDesignPlan | undefined;
    let lastCandidateObject: unknown;

    // JSON mode guarantees JSON syntax, not schema conformance. Give the model
    // at most one targeted repair; never translate arbitrary formats locally.
    for (let attempt = 0; attempt <= 1; attempt += 1) {
      const jsonText = this.extractFirstJsonObject(candidateText);
      if (!jsonText) {
        lastIssues = [{ code: 'missing_json_object', message: 'Response did not contain a JSON object.' }];
      } else {
        try {
          lastCandidateObject = JSON.parse(jsonText);
          const validation = GarmentDesignPlanSchema.safeParse(lastCandidateObject);
          if (validation.success) {
            parsedPlan = validation.data;
            break;
          }
          lastIssues = validation.error.issues;
        } catch (error) {
          lastIssues = [{
            code: 'invalid_json',
            message: error instanceof Error ? error.message : String(error),
          }];
        }
      }

      if (attempt === 1) break;

      this.logger.warn(
        `Garment design plan output failed validation; requesting targeted repair ${attempt + 1}/1. ` +
        JSON.stringify(lastIssues),
      );
      const repairResponse = await jsonModel.invoke([
        new SystemMessage([
          'You are a strict JSON Schema repair function.',
          'Return exactly one complete JSON object and nothing else.',
          'Repair only the listed structural/schema violations.',
          'Preserve all valid design decisions, region content, colors, text, decals, and visual intent.',
          'Do not redesign, simplify, rename fields, wrap the object, or invent template IDs.',
          'The required JSON Schema is:',
          schemaText,
        ].join('\n')),
        new HumanMessage([
          'Invalid model output:',
          candidateText,
          '',
          'Validation errors:',
          JSON.stringify(lastIssues),
          '',
          'Return the corrected JSON object.',
        ].join('\n')),
      ]);
      candidateText = getMessageText(repairResponse);
    }

    if (!parsedPlan) {
      const planObject =
        typeof lastCandidateObject === 'object' && lastCandidateObject !== null && !Array.isArray(lastCandidateObject)
          ? lastCandidateObject as Record<string, any>
          : null;
      const regionFieldSummary = Array.isArray(planObject?.regions)
        ? planObject.regions.slice(0, 12).map((region: any, index: number) => ({
            index,
            regionId: region?.regionId,
            fields: region && typeof region === 'object' && !Array.isArray(region)
              ? Object.keys(region)
              : [],
          }))
        : [];

      this.logger.error(
        'Garment design plan schema validation failed after one repair attempt. ' +
        JSON.stringify({
          topLevelFields: planObject ? Object.keys(planObject) : [],
          regionFieldSummary,
          issues: lastIssues,
          rawResponsePreview: candidateText.slice(0, 6000),
        }),
      );
      throw new Error(
        'Garment design plan did not satisfy the canonical schema after two repair attempts: ' +
        JSON.stringify(lastIssues),
      );
    }

    const assertTemplateReferences = (plan: GarmentDesignPlan): void => {
      const invalidRegions = plan.regions
        .map((region) => region.regionId)
        .filter((regionId) => !allowedRegionIds.has(regionId));
      if (invalidRegions.length) {
        throw new Error(
          `Garment design plan contains unsupported template regions: ${invalidRegions.join(', ')}`,
        );
      }

      const invalidTextSlots = plan.identityElements
        .filter((item) => item.type === 'text')
        .map((item) => item.targetPathId)
        .filter((id) => !boundary.textPaths.some((item: any) => item.pathId === id));
      if (invalidTextSlots.length) {
        throw new Error(
          `Garment design plan contains unsupported text paths: ${invalidTextSlots.join(', ')}`,
        );
      }

      const invalidImageSlots = plan.identityElements
        .filter((item) => item.type === 'decal')
        .map((item) => item.targetSlotId)
        .filter((id) => !boundary.imageSlots.some((slot: any) => slot.id === id));
      if (invalidImageSlots.length) {
        throw new Error(
          `Garment design plan contains unsupported image slots: ${invalidImageSlots.join(', ')}`,
        );
      }
    };

    const invalidRegions = parsedPlan.regions
      .map((region) => region.regionId)
      .filter((regionId) => !allowedRegionIds.has(regionId));
    if (invalidRegions.length) {
      throw new Error(
        `Garment design plan contains unsupported template regions: ${invalidRegions.join(', ')}`,
      );
    }

    const invalidTextSlots = parsedPlan.identityElements
      .filter((item) => item.type === 'text')
      .map((item) => item.targetPathId)
      .filter((id) => !boundary.textPaths.some((item: any) => item.pathId === id));
    if (invalidTextSlots.length) {
      throw new Error(
        `Garment design plan contains unsupported text paths: ${invalidTextSlots.join(', ')}`,
      );
    }

    const invalidImageSlots = parsedPlan.identityElements
      .filter((item) => item.type === 'decal')
      .map((item) => item.targetSlotId)
      .filter((id) => !boundary.imageSlots.some((slot: any) => slot.id === id));
    if (invalidImageSlots.length) {
      throw new Error(
        `Garment design plan contains unsupported image slots: ${invalidImageSlots.join(', ')}`,
      );
    }

    // Deterministic template-space preflight replaces the extra LLM critic call.
    // SVG text paths are often baselines (height=0), so use a conservative
    // clearance derived from the template viewBox when comparing them to logo slots.
    const textClearance = boundary.viewBox.height * 0.025;
    const intersects = (
      a: { x: number; y: number; width: number; height: number },
      b: { x: number; y: number; width: number; height: number },
      padding = 0,
    ) =>
      a.x - padding < b.x + b.width &&
      a.x + a.width + padding > b.x &&
      a.y - padding < b.y + b.height &&
      a.y + a.height + padding > b.y;

    const findIdentityCollisions = (plan: GarmentDesignPlan) => {
      const collisions: Array<{
        decalId: string;
        slotId: string;
        textId: string;
        purpose: string;
      }> = [];

      const decals = plan.identityElements.filter((item) => item.type === 'decal');
      const texts = plan.identityElements.filter((item) => item.type === 'text');

      for (const decal of decals) {
        const slot = boundary.imageSlots.find((item: any) => item.id === decal.targetSlotId);
        if (!slot?.bounds) continue;

        for (const text of texts) {
          const textPath = boundary.textPaths.find((item: any) => item.pathId === text.targetPathId);
          if (!textPath?.bounds) continue;

          if (intersects(slot.bounds, textPath.bounds, textClearance)) {
            collisions.push({
              decalId: decal.id,
              slotId: decal.targetSlotId,
              textId: text.id,
              purpose: textPath.purpose,
            });
          }
        }
      }

      return collisions;
    };

    let finalPlan = parsedPlan;
    let spatialConflicts = findIdentityCollisions(finalPlan);

    if (spatialConflicts.length > 0) {
      this.logger.warn(
        'Template spatial preflight found identity-element collisions; requesting one targeted revision. ' +
        JSON.stringify(spatialConflicts),
      );

      // Only a concrete template-space collision triggers another model call.
      // No independent design-critic call is made for subjective visual opinions.
      const revisionResponse = await jsonModel.invoke([
        new SystemMessage([
          'You are the original senior sportswear creative director revising a valid garment design plan.',
          'The deterministic template-space analyzer found actual decal-slot and text-path collision risks.',
          'Resolve only the listed collisions with the smallest coherent design change.',
          'You may move a decal to another existing compatible image slot or remove a redundant decal.',
          'Do not alter the immutable SVG template, garment regions, text paths, image slots, required text content, or overall design concept.',
          'Preserve all non-conflicting design decisions, palette, and visual language.',
          'Return one complete JSON object matching this schema exactly. Do not add commentary.',
          'JSON Schema:',
          schemaText,
        ].join('\\n')),
        new HumanMessage([
          'Customer brief:',
          userPrompt,
          '',
          'Immutable template context:',
          JSON.stringify(templateContext),
          '',
          'Current design plan:',
          JSON.stringify(finalPlan),
          '',
          'Deterministic spatial conflicts:',
          JSON.stringify(spatialConflicts),
          '',
          'Return the revised complete GarmentDesignPlan.',
        ].join('\\n')),
      ]);

      const revisionText = getMessageText(revisionResponse);
      const revisionJson = this.extractFirstJsonObject(revisionText);
      if (revisionJson) {
        try {
          const validation = GarmentDesignPlanSchema.safeParse(JSON.parse(revisionJson));
          if (validation.success) {
            try {
              assertTemplateReferences(validation.data);
              finalPlan = validation.data;
              spatialConflicts = findIdentityCollisions(finalPlan);
              this.logger.log(
                'Applied one targeted spatial-conflict revision. remainingConflicts=' +
                spatialConflicts.length,
              );
            } catch (error) {
              this.logger.warn(
                'Spatial revision was rejected because it referenced an unsupported template element: ' +
                (error instanceof Error ? error.message : String(error)),
              );
            }
          } else {
            this.logger.warn(
              'Spatial revision was rejected by GarmentDesignPlanSchema: ' +
              JSON.stringify(validation.error.issues),
            );
          }
        } catch (error) {
          this.logger.warn(
            'Spatial revision returned invalid JSON; keeping the original valid plan: ' +
            (error instanceof Error ? error.message : String(error)),
          );
        }
      } else {
        this.logger.warn('Spatial revision returned no JSON object; keeping the original valid plan.');
      }
    } else {
      this.logger.log('Template spatial preflight passed; skipping all additional critic/revision model calls.');
    }

    // This endpoint returns the design plan, not a subjective LLM quality score.
    // Remove any model-supplied legacy review field to avoid implying a critic ran.
    const outputPlan = { ...finalPlan } as GarmentDesignPlan & { review?: unknown };
    delete outputPlan.review;
    return GarmentDesignPlanSchema.parse(outputPlan);
  }

  async planPanelImageRegions(
    userPrompt: string,
    availableRegions: Array<{ id: string; name?: string; description?: string }>,
    blueprint?: JerseyDesignBlueprint,
  ): Promise<Array<{ regionId: string; prompt: string }>> {
    const supportedIds = new Set([
      'FRONT_BODY',
      'BACK_BODY',
      'LEFT_SLEEVE',
      'RIGHT_SLEEVE',
    ]);
    const approvedPanelImageIds = new Set<string>(
      (blueprint?.regionTreatments || [])
        .filter((item) => item.primaryTreatment === 'panel-image')
        .map((item) => item.regionId),
    );
    const allowedRegions = availableRegions.filter(
      (region) => supportedIds.has(region.id) && (!blueprint || approvedPanelImageIds.has(region.id)),
    );
    if (!allowedRegions.length) {
      this.logger.log('Panel artwork planner skipped: blueprint approved no panel-image regions.');
      return [];
    }
    const allowedIds = new Set(allowedRegions.map((region) => region.id));
    const response = await this.modelProvider.createChatModel().invoke([
      new SystemMessage([
        'You are a senior sportswear graphic designer planning independent 2D panel artwork assets.',
        blueprint
          ? 'The approved blueprint has already decided which regions may use panel images. You are NOT allowed to choose additional regions; only write precise image prompts for the approved regions.'
          : 'No approved blueprint is available for this standalone panel-artwork request. Be conservative: choose at most one region only when the user explicitly requests complex panel artwork.',
        blueprint
          ? 'Only select region IDs from the supplied template list AND explicitly approved for primaryTreatment=panel-image in the blueprint. Never invent IDs or change garment construction, seams, panel geometry, neckline, armholes, or UV layout.'
          : 'Only select region IDs from the supplied template list. Never invent IDs or change garment construction, seams, panel geometry, neckline, armholes, or UV layout.',
        'Return JSON only in this exact shape: {"regions":[{"regionId":"FRONT_BODY","prompt":"..."}]}.',
        'Choose a region for generated artwork only when it needs a complex visual graphic or image texture. If a region only needs a solid color, do NOT select it for image generation; the main design agent must use the existing editable color-control or region-color layer instead. This rule applies to every region, including BACK_BODY and both sleeves. Never assume the back must be black; follow the exact customer palette.',
        blueprint
          ? 'Maximum two regions. If the blueprint does not approve panel-image treatment for a region, it must not appear. Do not generate images merely to make the jersey look more detailed.'
          : 'Maximum one region for a standalone request. Do not generate images merely to make the jersey look more detailed.',
        'Write the image prompt as if requesting a standalone abstract graphic-design poster background, NOT an apparel product. Describe only flat color fields, angular geometry, flowing stripes, gradients, mesh, halftone, and technical textures. Never describe or request a jersey, shirt, uniform, garment, clothing, person, mannequin, product shot, front/back view, or any wearable item. Absolutely no text, letters, numbers, typography, logos, badges, crests, emblems, icons, pictograms, mascots, objects, characters, sports equipment, symbols, or recognizable illustrations. Those belong to separate editable layers and must never appear in panel artwork.',
                'Keep artwork direction and palette consistent across regions. Adapt each prompt to its target region aspect and visual role. Use abstract geometry only; no iconography or identifiable objects.',
        blueprint
          ? 'Use the shared blueprint ONLY for palette, abstract geometry language, contrast, and composition. Ignore all garment descriptions, product presentation, team identity, crest concepts, typography direction, decal descriptions, logos, mascots, icons, and symbolic motifs. Panel artwork is a flat, non-symbolic graphic asset, not a picture of the finished product; text and identifiable marks are separate layers.'
          : 'Keep the standalone artwork consistent with the supplied brief and restrained. Do not add elements assigned to typography, decals, or patterns.',
        'Sleeve regions are short, wide horizontal strips. A requested solid sleeve color must be handled as an editable color fill, not a generated image. Only if a complex graphic is explicitly needed, design it as a horizontal composition that spans the usable width; never shrink or repeat the torso composition there.',
        'For any generated sleeve graphic, account for its very wide, shallow aspect ratio and clipping bounds. Keep it visually subordinate to the body artwork.',
        'Never introduce an unrequested color family. Sleeve and collar colors must be selected from the exact palette established by the customer; do not output red/pink/orange when the brief specifies black, electric blue, silver and white. The collar must be treated as one continuous closed trim ring, not disconnected pieces.'
      ].join(' ')),
      new HumanMessage([
        'Available physical regions from the actual SVG template:',
        JSON.stringify(allowedRegions),
        '',
        blueprint
          ? 'Approved abstract art direction (the only design context available to this planner): ' + JSON.stringify({
              palette: blueprint.palette.map((entry) => ({ role: entry.role, color: entry.color })),
              visualLanguage: blueprint.visualLanguage.filter((item) => !/(text|letter|number|logo|crest|badge|emblem|icon|mascot|character|symbol|team|jersey|shirt|uniform|player|sponsor|brand)/i.test(item)).slice(0, 6),
            })
          : 'Standalone abstract-art request: ' + userPrompt,
        '',
        'Do not infer or add any team identity, typography, numbers, logos, badges, icons, mascots, objects, or recognizable symbols.',
        'Return JSON only.',
      ].join('\n')),
    ]);

    const content = response.content;
    const text = typeof content === 'string'
      ? content.trim()
      : Array.isArray(content)
        ? content
            .filter((part: any) => typeof part === 'object' && part !== null && 'text' in part)
            .map((part: any) => part.text)
            .join('')
            .trim()
        : '';
    const jsonText = this.extractFirstJsonObject(text);
    if (!jsonText) {
      throw new Error('Panel artwork planner did not return valid JSON.');
    }

    let parsed: any;
    try {
      parsed = JSON.parse(jsonText);
    } catch (parseError) {
      this.logger.warn('Panel artwork planner returned malformed JSON; requesting one JSON-only repair.');
      const repairResponse = await this.modelProvider.createChatModel().invoke([
        new SystemMessage([
          'You repair malformed JSON for a sportswear panel-artwork planning response.',
          'Return exactly one valid JSON object and nothing else.',
          'Required shape: {"regions":[{"regionId":"FRONT_BODY","prompt":"..."}]}.',
          'Preserve the original region IDs and prompt meaning. Do not add regions, text, typography, letters, numbers, logos, jersey mockups, or garment geometry.',
          'If the original response cannot be repaired safely, return {"regions":[]}.',
        ].join(' ')),
        new HumanMessage(text),
      ]);
      const repairContent = repairResponse.content;
      const repairText = typeof repairContent === 'string'
        ? repairContent.trim()
        : Array.isArray(repairContent)
          ? repairContent
              .filter((part: any) => typeof part === 'object' && part !== null && 'text' in part)
              .map((part: any) => part.text)
              .join('')
              .trim()
          : '';
      const repairedJson = this.extractFirstJsonObject(repairText);
      if (!repairedJson) {
        throw new Error('Panel artwork planner JSON repair did not return a JSON object.');
      }
      parsed = JSON.parse(repairedJson);
    }
    if (!Array.isArray(parsed.regions)) {
      throw new Error('Panel artwork planner response must contain a regions array.');
    }

    const selected: Array<{ regionId: string; prompt: string }> = [];
    const seen = new Set<string>();
    for (const item of parsed.regions) {
      if (
        !item ||
        typeof item.regionId !== 'string' ||
        !allowedIds.has(item.regionId) ||
        typeof item.prompt !== 'string' ||
        !item.prompt.trim() ||
        seen.has(item.regionId)
      ) {
        continue;
      }
      seen.add(item.regionId);
      const blueprintContext = blueprint
        ? [
            'Abstract sportswear background palette: ' + blueprint.palette.map((entry) => entry.role + ' ' + entry.color).join('; '),
            'Abstract visual language: ' + blueprint.visualLanguage
              .filter((value) => !/(text|letter|number|logo|crest|badge|emblem|icon|mascot|character|symbol|team|jersey|shirt|uniform|player|sponsor|brand)/i.test(value))
              .slice(0, 6)
              .join(', '),
          ].filter(Boolean).join('. ')
        : '';
      selected.push({
        regionId: item.regionId,
        // Only pass abstract palette and non-symbolic visual language downstream.
        // Team identity, typography, decals, and the full garment brief are excluded.
        prompt: [blueprintContext, item.prompt.trim()].filter(Boolean).join('. ').slice(0, 700),
      });
      if (selected.length === 4) break;
    }
    return selected;
  }

  async generateDesignPlan(userPrompt: string, traceId = 'untracked'): Promise<JerseyDesignBlueprint> {
    const planStartedAt = Date.now();
    this.logger.log(`[AI Design][${traceId}] START Zhipu structured design blueprint planning`);
    const response = await this.modelProvider.createChatModel().invoke([
      new SystemMessage([
        'You are a senior sportswear creative director creating the single source of truth for a professional basketball jersey design.',
        'Create a cohesive design blueprint BEFORE any editable garment layers or image assets are generated.',
        'Make concrete art-direction decisions, not generic mood words. Define a recognizable design concept, restrained palette roles, visual language, front/back composition relationship, supporting sleeve treatment, coordinated collar/trim treatment, typography direction, graphic rules, material/texture rules, and things to avoid.',
        'Front and back must feel like the same uniform system, not unrelated artworks. Define one signature graphic motif and show how its direction, spacing, and color rhythm continue consistently across both views.',
        'Front and back must feel like the same uniform system, not unrelated artworks. State how the main visual motif continues or echoes across both sides.',
        'Prioritize professional sportswear hierarchy: team identity and numbers remain dominant and readable; secondary graphics support them; sleeves and trim remain subordinate.',
        'Coordinate collar, armhole binding, sleeve trim, and side rails as one trim system. The collar must read as one continuous closed ring; do not create disconnected color fragments. Use only the customer palette.',
        'Prioritize professional sportswear hierarchy: team identity and numbers remain dominant and readable; side rails provide a strong vertical frame; secondary graphics support them; sleeves and trim remain subordinate but visibly coordinated.',
        'Use only colors requested by the customer or clearly justified shades of those colors. Never invent an unrelated accent color.',
        'Do not invent SVG IDs, coordinates, image slots, or garment geometry. This blueprint describes visual intent only.',
        'Avoid generic phrases such as futuristic, dynamic, premium unless translated into concrete shapes, contrast, spacing, rhythm, and placement decisions. Avoid generic bullseye/concentric-target graphics, arbitrary zigzag filler, and unrelated decorative fragments; prefer a distinctive athletic motif with intentional front/back continuity.',
        'Return JSON only in this exact structure: {"concept":"...","style":"...","palette":[{"role":"primary","color":"#10131C","usage":"..."}],"visualLanguage":["..."],"frontComposition":"...","backComposition":"...","sleeveTreatment":"...","trimTreatment":"...","typographyDirection":"...","graphicRules":["..."],"regionTreatments":[{"regionId":"FRONT_BODY","primaryTreatment":"panel-image","rationale":"..."},{"regionId":"BACK_BODY","primaryTreatment":"color-only","rationale":"..."},{"regionId":"LEFT_SLEEVE","primaryTreatment":"color-only","rationale":"..."},{"regionId":"RIGHT_SLEEVE","primaryTreatment":"color-only","rationale":"..."}],"panelOverlayRequirements":[{"regionId":"FRONT_BODY","description":"...","rationale":"..."}],"materialRules":["..."],"avoid":["..."]}.',
        'panelOverlayRequirements must normally be an empty array. Add an entry only when a specific, simple, precisely shaped vector color block or trim is essential and cannot be represented cleanly by panelImages, patterns, or decals. Do not add entries merely because the style uses geometric, angular, diagonal, or sharp visual language. Each entry must name FRONT_BODY or BACK_BODY and explain the exact shape plus why a vector overlay is needed.',
        'For regionTreatments, include exactly one decision for each of FRONT_BODY, BACK_BODY, LEFT_SLEEVE and RIGHT_SLEEVE. Choose exactly one primaryTreatment: color-only for clean solid regions, panel-image for a singular complex focal artwork, or pattern for a genuinely repeating surface motif. Never assign both panel-image and pattern to the same region. Prefer color-only unless decoration materially improves the design. Use 2-6 palette entries, 2-8 visualLanguage items, 2-8 graphicRules, up to 6 materialRules and up to 8 avoid items. All required descriptive fields must be non-empty.',
      ].join(' ')),
      new HumanMessage(userPrompt),
    ]);
    const content = response.content;
    const text = typeof content === 'string'
      ? content.trim()
      : Array.isArray(content)
        ? content
            .filter((part: any) => typeof part === 'object' && part !== null && 'text' in part)
            .map((part: any) => part.text)
            .join('')
            .trim()
        : '';
    const jsonText = this.extractFirstJsonObject(text);
    if (!jsonText) {
      throw new Error('Design planner did not return a structured JSON blueprint.');
    }
    const rawBlueprint = JSON.parse(jsonText) as Record<string, any>;

    // Zhipu sometimes returns useful art direction but exceeds descriptive
    // limits or adds incomplete/unsupported overlay suggestions. Normalize
    // those optional fields instead of discarding the entire blueprint and
    // silently falling back to the legacy design agent.
    for (const [field, maxLength] of [
      ['concept', 160],
      ['style', 120],
      ['frontComposition', 400],
      ['backComposition', 400],
      ['sleeveTreatment', 240],
      ['trimTreatment', 240],
      ['typographyDirection', 240],
    ] as const) {
      if (typeof rawBlueprint[field] === 'string') {
        rawBlueprint[field] = rawBlueprint[field].trim().slice(0, maxLength);
      }
    }

    const supportedOverlayRegions = new Set(['FRONT_BODY', 'BACK_BODY']);
    rawBlueprint.panelOverlayRequirements = Array.isArray(rawBlueprint.panelOverlayRequirements)
      ? rawBlueprint.panelOverlayRequirements
          .filter((item: any) => item && supportedOverlayRegions.has(item.regionId))
          .map((item: any) => ({
            ...item,
            description: typeof item.description === 'string' && item.description.trim()
              ? item.description.trim().slice(0, 160)
              : 'A restrained, precise vector accent shape',
            rationale: typeof item.rationale === 'string' && item.rationale.trim()
              ? item.rationale.trim().slice(0, 160)
              : 'Required as a precise editable vector detail',
          }))
          .slice(0, 6)
      : [];

    const blueprint = JerseyDesignBlueprintSchema.parse(rawBlueprint);
    this.logger.log(`[AI Design][${traceId}] DONE structured design blueprint planning (${Date.now() - planStartedAt}ms), palette=${blueprint.palette.length}, visualRules=${blueprint.graphicRules.length}`);
    return blueprint;
  }

  /**
   * Run a request-scoped design agent that mutates a canonical design document
   * through tools. The document is local to this invocation and returned to the
   * caller for persistence; no mutable session state lives on this singleton.
   */
  async generateDesignDocument(
    systemPrompt: string,
    userPrompt: string,
    productType: string,
    _initialDocument?: JerseyDesignDocument,
    _allowedPhysicalRegionIds?: string[],
    traceId = 'untracked',
    options: DesignAgentRunOptions = {},
  ): Promise<JerseyDesignAgentResult & {
    designDocument: JerseyDesignDocument;
    designDocumentV2: JerseyDesignDocumentV2;
    designRuleReport: DesignRuleReport;
  }> {
    const agentStartedAt = Date.now();
    this.logger.log(`[AI Design][${traceId}] START Agent v2 document execution productType=${productType}`);
    const progressPiece = pieceLabelOfTemplate(this.resolveProductType(productType));
    reportProgress(`AI 开始处理${progressPiece}…`, 'agent');
    const initStartedAt = Date.now();
    // The v2 document is the Agent's working state. V1 is emitted only as a
    // compatibility projection for the existing API/frontend during migration.
    const currentDocument = options.initialDocumentV2
      ? this.designState.cloneDocumentV2(options.initialDocumentV2)
      : await this.designState.createEmptyDocumentV2(productType);
    await this.designState.assertTemplateMatchesV2(currentDocument, productType);
    this.logger.log(`[AI Design][${traceId}] DONE initialize v2 design state (${Date.now() - initStartedAt}ms)`);

    const allowedPhysicalRegionIds = await this.getTemplateRegionIds(productType);
    const templateBoundary = await this.getTemplateBoundary(productType);
    const ruleBoundary = templateBoundary as unknown as DesignRuleBoundary;
    const regionsWith = (operation: string) => templateBoundary.garmentRegions
      .filter((region) => region.allowedOperations?.includes(operation))
      .map((region) => region.id);
    const generatedAssets: GeneratedDesignAsset[] = [];
    const context = {
      getDocument: () => currentDocument,
      setDocument: (document: JerseyDesignDocumentV2) => {
        const parsed = this.designState.parseDocumentV2(document);
        Object.assign(currentDocument, parsed);
      },
      allowedPhysicalRegionIds,
      addGeneratedAsset: (asset: GeneratedDesignAsset) => generatedAssets.push(asset),
      productType: this.resolveProductType(productType),
      ruleContext: { boundary: ruleBoundary },
      textRegionIds: regionsWith('text'),
      decalRegionIds: regionsWith('decal'),
      enableEditTools: options.enableEditTools,
      focusLayerIds: options.focusLayerIds,
      summaryOptions: options.summaryOptions,
    };
    const excluded = new Set(options.excludeToolNames || []);
    const included = options.includeToolNames ? new Set(options.includeToolNames) : null;
    const tools = [
      // The server owns the template: the Agent cannot open another garment.
      ...this.boundaryTools.getLangChainTools(this.resolveProductType(productType)),
      ...this.designTools.getLangChainTools(),
      ...this.designStateTools.getLangChainToolsV2(context),
    ].filter((item) => !excluded.has(item.name) && (!included || included.has(item.name)));
    tools.push(...((options.extraTools || []) as typeof tools));
    const toolsByName = new Map<string, any>(tools.map((item) => [item.name, item] as [string, any]));
    const modelWithTools = this.modelProvider.createChatModel().bindTools(tools);

    // One extra budget window is opened for the deterministic-rule repair pass.
    const MAX_MODEL_ROUNDS = options.maxModelRounds ?? 20;
    const REPAIR_MODEL_ROUNDS = 6;
    let maxModelRounds = MAX_MODEL_ROUNDS;
    const MAX_TOOL_ERRORS = 6;
    let toolErrorCount = 0;
    let modelRound = 0;
    let budgetExhausted = false;
    const callModel = async (state: typeof MessagesAnnotation.State) => {
      modelRound += 1;
      if (modelRound > maxModelRounds) {
        // Stop gracefully: the document built so far is valid and still goes
        // through the rule check / auto-fix below.
        budgetExhausted = true;
        this.logger.warn(`[AI Design][${traceId}] Agent v2 reached ${maxModelRounds} model rounds; finishing with the current document.`);
        return { messages: [new AIMessage('已达到设计步骤上限，保留当前设计。')] };
      }
      const startedAt = Date.now();
      this.logger.log(`[AI Design][${traceId}] START Agent v2 model round=${modelRound}`);
      if (modelRound === 1) reportProgress(`AI 正在构思${progressPiece}…`, 'agent');
      try {
        const response = await modelWithTools.invoke(state.messages);
        const aiResponse = response as AIMessage;
        const normalizedCalls = aiResponse.tool_calls || [];
        const rawProviderCalls = (aiResponse as any).additional_kwargs?.tool_calls || [];
        const redactToolArgs = (value: unknown): unknown => {
          if (typeof value === 'string') {
            return value
              .replace(/data:[^,]+;base64,[A-Za-z0-9+/=]+/g, '[redacted-data-url]')
              .replace(/https?:\/\/[^\s"'\\]+/g, '[redacted-url]')
              .slice(0, 8000);
          }
          if (Array.isArray(value)) return value.map(redactToolArgs);
          if (value && typeof value === 'object') {
            return Object.fromEntries(
              Object.entries(value as Record<string, unknown>).map(([key, item]) => [
                key,
                /^(url|assetUrl|imageUrl|dataUrl)$/i.test(key) ? '[redacted]' : redactToolArgs(item),
              ]),
            );
          }
          return value;
        };
        const getArgTypes = (value: unknown): unknown => {
          if (Array.isArray(value)) return `array[${value.length}]`;
          if (value === null) return 'null';
          if (typeof value !== 'object') return typeof value;
          return Object.fromEntries(
            Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, getArgTypes(item)]),
          );
        };
        if (normalizedCalls.length || rawProviderCalls.length) {
          this.logger.log(
            `[AI Design][${traceId}] TOOL CALL normalized=${JSON.stringify(normalizedCalls.map((call: any) => ({
              id: call.id,
              name: call.name,
              args: redactToolArgs(call.args),
              argTypes: getArgTypes(call.args),
            }))) }`,
          );
          this.logger.log(
            `[AI Design][${traceId}] TOOL CALL raw-provider=${JSON.stringify(rawProviderCalls.map((call: any) => ({
              id: call.id,
              name: call.function?.name,
              arguments: redactToolArgs(call.function?.arguments),
            }))) }`,
          );
        }
        this.logger.log(`[AI Design][${traceId}] DONE Agent v2 model round=${modelRound} (${Date.now() - startedAt}ms), toolCalls=${normalizedCalls.length}`);
        return { messages: [response] };
      } catch (error) {
        this.logger.error(`[AI Design][${traceId}] FAIL Agent v2 model round=${modelRound}: ${error instanceof Error ? error.message : String(error)}`);
        throw error;
      }
    };

    const executeTools = async (state: typeof MessagesAnnotation.State) => {
      const lastMessage = state.messages[state.messages.length - 1] as AIMessage;
      const results: ToolMessage[] = [];
      const calls = lastMessage.tool_calls || [];
      // Sequential mutations prevent two parallel calls from overwriting each other.
      for (let index = 0; index < calls.length; index += 1) {
        const call = calls[index];
        const selectedTool = toolsByName.get(call.name);
        if (!selectedTool) {
          throw new Error(`V2 Agent requested unregistered tool "${call.name}".`);
        }
        const toolStartedAt = Date.now();
        this.logger.log(`[AI Design][${traceId}] START v2 tool=${call.name} call=${index + 1}/${calls.length}`);
        try {
          const normalizedArgs = this.normalizeV2ToolArgs(call.name, call.args);
          const layerId = (normalizedArgs as { id?: string; layerId?: string } | undefined)?.id
            ?? (normalizedArgs as { layerId?: string } | undefined)?.layerId;
          const existing = layerId ? currentDocument.layers.graphics.find((graphic) => graphic.id === layerId) : undefined;
          const label = describeToolCall(call.name, normalizedArgs, existing);
          if (label) reportProgress(`${progressPiece}：${label}`, 'agent');
          const result = await selectedTool.invoke(normalizedArgs);
          this.logger.log(`[AI Design][${traceId}] DONE v2 tool=${call.name} (${Date.now() - toolStartedAt}ms)`);
          results.push(new ToolMessage({
            content: typeof result === 'string' ? result : JSON.stringify(result),
            tool_call_id: call.id || `${call.name}-${index}`,
            name: call.name,
          }));
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          toolErrorCount += 1;
          this.logger.error(`[AI Design][${traceId}] FAIL v2 tool=${call.name} (${Date.now() - toolStartedAt}ms) errors=${toolErrorCount}/${MAX_TOOL_ERRORS}: ${message}`);
          if (toolErrorCount > MAX_TOOL_ERRORS) {
            throw new Error(`V2 tool "${call.name}" failed too many times; request aborted: ${message}`);
          }
          // Feed the validation error back so the model can correct its arguments
          // instead of aborting the whole design for one malformed call.
          results.push(new ToolMessage({
            content: JSON.stringify({
              error: true,
              tool: call.name,
              message: message.slice(0, 1500),
              hint: 'The call was rejected and the design state was NOT changed. Fix the arguments to match the tool schema (all required fields, correct types) and call the tool again.',
            }),
            tool_call_id: call.id || `${call.name}-${index}`,
            name: call.name,
            status: 'error',
          }));
        }
      }
      return { messages: results };
    };

    const routeAfterModel = (state: typeof MessagesAnnotation.State) => {
      const lastMessage = state.messages[state.messages.length - 1] as AIMessage;
      return lastMessage.tool_calls?.length ? 'tools' : END;
    };
    const graph = new StateGraph(MessagesAnnotation)
      .addNode('agent', callModel)
      .addNode('tools', executeTools)
      .addEdge(START, 'agent')
      .addConditionalEdges('agent', routeAfterModel)
      .addEdge('tools', 'agent')
      .compile();

    let result = await graph.invoke({
      messages: [new SystemMessage(systemPrompt), new HumanMessage(userPrompt)],
    }, { recursionLimit: MAX_MODEL_ROUNDS * 2 + 4 });

    /** The model's closing explanation text, read the same way at every pass. */
    const extractAiText = (messages: typeof result.messages): string => {
      const last = messages[messages.length - 1];
      if (!(last instanceof AIMessage)) return '';
      const content = last.content;
      return typeof content === 'string'
        ? content.trim()
        : Array.isArray(content)
          ? content
              .filter((part: any) => typeof part === 'object' && part !== null && 'text' in part)
              .map((part: any) => part.text)
              .join('')
              .trim()
          : '';
    };

    // Deterministic quality gate: give the Agent exactly one chance to repair
    // measurable surface-design problems (palette, balance, clutter), plus a
    // specific check that the closing explanation doesn't name a graphic
    // (tagged "(primitive-name)") that was never actually created.
    const firstReport = validateDesignDocumentV2(currentDocument, ruleBoundary);
    const explanationIssues = checkExplanationGraphicClaims(extractAiText(result.messages), currentDocument);
    const repairable = [...firstReport.issues, ...explanationIssues].filter((issue) => REPAIRABLE_ISSUE_CODES.has(issue.code));
    this.logger.log(`[AI Design][${traceId}] design rules pass#1 score=${firstReport.score} issues=${firstReport.issues.length} explanationIssues=${explanationIssues.length} repairable=${repairable.length}`);
    if (repairable.length && !budgetExhausted && options.ruleRepair !== 'off') {
      reportProgress(`${progressPiece}：按设计规则修正细节…`, 'agent');
      maxModelRounds = modelRound + REPAIR_MODEL_ROUNDS;
      const repairPrompt = [
        'The deterministic design checker found these problems in the current design document:',
        formatDesignRuleIssues({ ...firstReport, issues: repairable }),
        '',
        'Fix them with the design-state tools, keeping the creative direction and visualDesignSystem unless an issue requires a palette change.',
        'Do not regenerate artwork that is already fine. Call check_design_rules when done, then finish with a concise Chinese explanation of the final design.',
      ].join('\n');
      try {
        result = await graph.invoke({
          messages: [...result.messages, new HumanMessage(repairPrompt)],
        }, { recursionLimit: REPAIR_MODEL_ROUNDS * 2 + 2 });
      } catch (error) {
        // The pre-repair document is still valid; keep it rather than failing the request.
        this.logger.warn(`[AI Design][${traceId}] design rules repair pass failed, keeping previous document: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    const designRuleReport: DesignRuleReport = validateDesignDocumentV2(currentDocument, ruleBoundary);
    this.logger.log(`[AI Design][${traceId}] design rules final score=${designRuleReport.score} issues=${designRuleReport.issues.length}`);
    const finalExplanationIssues = checkExplanationGraphicClaims(extractAiText(result.messages), currentDocument);
    if (finalExplanationIssues.length) {
      this.logger.warn(`[AI Design][${traceId}] explanation still names graphics missing from the document after the repair pass: ${finalExplanationIssues.map((i) => i.message).join(' | ')}`);
    }

    const lastMessage = result.messages[result.messages.length - 1];
    if (!(lastMessage instanceof AIMessage)) {
      throw new Error('Design document agent did not return a final AI message.');
    }
    const content = lastMessage.content;
    const rawText = typeof content === 'string'
      ? content.trim()
      : Array.isArray(content)
        ? content
            .filter((part: any) => typeof part === 'object' && part !== null && 'text' in part)
            .map((part: any) => part.text)
            .join('')
            .trim()
        : '';
    // Some models finish the tool calls and then return no closing text. The
    // document is already built and validated, so keep it with a plain summary.
    const text = rawText || '已按参考图完成设计。';
    if (!rawText) this.logger.warn(`[AI Design][${traceId}] model returned an empty final message; using the default summary.`);

    const toolResults = result.messages
      .filter((message) => message instanceof ToolMessage)
      .map((message: ToolMessage) => ({
        name: message.name,
        content: typeof message.content === 'string' ? message.content : JSON.stringify(message.content),
      }));
    for (const toolResult of toolResults) {
      if (toolResult.name !== 'generate_jersey_badge') continue;
      try {
        const parsed = JSON.parse(toolResult.content);
        if (typeof parsed.assetId === 'string') {
          const asset = this.designTools.consumeGeneratedAsset(parsed.assetId);
          if (asset) generatedAssets.push(asset);
        }
      } catch {
        this.logger.warn('Could not resolve generated badge asset from v2 tool result.');
      }
    }

    const v2 = this.designState.parseDocumentV2(currentDocument);
    const legacyPanelImages = v2.layers.overlays
      .filter((item) => item.type === 'image' || item.type === 'svg')
      .filter((item) => ['FRONT_BODY', 'BACK_BODY', 'LEFT_SLEEVE', 'RIGHT_SLEEVE', 'COLLAR'].includes(item.regionId))
      .map((item) => ({
        id: item.id,
        regionId: item.regionId as 'FRONT_BODY' | 'BACK_BODY' | 'LEFT_SLEEVE' | 'RIGHT_SLEEVE' | 'COLLAR',
        assetUrl: item.asset.url,
        prompt: '',
        fit: item.type === 'image' ? item.fit : 'cover' as const,
        position: item.position,
        rotation: item.rotation,
        opacity: item.opacity,
        zIndex: item.zIndex,
      }));
    const legacyPanelOverlays = v2.layers.overlays.flatMap((item) => {
      if (item.type !== 'shape' || item.shape !== 'polygon' || !item.points || !item.fill) return [];
      // The V1 projection only knows the jersey regions; other templates (pant legs) live in V2 only.
      if (!['FRONT_BODY', 'BACK_BODY', 'LEFT_SLEEVE', 'RIGHT_SLEEVE', 'COLLAR'].includes(item.regionId)) return [];
      return [{
        id: item.id,
        regionId: item.regionId as 'FRONT_BODY' | 'BACK_BODY' | 'COLLAR' | 'LEFT_SLEEVE' | 'RIGHT_SLEEVE',
        fill: item.fill,
        stroke: item.stroke,
        strokeWidth: item.strokeWidth,
        description: item.description || 'Editable vector overlay',
        opacity: item.opacity,
        rotation: item.rotation,
        zIndex: item.zIndex,
        points: item.points.map((point) => ({
          x: item.position.x + point.x * item.position.width,
          y: item.position.y + point.y * item.position.height,
        })),
      }];
    });
    const collarTemplateShape = v2.layers.overlays.find(
      (item) => item.type === 'template-shape' && item.regionId === 'COLLAR',
    );
    const legacyRegionLayers = collarTemplateShape && collarTemplateShape.type === 'template-shape'
      ? [{
          regionId: 'COLLAR' as const,
          layers: [{ id: collarTemplateShape.id, fill: collarTemplateShape.fill, scale: 1 as const }],
        }]
      : [];
    const legacyDocument = this.designState.parseDocument({
      schemaVersion: 1,
      template: v2.template,
      coordinateSpace: 'template-viewBox',
      layers: {
        colorControls: v2.layers.colorControls,
        regionLayers: legacyRegionLayers,
        panelOverlays: legacyPanelOverlays,
        panelImages: legacyPanelImages,
        patterns: v2.layers.patterns,
        decals: v2.layers.decals,
        texts: v2.layers.texts,
      },
      metadata: {
        explanation: v2.metadata.explanation || text,
        colorsRationale: v2.metadata.colorsRationale,
      },
    });

    this.logger.log(`[AI Design][${traceId}] DONE Agent v2 execution total=${Date.now() - agentStartedAt}ms modelRounds=${modelRound} toolCalls=${toolResults.length}`);
    return {
      text,
      toolResults,
      generatedAssets,
      designDocument: legacyDocument,
      designDocumentV2: v2,
      designRuleReport,
    };
  }

  /**
   * Creates one visual design concept before any garment geometry is changed.
   * Image generation is intentionally handled by AiService.
   */
  async generateConceptPlan(
    userPrompt: string,
    productType: string,
    primaryText?: string,
  ) {
    const systemPrompt = [
      'You are a senior sportswear creative director and jersey designer.',
      'Analyze the customer brief and propose exactly ONE strong jersey design concept.',
      'Do not generate SVG, code, or final editable garment coordinates.',
      'Provide one concise designDirection label of no more than 60 characters (prefer 2-6 words), with a distinctive visual language, panel composition, and visual focal point.',
      'Keep every JSON field concise and within these limits: brief.theme <= 160 characters; brief.audience <= 100; concept.visualFocalPoint <= 200; concept.tagline <= 80; concept.designDirection <= 80; palette[].usage <= 100; visualLanguage[] <= 80; panelIdeas[] and graphicIdeas[] <= 160 characters each. Do not add explanations outside the JSON.',
      'Translate abstract emotions into concrete garment design decisions.',
      'Provide 2-4 colors with exact hex values, 2-6 visual-language keywords, 2-5 panel ideas, and 1-4 graphic ideas.',
      'The imagePrompt must be in English and describe a complete photorealistic product mockup showing BOTH front and back of the same jersey, isolated on a clean neutral studio background.',
      'The two views must show the same garment design and matching colors. Use a consistent camera, lighting, garment silhouette, and composition.',
      'Do not render readable text, numbers, logos, watermarks, people, mannequins, shorts, or extra products. Leave clean areas where typography and emblems can be added later as editable elements.',
      'Avoid vague concepts. Specify where the major color blocks, diagonal cuts, stripes, shoulder details, side panels, and hem accents appear.',
      'Return JSON only with this exact structure: {"brief":{"theme":"...","audience":"...","keywords":["..."],"visualGoals":["..."],"requiredTexts":["..."]},"concepts":[{"name":"...","designDirection":"...","visualFocalPoint":"...","tagline":"...","designPhilosophy":"...","palette":[{"name":"...","hex":"#112233","usage":"..."}],"visualLanguage":["..."],"panelIdeas":["..."],"graphicIdeas":["..."],"imagePrompt":"..."}]}',
      'The concept must be suitable for an actual team sports jersey, visually coherent, commercially plausible, and easy to translate into editable SVG overlays.',
    ].join('\n');

    const humanPrompt = [
      'Customer request:',
      userPrompt,
      'Product type: ' + productType + '.',
      primaryText ? 'Required team text: ' + primaryText + '.' : '',
      'Create one cohesive design direction that the customer can review and choose.',
    ].filter(Boolean).join('\n');

    const response = await this.modelProvider.createChatModel().invoke([
      new SystemMessage(systemPrompt),
      new HumanMessage(humanPrompt),
    ]);

    const rawContent = response.content;
    const responseText = typeof rawContent === 'string'
      ? rawContent
      : Array.isArray(rawContent)
        ? rawContent
            .filter((part: any) => typeof part === 'object' && part !== null && 'text' in part)
            .map((part: any) => part.text)
            .join('')
        : '';

    const jsonText = this.extractFirstJsonObject(responseText.trim());
    if (!jsonText) {
      throw new Error('Concept planner did not return a JSON object.');
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(jsonText);
    } catch (firstError) {
      // Some model responses use JavaScript-style trailing commas even when
      // explicitly asked for JSON. Remove only commas outside strings that
      // appear immediately before a closing object/array delimiter.
      const repairedJson = this.removeTrailingCommas(jsonText);
      try {
        parsedJson = JSON.parse(repairedJson);
        this.logger.warn(
          'Concept planner JSON parsed after removing trailing commas.',
        );
      } catch (repairError) {
        this.logger.error(
          'Concept planner returned invalid JSON. ' +
            `First parse: ${firstError instanceof Error ? firstError.message : String(firstError)}; ` +
            `Repair parse: ${repairError instanceof Error ? repairError.message : String(repairError)}; ` +
            `Response preview: ${jsonText.slice(0, 2500)}`,
        );
        throw new Error('概念方案模型返回了无效 JSON，请重试。');
      }
    }

    const validation = JerseyConceptPlanSchema.safeParse(parsedJson);
    if (!validation.success) {
      this.logger.error(
        'Concept planner output failed schema validation: ' +
          JSON.stringify(validation.error.issues),
      );
      throw new Error(
        '概念方案字段校验失败：' +
          validation.error.issues
            .map((issue) => `${issue.path.join('.')} - ${issue.message}`)
            .join('; '),
      );
    }

    const plan = validation.data;
    // requiredTexts is optional in the model response, but preserve the
    // explicit team text supplied by the customer even when the model omits it.
    if (primaryText?.trim()) {
      const requiredText = primaryText.trim().slice(0, 40);
      if (!plan.brief.requiredTexts.includes(requiredText)) {
        plan.brief.requiredTexts = [
          requiredText,
          ...plan.brief.requiredTexts,
        ].slice(0, 8);
      }
    }

    return plan;
  }

  private removeTrailingCommas(text: string): string {
    let result = '';
    let inString = false;
    let escaped = false;

    for (let index = 0; index < text.length; index += 1) {
      const char = text[index];

      if (inString) {
        result += char;
        if (escaped) {
          escaped = false;
        } else if (char === '\\\\') {
          escaped = true;
        } else if (char === '"') {
          inString = false;
        }
        continue;
      }

      if (char === '"') {
        inString = true;
        result += char;
        continue;
      }

      if (char === ',') {
        let nextIndex = index + 1;
        while (nextIndex < text.length && /\\s/.test(text[nextIndex])) {
          nextIndex += 1;
        }
        if (text[nextIndex] === '}' || text[nextIndex] === ']') {
          continue;
        }
      }

      result += char;
    }

    return result;
  }

  private extractFirstJsonObject(text: string): string | null {
    const start = text.indexOf('{');
    if (start < 0) return null;

    let depth = 0;
    let inString = false;
    let escaped = false;

    for (let index = start; index < text.length; index += 1) {
      const char = text[index];
      if (escaped) {
        escaped = false;
        continue;
      }
      if (char.charCodeAt(0) === 92) {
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
      if (depth === 0) return text.slice(start, index + 1);
    }
    return null;
  }

}
