import { Injectable } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { tool } from 'langchain';
import { z } from 'zod';
import { JerseyDesignStateService } from '../jersey-design-state.service';
import type { JerseyDesignDocument } from '../schemas/jersey-design-document.schema';
import { PanelOverlayV2Schema, VisualDesignSystemSchema } from '../schemas/jersey-design-document-v2.schema';
import type { JerseyDesignDocumentV2 } from '../schemas/jersey-design-document-v2.schema';
import {
  JerseyDecalToolSchema,
  JerseyDesignOutputSchema,
  JERSEY_LOGO_SLOT_IDS,
  JerseyTextToolSchema,
  RegionDecalToolSchema,
  RegionTextToolSchema,
} from '../schemas/jersey-design.schema';
import { ImageGenerationService } from '../../image-generation/image-generation.service';
import type { GeneratedDesignAsset } from './jersey-design.tools';
import {
  formatDesignRuleIssues,
  validateDesignDocumentV2,
  type DesignRuleBoundary,
} from '../rules/design-rules';
import { GarmentGraphicsService } from '../graphics/garment-graphics.service';
import { GRAPHIC_ANCHORS, GraphicSpecSchema } from '../graphics/garment-graphics';
import { getTemplateGraphicsProfile } from '../graphics/template-profiles';
import { summarizeDesignDocument, type DesignSummaryOptions } from '../edit/design-summary';

/**
 * Model patches arrive loosely typed (Zhipu sometimes serializes the object or
 * numbers as strings). Returns only the fields to change; id is never patchable;
 * null means "unset this optional field".
 */
function parseLayerPatch(patch: unknown): Record<string, unknown> {
  let value = patch;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      throw new Error('patch must be a JSON object containing only the fields to change.');
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('patch must be an object containing only the fields to change.');
  }
  const out: Record<string, unknown> = {};
  const colorKey = /(color|fill|stroke)$/i;
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (key === 'id') continue;
    if (item === null) out[key] = undefined;
    else if (typeof item === 'string' && colorKey.test(key)) out[key] = /^[0-9a-fA-F]{6}$/.test(item) ? `#${item}` : item;
    else if (typeof item === 'string' && /^-?(?:\d+\.?\d*|\.\d+)$/.test(item.trim()) && !/text|prompt|idea|role|keyword|id$/i.test(key)) out[key] = Number(item);
    else out[key] = item;
  }
  if (!Object.keys(out).length) throw new Error('patch is empty: pass only the fields to change.');
  return out;
}

function mergeLayer<T extends object>(existing: T, changes: Record<string, unknown>, id: string): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...existing, ...changes, id };
  for (const key of Object.keys(merged)) if (merged[key] === undefined) delete merged[key];
  return merged;
}

export interface JerseyDesignToolContextV2 {
  getDocument(): JerseyDesignDocumentV2;
  setDocument(document: JerseyDesignDocumentV2): void;
  allowedPhysicalRegionIds: string[];
  addGeneratedAsset(asset: GeneratedDesignAsset): void;
  /** Template product type; enables the parametric add_graphic tool. */
  productType?: string;
  /** Enables the deterministic check_design_rules tool when provided. */
  ruleContext?: { boundary: DesignRuleBoundary };
  /** Regions that accept free text / decals (allowedOperations text / decal). */
  textRegionIds?: string[];
  decalRegionIds?: string[];
  /**
   * Conversational edits: adds get_design_summary and the patch tools
   * update_graphic / update_text / update_decal. Off for full designs.
   */
  enableEditTools?: boolean;
  /** Layers the previous chat turn touched (shown in get_design_summary). */
  focusLayerIds?: string[];
  summaryOptions?: DesignSummaryOptions;
}

export interface JerseyDesignToolContext {
  getDocument(): JerseyDesignDocument;
  setDocument(document: JerseyDesignDocument): void;
  allowedPhysicalRegionIds: string[];
}

/**
 * Creates request-scoped LangChain tools. Each tool closes over the context
 * created for one Agent invocation; no mutable design state is stored on this
 * singleton provider, so concurrent users cannot overwrite each other's work.
 */
@Injectable()
export class JerseyDesignStateTools {
  constructor(
    private readonly state: JerseyDesignStateService,
    private readonly imageGeneration: ImageGenerationService,
    private readonly graphics: GarmentGraphicsService,
  ) {}

