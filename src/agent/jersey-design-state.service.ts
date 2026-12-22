import { BadRequestException, Injectable } from '@nestjs/common';
import { JerseyBoundaryTools } from '../ai/tools/jersey-boundary.tools';
import { BOUNDARY_TEMPLATE_FILES } from '../boundary/boundary.constants';
import {
  JerseyDesignDocument,
  JerseyDesignDocumentSchema,
} from './schemas/jersey-design-document.schema';
import { JerseyDesignDocumentV2Schema } from './schemas/jersey-design-document-v2.schema';
import type { JerseyDesignDocumentV2, PanelOverlayV2, VisualDesignSystem } from './schemas/jersey-design-document-v2.schema';

const HEX_COLOR = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;

/**
 * Owns the canonical, editable jersey design document.
 *
 * This service is deliberately independent from Fabric/Three.js. It only
 * changes validated design data; renderers consume the resulting document.
 * Callers pass the current document explicitly, so persistence remains the
 * responsibility of the owning task/session instead of a process-local Map.
 */
@Injectable()
export class JerseyDesignStateService {
  constructor(private readonly boundaryTools: JerseyBoundaryTools) {}

  async createEmptyDocument(productType: string): Promise<JerseyDesignDocument> {
    const resolvedProductType = this.boundaryTools.resolveProductType(productType);
    const sourceFile = BOUNDARY_TEMPLATE_FILES[resolvedProductType];
    if (!sourceFile) {
      throw new BadRequestException(
        `No source SVG is registered for template "${resolvedProductType}".`,
      );
    }

    const boundary = await this.boundaryTools.getJerseyBoundary({
      productType: resolvedProductType,
    });

    return this.parseDocument({
      schemaVersion: 1,
      template: {
        productType: resolvedProductType,
        sourceFile,
        viewBox: boundary.viewBox,
      },
      coordinateSpace: 'template-viewBox',
      layers: {
        colorControls: {},
        regionLayers: [],
        panelOverlays: [],
        panelImages: [],
        patterns: [],
        decals: [],
        texts: [],
      },
      metadata: {},
    });
  }

  parseDocument(value: unknown): JerseyDesignDocument {
    const result = JerseyDesignDocumentSchema.safeParse(value);
    if (!result.success) {
      const details = result.error.issues
        .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
        .join('; ');
      throw new BadRequestException(`Invalid jersey design document: ${details}`);
    }
    return result.data;
  }

  cloneDocument(document: JerseyDesignDocument): JerseyDesignDocument {
    return this.parseDocument(JSON.parse(JSON.stringify(document)));
  }

  setRegionColor(
    document: JerseyDesignDocument,
    regionId: string,
    color: string,
    allowedPhysicalRegionIds: string[],
  ): JerseyDesignDocument {
    const next = this.cloneDocument(document);
    if (!allowedPhysicalRegionIds.includes(regionId)) {
      throw new BadRequestException(
        `Unknown physical garment region ID "${regionId}" for template "${document.template.productType}".`,
      );
    }
    if (!HEX_COLOR.test(color)) {
      throw new BadRequestException(`Invalid hex color "${color}".`);
    }

    // Physical SVG region IDs are the editable color keys for the current template.
    next.layers.colorControls[regionId] = color;
    return this.parseDocument(next);
  }

  upsertPanelOverlay(
    document: JerseyDesignDocument,
    overlay: JerseyDesignDocument['layers']['panelOverlays'][number],
  ): JerseyDesignDocument {
    const next = this.cloneDocument(document);
    const index = next.layers.panelOverlays.findIndex((item) => item.id === overlay.id);
    if (index >= 0) {
      next.layers.panelOverlays[index] = overlay;
    } else {
      next.layers.panelOverlays.push(overlay);
    }
    return this.parseDocument(next);
  }

  upsertRegionLayers(
    document: JerseyDesignDocument,
    regionLayers: JerseyDesignDocument['layers']['regionLayers'][number],
  ): JerseyDesignDocument {
    const next = this.cloneDocument(document);
    const index = next.layers.regionLayers.findIndex(
      (item) => item.regionId === regionLayers.regionId,
    );
    if (index >= 0) {
      next.layers.regionLayers[index] = regionLayers;
    } else {
      next.layers.regionLayers.push(regionLayers);
    }
    return this.parseDocument(next);
  }

