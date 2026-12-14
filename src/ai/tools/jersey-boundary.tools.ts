import { BadRequestException, Injectable } from '@nestjs/common';
import { BoundaryService } from '../../boundary/boundary.service';
import {
  DEFAULT_LOWER_TEMPLATE,
  DEFAULT_UPPER_TEMPLATE,
  PRODUCT_TYPE_ALIASES,
  SUIT_TEMPLATE_SETS,
} from '../../boundary/boundary.constants';
import { tool } from 'langchain';
import { z } from 'zod';

type JsonSchema = Record<string, unknown>;

export interface GeminiFunctionDeclaration {
  name: string;
  description: string;
  parameters: JsonSchema;
}

/**
 * Agent-facing tool adapter for jersey SVG boundary operations.
 *
 * The geometry implementation stays in BoundaryService/PlacementValidator.
 * This class only publishes model-readable schemas and dispatches tool calls.
 */
@Injectable()
export class JerseyBoundaryTools {
  constructor(private readonly boundaryService: BoundaryService) {}

  /**
   * LangChain-native tools. Zod is the single source of truth for argument
   * validation. The legacy Gemini declaration adapter remains available for
   * compatibility, but the LangGraph design agent uses these Zod tools.
   */
  /**
   * Resolve model/user aliases to a configured boundary template.
   * Exact template keys and known aliases win. Unknown labels that clearly
   * mean a lower garment map to the pant template; every other unknown label
   * (e.g. "sportswear", "football", a model-written "basketball jersey") maps
   * to the upper-garment template, which was the behaviour while only one
   * template existed. A suit is a set of pieces and never one template.
   */
  resolveProductType(productType: string): string {
    const normalized = (productType || '').trim().toLowerCase();
    const supported = this.boundaryService.getSupportedProductTypes();

    if (this.isSuitProductType(normalized)) {
      throw new BadRequestException(
        `Product type "${normalized}" is a top-and-pants set, not a single template. Design each piece with resolveSuitPieces().`,
      );
    }
    if (supported.includes(normalized)) return normalized;
    const alias = PRODUCT_TYPE_ALIASES[normalized];
    if (alias) {
      if (supported.includes(alias)) return alias;
      throw new BadRequestException(`Product type "${normalized}" maps to template "${alias}", which is not configured.`);
    }
    if (supported.length === 1) return supported[0];
    const looksLikeLowerGarment = /pant|short|trouser|bottom|裤/.test(normalized);
    const fallback = looksLikeLowerGarment ? DEFAULT_LOWER_TEMPLATE : DEFAULT_UPPER_TEMPLATE;
    if (supported.includes(fallback)) return fallback;
    throw new BadRequestException(
      `Unsupported productType "${normalized}". Supported templates: ${supported.join(', ')}.`,
    );
  }

  isSuitProductType(productType: string): boolean {
    return Boolean(SUIT_TEMPLATE_SETS[(productType || '').trim().toLowerCase()]);
  }

  /** Template key per piece of a suit, e.g. suit -> { jersey: basketball, pant: basketball-pant }. */
  resolveSuitPieces(productType: string): { jersey: string; pant: string } {
    const normalized = (productType || '').trim().toLowerCase();
    const set = SUIT_TEMPLATE_SETS[normalized];
    if (!set) throw new BadRequestException(`Product type "${normalized}" is not a suit.`);
    const supported = this.boundaryService.getSupportedProductTypes();
    for (const piece of [set.jersey, set.pant]) {
      if (!supported.includes(piece)) {
        throw new BadRequestException(`Suit "${normalized}" needs template "${piece}", which is not configured.`);
      }
    }
    return { ...set };
  }

