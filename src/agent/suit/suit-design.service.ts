import { BadRequestException, Injectable, Logger, Optional } from '@nestjs/common';
import { JerseyBoundaryTools } from '../../ai/tools/jersey-boundary.tools';
import { BoundaryService } from '../../boundary/boundary.service';
import { GarmentGraphicsService } from '../graphics/garment-graphics.service';
import { getTemplateGraphicsProfile } from '../graphics/template-profiles';
import { JerseyDesignAgent } from '../jersey-design-agent.service';
import { JerseyDesignStateService } from '../jersey-design-state.service';
import { validateDesignDocumentV2, type DesignRuleBoundary, type DesignRuleReport } from '../rules/design-rules';
import type { JerseyDesignDocumentV2 } from '../schemas/jersey-design-document-v2.schema';
import { describePantGraphic, planPantFromJersey, type PantLinkSkip } from './pant-link';
import { SuitDesignDocumentSchema, type SuitDesignDocument } from './suit-design-document.schema';

export interface LinkedPantResult {
  document: JerseyDesignDocumentV2;
  ruleReport: DesignRuleReport;
  mapped: string[];
  skipped: PantLinkSkip[];
  /** rules = deterministic link only; agent = restyled by the pant Agent. */
  source: 'rules' | 'agent';
  /** Set when the Agent pass failed and the rules baseline was kept. */
  agentError?: string;
}

/** Tools the pant Agent must not use: text/crest belong to the jersey, the palette is shared. */
const PANT_AGENT_EXCLUDED_TOOLS = ['add_text', 'add_decal', 'generate_panel_overlay', 'search_jersey_assets', 'set_visual_design_system'];
const PANT_AGENT_MAX_ROUNDS = 8;

/**
 * Builds the pant piece of a suit from the finished jersey document: first a
 * deterministic baseline (link rules, no model call), then optionally a short
 * Agent pass that restyles the shorts with the leg graphics (seam stripes,
 * seam panels, waistband, cuffs...). Also assembles the suit document.
 */
@Injectable()
export class SuitDesignService {
  private readonly logger = new Logger(SuitDesignService.name);

  constructor(
    private readonly state: JerseyDesignStateService,
    private readonly graphics: GarmentGraphicsService,
    private readonly boundary: BoundaryService,
    private readonly boundaryTools: JerseyBoundaryTools,
    @Optional() private readonly agent?: JerseyDesignAgent,
  ) {}

  isSuitProductType(productType?: string): boolean {
    return this.boundaryTools.isSuitProductType(productType || '');
  }

  resolveSuitPieces(productType: string) {
    return this.boundaryTools.resolveSuitPieces(productType);
  }