  upsertText(
    document: JerseyDesignDocument,
    text: JerseyDesignDocument['layers']['texts'][number],
  ): JerseyDesignDocument {
    if (!text.id) {
      throw new BadRequestException('Text layer requires a stable id.');
    }
    const next = this.cloneDocument(document);
    const index = next.layers.texts.findIndex((item) => item.id === text.id);
    if (index >= 0) next.layers.texts[index] = text;
    else next.layers.texts.push(text);
    return this.parseDocument(next);
  }

  upsertPattern(
    document: JerseyDesignDocument,
    pattern: JerseyDesignDocument['layers']['patterns'][number],
  ): JerseyDesignDocument {
    if (!pattern.id) {
      throw new BadRequestException('Pattern layer requires a stable id.');
    }
    const next = this.cloneDocument(document);
    const index = next.layers.patterns.findIndex((item) => item.id === pattern.id);
    if (index >= 0) next.layers.patterns[index] = pattern;
    else next.layers.patterns.push(pattern);
    if (next.layers.patterns.length > 20) {
      throw new BadRequestException('A jersey design supports at most 20 pattern layers.');
    }
    return this.parseDocument(next);
  }

  upsertDecal(
    document: JerseyDesignDocument,
    decal: JerseyDesignDocument['layers']['decals'][number],
  ): JerseyDesignDocument {
    if (!decal.id) {
      throw new BadRequestException('Decal layer requires a stable id.');
    }
    const next = this.cloneDocument(document);
    const index = next.layers.decals.findIndex((item) => item.id === decal.id);
    if (index >= 0) next.layers.decals[index] = decal;
    else next.layers.decals.push(decal);
    if (next.layers.decals.length > 2) {
      throw new BadRequestException('A jersey design supports at most 2 purposeful decal layers.');
    }
    return this.parseDocument(next);
  }

  removeLayer(
    document: JerseyDesignDocument,
    layerId: string,
  ): JerseyDesignDocument {
    const next = this.cloneDocument(document);
    next.layers.panelOverlays = next.layers.panelOverlays.filter((item) => item.id !== layerId);
    next.layers.panelImages = next.layers.panelImages.filter((item) => item.id !== layerId);
    next.layers.texts = next.layers.texts.filter((item) => item.id !== layerId);
    next.layers.patterns = next.layers.patterns.filter((item) => item.id !== layerId);
    next.layers.decals = next.layers.decals.filter((item) => item.id !== layerId);
    return this.parseDocument(next);
  }

  removePanelOverlay(
    document: JerseyDesignDocument,
    layerId: string,
  ): JerseyDesignDocument {
    const next = this.cloneDocument(document);
    next.layers.panelOverlays = next.layers.panelOverlays.filter(
      (item) => item.id !== layerId,
    );
    return this.parseDocument(next);
  }

  removeRegionLayer(
    document: JerseyDesignDocument,
    regionId: string,
    layerId: string,
  ): JerseyDesignDocument {
    const next = this.cloneDocument(document);
    const region = next.layers.regionLayers.find((item) => item.regionId === regionId);
    if (!region) {
      return next;
    }

    region.layers = region.layers.filter((item) => item.id !== layerId);
    if (region.layers.length < 2) {
      next.layers.regionLayers = next.layers.regionLayers.filter(
        (item) => item.regionId !== regionId,
      );
    }
    return this.parseDocument(next);
  }


