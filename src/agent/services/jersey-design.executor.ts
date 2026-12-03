import { BadRequestException, Injectable } from '@nestjs/common';
import { BoundaryService } from '../../boundary/boundary.service';
import { GarmentRegion, SvgMatrix } from '../../boundary/boundary.types';

export interface RegionLayerInput {
  id: string;
  fill: string;
  scale: number;
}

export interface RegionLayersInput {
  regionId: string;
  layers: RegionLayerInput[];
}

export interface ExecutedRegionLayer extends RegionLayerInput {
  clipPathId: string;
  transform: SvgMatrix;
}

export interface JerseyDesignExecutionResult {
  svg: string;
  layers: Array<{
    regionId: string;
    layers: ExecutedRegionLayer[];
  }>;
}

/**
 * Deterministic SVG overlay executor.
 *
 * The model supplies only semantic region IDs, colors and inset scales.
 * All path geometry and coordinate transforms come from the trusted template.
 */
@Injectable()
export class JerseyDesignExecutor {
  constructor(private readonly boundaryService: BoundaryService) {}

  async execute(
    productType: string,
    regionPlans: RegionLayersInput[] = [],
  ): Promise<JerseyDesignExecutionResult> {
    if (!Array.isArray(regionPlans) || regionPlans.length === 0) {
      return { svg: '', layers: [] };
    }

    const context = await this.boundaryService.getBoundary(productType);
    const defs: string[] = [];
    const groups: string[] = [];
    const executed: JerseyDesignExecutionResult['layers'] = [];

    for (const plan of regionPlans) {
      const region = context.garmentRegions.find((item) => item.id === plan.regionId);
      if (!region) {
        throw new BadRequestException(
          `Unknown semantic garment region "${plan.regionId}".`,
        );
      }
      if (!region.allowedOperations.includes('overlay')) {
        throw new BadRequestException(
          `Garment region "${plan.regionId}" does not allow overlay operations.`,
        );
      }
      this.assertRegionGeometry(region);

      const localBounds = region.geometryLocalBounds!;
      const centerX = localBounds.x + localBounds.width / 2;
      const centerY = localBounds.y + localBounds.height / 2;
      const clipPathId = this.createId('clip', plan.regionId);
      const baseTransform = this.toSvgMatrix(region.matrix);

      defs.push(
        `<clipPath id="${clipPathId}" clipPathUnits="userSpaceOnUse"><path d="${this.escapeAttribute(region.geometry)}" transform="${baseTransform}"/></clipPath>`,
      );

      if (!Array.isArray(plan.layers) || plan.layers.length < 2 || plan.layers.length > 3) {
        throw new BadRequestException(
          `Region "${plan.regionId}" must contain between 2 and 3 inset layers.`,
        );
      }
      const sortedLayers = [...plan.layers].sort((left, right) => right.scale - left.scale);
      const layerIds = new Set<string>();
      const outputLayers: ExecutedRegionLayer[] = [];
      for (const [index, layer] of sortedLayers.entries()) {
        if (layerIds.has(layer.id)) {
          throw new BadRequestException(`Duplicate region layer ID "${layer.id}".`);
        }
        layerIds.add(layer.id);
        this.validateLayer(layer, index);
        const transform = this.scaleAround(
          region.matrix,
          centerX,
          centerY,
          layer.scale,
        );
        const layerId = this.createId(layer.id, plan.regionId);
        const executedLayer: ExecutedRegionLayer = {
          ...layer,
          clipPathId,
          transform,
        };
        outputLayers.push(executedLayer);

        groups.push(
          `<g id="${layerId}" clip-path="url(#${clipPathId})"><path d="${this.escapeAttribute(region.geometry)}" transform="${this.toSvgMatrix(transform)}" fill="${layer.fill}" /></g>`,
        );
      }

      executed.push({ regionId: region.id, layers: outputLayers });
    }

    const { x, y, width, height } = context.viewBox;
    const svg = [
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${x} ${y} ${width} ${height}">`,
      `<defs>${defs.join('')}</defs>`,
      groups.join(''),
      '</svg>',
    ].join('');

    return { svg, layers: executed };
  }

  private assertRegionGeometry(region: GarmentRegion): void {
    if (
      !region.geometry ||
      !region.geometryBounds ||
      !region.geometryLocalBounds ||
      !region.matrix
    ) {
      throw new BadRequestException(
        `Garment region "${region.id}" has incomplete SVG geometry metadata.`,
      );
    }
  }

  private validateLayer(layer: RegionLayerInput, index: number): void {
    if (!layer || !/^[a-z0-9_-]{1,40}$/.test(layer.id || '')) {
      throw new BadRequestException(`Invalid region layer ID at index ${index}.`);
    }
    if (!/^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(layer.fill || '')) {
      throw new BadRequestException(`Invalid fill color for region layer "${layer.id}".`);
    }
    if (
      typeof layer.scale !== 'number' ||
      !Number.isFinite(layer.scale) ||
      layer.scale < 0.55 ||
      layer.scale > 1
    ) {
      throw new BadRequestException(
        `Region layer "${layer.id}" scale must be between 0.55 and 1.`,
      );
    }
  }

  private scaleAround(
    matrix: SvgMatrix,
    centerX: number,
    centerY: number,
    scale: number,
  ): SvgMatrix {
    const translateToCenter: SvgMatrix = {
      a: 1, b: 0, c: 0, d: 1, e: centerX, f: centerY,
    };
    const scaling: SvgMatrix = {
      a: scale, b: 0, c: 0, d: scale, e: 0, f: 0,
    };
    const translateBack: SvgMatrix = {
      a: 1, b: 0, c: 0, d: 1, e: -centerX, f: -centerY,
    };
    return this.multiply(
      matrix,
      this.multiply(translateToCenter, this.multiply(scaling, translateBack)),
    );
  }

  private multiply(left: SvgMatrix, right: SvgMatrix): SvgMatrix {
    return {
      a: left.a * right.a + left.c * right.b,
      b: left.b * right.a + left.d * right.b,
      c: left.a * right.c + left.c * right.d,
      d: left.b * right.c + left.d * right.d,
      e: left.a * right.e + left.c * right.f + left.e,
      f: left.b * right.e + left.d * right.f + left.f,
    };
  }

  private toSvgMatrix(matrix: SvgMatrix): string {
    const values = [matrix.a, matrix.b, matrix.c, matrix.d, matrix.e, matrix.f]
      .map((value) => Number(value.toFixed(6)));
    return `matrix(${values.join(' ')})`;
  }

  private createId(prefix: string, regionId: string): string {
    const safe = (value: string) => value.toLowerCase().replace(/[^a-z0-9_-]+/g, '-');
    return `${safe(prefix)}-${safe(regionId)}`;
  }

  private escapeAttribute(value: string): string {
    return value
      .replace(/&/g, '&amp;')
      .replace(/"/g, '&quot;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }
}
