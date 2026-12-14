import { BoundaryService } from '../../boundary/boundary.service';
import { PlacementValidator } from '../../boundary/placement-validator.service';
import { SvgBoundaryParser } from '../../boundary/svg-boundary.parser';
import { JerseyBoundaryTools } from '../../ai/tools/jersey-boundary.tools';
import { buildGraphicPolygons, GraphicSpecSchema, seamXAt } from '../graphics/garment-graphics';
import { GarmentGraphicsService } from '../graphics/garment-graphics.service';
import type { DesignAgentRunOptions, JerseyDesignAgent } from '../jersey-design-agent.service';
import { JerseyDesignStateService } from '../jersey-design-state.service';
import { SuitDesignDocumentSchema } from './suit-design-document.schema';
import { SuitDesignService } from './suit-design.service';

const boundary = new BoundaryService(new SvgBoundaryParser(), new PlacementValidator());
const boundaryTools = new JerseyBoundaryTools(boundary);
const state = new JerseyDesignStateService(boundaryTools);
const graphics = new GarmentGraphicsService(boundary);
const suit = new SuitDesignService(state, graphics, boundary, boundaryTools);

async function buildJersey() {
  let doc = await state.createEmptyDocumentV2('basketball');
  const allowed = (await boundary.getBoundary('basketball')).garmentRegions.map((r) => r.id);
  for (const [regionId, color] of Object.entries({ FRONT_BODY: '#0B1F4D', BACK_BODY: '#0B1F4D', COLLAR: '#E8B430', LEFT_SLEEVE: '#E8B430', RIGHT_SLEEVE: '#E8B430' })) {
    doc = state.setRegionColorV2(doc, regionId, color, allowed);
  }
  for (const raw of [
    { id: 'hem', primitive: 'hem-band', regionId: 'FRONT_BODY', color: '#E8B430', count: 2, counterpart: 'same' },
    { id: 'fade', primitive: 'gradient-fade', regionId: 'FRONT_BODY', color: '#1D3FBF', extent: 0.5, counterpart: 'same' },
    { id: 'sash', primitive: 'sash', regionId: 'FRONT_BODY', color: '#FFFFFF', from: 'left-shoulder', to: 'right-hem' },
  ]) {
    const spec = GraphicSpecSchema.parse(raw);
    const rendered = await graphics.render('basketball', spec);
    doc = state.upsertGraphicV2(doc, spec, rendered.overlays);
  }
  return doc;
}

describe('basketball pant template', () => {
  it('registers the pant SVG with the two leg regions (DECO is not a fixed region)', async () => {
    expect(boundary.getSupportedProductTypes()).toEqual(expect.arrayContaining(['basketball', 'basketball-pant']));
    const context = await boundary.getBoundary('basketball-pant');
    expect(context.viewBox).toEqual({ x: 0, y: 0, width: 4818, height: 4818 });
    expect(context.garmentRegions.map((r) => r.id).sort()).toEqual(['LEFT_PANT', 'RIGHT_PANT']);
  });

  it('builds mirrored leg graphics inside both legs', async () => {
    const spec = GraphicSpecSchema.parse({ id: 'h', primitive: 'hem-band', regionId: 'LEFT_PANT', color: '#E8B430', counterpart: 'mirror' });
    const rendered = await graphics.render('basketball-pant', spec);
    expect(rendered.regions).toEqual(['LEFT_PANT', 'RIGHT_PANT']);
    expect(new Set(rendered.overlays.map((o) => o.regionId))).toEqual(new Set(['LEFT_PANT', 'RIGHT_PANT']));
  });

  it('rejects upper-body primitives on a leg', async () => {
    const spec = GraphicSpecSchema.parse({ id: 's', primitive: 'sash', regionId: 'LEFT_PANT', color: '#FFFFFF' });
    await expect(graphics.render('basketball-pant', spec)).rejects.toThrow(/not allowed on LEFT_PANT/);
  });

  it('runs seam stripes / seam panels down the measured leg seam, mirrored on the right leg', async () => {
    const left = await graphics.getRegionShape('basketball-pant', 'LEFT_PANT');
    const right = await graphics.getRegionShape('basketball-pant', 'RIGHT_PANT');
    expect(seamXAt(left, 0.52)).toBeCloseTo(0.604, 3);
    expect(seamXAt(right, 0.52)).toBeCloseTo(1 - 0.604, 3);

    const stripes = buildGraphicPolygons(GraphicSpecSchema.parse({ id: 's', primitive: 'seam-stripes', regionId: 'LEFT_PANT', color: '#D50000', count: 2, width: 0.014, gap: 0.006 }), left);
    expect(stripes).toHaveLength(2);
    for (const p of stripes) {
      expect(p.points.length).toBeLessThanOrEqual(32);
      // Every stripe hugs the seam (within its own width + gap).
      for (const pt of p.points.filter((q) => q.y > 0.1 && q.y < 0.95)) expect(Math.abs(pt.x - seamXAt(left, pt.y))).toBeLessThan(0.03);
    }
    const panel = buildGraphicPolygons(GraphicSpecSchema.parse({ id: 'p', primitive: 'seam-panel', regionId: 'LEFT_PANT', color: '#F2C200', width: 0.12, secondaryColor: '#FFFFFF', panelShape: 'flare' }), left);
    expect(panel.map((p) => p.role)).toEqual(['seam-panel', 'seam-panel-edge-1', 'seam-panel-edge-1']);
    panel.forEach((p) => expect(p.points.length).toBeLessThanOrEqual(32));
  });

  it('follows the waist edge with waistband and refuses seam graphics on a jersey', async () => {
    const left = await graphics.getRegionShape('basketball-pant', 'LEFT_PANT');
    const bands = buildGraphicPolygons(GraphicSpecSchema.parse({ id: 'w', primitive: 'waistband', regionId: 'LEFT_PANT', color: '#F2C200', count: 2, height: 0.04 }), left);
    expect(bands).toHaveLength(2);
    // The waist sits at the top of the piece; the bands never reach mid-leg.
    bands.forEach((p) => p.points.forEach((pt) => expect(pt.y).toBeLessThan(0.45)));

    const front = await graphics.getRegionShape('basketball', 'FRONT_BODY');
    expect(() => buildGraphicPolygons(GraphicSpecSchema.parse({ id: 's', primitive: 'seam-stripes', regionId: 'FRONT_BODY', color: '#FFFFFF' }), front)).toThrow(/no outer side seam/);
    await expect(graphics.render('basketball', GraphicSpecSchema.parse({ id: 's', primitive: 'seam-panel', regionId: 'FRONT_BODY', color: '#FFFFFF' }))).rejects.toThrow(/not allowed/);
  });
});

