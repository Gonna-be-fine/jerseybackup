import { BadRequestException, Injectable } from '@nestjs/common';
import { BoundaryService } from '../../boundary/boundary.service';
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
   * While only one template exists, unsupported generic garment labels map
   * to that sole template. Once multiple templates are configured, callers
   * must use an explicit supported productType to avoid choosing the wrong UV.
   */
  resolveProductType(productType: string): string {
    const normalized = (productType || '').trim().toLowerCase();
    const supported = this.boundaryService.getSupportedProductTypes();

    // Product-domain type "jersey" means a single upper garment. Its current
    // physical SVG template is the basketball jersey template. "suit" means
    // a top-and-pants set and is intentionally unsupported in this phase.
    if (normalized === 'suit') {
      throw new BadRequestException(
        'Product type "suit" is not supported yet; only single-garment "jersey" design is available.',
      );
    }
    if (normalized === 'jersey') {
      if (supported.includes('basketball')) return 'basketball';
      throw new BadRequestException(
        'No jersey boundary template is configured. Expected the basketball jersey template.',
      );
    }
    if (supported.includes(normalized)) return normalized;
    if (supported.length === 1) return supported[0];
    throw new BadRequestException(
      `Unsupported productType "${normalized}". Supported templates: ${supported.join(', ')}.`,
    );
  }

  getLangChainTools() {
    const getBoundary = tool(
      async ({ productType }) =>
        JSON.stringify(await this.getJerseyBoundary({ productType })),
      {
        name: 'get_jersey_boundary',
        description:
          'Read the actual jersey SVG template. For a single upper garment, pass productType exactly as jersey. Never pass suit (a top-and-pants set) or invent alternate types. The backend maps jersey to the configured basketball jersey SVG template. Returns semantic physical garment-region IDs, allowed operations, exact logo image slots, named text paths (TEAM_NAME, NUMBER_FRONT, PLAYER_NAME, NUMBER_BACK), their SVG path geometry, transformed bounds and matrices. Do not use legacy COLOUR_* IDs as physical panels.',
        schema: z.object({ productType: z.string().min(1).max(100) }),
      },
    );

    const getGarmentRegion = tool(
      async ({ productType, regionId }) =>
        JSON.stringify(await this.getGarmentRegion({ productType, regionId })),
      {
        name: 'get_garment_region',
        description:
          'Get the exact SVG path geometry, bounds, and transform for one semantic physical garment region. For a single upper garment, use productType exactly as jersey. Never use suit. Use the same productType for all boundary tools. Call only when detailed geometry is needed for a specific region.',
        schema: z.object({
          productType: z.string().min(1).max(100),
          regionId: z.string().regex(/^[A-Z][A-Z0-9_]*$/).max(128),
        }),
      },
    );

    const validatePlacement = tool(
      async ({ productType, targetRegion, x, y, width, height, rotation }) =>
        JSON.stringify(await this.validateImagePlacement({
          productType, targetRegion, x, y, width, height, rotation,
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
        path: item.path,
        bounds: item.bounds,
        matrix: item.matrix,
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