  getLangChainTools(context: JerseyDesignToolContext) {
    const getState = tool(
      async () => JSON.stringify(context.getDocument()),
      {
        name: 'get_design_state',
        description: 'Read the current editable jersey design document before making changes. Use this to inspect existing colors and layers; never assume the design starts empty.',
        schema: z.object({}),
      },
    );

    const setColor = tool(
      async ({ regionId, color }) => {
        const next = this.state.setRegionColor(context.getDocument(), regionId, color, context.allowedPhysicalRegionIds);
        context.setDocument(next);
        return JSON.stringify({ updated: true, regionId, color });
      },
      {
        name: 'set_region_color',
        description: 'Set the solid base color of one EXISTING physical SVG garment region by its exact region ID returned by get_jersey_boundary, such as FRONT_BODY, BACK_BODY, LEFT_SLEEVE, RIGHT_SLEEVE or COLLAR. This writes an editable region color; never use COLOUR_* IDs here and never generate an image for a solid fill. Do not invent IDs.',
        schema: z.object({
          regionId: z.string().min(1).max(80),
          color: z.string().regex(/^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/),
        }),
      },
    );

    const addOverlay = tool(
      async ({ id, regionId, fill, description, points }) => {
        const overlay = { id, regionId, fill, description, points };
        const next = this.state.upsertPanelOverlay(context.getDocument(), overlay);
        context.setDocument(next);
        return JSON.stringify({ updated: true, layerId: id, regionId });
      },
      {
        name: 'add_panel_overlay',
        description: 'Add or replace an editable geometric color panel on FRONT_BODY or BACK_BODY. Points are normalized to that physical region bounding box (0..1). Use 3-32 points and a stable lowercase layer ID. This is for large non-repeating graphics such as diagonal chest bands, not all-over textures.',
        schema: z.object({
          id: z.string().min(1).max(40).regex(/^[a-z0-9_-]+$/),
          regionId: z.enum(['FRONT_BODY', 'BACK_BODY']),
          fill: z.string().regex(/^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/),
          description: z.string().min(1).max(240),
          points: z.array(z.object({
            x: z.number().min(0).max(1),
            y: z.number().min(0).max(1),
          })).min(3).max(32),
        }),
      },
    );

    const removeLayer = tool(
      async ({ layerId }) => {
        const next = this.state.removeLayer(context.getDocument(), layerId);
        context.setDocument(next);
        return JSON.stringify({ removed: true, layerId });
      },
      {
        name: 'remove_design_layer',
        description: 'Remove an existing panel overlay, text, pattern or decal by its exact stable layer ID. Read get_design_state first and do not guess IDs.',
        schema: z.object({ layerId: z.string().min(1).max(40) }),
      },
    );


    const addText = tool(
      async ({ id, text, targetPathId, targetRegion, x, y, fill, fontFamily, fontSize, isCurved, curveValue }) => {
        const expectedRegion = ['PLAYER_NAME', 'NUMBER_BACK'].includes(targetPathId)
          ? 'BACK_BODY'
          : 'FRONT_BODY';
        if (targetRegion !== expectedRegion) {
          throw new Error(
            `Text anchor ${targetPathId} must be placed relative to ${expectedRegion}, not ${targetRegion}.`,
          );
        }
        const next = this.state.upsertText(context.getDocument(), {
          id, text, targetPathId, targetRegion, x, y, fill, fontFamily, fontSize, isCurved, curveValue,
        });
        context.setDocument(next);
        return JSON.stringify({ updated: true, layerId: id, targetPathId, targetRegion, x, y });
      },
      {
        name: 'add_text',
        description: 'Add or update editable text. targetPathId describes the text purpose only. targetRegion MUST be FRONT_BODY for TEAM_NAME/NUMBER_FRONT or BACK_BODY for PLAYER_NAME/NUMBER_BACK. x and y are normalized center coordinates (0..1) inside that physical body region bounding box. Use get_jersey_boundary to inspect real FRONT_BODY/BACK_BODY bounds before choosing the position; never position text from text-path bounds or the whole canvas.',
        schema: z.object({
          id: z.string().min(1).max(40).regex(/^[a-z0-9_-]+$/),
          text: z.string().min(1).max(40),
          targetPathId: z.enum(['TEAM_NAME', 'NUMBER_FRONT', 'PLAYER_NAME', 'NUMBER_BACK']),
          targetRegion: z.enum(['FRONT_BODY', 'BACK_BODY']),
          x: z.number().min(0).max(1),
          y: z.number().min(0).max(1),
          fill: z.string().regex(/^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/),
          fontFamily: z.enum(['American Captain', 'Athletic', 'Komikazoom', 'Hardsign', 'summber-bike']).optional(),
          fontSize: z.number().positive().max(500),
          isCurved: z.boolean(),
          curveValue: z.number(),
        }),
      },
    );

    const addPattern = tool(
      async (pattern) => {
        const next = this.state.upsertPattern(context.getDocument(), pattern);
        context.setDocument(next);
        return JSON.stringify({ updated: true, layerId: pattern.id, targetMode: pattern.targetMode });
      },
      {
        name: 'add_pattern',
        description: 'Add or update a repeating surface texture. Use this only for repeat motifs; large singular stripes or geometric bands must use add_panel_overlay. targetPartIds must be semantic physical region IDs, never COLOUR_* IDs.',
        schema: z.object({
          id: z.string().min(1).max(40).regex(/^[a-z0-9_-]+$/),
          source: z.enum(['preset', 'generated_svg']),
          patternId: z.string().optional(),
          libraryKeyword: z.string().max(100).optional(),
          brief: z.string().min(1).max(120),
          designIdea: z.string().max(500).optional(),
          targetMode: z.enum(['all', 'parts']),
          targetPartIds: z.array(z.string().min(1)).max(12),
          scale: z.number().positive().max(10),
          angle: z.number().min(-360).max(360),
          opacity: z.number().min(0).max(1),
          offsetX: z.number().min(-200).max(200).optional(),
          offsetY: z.number().min(-200).max(200).optional(),
          patternColor: z.string().regex(/^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/).optional(),
          bgColorMode: z.string().max(64).optional(),
        }),
      },
    );

    const addDecal = tool(
      async (decal) => {
        const next = this.state.upsertDecal(context.getDocument(), decal);
        context.setDocument(next);
        return JSON.stringify({ updated: true, layerId: decal.id, targetSlotId: decal.targetSlotId });
      },
      {
        name: 'add_decal',
        description: 'Add or update a badge, emblem or sponsor decal specification. Use an exact image slot ID returned by get_jersey_boundary; do not invent coordinates.',
        schema: z.object({
          id: z.string().min(1).max(40).regex(/^[a-z0-9_-]+$/),
          role: z.string().min(1).max(64),
          targetSlotId: z.enum(['LOGO_TEAM', 'LOGO_TOP_LEFT', 'LOGO_TOP_RIGHT', 'LOGO_BACK', 'LOGO_BOTTOM']),
          libraryKeyword: z.string().max(100).optional(),
          designIdea: z.string().max(500),
          imagenPrompt: z.string().min(1).max(1000),
          scale: z.number().positive().max(5),
          removeBackground: z.boolean().default(false),
        }),
      },
    );


    return [getState, setColor, addOverlay, addText, addPattern, addDecal, removeLayer];
  }