describe('SuitDesignService', () => {
  it('resolves suit pieces', () => {
    expect(suit.isSuitProductType('suit')).toBe(true);
    expect(suit.isSuitProductType('basketball')).toBe(false);
    expect(suit.resolveSuitPieces('suit')).toEqual({ jersey: 'basketball', pant: 'basketball-pant' });
  });

  it('derives a valid pant document from a finished jersey and composes the suit', async () => {
    const jersey = await buildJersey();
    const pant = await suit.buildLinkedPant(jersey, 'basketball-pant', 'test');

    expect(pant.document.template.productType).toBe('basketball-pant');
    expect(pant.document.template.sourceFile).toBe('basketball-pant-pure.svg');
    expect(pant.source).toBe('rules');
    expect(pant.document.layers.colorControls).toEqual({ LEFT_PANT: '#0B1F4D', RIGHT_PANT: '#0B1F4D' });
    // Collar/sleeve trim (gold) becomes a seam stripe because the jersey has no side element.
    expect(pant.document.layers.graphics.map((g) => g.primitive).sort()).toEqual(['gradient-fade', 'hem-band', 'seam-stripes']);
    expect(pant.document.layers.graphics.find((g) => g.primitive === 'seam-stripes')?.color).toBe('#E8B430');
    const overlayRegions = new Set(pant.document.layers.overlays.map((o) => o.regionId));
    expect(overlayRegions).toEqual(new Set(['LEFT_PANT', 'RIGHT_PANT']));
    expect(pant.skipped.map((s) => s.primitive)).toContain('sash');
    expect(pant.ruleReport.passed).toBe(true);
    expect(pant.document.metadata.explanation).toContain('裤子按上衣设计自动联动');

    const suitDocument = suit.composeSuit('suit', jersey, pant);
    expect(SuitDesignDocumentSchema.safeParse(suitDocument).success).toBe(true);
    expect(suitDocument.pieces.jersey.template.productType).toBe('basketball');
    expect(suitDocument.link.source).toBe('rules');
    expect(suitDocument.renderHints.keepOnTopRegionIds.pant).toEqual([]);
  });

  it('restyles the pant with the Agent, starting from the rules baseline', async () => {
    const jersey = await buildJersey();
    const baseline = await suit.buildLinkedPant(jersey, 'basketball-pant', 'test');
    const generateDesignDocument = jest.fn(async (_system: string, _user: string, productType: string, _v1: unknown, _ids: string[], _trace: string, options: DesignAgentRunOptions) => {
      // Simulate the Agent: replace the seam stripe by a seam panel on the baseline document.
      let doc = state.cloneDocumentV2(options.initialDocumentV2!);
      doc = state.removeLayerV2(doc, 'pant-seam-trim');
      const spec = GraphicSpecSchema.parse({ id: 'insert', primitive: 'seam-panel', regionId: 'LEFT_PANT', color: '#E8B430', width: 0.1, counterpart: 'mirror' });
      doc = state.upsertGraphicV2(doc, spec, (await graphics.render(productType, spec)).overlays);
      return { text: '侧边改为金色拼片。', toolResults: [], generatedAssets: [], designDocument: {}, designDocumentV2: doc, designRuleReport: { score: 100, passed: true, issues: [] } };
    });
    const withAgent = new SuitDesignService(state, graphics, boundary, boundaryTools, { generateDesignDocument } as unknown as JerseyDesignAgent);

    const pant = await withAgent.designPantWithAgent(jersey, baseline, '海军蓝金色套装', 'test');
    const [, , productType, , regionIds, , options] = generateDesignDocument.mock.calls[0];
    expect(productType).toBe('basketball-pant');
    expect(regionIds).toEqual(expect.arrayContaining(['LEFT_PANT', 'RIGHT_PANT']));
    expect(options.initialDocumentV2?.layers.graphics.length).toBe(baseline.document.layers.graphics.length);
    expect(options.excludeToolNames).toEqual(expect.arrayContaining(['add_text', 'add_decal', 'set_visual_design_system']));
    expect(pant.source).toBe('agent');
    expect(pant.document.layers.graphics.map((g) => g.primitive).sort()).toEqual(['gradient-fade', 'hem-band', 'seam-panel']);
    expect(pant.document.visualDesignSystem).toEqual(jersey.visualDesignSystem);
    expect(pant.document.metadata.explanation).toBe('侧边改为金色拼片。');
    expect(pant.mapped).toContain('侧片 → 裤侧拼片');
  });
});