  // V2 state API. The V1 methods remain temporarily for the HTTP compatibility
  // adapter; new Agent tools should mutate this document instead.
  async createEmptyDocumentV2(productType: string): Promise<JerseyDesignDocumentV2> {
    const resolvedProductType = this.boundaryTools.resolveProductType(productType);
    const sourceFile = BOUNDARY_TEMPLATE_FILES[resolvedProductType];
    if (!sourceFile) {
      throw new BadRequestException(`No source SVG is registered for template "${resolvedProductType}".`);
    }
    const boundary = await this.boundaryTools.getJerseyBoundary({ productType: resolvedProductType });
    return this.parseDocumentV2({
      schemaVersion: 2,
      template: { productType: resolvedProductType, sourceFile, viewBox: boundary.viewBox },
      coordinateSpace: 'region-normalized',
      layers: { colorControls: {}, overlays: [], patterns: [], decals: [], texts: [] },
      metadata: {},
    });
  }

  parseDocumentV2(value: unknown): JerseyDesignDocumentV2 {
    const result = JerseyDesignDocumentV2Schema.safeParse(value);
    if (!result.success) {
      const details = result.error.issues
        .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
        .join('; ');
      throw new BadRequestException(`Invalid jersey design document v2: ${details}`);
    }
    return result.data;
  }

  cloneDocumentV2(document: JerseyDesignDocumentV2): JerseyDesignDocumentV2 {
    return this.parseDocumentV2(JSON.parse(JSON.stringify(document)));
  }

  setVisualDesignSystemV2(
    document: JerseyDesignDocumentV2,
    visualDesignSystem: VisualDesignSystem,
  ): JerseyDesignDocumentV2 {
    const next = this.cloneDocumentV2(document);
    next.visualDesignSystem = visualDesignSystem;
    return this.parseDocumentV2(next);
  }

  setRegionColorV2(
    document: JerseyDesignDocumentV2,
    regionId: string,
    color: string,
    allowedPhysicalRegionIds: string[],
  ): JerseyDesignDocumentV2 {
    if (!allowedPhysicalRegionIds.includes(regionId)) {
      throw new BadRequestException(`Unknown physical garment region ID "${regionId}".`);
    }
    if (!HEX_COLOR.test(color)) throw new BadRequestException(`Invalid hex color "${color}".`);
    const next = this.cloneDocumentV2(document);
    next.layers.colorControls[regionId] = color;
    return this.parseDocumentV2(next);
  }

  upsertOverlayV2(document: JerseyDesignDocumentV2, overlay: PanelOverlayV2): JerseyDesignDocumentV2 {
    if (!document.template || !overlay.regionId) {
      throw new BadRequestException('Overlay requires a template region.');
    }
    const next = this.cloneDocumentV2(document);
    const index = next.layers.overlays.findIndex((item) => item.id === overlay.id);
    if (index >= 0) next.layers.overlays[index] = overlay;
    else next.layers.overlays.push(overlay);
    if (next.layers.overlays.length > 200) {
      throw new BadRequestException('A jersey design supports at most 200 overlay layers.');
    }
    return this.parseDocumentV2(next);
  }

  upsertPatternV2(
    document: JerseyDesignDocumentV2,
    pattern: JerseyDesignDocumentV2['layers']['patterns'][number],
  ): JerseyDesignDocumentV2 {
    const next = this.cloneDocumentV2(document);
    const index = next.layers.patterns.findIndex((item) => item.id === pattern.id);
    if (index >= 0) next.layers.patterns[index] = pattern;
    else next.layers.patterns.push(pattern);
    return this.parseDocumentV2(next);
  }

  upsertDecalV2(
    document: JerseyDesignDocumentV2,
    decal: JerseyDesignDocumentV2['layers']['decals'][number],
  ): JerseyDesignDocumentV2 {
    const next = this.cloneDocumentV2(document);
    const index = next.layers.decals.findIndex((item) => item.id === decal.id);
    if (index >= 0) next.layers.decals[index] = decal;
    else next.layers.decals.push(decal);
    return this.parseDocumentV2(next);
  }

  upsertTextV2(
    document: JerseyDesignDocumentV2,
    text: JerseyDesignDocumentV2['layers']['texts'][number],
  ): JerseyDesignDocumentV2 {
    const next = this.cloneDocumentV2(document);
    const index = next.layers.texts.findIndex((item) => item.id === text.id);
    if (index >= 0) next.layers.texts[index] = text;
    else next.layers.texts.push(text);
    return this.parseDocumentV2(next);
  }

