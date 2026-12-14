import { BadRequestException, Injectable } from '@nestjs/common';
import { BoundaryService } from '../../boundary/boundary.service';
import {
  buildGraphicOverlays,
  buildRegionShape,
  coverageOfRect,
  mirrorGraphicSpec,
  TEXTURE_PRIMITIVES,
  type GraphicSpec,
  type RegionShape,
} from './garment-graphics';
import { getTemplateGraphicsProfile, type TemplateGraphicsProfile } from './template-profiles';

export interface RenderedGraphic {
  overlays: ReturnType<typeof buildGraphicOverlays>;
  regions: string[];
  notes: string[];
}

@Injectable()
export class GarmentGraphicsService {
  private readonly shapes = new Map<string, RegionShape>();

  constructor(private readonly boundary: BoundaryService) {}

  getProfile(productType: string): TemplateGraphicsProfile {
    return getTemplateGraphicsProfile(productType);
  }

  async getRegionShape(productType: string, regionId: string): Promise<RegionShape> {
    const key = `${productType}:${regionId}`;
    const cached = this.shapes.get(key);
    if (cached) return cached;
    const { region } = await this.boundary.getGarmentRegion(productType, regionId);
    const profile = this.getProfile(productType);
    const shape = buildRegionShape(region, profile.anchorOverrides?.[regionId]);
    const seamLine = profile.seamLines?.[regionId];
    if (seamLine) shape.seamLine = seamLine.map((p) => ({ ...p }));
    this.shapes.set(key, shape);
    return shape;
  }

  /** Build all overlays for a graphic spec, including its counterpart panel. */
  async render(productType: string, spec: GraphicSpec): Promise<RenderedGraphic> {
    const profile = this.getProfile(productType);
    this.assertAllowed(profile, spec.regionId, spec.primitive);
    if (spec.primitive === 'sash') {
      const shape = await this.getRegionShape(productType, spec.regionId);
      const a = shape.anchors[spec.from || 'left-shoulder'];
      const b = shape.anchors[spec.to || 'right-hem'];
      // A "sash" between two anchors on the same side just hugs the seam and is
      // usually hidden; that is what side-panel is for.
      if (Math.abs(a.x - b.x) < 0.3) {
        throw new BadRequestException(
          `Sash ${spec.from || 'left-shoulder'} -> ${spec.to || 'right-hem'} does not cross the body (horizontal travel ${Math.round(Math.abs(a.x - b.x) * 100)}%). Use anchors on opposite sides (e.g. left-shoulder -> right-hem, left-armpit -> right-waist), or use side-panel for a seam panel.`,
        );
      }
    }

    const notes: string[] = [];
    const primaryShape = await this.getRegionShape(productType, spec.regionId);
    const overlays = buildGraphicOverlays(spec, primaryShape);
    const regions = [spec.regionId];

    if (spec.counterpart && spec.counterpart !== 'none') {
      const pairId = profile.pairedRegions[spec.regionId];
      if (!pairId) {
        notes.push(`${spec.regionId} has no counterpart region; counterpart ignored.`);
      } else {
        this.assertAllowed(profile, pairId, spec.primitive);
        const pairShape = await this.getRegionShape(productType, pairId);
        const pairSpec = spec.counterpart === 'mirror'
          ? mirrorGraphicSpec({ ...spec, regionId: pairId })
          : { ...spec, regionId: pairId };
        overlays.push(...buildGraphicOverlays(pairSpec, pairShape, 'b'));
        regions.push(pairId);
      }
    }

    if (!overlays.length) {
      throw new BadRequestException(
        `Graphic "${spec.id}" produced no visible geometry inside ${spec.regionId}; check anchors/size parameters.`,
      );
    }

    // Tell the model when a solid graphic lands in the typography zone so it
    // can keep the name/number legible (rules check contrast afterwards).
    if (!TEXTURE_PRIMITIVES.includes(spec.primitive)) {
      for (const regionId of regions) {
        const zones = profile.typographyZones[regionId] || [];
        const polys = overlays.filter((o) => o.regionId === regionId);
        for (const zone of zones) {
          const covered = coverageOfRect(polys, zone);
          if (covered > 0.08) {
            notes.push(`Covers ${Math.round(covered * 100)}% of the ${regionId} typography zone; keep names/numbers off its edges or pick contrasting text colors.`);
          }
        }
      }
    }
    return { overlays, regions, notes };
  }

  /** Anchor coordinates, useful for the Agent and for debugging. */
  async describeAnchors(productType: string, regionId: string) {
    const shape = await this.getRegionShape(productType, regionId);
    const round = (v: number) => Math.round(v * 1000) / 1000;
    return Object.fromEntries(
      Object.entries(shape.anchors).map(([key, p]) => [key, { x: round(p.x), y: round(p.y) }]),
    );
  }

  private assertAllowed(profile: TemplateGraphicsProfile, regionId: string, primitive: GraphicSpec['primitive']) {
    const allowed = profile.graphicRegions[regionId];
    if (!allowed?.length) {
      const regions = Object.keys(profile.graphicRegions).join(', ');
      throw new BadRequestException(
        `Region "${regionId}" does not accept parametric graphics on this ${profile.garmentLabel}. Use one of: ${regions}.`,
      );
    }
    if (!allowed.includes(primitive)) {
      throw new BadRequestException(`"${primitive}" is not allowed on ${regionId}. Allowed: ${allowed.join(', ')}.`);
    }
  }
}