  /**
   * V2 tools mutate the unified document. Images, SVGs, vector shapes and
   * template-derived shapes all share add_panel_overlay; the asset generator
   * can attach a persisted URL to an image/SVG overlay before returning.
   */
  getLangChainToolsV2(context: JerseyDesignToolContextV2) {
    const getState = tool(
      async () => JSON.stringify(context.getDocument()),
      {
        name: 'get_design_state',
        description: 'Read the current v2 jersey design document and inspect all existing layers before changing it.',
        schema: z.object({}),
      },
    );

    const setVisualDesignSystem = tool(
      async ({ visualDesignSystem }) => {
        const next = this.state.setVisualDesignSystemV2(
          context.getDocument(),
          visualDesignSystem,
        );
        context.setDocument(next);
        return JSON.stringify({
          updated: true,
          styleDirection: visualDesignSystem.styleDirection,
          paletteColors: visualDesignSystem.palette.length,
          visualMotifs: visualDesignSystem.visualMotifs.map((motif) => motif.id),
        });
      },
      {
        name: 'set_visual_design_system',
        description: [
          'Establish the shared creative direction for the WHOLE jersey before creating individual panel layers.',
          'This is a flexible design brief, not a fixed template: choose the palette, visual motifs and typography that best express the customer request.',
          'For each motif, describe its distinct front and back expression so both views feel like one garment without being identical.',
          'The same motif may be subtle, partial, enlarged, rearranged or omitted on a region when its shape or typography needs require it.',
          'Do not force stripes, gradients, dots, geometry or any specific motif unless it genuinely suits the brief.',
          'After setting this system, use it as the reference for all region colors, overlays, patterns, decals and text. Update it if the creative direction materially changes.',
        ].join(' '),
        schema: z.object({ visualDesignSystem: VisualDesignSystemSchema }),
      },
    );

    const setColor = tool(
      async ({ regionId, color }) => {
        const next = this.state.setRegionColorV2(
          context.getDocument(), regionId, color, context.allowedPhysicalRegionIds,
        );
        context.setDocument(next);
        return JSON.stringify({ updated: true, regionId, color });
      },
      {
        name: 'set_region_color',
        description: 'Set the solid base color of an existing physical SVG region. Use exact region IDs from get_jersey_boundary, never COLOUR_* IDs.',
        schema: z.object({
          regionId: z.string().min(1).max(80),
          color: z.string().regex(/^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/),
        }),
      },
    );

    const addOverlay = tool(
      async (overlay) => {
        if (!context.allowedPhysicalRegionIds.includes(overlay.regionId)) {
          throw new Error(`Unknown physical garment region "${overlay.regionId}".`);
        }
        if (overlay.type === 'template-shape' && !context.allowedPhysicalRegionIds.includes(overlay.sourceRegionId)) {
          throw new Error(`Unknown template source region "${overlay.sourceRegionId}".`);
        }
        const next = this.state.upsertOverlayV2(context.getDocument(), overlay);
        context.setDocument(next);
        return JSON.stringify({
          updated: true,
          layerId: overlay.id,
          regionId: overlay.regionId,
          type: overlay.type,
        });
      },
      {
        name: 'add_panel_overlay',
        description: [
          'Add or replace one surface layer on an existing physical garment region.',
          'Supported content types: image (persisted asset URL), svg (persisted SVG URL), shape (editable polygon/path), template-shape (reuse an existing SVG region shape, such as the collar).',
          'Every overlay is clipped to regionId and positioned in region-normalized coordinates. Multiple overlays may coexist on one region.',
          'Use image/svg for generated artwork assets, shape for precise editable geometry, and template-shape only when reusing a real template path. Never create or modify garment geometry.',
        ].join(' '),
        schema: PanelOverlayV2Schema,
      },
    );

    const generatePanelOverlay = tool(
      async ({ id, regionId, prompt, aspectRatio, position, fit, rotation, opacity, zIndex }) => {
        if (!context.allowedPhysicalRegionIds.includes(regionId)) {
          throw new Error(`Unknown physical garment region "${regionId}".`);
        }
        // Generated artwork is laid on a garment panel: it must be opaque and
        // fill the canvas (models sometimes paint a fake transparency grid).
        const fullBleed = `${prompt.trim()} Opaque full-bleed artwork filling the whole canvas edge to edge on a solid colored background; no transparency, no checkerboard pattern, no white border or margin, no garment shape.`;
        const dataUrl = await this.imageGeneration.generateImage(fullBleed, aspectRatio);
        const mimeType = dataUrl.match(/^data:([^;]+);base64,/)?.[1] || 'image/png';
        const assetId = randomUUID();
        context.addGeneratedAsset({ id: assetId, dataUrl, mimeType, prompt });
        const overlay = {
          id,
          type: 'image' as const,
          regionId,
          asset: { url: `generated://${assetId}`, mimeType },
          position,
          fit,
          rotation,
          opacity,
          zIndex,
        };
        const next = this.state.upsertOverlayV2(context.getDocument(), overlay);
        context.setDocument(next);
        return JSON.stringify({ created: true, layerId: id, regionId, assetId, mimeType });
      },
      {
        name: 'generate_panel_overlay',
        description: [
          'Generate a single piece of panel surface artwork and immediately add it as an image Overlay to the design document.',
          'The image must contain surface artwork only, never a jersey mockup, garment silhouette, text, team name, player name or number.',
          'Use for complex artwork that cannot be expressed cleanly as editable vector geometry or a repeating pattern.',
          'The generated image is clipped to the selected existing template region; position uses normalized region coordinates.',
          'Use different IDs for independent layers. Do not generate an image for a plain color fill.',
        ].join(' '),
        schema: z.object({
          id: z.string().min(1).max(40).regex(/^[a-z0-9_-]+$/),
          regionId: z.string().min(1).max(80),
          prompt: z.string().min(20).max(1800),
          aspectRatio: z.enum(['1:1', '3:2', '2:3', '16:9', '9:16']).default('3:2'),
          position: z.object({
            x: z.number().min(0).max(1),
            y: z.number().min(0).max(1),
            width: z.number().positive().max(2),
            height: z.number().positive().max(2),
          }),
          fit: z.enum(['contain', 'cover', 'stretch']).default('cover'),
          rotation: z.number().min(-360).max(360).default(0),
          opacity: z.number().min(0).max(1).default(1),
          zIndex: z.number().int().min(-1000).max(1000).default(0),
        }),
      },
    );

    // Jersey-style templates keep the exact text-path / logo-slot tools the
    // jersey Agent has always used; other templates (shorts...) place text
    // and decals by region.
    const profile = context.productType ? getTemplateGraphicsProfile(context.productType) : null;
    const regionPlacement = profile?.promptKind === 'generic';
    const lowerGarment = Boolean(profile?.seamLines);
    const textRegionIds = context.textRegionIds || [];
    const decalRegionIds = context.decalRegionIds || [];

    const jerseyText = tool(
      async (textLayer) => {
        const expectedRegion = ['PLAYER_NAME', 'NUMBER_BACK'].includes(textLayer.targetPathId)
          ? 'BACK_BODY'
          : 'FRONT_BODY';
        if (textLayer.targetRegion && textLayer.targetRegion !== expectedRegion) {
          throw new Error(`Text anchor ${textLayer.targetPathId} must use ${expectedRegion} coordinates.`);
        }
        const next = this.state.upsertTextV2(context.getDocument(), {
          ...textLayer,
          targetRegion: textLayer.targetRegion || expectedRegion,
        });
        context.setDocument(next);
        return JSON.stringify({ updated: true, layerId: textLayer.id, targetPathId: textLayer.targetPathId });
      },
      {
        name: 'add_text',
        description: 'Add or update editable jersey typography. Coordinates x/y are normalized center coordinates inside targetRegion. Team name/front number use FRONT_BODY; player name/back number use BACK_BODY.',
        schema: JerseyTextToolSchema.extend({
          id: z.string().min(1).max(40).regex(/^[a-z0-9_-]+$/),
        }),
      },
    );

    const regionText = tool(
      (textLayer) => {
        if (!textRegionIds.includes(textLayer.targetRegion)) {
          throw new Error(`Region "${textLayer.targetRegion}" does not accept text. Use one of: ${textRegionIds.join(', ') || 'none'}.`);
        }
        const next = this.state.upsertTextV2(context.getDocument(), { ...textLayer, targetPathId: 'CUSTOM' });
        context.setDocument(next);
        return JSON.stringify({ updated: true, layerId: textLayer.id, targetRegion: textLayer.targetRegion, x: textLayer.x, y: textLayer.y });
      },
      {
        name: 'add_text',
        description: 'Add or update editable text (e.g. a leg number or a short wordmark). targetRegion = a region that accepts text (' + (textRegionIds.join(', ') || 'none') + '); x/y = normalized centre inside that region bounding box (0..1). Keep it small and clear of stripes and panels. Re-call with the same id to adjust.',
        schema: RegionTextToolSchema.extend({
          id: z.string().min(1).max(40).regex(/^[a-z0-9_-]+$/),
        }),
      },
    );
    const addText = (regionPlacement ? regionText : jerseyText) as typeof jerseyText;

    const addPattern = tool(
      async (pattern) => {
        const invalid = pattern.targetPartIds.filter((id) => !context.allowedPhysicalRegionIds.includes(id));
        if (invalid.length) throw new Error(`Unknown pattern target regions: ${invalid.join(', ')}`);
        const next = this.state.upsertPatternV2(context.getDocument(), pattern);
        context.setDocument(next);
        return JSON.stringify({ updated: true, layerId: pattern.id });
      },
      {
        name: 'add_pattern',
        description: 'Add or update a repeating surface texture. Use only for repeat motifs; use add_panel_overlay for singular artwork, stripes or geometric shapes.',
        schema: JerseyDesignOutputSchema.shape.patterns.element.extend({
          id: z.string().min(1).max(40).regex(/^[a-z0-9_-]+$/),
        }),
      },
    );

    const jerseyDecal = tool(
      async (decal) => {
        if (decal.targetSlotId) {
          if (!(JERSEY_LOGO_SLOT_IDS as readonly string[]).includes(decal.targetSlotId)) {
            throw new Error(`Unknown logo slot "${decal.targetSlotId}". Use one of: ${JERSEY_LOGO_SLOT_IDS.join(', ')}.`);
          }
          // Slot wins: drop any free-position fields so a mixed call does not store stale coordinates.
          decal.targetRegion = undefined;
          decal.x = undefined;
          decal.y = undefined;
        } else if (decal.targetRegion !== undefined || decal.x !== undefined || decal.y !== undefined) {
          if (!decal.targetRegion || !decalRegionIds.includes(decal.targetRegion) || decal.x === undefined || decal.y === undefined) {
            throw new Error(
              `Free position needs targetRegion (one of: ${decalRegionIds.join(', ') || 'none'}) plus x and y (0..1). `
              + `Or use targetSlotId instead: ${JERSEY_LOGO_SLOT_IDS.join(', ')}.`,
            );
          }
        } else {
          throw new Error(
            `Set targetSlotId to one of the real logo slots (${JERSEY_LOGO_SLOT_IDS.join(', ')}; prefer this), `
            + `or — only when none of them fit — targetRegion (${decalRegionIds.join(', ') || 'none'}) plus x and y (0..1) for a free position.`,
          );
        }
        const next = this.state.upsertDecalV2(context.getDocument(), decal);
        context.setDocument(next);
        return JSON.stringify({ updated: true, layerId: decal.id, targetSlotId: decal.targetSlotId, targetRegion: decal.targetRegion, x: decal.x, y: decal.y });
      },
      {
        name: 'add_decal',
        description: [
          'Add or update an independent team badge, crest or sponsor decal specification. Keep it separate from panel surface artwork.',
          'PREFER targetSlotId: a real, pre-vetted logo slot (one of ' + JERSEY_LOGO_SLOT_IDS.join(', ') + ') returned by get_jersey_boundary; do not invent coordinates for these.',
          'Only when the customer asks for a position no slot covers (e.g. "front body lower right corner"), fall back to free placement instead: set targetRegion to ' + (decalRegionIds.join(', ') || 'none') + ' and x/y = normalized centre inside that region\'s real bounds (0..1, from get_jersey_boundary) — never both targetSlotId and targetRegion on the same call. Keep a free-positioned decal clear of the typography zone (team name/number) and away from the collar/seam curves.',
        ].join(' '),
        schema: JerseyDecalToolSchema.extend({
          id: z.string().min(1).max(40).regex(/^[a-z0-9_-]+$/),
        }),
      },
    );

    const regionDecal = tool(
      (decal) => {
        if (!decalRegionIds.includes(decal.targetRegion)) {
          throw new Error(`Region "${decal.targetRegion}" does not accept decals. Use one of: ${decalRegionIds.join(', ') || 'none'}.`);
        }
        const next = this.state.upsertDecalV2(context.getDocument(), decal);
        context.setDocument(next);
        return JSON.stringify({ updated: true, layerId: decal.id, targetRegion: decal.targetRegion, x: decal.x, y: decal.y });
      },
      {
        name: 'add_decal',
        description: 'Add or update an independent team badge / crest decal specification. This template has no logo slots: place it by region (' + (decalRegionIds.join(', ') || 'none') + ') with x/y = normalized centre inside that region (0..1); scale 0.2-0.5 keeps it small. Keep it separate from panel surface artwork.',
        schema: RegionDecalToolSchema.extend({
          id: z.string().min(1).max(40).regex(/^[a-z0-9_-]+$/),
        }),
      },
    );
    const addDecal = (regionPlacement ? regionDecal : jerseyDecal) as typeof jerseyDecal;

    const removeLayer = tool(
      async ({ layerId }) => {
        const before = context.getDocument();
        const graphic = before.layers.graphics.find((item) => item.id === layerId);
        const directMatches = {
          graphics: before.layers.graphics.filter((item) => item.id === layerId).length,
          overlays: before.layers.overlays.filter((item) => item.id === layerId).length,
          patterns: before.layers.patterns.filter((item) => item.id === layerId).length,
          decals: before.layers.decals.filter((item) => item.id === layerId).length,
          texts: before.layers.texts.filter((item) => item.id === layerId).length,
        };
        const groupedOverlays = graphic
          ? before.layers.overlays.filter((item) => item.groupId === layerId).map((item) => item.id)
          : [];
        const directCount = Object.values(directMatches).reduce((sum, count) => sum + count, 0);
        if (directCount === 0) {
          const availableIds = [
            ...before.layers.graphics.map((item) => item.id),
            ...before.layers.overlays.map((item) => item.id),
            ...before.layers.patterns.map((item) => item.id),
            ...before.layers.decals.map((item) => item.id),
            ...before.layers.texts.map((item) => item.id),
          ];
          throw new Error(`Layer "${layerId}" was not found. No design layer was removed. Available IDs: ${availableIds.join(', ') || '(none)'}.`);
        }

        const next = this.state.removeLayerV2(before, layerId);
        const removed = {
          graphics: before.layers.graphics.length - next.layers.graphics.length,
          overlays: before.layers.overlays.length - next.layers.overlays.length,
          patterns: before.layers.patterns.length - next.layers.patterns.length,
          decals: before.layers.decals.length - next.layers.decals.length,
          texts: before.layers.texts.length - next.layers.texts.length,
        };
        const removedCount = Object.values(removed).reduce((sum, count) => sum + count, 0);
        if (removedCount === 0) {
          throw new Error(`Layer "${layerId}" was found but the document did not change. No deletion was reported as successful.`);
        }
        context.setDocument(next);
        return JSON.stringify({
          removed: true,
          layerId,
          removedCounts: removed,
          removedGroupedOverlayIds: groupedOverlays,
          scope: graphic ? 'graphic-and-its-own-overlays' : 'exact-layer-only',
        });
      },
      {
        name: 'remove_design_layer',
        description: 'Remove exactly one existing layer by its exact stable ID. Read get_design_state first. If the ID is not present, the tool fails and changes nothing. Deleting a graphic also deletes only overlays whose groupId equals that graphic ID; report the returned affected layer IDs and never assume unrelated layers were removed.',
        schema: z.object({ layerId: z.string().min(1).max(64) }),
      },
    );

    const checkDesignRules = tool(
      async () => {
        if (!context.ruleContext) {
          return JSON.stringify({ available: false });
        }
        const report = validateDesignDocumentV2(context.getDocument(), context.ruleContext.boundary);
        return JSON.stringify({
          score: report.score,
          passed: report.passed,
          issueCount: report.issues.length,
          issues: formatDesignRuleIssues(report),
        });
      },
      {
        name: 'check_design_rules',
        description: [
          'Run deterministic quality checks on the garment surface design: palette size and drift, front/back motif continuity, clutter and invisible layers.',
          'Call it once after the main layers exist and again after fixing. Resolve every ERROR; resolve WARNINGS unless they are a deliberate design choice.',
        ].join(' '),
        schema: z.object({}),
      },
    );

    const addGraphic = tool(
      async (input) => {
        if (!context.productType) throw new Error('add_graphic is unavailable: template product type unknown.');
        if (!context.allowedPhysicalRegionIds.includes(input.regionId)) {
          throw new Error(`Unknown physical garment region "${input.regionId}".`);
        }
        const spec = GraphicSpecSchema.parse(input);
        const rendered = await this.graphics.render(context.productType, spec);
        const next = this.state.upsertGraphicV2(context.getDocument(), spec, rendered.overlays);
        context.setDocument(next);
        return JSON.stringify({
          updated: true,
          graphicId: spec.id,
          primitive: spec.primitive,
          regions: rendered.regions,
          overlayCount: rendered.overlays.length,
          notes: rendered.notes,
        });
      },
      {
        name: 'add_graphic',
        description: [
          'PREFERRED way to create stripes, sashes, diagonal cuts, side panels and hem bands. You choose the primitive and parameters; the backend computes exact clean geometry from the real garment outline.',
          'Calling again with the same id REPLACES that graphic (use it to adjust: "denser stripes" = same id with a higher count). remove_design_layer with the id removes it everywhere.',
          'Coordinates are viewer perspective of the panel. Anchors: ' + GRAPHIC_ANCHORS.join(', ') + '.',
          'Primitives:',
          'sash = one bold band between two anchors (default left-shoulder -> right-hem), width 0.08-0.25 (default 0.16), taper >0 (0.3-0.7) narrows it to a sharp blade toward the "to" end, taper <0 (-0.3 to -0.6) widens it toward the "to" end instead (e.g. narrow near the shoulder/armpit, flaring wider toward the hem — a common real look, use it whenever the customer or reference shows the band changing width along its run rather than staying constant), accentLines 1-2 adds thin parallel lines in secondaryColor; curve 0.05-0.25 bends it into an arc/swoosh (>0 sags toward the hem, <0 bulges toward the shoulders), accent lines follow the curve.',
          'pinstripes = evenly spaced thin lines, count 5-15 (default 9), width 0.006-0.02 (default 0.012), angle 0 = vertical (use +-15..30 for speed), xStart/xEnd limit coverage. Use a subtle tone or low opacity so text stays readable.',
          'side-panel = vertical panel along each side seam from armpit (or chest/waist) to hem, width 0.04-0.2 (default 0.14), taper >0 widens toward hem, cut "angled" gives a sharp diagonal top, sides both/left/right; panelShape bow|flare|crescent|hourglass curves the inner edge (curve overrides the bend, e.g. 0.08); secondaryColor adds piping on its inner edge (edgeWidth, default 0.012), accentLines 2 = double piping following the curve.',
          'flank-sweep = bold diagonal band sweeping from one side seam (startAt armpit|chest|waist) inward down to the hem (the "斜跨侧带" look): width 0.045-0.16 band thickness (default 0.095), reach 0.3-0.85 = how far inward the band centre reaches at the hem as a fraction of body width (0.55 = just past the body centre), taper >0 widens toward the hem, cut "angled" slants the top edge, cut "pointed" opens the band from a sharp tip at the seam into full width instead of a blunt flat/angled cut (use when the customer says the top looks "平头"/blunt and wants it to taper to a point), curve -0.3..0.3 bows the band (>0 toward the body centre), sides left|right|both (use ONE side when only one flank has it; the back is described from its own viewer side), secondaryColor = fill of the outer wedge between the side seam and the band (e.g. white), count 1-40 fine fan / hatch lines radiating across that wedge from the lower side corner (default 12), accentLines 1-2 = thin piping along the band inner edge (secondaryColor). Use flank-sweep instead of side-panel when the band leaves the seam diagonally toward the hem; never also add sunburst for the fan wedge.',
          'side-shards = layered jagged lightning / crystal-shard side graphic along each side seam (nested sharp lightning silhouettes, e.g. green outer, white middle, black core, running from armpit to hem): width 0.04-0.42 = deepest reach into the body (default 0.14), colors 2-6 hex from the outer silhouette inward (falls back to color + secondaryColor), count 2-6 major sharp spikes per side (default 4), amplitude 0.01-0.2 = how far the teeth pull back toward the seam between tips (default ~0.55 of width), taper >0 widens toward the hem (<0 narrows), cut "angled" gives a sharp diagonal top, sides both/left/right, startAt armpit|chest|waist, seed repeats the layout. Use for multi-color layered sharp side graphics; use side-panel for one solid/blended panel with a shaped inner edge and side-symbols for a column of separate motifs.',
          'chest-band = horizontal band across the chest, optionally arched: y = band centre (default just below the armpit), height 0.03-0.08 (default 0.045), curve 0 = straight, 0.03-0.08 = arched upward in the middle; secondaryColor/accentLines add thin parallel lines. count 2-5 = stacked thin stripes (height 0.012-0.025 each, gap, colors one per stripe); angle tilts it; edgeShape wave|zigzag makes the band undulate (amplitude), torn gives ragged edges (use paint-band for a hand-painted brush stroke with dry-brush gaps and splatter).',
          'paint-band = hand-painted brush-stroke band across the body: y = stroke centre (default 0.5), height = stroke thickness 0.045-0.14, angle tilts it, curve arches it upward in the middle (>0), amplitude 0.01-0.05 = how ragged / frayed the top and bottom edges are, colors (2-4 hex) layer top to bottom within one multi-color stroke, count 0-40 = splatter droplets around the stroke (default 16), dotSize = largest droplet diameter 0.008-0.04, seed repeats the layout. Dry-brush streak gaps and stray bristle wisps are automatic.',
          'hem-band = horizontal trim band(s) at the hem, height 0.03-0.08 (default 0.05; use height, not width), count 1-3 stacked upward with gap; colors = one hex per band from the hem upward (cycled; omit for a single-color stack). Leave offset at 0 so the first band sits flush on the hem edge; it is drawn above side panels.',
          'chevron = V-shaped band(s) across the chest or lower body, y = apex height (default 0.55), direction down/up, angle 15-35 arm angle, width 0.03-0.08 thickness, count 1-3 with gap, accentLines 1-2 adds thin parallel V lines in secondaryColor.',
          'shoulder-yoke = solid area covering the shoulders/upper chest down to depth (default just below the armpit), edgeShape flat/arc/v (curve = how much the centre drops) or wave/zigzag/torn (amplitude 0.015-0.05, count = waves/teeth), accentLines 1 adds a trim line in secondaryColor.',
          'color-split = two-tone body: everything on the solidEdge side (bottom default, top, left, right) of a dividing line gets color. y (top/bottom, default 0.55) or x (left/right) = line position, angle tilts it (positive rises to the right), edgeShape flat|arc|v (curve 0.05-0.15, >0 bulges into the other color)|wave|zigzag|torn (amplitude 0.015-0.06, count = waves 1-3 / teeth 6-14)|spikes (streaks/flames shooting out: count 12-30, length 0.1-0.3); colors (1-6 hex) = thin stripes riding the edge (edgeWidth 0.01-0.03, gap), or secondaryColor + accentLines 1-2 for trim lines. Use it for white-top/navy-bottom bodies, half-and-half bodies, torn or flame splits.',
          'side-stripes = 1-6 thin parallel lines down each side seam following its curve (racing stripes / multi piping): count, width 0.008-0.025 per line, gap 0-0.02, x = inset from the seam (default 0.02), colors (from the seam inward) or color + secondaryColor alternating, startAt armpit|chest|waist, sides.',
          'symbol-row = a horizontal row of small symbols: symbol star|diamond|circle|chevron|triangle|slash|bolt, count 1-16, width = symbol size 0.03-0.08, y = row height, xStart/xEnd = spread, curve arches the row, colors cycle, secondaryColor = outline.',
          'gradient-fade = smooth gradient from solidEdge (bottom/top/left/right) over extent 0.2-1: one color fading to transparent, or pass colors (2-5 hex, from solidEdge outward) for a multi-color blend; hold 0-0.9 keeps the start solid before fading (a color block with a soft edge).',
          'side-symbols = a column of motifs along the side seams: symbol star|bolt|triangle|chevron|diamond|slash|circle (triangle = sawtooth teeth whose base sits on the seam, width = tooth depth 0.05-0.12, count 6-12 touching teeth, angle tilts the tips, colors cycle for multi-color shards; slash = diagonal hatching bars), count 1-16, width = symbol size 0.04-0.25, x = distance from the seam (0.07 on the seam; small x with a big star gives a partial star cut by the seam), y/length = column centre and span, sides both = mirrored pair, secondaryColor = outline; one bolt with length 0.6+ = a tall jagged bolt down the flank.',
          'slash-strokes = 1-5 parallel pointed claw/slash marks: x/y group centre, angle 10-80 (positive rises to the right), length 0.15-0.5, width 0.015-0.05, sides left/right/both (both = mirrored pair).',
          'halftone = dots (dotShape circle|diamond|square|hexagon = honeycomb|star|triangle|cross|checker = checkerboard squares) that shrink away from solidEdge; solidEdge left + sides both = dots strongest along both side seams, columns 22-30 gives chunky checker squares, rows x columns <= 900, extent 0.10-0.16 for a narrow side band, minDotScale 0.65-1 keeps squares readable, sizeJitter 0.2-0.5 = dissolving / pixelated edges, colors cycle. To put a checker field ONLY on the lower flanks (e.g. jersey hem sides) set yStart 0.55-0.65 (and yEnd if it stops above the hem); do not leave a side checker running shoulder to hem unless the reference does. Use a tone close to the base or opacity 0.4-0.7 so an all-over texture stays subtle.',
          'geometric-mosaic = all-over field of larger geometric tiles: tileShape diamond|triangle|hexagon|shard, columns 4-12 (tiles across), tileAspect (1.6 = tall argyle diamonds), overlap 0-0.6, sizeJitter 0-0.5, colors 2-5 tone-on-tone hex, minOpacity 0.2-1 (lower = translucent layering), solidEdge + extent = where the tiles are strongest and how far they reach; seed changes the random layout.',
          'stripe-fade = horizontal fade stripes: count 6-20 lines parallel to solidEdge (default bottom) over extent 0.3-0.7, thickest at the edge (width 0.01-0.04) and thinner away (minDotScale 0.1-0.3; 1 = even horizontal stripes); orientation along = speed lines that start at solidEdge and taper to points; colors alternate per line; angle tilts.',
          'wave-lines = many parallel wavy lines (lineStyle wave = op-art, contour = irregular topographic lines, zigzag): count 10-40 lines over extent from solidEdge (1 = all-over), frequency 1-6 crests across, amplitude 0.01-0.06, width 0.003-0.012 stroke, minDotScale < 1 thins them away from solidEdge; a tone close to the base keeps it a texture.',
          'scale-pattern = fish-scale / seigaiha (Japanese wave) pattern: color = rings, secondaryColor = gaps (usually the base color), count 2-4 rings, columns 5-12 scales across, solidEdge + extent = rising from the hem with a scalloped top edge (omit for all-over).',
          'sunburst = straight radial rays: from = focus anchor (center-hem default, center-neck, left-hem, right-hem) or sides both = two fans from the lower corners; count 6-24 rays, width 0.2-0.8 = filled part of each ray, length 0.3-0.8 reach, extent 0.2-1 fan spread, colors alternate.',
          'ornament-band = geometric tribal / aztec / folk ornament: motif diamond-chain|zigzag|triangles|stepped (aztec pyramids)|greek-key|arrows|flames|clover (four-leaf)|houndstooth|slashes; layout side-bands (default) = a border down each side seam (width 0.05-0.14, sides, startAt) or rows = horizontal ornament rows over the body (height 0.03-0.08 per row, solidEdge + extent); color = motif, secondaryColor = band background, colors cycle motif colors.',
          'side-panel ornaments: ornament circle|medallion|star|diamond|bar|chevron|slash adds a column of small motifs inside the panel (bar = ladder of short dashes, chevron = stacked V arrows, slash = diagonal hatching), ornamentColor, ornamentCount 1-16, ornamentSize 0.2-0.95 of the panel width. side-panel colors (2-5 hex) blends the panel from top to hem.',
          ...(lowerGarment
            ? ['Shorts / pant templates only (leg regions such as LEFT_PANT, with an outer side seam down the middle of each unfolded leg): seam-stripes = 1-6 thin lines centred on the leg seam (count, width 0.006-0.03 per line, gap, colors cycle, y = start height, 0 = from the waistband, taper, cut angled = pointed top); seam-panel = wide side insert centred on the seam (width 0.05-0.25, panelShape straight|flare|bow|crescent|hourglass, taper, curve, cut angled, colors 2-5 blend top -> hem, secondaryColor + accentLines 1-2 = piping on both edges); waistband = 1-3 bands following the waist edge (height, count, gap, colors); hem-band on a leg = leg cuffs (count 1-3 horizontal bands stacked from the leg opening upward, height / gap, colors cycle per band bottom -> up); leg-sash = one straight diagonal band crossing the leg through the side seam (y = where it crosses the seam, default 0.55, angle 10-60, width 0.05-0.2, secondaryColor = piping on both edges); leg-chevron = 1-3 V bands with the apex on the side seam (y, direction down|up, angle 8-40, width, gap, secondaryColor = accent V); seam-symbols = a column of symbols down the side seam (symbol star|bolt|triangle|chevron|diamond|slash|circle, count 1-16, width = size 0.03-0.1, y / length = column centre and span, angle, colors cycle, secondaryColor = outline); flank-sweep also works on a leg: it anchors to the leg\'s own outer side seam instead of the outline edges, so sides left|right picks which half of the unfolded leg (front or back) the diagonal band + fan-hatched wedge sweeps across (both = one on each half, mirrored off the same seam); same parameters as on the jersey (width, reach, secondaryColor, count, cut, curve). side-shards also works the same way, anchored to the leg seam instead of the outline (same colors/width/count/amplitude params as on the jersey). ornament-band works both ways: layout "rows" is unchanged (horizontal motif rows across the whole leg); layout "side-bands" (default) anchors its border to the leg seam like flank-sweep/side-shards. slash-strokes and sunburst need no leg seam at all and work exactly as on the jersey: slash-strokes places free-floating claw marks by x/y, sunburst fans from a hem corner or hem centre. The jersey side-seam primitives side-panel, side-stripes and side-symbols still do not exist on legs (they assume a shoulder/armpit outline).']
            : []),
          'Combine sparingly: one focal graphic plus at most one texture (pinstripes/gradient-fade/halftone) usually looks best.',
          'Customer wording -> primitive: 弧形斜带/弧线/弧形条纹/弯曲斜带 -> sash with curve; 斜带/斜线/斜向分割 -> sash; 竖纹/细条纹 -> pinstripes; 侧边/侧片/侧身拼色 -> side-panel; 斜跨侧带/斜向侧带/侧边斜向宽带/侧边斜跨拼片/下摆外侧白色扇形细线/侧边斜带配白色扇形下摆 -> flank-sweep (单侧时 sides left|right 按图, 白色外楔 secondaryColor white, count 扇形细线数, reach 约 0.55, width 0.095, startAt chest|armpit, cut angled; 不要再用 sunburst); 侧边多层闪电/侧边碎片/多层锯齿侧片/撞色尖刺侧翼/侧边晶体碎片 -> side-shards (colors 外层到内层, width 0.14-0.24, count 4-6, cut angled); 下摆条/下摆边 -> hem-band (多条异色横条 add colors); V形纹/人字纹 -> chevron; 肩部拼色/肩部拼接/肩部色块 -> shoulder-yoke (not just recoloring the straps); 渐变/渐隐/淡出/彩色渐变/多色渐变 -> gradient-fade (colors for multi-color); 爪痕/斜划/撕裂线 -> slash-strokes; 侧边星星/闪电/侧边锯齿/三角齿/侧边箭头/侧边斜纹 -> side-symbols (star/bolt/triangle/chevron/slash); 上下拼色/撞色分割/半身拼色/左右拼色/波浪分割/锯齿分割/撕裂分割/火焰/尖刺/放射拉丝 -> color-split; 侧边细线/侧边多条线/侧边滚条/赛车条纹 -> side-stripes; 一排星星/一排菱形/星星横排 -> symbol-row; 胸前多条细横纹 -> chest-band count; 撕裂横条/毛边横条 -> chest-band edgeShape torn; 笔刷横条/手绘笔刷/颜料笔触/飞溅墨迹/多色粗笔刷 -> paint-band (colors 2-4, height 0.08-0.14, count 飞溅点, curve 拱形); 六边形网点/蜂窝点 -> halftone hexagon; 网点/波点/点阵渐变 -> halftone; 棋盘格/格子渐变 -> halftone checker (侧边下半段/下摆两侧加 solidEdge left, sides both, yStart 0.55-0.65, extent 0.10-0.16, columns 22-30, sizeJitter 0.2-0.4); 星星满印/星点 -> halftone star; 像素/像素化/碎点消散 -> halftone square + sizeJitter; 菱格/菱形拼块/三角拼块/六边形/碎片几何/叠加半透明几何 -> geometric-mosaic; 横条纹/渐变横条/横向渐变线 -> stripe-fade; 速度线/拉丝线 -> stripe-fade along; 波浪线/波纹线/等高线/欧普波纹 -> wave-lines; 鱼鳞纹/青海波/日式波浪 -> scale-pattern; 放射线/太阳光线/光芒 -> sunburst; 民族风/部落/阿兹特克/图腾花边/回纹/菱形链/几何花边/火焰花边/四叶草/千鸟格/斜线花边 -> ornament-band; 侧片里的圆形花纹/纹章/图腾 -> side-panel ornament.'
            + (lowerGarment ? ' 裤子：裤侧条/侧边滚条/裤边条 -> seam-stripes; 裤侧拼片/侧边拼色/侧插片 -> seam-panel; 腰头/裤腰 -> waistband; 裤脚边/裤口边/裤脚多色横条 -> hem-band (count 1-3 + colors); 裤腿斜带/斜向色带 -> leg-sash; 裤腿V形纹/人字纹 -> leg-chevron; 侧边星星/闪电/三角齿/一列符号 -> seam-symbols; 裤腿斜跨扇形/裤侧扇形放射/裤子斜带配白色扇形 -> flank-sweep (sides left|right 按需要在哪半边, secondaryColor white 做扇形外楔, count 扇形细线数).' : '')
            + ' 迷彩/大理石/满版做旧/复杂插画等复杂印花 -> generate_panel_overlay (image generation) when that tool is available. Custom shapes not covered by a primitive (e.g. one single diamond) -> add_panel_overlay.',
          'Only describe effects in your final explanation that you actually built with these parameters.',
          'counterpart "mirror" builds the left/right flipped version on the paired panel (front<->back) so both sides share the motif; "same" copies it unflipped.',
        ].join(' '),
        schema: GraphicSpecSchema,
      },
    );

    const tools = [getState, setVisualDesignSystem, setColor, addOverlay, generatePanelOverlay, addText, addPattern, addDecal, removeLayer, checkDesignRules];
    // Without an image provider the Agent must build everything from vectors.
    if (!this.imageGeneration.isEnabled()) tools.splice(tools.indexOf(generatePanelOverlay), 1);
    if (context.productType) tools.splice(3, 0, addGraphic as any);
    if (context.enableEditTools) tools.push(...(this.getEditTools(context, regionPlacement) as any[]));
    return tools;
  }

