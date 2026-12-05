import { BadRequestException, Injectable } from '@nestjs/common';
import { JerseyBoundaryTools } from '../ai/tools/jersey-boundary.tools';
import { BOUNDARY_TEMPLATE_FILES, COLOR_REGION_METADATA } from '../boundary/boundary.constants';
import {
  JerseyDesignDocument,
  JerseyDesignDocumentSchema,
} from './schemas/jersey-design-document.schema';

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

  setColorControl(
    document: JerseyDesignDocument,
    colorControlId: string,
    color: string,
    allowedColorControlIds?: string[],
  ): JerseyDesignDocument {
    const next = this.cloneDocument(document);
    const isKnownControl = Object.prototype.hasOwnProperty.call(
      COLOR_REGION_METADATA,
      colorControlId,
    );
    const isAvailableControl = !allowedColorControlIds ||
      allowedColorControlIds.includes(colorControlId);
    if (!isKnownControl || !isAvailableControl) {
      throw new BadRequestException(
        `Unknown color-control ID "${colorControlId}". Color controls are not physical garment regions.`,
      );
    }
    if (!HEX_COLOR.test(color)) {
      throw new BadRequestException(`Invalid hex color "${color}".`);
    }

    next.layers.colorControls[colorControlId] = color;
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
    if (next.layers.decals.length > 20) {
      throw new BadRequestException('A jersey design supports at most 20 decal layers.');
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
