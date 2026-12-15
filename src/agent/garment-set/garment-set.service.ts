import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { JerseyBoundaryTools } from '../../ai/tools/jersey-boundary.tools';
import { BoundaryService } from '../../boundary/boundary.service';
import {
  resolveProductDefinition,
  type ProductDefinition,
  type ProductLinkDefinition,
  type ProductPieceDefinition,
} from '../../boundary/product-definitions';
import { GarmentGraphicsService } from '../graphics/garment-graphics.service';
import { getTemplateGraphicsProfile } from '../graphics/template-profiles';
import { JerseyDesignStateService } from '../jersey-design-state.service';
import { validateDesignDocumentV2, type DesignRuleBoundary, type DesignRuleReport } from '../rules/design-rules';
import { JerseyDesignDocumentV2Schema, type JerseyDesignDocumentV2 } from '../schemas/jersey-design-document-v2.schema';
import { describePantGraphic, planPantFromJersey, type PantLinkSkip } from './pant-link';
import {
  GarmentSetDocumentSchema,
  type GarmentSetDocument,
  type PieceLinkInfo,
} from './garment-set-document.schema';

export interface LinkedPieceResult {
  document: JerseyDesignDocumentV2;
  ruleReport: DesignRuleReport;
  mapped: string[];
  skipped: PantLinkSkip[];
}

/**
 * Product-level design helpers: resolve which pieces a product has, read the
 * client's current piece documents, derive a linked piece's baseline from its
 * leading piece (deterministic rules, no model call) and assemble the set.
 * The Agent itself runs per piece in AiService.
 */
@Injectable()
export class GarmentSetService {
  private readonly logger = new Logger(GarmentSetService.name);

  constructor(
    private readonly state: JerseyDesignStateService,
    private readonly graphics: GarmentGraphicsService,
    private readonly boundary: BoundaryService,
    private readonly boundaryTools: JerseyBoundaryTools,
  ) {}

  resolveProduct(productType?: string): ProductDefinition {
    const product = resolveProductDefinition(productType);
    const supported = this.boundary.getSupportedProductTypes();
    for (const piece of product.pieces) {
      if (!supported.includes(piece.template)) {
        throw new BadRequestException(`Product "${product.id}" needs template "${piece.template}", which is not configured.`);
      }
    }
    return product;
  }

  /** Target pieces in product order; unknown ids are rejected, none = every piece. */
  resolveTargetPieces(product: ProductDefinition, requested?: string[]): ProductPieceDefinition[] {
    if (!requested?.length) return [...product.pieces];
    const unknown = requested.filter((id) => !product.pieces.some((piece) => piece.id === id));
    if (unknown.length) {
      throw new BadRequestException(
        `Pieces ${unknown.join(', ')} do not exist on product "${product.id}". Available: ${product.pieces.map((p) => p.id).join(', ')}.`,
      );
    }
    return product.pieces.filter((piece) => requested.includes(piece.id));
  }

  incomingLink(product: ProductDefinition, pieceId: string): ProductLinkDefinition | undefined {
    return product.links.find((link) => link.to === pieceId);
  }

  outgoingLinks(product: ProductDefinition, pieceId: string): ProductLinkDefinition[] {
    return product.links.filter((link) => link.from === pieceId);
  }

  /**
   * Client documents of the product's pieces (current editor state). Invalid
   * documents or documents of another template are dropped, never trusted.
   */
  readCurrentDocuments(product: ProductDefinition, raw?: Record<string, unknown>): Record<string, JerseyDesignDocumentV2> {
    const documents: Record<string, JerseyDesignDocumentV2> = {};
    if (!raw || typeof raw !== 'object') return documents;
    for (const piece of product.pieces) {
      const value = raw[piece.id];
      if (!value) continue;
      const parsed = JerseyDesignDocumentV2Schema.safeParse(value);
      if (!parsed.success) {
        this.logger.warn(`Ignoring invalid current document for piece ${piece.id}.`);
        continue;
      }
      if (parsed.data.template.productType !== piece.template) {
        this.logger.warn(`Ignoring current document for piece ${piece.id}: template ${parsed.data.template.productType} != ${piece.template}.`);
        continue;
      }
      documents[piece.id] = parsed.data;
    }
    return documents;
  }

  /** Short model-readable summary of a piece document (colors, graphics, artwork). */
  describeDocument(document: JerseyDesignDocumentV2): string {
    const graphics = (document.layers.graphics || []).map((g) => {
      const colors = g.colors?.length ? g.colors.join('/') : [g.color, g.secondaryColor].filter(Boolean).join('/');
      return `[${g.id}] ${g.primitive} on ${g.regionId} ${colors}`;
    });
    const artwork = (document.layers.overlays || []).filter((o) => !o.groupId && (o.type === 'image' || o.type === 'svg'));
    const palette = (document.visualDesignSystem?.palette || []).map((p) => `${p.color} (${p.role})`).join(', ');
    return [
      'base colors ' + JSON.stringify(document.layers.colorControls || {}),
      palette ? 'palette ' + palette : '',
      'graphics ' + (graphics.join('; ') || 'none'),
      artwork.length ? `${artwork.length} image artwork layer(s) on ${Array.from(new Set(artwork.map((o) => o.regionId))).join('/')}` : '',
      document.layers.patterns.length ? 'patterns ' + document.layers.patterns.map((p) => p.name || p.brief).join(', ') : '',
    ].filter(Boolean).join('; ');
  }