  /**
   * Patch tools for small conversational edits: the model names a layer id and
   * only the fields to change; the backend merges, validates and (for
   * graphics) recomputes geometry. Nothing else in the document is touched.
   */
  private getEditTools(context: JerseyDesignToolContextV2, regionPlacement: boolean) {
    const textRegionIds = context.textRegionIds || [];
    const decalRegionIds = context.decalRegionIds || [];
    const patchSchema = z.record(z.string(), z.any()).describe('Only the fields to change, e.g. {"count": 13}. null unsets an optional field.');
    const idsOf = (items: Array<{ id?: string }>) => items.map((item) => item.id).filter(Boolean).join(', ') || 'none';

    const getSummary = tool(
      async () => summarizeDesignDocument(context.getDocument(), {
        ...context.summaryOptions,
        focusLayerIds: context.focusLayerIds,
      }),
      {
        name: 'get_design_summary',
        description: 'Read the current design as one line per layer with its exact id (colors, graphics, overlays, patterns, texts, logos, free logo slots, focus layers). Use it instead of the full JSON document.',
        schema: z.object({}),
      },
    );

    const updateGraphic = tool(
      async ({ id, patch }) => {
        if (!context.productType) throw new Error('update_graphic is unavailable: template product type unknown.');
        const document = context.getDocument();
        const existing = document.layers.graphics.find((item) => item.id === id);
        if (!existing) throw new Error(`No graphic "${id}". Existing graphics: ${idsOf(document.layers.graphics)}. Use add_graphic to create a new one.`);
        const changes = parseLayerPatch(patch);
        const spec = GraphicSpecSchema.parse(mergeLayer(existing, changes, id));
        if (!context.allowedPhysicalRegionIds.includes(spec.regionId)) {
          throw new Error(`Unknown physical garment region "${spec.regionId}".`);
        }
        const rendered = await this.graphics.render(context.productType, spec);
        context.setDocument(this.state.upsertGraphicV2(document, spec, rendered.overlays));
        return JSON.stringify({ updated: true, graphicId: id, changed: Object.keys(changes), overlayCount: rendered.overlays.length, notes: rendered.notes });
      },
      {
        name: 'update_graphic',
        description: [
          'Change some parameters of an EXISTING parametric graphic (created by add_graphic) and keep all its other parameters.',
          'patch = only the fields to change, using add_graphic parameter names: {"count": 13} denser pinstripes, {"color": "#C0C0C0"} silver sash, {"width": 0.1} thinner band, {"counterpart": "none"} front only.',
          'Geometry (and the counterpart panel) is recomputed from the template. Prefer this over re-sending a full add_graphic call.',
        ].join(' '),
        schema: z.object({ id: z.string().min(1).max(40), patch: patchSchema }),
      },
    );

    const updateText = tool(
      async ({ id, patch }) => {
        const document = context.getDocument();
        const existing = document.layers.texts.find((item) => item.id === id);
        if (!existing) throw new Error(`No text "${id}". Existing texts: ${idsOf(document.layers.texts)}.`);
        const changes = parseLayerPatch(patch);
        const merged = mergeLayer(existing, changes, id) as JerseyDesignDocumentV2['layers']['texts'][number];
        if (regionPlacement) {
          if (!merged.targetRegion || !textRegionIds.includes(merged.targetRegion)) {
            throw new Error(`Region "${merged.targetRegion}" does not accept text. Use one of: ${textRegionIds.join(', ') || 'none'}.`);
          }
          merged.targetPathId = 'CUSTOM';
        } else {
          const expectedRegion = ['PLAYER_NAME', 'NUMBER_BACK'].includes(merged.targetPathId) ? 'BACK_BODY' : 'FRONT_BODY';
          if (merged.targetRegion && merged.targetRegion !== expectedRegion) {
            throw new Error(`Text anchor ${merged.targetPathId} must use ${expectedRegion} coordinates.`);
          }
          merged.targetRegion = expectedRegion;
        }
        context.setDocument(this.state.upsertTextV2(document, merged));
        return JSON.stringify({ updated: true, layerId: id, changed: Object.keys(changes) });
      },
      {
        name: 'update_text',
        description: 'Change some fields of an EXISTING text layer by id and keep the rest: e.g. {"text": "NETS"}, {"fill": "#FFFFFF"}, {"fontSize": 48}, {"y": 0.35}. To delete a text use remove_design_layer.',
        schema: z.object({ id: z.string().min(1).max(40), patch: patchSchema }),
      },
    );

    const updateDecal = tool(
      async ({ id, patch }) => {
        const document = context.getDocument();
        const existing = document.layers.decals.find((item) => item.id === id);
        if (!existing) throw new Error(`No logo/decal "${id}". Existing decals: ${idsOf(document.layers.decals)}. Use add_decal to create one.`);
        const changes = parseLayerPatch(patch);
        const artworkChanged = 'imagenPrompt' in changes || 'designIdea' in changes;
        const placementChanged = ['targetSlotId', 'targetRegion', 'x', 'y'].some((key) => key in changes);
        const merged = mergeLayer(existing, changes, id) as JerseyDesignDocumentV2['layers']['decals'][number];
        if (placementChanged) {
          // A dragged canvas position no longer applies: recompute from the new slot/region.
          delete merged.leftRatio;
          delete merged.topRatio;
        }
        if (artworkChanged) {
          // The old image no longer matches: the backend generates a new one.
          delete merged.assetUrl;
          delete merged.mimeType;
          delete merged.status;
          delete merged.generationError;
        }
        if (regionPlacement) {
          if (!merged.targetRegion || !decalRegionIds.includes(merged.targetRegion)) {
            throw new Error(`Region "${merged.targetRegion}" does not accept decals. Use one of: ${decalRegionIds.join(', ') || 'none'}.`);
          }
        } else if (merged.targetSlotId) {
          if (!(JERSEY_LOGO_SLOT_IDS as readonly string[]).includes(merged.targetSlotId)) {
            throw new Error(`Unknown logo slot "${merged.targetSlotId}". Use one of: ${JERSEY_LOGO_SLOT_IDS.join(', ')}.`);
          }
          merged.targetRegion = undefined;
          merged.x = undefined;
          merged.y = undefined;
        } else if (merged.targetRegion || merged.x !== undefined || merged.y !== undefined) {
          if (!merged.targetRegion || !decalRegionIds.includes(merged.targetRegion) || merged.x === undefined || merged.y === undefined) {
            throw new Error(
              `Free position needs targetRegion (one of: ${decalRegionIds.join(', ') || 'none'}) plus x and y (0..1). `
              + `Or use targetSlotId instead: ${JERSEY_LOGO_SLOT_IDS.join(', ')}.`,
            );
          }
        } else {
          throw new Error(
            `Set targetSlotId to one of the real logo slots (${JERSEY_LOGO_SLOT_IDS.join(', ')}; prefer this), `
            + `or — only when none of them fit — targetRegion (${decalRegionIds.join(', ') || 'none'}) plus x and y (0..1) for a free position.`,
          );
        }
        context.setDocument(this.state.upsertDecalV2(document, merged));
        return JSON.stringify({
          updated: true,
          decalId: id,
          changed: Object.keys(changes),
          ...(artworkChanged ? { note: 'New artwork: the backend generates the image after you finish.' } : {}),
        });
      },
      {
        name: 'update_decal',
        description: [
          'Change some fields of an EXISTING logo/decal by id and keep the rest.',
          'Move within the current placement method: {"targetSlotId": "LOGO_TOP_LEFT"} (slot-based) or {"x": 0.3, "y": 0.8} (already region-based) / {"scale": 0.35}.',
          'Switch from a slot to a free position (only when no slot covers the wanted spot): {"targetSlotId": null, "targetRegion": "FRONT_BODY", "x": 0.85, "y": 0.85} — null clears the old slot. Switching back to a slot: {"targetSlotId": "LOGO_BACK", "targetRegion": null, "x": null, "y": null}.',
          'Replace its artwork ("换个图标"): {"designIdea": "...", "imagenPrompt": "..."} (English prompt); the backend generates the new image afterwards and keeps the position.',
        ].join(' '),
        schema: z.object({ id: z.string().min(1).max(40), patch: patchSchema }),
      },
    );

    return [getSummary, updateGraphic, updateText, updateDecal];
  }

}