  removeLayerV2(document: JerseyDesignDocumentV2, layerId: string): JerseyDesignDocumentV2 {
    const next = this.cloneDocumentV2(document);
    // Child overlays are removed only when the exact ID belongs to a graphic.
    // An overlay ID must never cascade into other layers that happen to share
    // a groupId value.
    const ownsGroupedOverlays = next.layers.graphics.some((item) => item.id === layerId);
    next.layers.overlays = next.layers.overlays.filter(
      (item) => item.id !== layerId && !(ownsGroupedOverlays && item.groupId === layerId),
    );
    next.layers.graphics = next.layers.graphics.filter((item) => item.id !== layerId);
    next.layers.patterns = next.layers.patterns.filter((item) => item.id !== layerId);
    next.layers.decals = next.layers.decals.filter((item) => item.id !== layerId);
    next.layers.texts = next.layers.texts.filter((item) => item.id !== layerId);
    return this.parseDocumentV2(next);
  }

  /**
   * Insert or replace a parametric graphic. Previous geometry with the same
   * groupId is discarded first, so re-calling with new parameters is an edit.
   */
  upsertGraphicV2(
    document: JerseyDesignDocumentV2,
    spec: JerseyDesignDocumentV2['layers']['graphics'][number],
    overlays: PanelOverlayV2[],
  ): JerseyDesignDocumentV2 {
    const next = this.cloneDocumentV2(document);
    next.layers.overlays = next.layers.overlays.filter((item) => item.groupId !== spec.id && item.id !== spec.id);
    next.layers.graphics = next.layers.graphics.filter((item) => item.id !== spec.id);
    next.layers.graphics.push(spec);
    next.layers.overlays.push(...overlays);
    if (next.layers.overlays.length > 200) {
      throw new BadRequestException(
        `A jersey design supports at most 200 overlay layers (this graphic would make ${next.layers.overlays.length}). Use fewer stripes/dots or remove another layer.`,
      );
    }
    return this.parseDocumentV2(next);
  }

  async assertTemplateMatchesV2(document: JerseyDesignDocumentV2, productType: string): Promise<void> {
    const resolvedProductType = this.boundaryTools.resolveProductType(productType);
    const registeredSource = BOUNDARY_TEMPLATE_FILES[resolvedProductType];
    if (document.template.productType !== resolvedProductType || document.template.sourceFile !== registeredSource) {
      throw new BadRequestException('Design document v2 does not match the registered SVG template.');
    }
    const boundary = await this.boundaryTools.getJerseyBoundary({ productType: resolvedProductType });
    const expected = boundary.viewBox;
    const actual = document.template.viewBox;
    if (
      actual.x !== expected.x || actual.y !== expected.y ||
      actual.width !== expected.width || actual.height !== expected.height
    ) {
      throw new BadRequestException('Design document v2 viewBox does not match the registered SVG template.');
    }
  }

  async assertTemplateMatches(
    document: JerseyDesignDocument,
    productType: string,
  ): Promise<void> {
    const resolvedProductType = this.boundaryTools.resolveProductType(productType);
    if (document.template.productType !== resolvedProductType) {
      throw new BadRequestException(
        `Design document template "${document.template.productType}" does not match requested template "${resolvedProductType}".`,
      );
    }
    const registeredSource = BOUNDARY_TEMPLATE_FILES[resolvedProductType];
    if (document.template.sourceFile !== registeredSource) {
      throw new BadRequestException(
        `Design document source "${document.template.sourceFile}" does not match registered SVG "${registeredSource}".`,
      );
    }

    const boundary = await this.boundaryTools.getJerseyBoundary({
      productType: resolvedProductType,
    });
    const expected = boundary.viewBox;
    const actual = document.template.viewBox;
    if (
      actual.x !== expected.x ||
      actual.y !== expected.y ||
      actual.width !== expected.width ||
      actual.height !== expected.height
    ) {
      throw new BadRequestException(
        'Design document viewBox does not match the registered SVG template.',
      );
    }
  }
}