  /** True when the document carries free image artwork (not parametric graphics). */
  hasImageArtwork(document?: JerseyDesignDocumentV2): boolean {
    return Boolean(document?.layers.overlays.some((o) => !o.groupId && (o.type === 'image' || o.type === 'svg')));
  }

  /**
   * Deterministic baseline of a linked piece, derived from its leading piece.
   * The shared visual design system is copied over.
   */
  async buildLinkedBaseline(
    source: JerseyDesignDocumentV2,
    link: ProductLinkDefinition,
    targetTemplate: string,
    traceId = 'untracked',
  ): Promise<LinkedPieceResult> {
    if (link.rule !== 'jersey-to-pant') {
      throw new BadRequestException(`Unsupported piece link rule "${String(link.rule)}".`);
    }
    const productType = this.boundaryTools.resolveProductType(targetTemplate);
    const context = await this.boundary.getBoundary(productType);
    const profile = getTemplateGraphicsProfile(productType);
    const legRegionIds = Object.keys(profile.graphicRegions);
    if (legRegionIds.length !== 2) {
      throw new BadRequestException(`Pant template "${productType}" must expose exactly two leg regions for graphics.`);
    }
    const allowedRegionIds = context.garmentRegions.map((region) => region.id);
    const trimRegionIds = (profile.trimRegionIds || []).filter((id) => allowedRegionIds.includes(id));

    const plan = planPantFromJersey(source, {
      legRegionIds: [legRegionIds[0], legRegionIds[1]],
      trimRegionIds,
      allowedPrimitives: profile.graphicRegions[legRegionIds[0]],
      hemTrimHeight: profile.hemTrimHeight ?? 0,
    });

    let document = await this.state.createEmptyDocumentV2(productType);
    if (source.visualDesignSystem) {
      document = this.state.setVisualDesignSystemV2(document, source.visualDesignSystem);
    }
    for (const [regionId, color] of Object.entries(plan.colorControls)) {
      document = this.state.setRegionColorV2(document, regionId, color, allowedRegionIds);
    }

    const skipped = [...plan.skipped];
    const mapped = [...plan.mapped];
    for (const spec of plan.graphics) {
      try {
        const rendered = await this.graphics.render(productType, spec);
        document = this.state.upsertGraphicV2(document, spec, rendered.overlays);
        mapped.push(describePantGraphic(spec));
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        this.logger.warn(`[AI Design][${traceId}] ${link.to} link skipped graphic ${spec.id}: ${reason}`);
        skipped.push({ id: spec.id, primitive: spec.primitive, reason: '生成失败：' + reason.slice(0, 160) });
      }
    }
    for (const pattern of plan.patterns) {
      document = this.state.upsertPatternV2(document, pattern);
    }

    document = this.state.parseDocumentV2({
      ...document,
      metadata: {
        ...document.metadata,
        explanation: '按上衣设计自动联动：' + mapped.join('，') + '。',
        colorsRationale: source.metadata?.colorsRationale,
      },
    });
    await this.state.assertTemplateMatchesV2(document, productType);

    const ruleReport = validateDesignDocumentV2(document, context as unknown as DesignRuleBoundary);
    this.logger.log(
      `[AI Design][${traceId}] ${link.to} linked from ${link.from}: graphics=${document.layers.graphics.length} overlays=${document.layers.overlays.length} patterns=${document.layers.patterns.length} skipped=${skipped.length} ruleScore=${ruleReport.score}`,
    );
    return { document, ruleReport, mapped, skipped };
  }

  /** Labels of what an Agent-designed linked piece contains (for the reply). */
  describeLinkedResult(document: JerseyDesignDocumentV2): string[] {
    return [
      `主色 ${Object.values(document.layers.colorControls)[0] || '未设置'}`,
      ...document.layers.graphics.map((g) => describePantGraphic(g)),
    ];
  }

  composeSet(
    product: ProductDefinition,
    documents: Record<string, JerseyDesignDocumentV2>,
    pieceInfo: Record<string, PieceLinkInfo>,
  ): GarmentSetDocument {
    // The shared palette belongs to the leading piece that has one.
    const leading = product.pieces.map((piece) => documents[piece.id]).find((doc) => doc?.visualDesignSystem);
    const keepOnTopRegionIds: Record<string, string[]> = {};
    for (const piece of product.pieces) {
      keepOnTopRegionIds[piece.id] = getTemplateGraphicsProfile(piece.template).trimRegionIds || [];
    }
    return GarmentSetDocumentSchema.parse({
      schemaVersion: 1,
      kind: 'garment-set',
      productType: product.id,
      visualDesignSystem: leading?.visualDesignSystem,
      pieces: documents,
      links: product.links.map(({ from, to, rule }) => ({ from, to, rule })),
      pieceInfo,
      renderHints: { keepOnTopRegionIds },
    });
  }
}