  /**
   * @param fixedProductType When set, the server owns the template choice:
   * every tool reads this template and ignores the model's productType
   * argument, so the Agent can never open the wrong garment.
   */
  getLangChainTools(fixedProductType?: string) {
    const pick = (requested: string) => fixedProductType || requested;
    const productTypeHint = fixedProductType
      ? `productType is fixed by the server to "${fixedProductType}"; pass "${fixedProductType}" (any other value is ignored).`
      : 'For a single upper garment, pass productType exactly as jersey. Never pass suit (a top-and-pants set) or invent alternate types. The backend maps jersey to the configured basketball jersey SVG template.';
    const getBoundary = tool(
      async ({ productType }) =>
        JSON.stringify(await this.getJerseyBoundary({ productType: pick(productType) })),
      {
        name: 'get_jersey_boundary',
        description:
          'Read the actual garment SVG template. ' + productTypeHint + ' Returns semantic physical garment-region IDs, allowed operations, exact logo image slots, named text paths (TEAM_NAME, NUMBER_FRONT, PLAYER_NAME, NUMBER_BACK when the template has them), their SVG path geometry, transformed bounds and matrices. Do not use legacy COLOUR_* IDs as physical panels.',
        schema: z.object({ productType: z.string().min(1).max(100) }),
      },
    );

    const getGarmentRegion = tool(
      async ({ productType, regionId }) =>
        JSON.stringify(await this.getGarmentRegion({ productType: pick(productType), regionId })),
      {
        name: 'get_garment_region',
        description:
          'Get the exact SVG path geometry, bounds, and transform for one semantic physical garment region. ' + productTypeHint + ' Use the same productType for all boundary tools. Call only when detailed geometry is needed for a specific region.',
        schema: z.object({
          productType: z.string().min(1).max(100),
          regionId: z.string().regex(/^[A-Z][A-Z0-9_]*$/).max(128),
        }),
      },
    );

    const validatePlacement = tool(
      async ({ productType, targetRegion, x, y, width, height, rotation }) =>
        JSON.stringify(await this.validateImagePlacement({
          productType: pick(productType), targetRegion, x, y, width, height, rotation,
        })),
      {
        name: 'validate_image_placement',
        description:
          'Validate whether a rectangular decal/image placement fits completely inside a semantic garment region. Coordinates use root SVG viewBox units.',
        schema: z.object({
          productType: z.string().min(1).max(100),
          targetRegion: z.string().min(1).max(128),
          x: z.number(),
          y: z.number(),
          width: z.number().positive(),
          height: z.number().positive(),
          rotation: z.number().optional(),
        }),
      },
    );

    return [getBoundary, getGarmentRegion, validatePlacement];
  }
  getFunctionDeclarations(): GeminiFunctionDeclaration[] {
    return [
      {
        name: 'get_jersey_boundary',
        description:
          'Get semantic physical garment regions and image slots of a jersey template. Returns region IDs, descriptions, allowed operations, and bounds; does not return raw SVG path data.',
        parameters: {
          type: 'OBJECT',
          properties: { productType: { type: 'STRING' } },
          required: ['productType'],
        },
      },
      {
        name: 'get_garment_region',
        description:
          'Get the exact SVG path geometry, root-coordinate bounds, and transform matrix for one semantic physical garment region. Use a region ID returned by get_jersey_boundary.',
        parameters: {
          type: 'OBJECT',
          properties: {
            productType: { type: 'STRING' },
            regionId: { type: 'STRING' },
          },
          required: ['productType', 'regionId'],
        },
      },
      {
        name: 'validate_image_placement',
        description:
          'Check whether an image rectangle, optionally rotated around its center, fits inside one semantic garment region. Coordinates use root SVG viewBox units.',
        parameters: {
          type: 'OBJECT',
          properties: {
            productType: { type: 'STRING' },
            targetRegion: { type: 'STRING' },
            x: { type: 'NUMBER' },
            y: { type: 'NUMBER' },
            width: { type: 'NUMBER' },
            height: { type: 'NUMBER' },
            rotation: { type: 'NUMBER' },
          },
          required: ['productType', 'targetRegion', 'x', 'y', 'width', 'height'],
        },
      },
    ];
  }
  async execute(name: string, args: Record<string, unknown>): Promise<unknown> {
    if (!args || typeof args !== 'object' || Array.isArray(args)) {
      throw new BadRequestException('Tool arguments must be an object.');
    }

    switch (name) {
      case 'get_jersey_boundary':
        return this.getJerseyBoundary(args);
      case 'get_garment_region':
        return this.getGarmentRegion(args);
      case 'validate_image_placement':
        return this.validateImagePlacement(args);
      default:
        throw new BadRequestException(`Unknown jersey boundary tool: ${name}`);
    }
  }

  async getJerseyBoundary(args: Record<string, unknown>) {
    const requestedProductType = this.requiredString(args.productType, 'productType');
    const productType = this.resolveProductType(requestedProductType);
    const context = await this.boundaryService.getBoundary(productType);

    return {
      productType: context.productType,
      viewBox: context.viewBox,
      garmentRegions: context.garmentRegions.map((region) => ({
        id: region.id,
        name: region.name,
        description: region.description,
        side: region.side,
        fill: region.fill,
        bounds: region.geometryBounds,
        allowedOperations: region.allowedOperations,
      })),
      imageSlots: context.imageSlots.map((slot) => ({
        id: slot.id,
        x: slot.x,
        y: slot.y,
        width: slot.width,
        height: slot.height,
        bounds: slot.bounds,
      })),
      textPaths: context.textPaths.map((item) => ({
        pathId: item.pathId,
        groupId: item.groupId,
        purpose: item.purpose,
        bounds: item.bounds,
      })),
      coordinateSystem:
        'All coordinates and bounds are in root SVG viewBox units, not CSS pixels.',
    };
  }

  async getGarmentRegion(args: Record<string, unknown>) {
    const requestedProductType = this.requiredString(args.productType, 'productType');
    const productType = this.resolveProductType(requestedProductType);
    const regionId = this.requiredString(args.regionId, 'regionId');
    if (!/^[A-Z][A-Z0-9_]*$/.test(regionId)) {
      throw new BadRequestException('Tool argument "regionId" must be a semantic region ID.');
    }

    const result = await this.boundaryService.getGarmentRegion(productType, regionId);
    return {
      productType: result.productType,
      viewBox: result.viewBox,
      region: {
        ...result.region,
        coordinateSystem:
          'geometry uses path-local coordinates; apply matrix to map it into root SVG viewBox coordinates.',
      },
    };
  }
  async validateImagePlacement(args: Record<string, unknown>) {
    const requestedProductType = this.requiredString(args.productType, 'productType');
    const productType = this.resolveProductType(requestedProductType);
    const targetRegion = this.requiredString(args.targetRegion, 'targetRegion');

    return this.boundaryService.validatePlacement(productType, {
      targetRegion,
      x: this.requiredNumber(args.x, 'x'),
      y: this.requiredNumber(args.y, 'y'),
      width: this.requiredNumber(args.width, 'width'),
      height: this.requiredNumber(args.height, 'height'),
      rotation:
        args.rotation === undefined ? 0 : this.requiredNumber(args.rotation, 'rotation'),
    });
  }

  private requiredString(value: unknown, field: string): string {
    if (typeof value !== 'string' || !value.trim()) {
      throw new BadRequestException(`Tool argument "${field}" must be a non-empty string.`);
    }
    return value.trim();
  }

  private requiredNumber(value: unknown, field: string): number {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new BadRequestException(`Tool argument "${field}" must be a finite number.`);
    }
    return value;
  }
}