  async buildLinkedPant(
    jersey: JerseyDesignDocumentV2,
    pantProductType: string,
    traceId = 'untracked',
  ): Promise<LinkedPantResult> {
    const productType = this.boundaryTools.resolveProductType(pantProductType);
    const context = await this.boundary.getBoundary(productType);
    const profile = getTemplateGraphicsProfile(productType);
    const legRegionIds = Object.keys(profile.graphicRegions);
    if (legRegionIds.length !== 2) {
      throw new BadRequestException(`Pant template "${productType}" must expose exactly two leg regions for graphics.`);
    }
    const allowedRegionIds = context.garmentRegions.map((region) => region.id);
    const trimRegionIds = (profile.trimRegionIds || []).filter((id) => allowedRegionIds.includes(id));

    const plan = planPantFromJersey(jersey, {
      legRegionIds: [legRegionIds[0], legRegionIds[1]],
      trimRegionIds,
      allowedPrimitives: profile.graphicRegions[legRegionIds[0]],
      hemTrimHeight: profile.hemTrimHeight ?? 0,
    });

    let document = await this.state.createEmptyDocumentV2(productType);
    if (jersey.visualDesignSystem) {
      document = this.state.setVisualDesignSystemV2(document, jersey.visualDesignSystem);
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
        this.logger.warn(`[AI Design][${traceId}] pant link skipped graphic ${spec.id}: ${reason}`);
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
        explanation: '裤子按上衣设计自动联动：' + mapped.join('，') + '。',
        colorsRationale: jersey.metadata?.colorsRationale,
      },
    });
    await this.state.assertTemplateMatchesV2(document, productType);

    const ruleReport = validateDesignDocumentV2(document, context as unknown as DesignRuleBoundary);
    this.logger.log(
      `[AI Design][${traceId}] pant linked: graphics=${document.layers.graphics.length} overlays=${document.layers.overlays.length} patterns=${document.layers.patterns.length} skipped=${skipped.length} ruleScore=${ruleReport.score}`,
    );
    return { document, ruleReport, mapped, skipped, source: 'rules' };
  }

  /**
   * Let the Agent design the shorts style on top of the rules baseline. The
   * jersey's visual design system is shared and fixed; text and crests stay
   * on the jersey. Throws on failure: the caller keeps the baseline.
   */
  async designPantWithAgent(
    jersey: JerseyDesignDocumentV2,
    baseline: LinkedPantResult,
    customerBrief: string,
    traceId = 'untracked',
  ): Promise<LinkedPantResult> {
    if (!this.agent) throw new Error('JerseyDesignAgent is not available for the pant pass.');
    const productType = baseline.document.template.productType;
    const context = await this.boundary.getBoundary(productType);
    const profile = getTemplateGraphicsProfile(productType);
    const regionIds = context.garmentRegions.map((region) => region.id);
    const [primaryLeg] = Object.keys(profile.graphicRegions);
    const allowed = profile.graphicRegions[primaryLeg] || [];

    const describeGraphics = (doc: JerseyDesignDocumentV2) =>
      (doc.layers.graphics || []).map((g) => {
        const colors = g.colors?.length ? g.colors.join('/') : [g.color, g.secondaryColor].filter(Boolean).join('/');
        return `[${g.id}] ${g.primitive} on ${g.regionId} ${colors}`;
      }).join('; ') || 'none';
    const palette = (jersey.visualDesignSystem?.palette || []).map((p) => `${p.color} (${p.role})`).join(', ') || 'see jersey colors';

    const systemPrompt = [
      '# Role',
      'You are a senior sportswear designer finishing the matching shorts of a basketball suit. The jersey is already designed; design the shorts so the set reads as one uniform. All changes happen via tool calls. Your final reply is only a concise Chinese explanation of the shorts design: never output JSON, SVG or path data.',
      '',
      '# The garment',
      ...profile.designNotes.map((note) => '- ' + note),
      `- Regions: ${regionIds.join(', ')}. Base color with set_region_color on both legs.`,
      '',
      '# Workflow',
      '1. Call get_design_state: it already holds a baseline derived from the jersey (base colors and carried-over graphics).',
      '2. Decide the shorts style: a side treatment (seam-stripes or seam-panel, or deliberately none), optionally a waistband and leg cuffs (hem-band), and at most one texture. Keep, adjust (same id) or remove_design_layer baseline graphics as needed.',
      '3. Build every leg graphic with add_graphic on ' + primaryLeg + ' with counterpart "mirror".',
      '4. Call check_design_rules, fix real problems, then finish.',
      '',
      '# Design principles',
      '- Use only the jersey palette: ' + palette + '. Do not change the visual design system.',
      '- Echo the jersey: its side panels / side stripes / trim colors become the shorts side treatment; its hem bands become cuffs. Same edge language, quieter scale.',
      '- 2-4 graphics in total usually look best; restraint looks premium.',
      '',
      '# Tool rules',
      '- add_graphic primitives allowed on the legs: ' + allowed.join(', ') + '.',
      '- seam-stripes = 1-6 thin lines centred on the outer side seam (count, width 0.006-0.03 per line, gap, colors cycle, y = start height (0 = from the waistband, 0.4 = from mid-thigh), taper, cut angled = pointed top).',
      '- seam-panel = wide side insert centred on the seam (width 0.05-0.25, panelShape straight|flare|bow|crescent|hourglass, taper, curve, cut angled = pointed top, colors 2-5 blend top -> hem, secondaryColor + accentLines 1-2 = piping on both edges, edgeWidth).',
      '- waistband = 1-3 bands following the waist edge (height 0.03-0.08, count, gap, colors one per band).',
      '- hem-band = leg cuffs at the leg opening (height 0.03-0.06, count 1-3, gap).',
      '- Use stable lowercase ids; re-call add_graphic with the same id to adjust.',
      '',
      '# Context',
      'Jersey base colors: ' + JSON.stringify(jersey.layers.colorControls || {}) + '.',
      'Jersey graphics: ' + describeGraphics(jersey) + '.',
      'Current shorts baseline: ' + describeGraphics(baseline.document) + '.',
    ].join('\n');
    const userPrompt = 'Customer brief for the whole suit:\n' + (customerBrief || '(none)') + '\n\nDesign the matching shorts now.';

    const run = await this.agent.generateDesignDocument(
      systemPrompt,
      userPrompt,
      productType,
      undefined,
      regionIds,
      traceId + ':pant',
      {
        initialDocumentV2: baseline.document,
        maxModelRounds: PANT_AGENT_MAX_ROUNDS,
        excludeToolNames: PANT_AGENT_EXCLUDED_TOOLS,
      },
    );
    const document = this.state.parseDocumentV2({
      ...run.designDocumentV2,
      // The shared palette always comes from the jersey.
      visualDesignSystem: jersey.visualDesignSystem ?? run.designDocumentV2.visualDesignSystem,
      metadata: { ...run.designDocumentV2.metadata, explanation: run.text },
    });
    await this.state.assertTemplateMatchesV2(document, productType);
    const mapped = [
      `裤身主色 ${Object.values(document.layers.colorControls)[0] || '未设置'}`,
      ...document.layers.graphics.map((g) => describePantGraphic(g)),
    ];
    this.logger.log(
      `[AI Design][${traceId}] pant agent done: graphics=${document.layers.graphics.length} overlays=${document.layers.overlays.length} ruleScore=${run.designRuleReport.score}`,
    );
    return {
      document,
      ruleReport: run.designRuleReport,
      mapped,
      skipped: baseline.skipped,
      source: 'agent',
    };
  }

  composeSuit(productType: string, jersey: JerseyDesignDocumentV2, pant: LinkedPantResult): SuitDesignDocument {
    const jerseyProfile = getTemplateGraphicsProfile(jersey.template.productType);
    const pantProfile = getTemplateGraphicsProfile(pant.document.template.productType);
    return SuitDesignDocumentSchema.parse({
      schemaVersion: 1,
      kind: 'suit',
      productType,
      visualDesignSystem: jersey.visualDesignSystem,
      linkPieces: true,
      pieces: { jersey, pant: pant.document },
      renderHints: {
        keepOnTopRegionIds: {
          jersey: jerseyProfile.trimRegionIds || [],
          pant: pantProfile.trimRegionIds || [],
        },
      },
      link: { source: pant.source, mapped: pant.mapped, skipped: pant.skipped, agentError: pant.agentError },
    });
  }
}
