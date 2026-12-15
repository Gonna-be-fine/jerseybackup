import { BadRequestException } from '@nestjs/common';
import { BoundaryService } from '../../boundary/boundary.service';
import { PlacementValidator } from '../../boundary/placement-validator.service';
import { SvgBoundaryParser } from '../../boundary/svg-boundary.parser';
import { JerseyBoundaryTools } from '../../ai/tools/jersey-boundary.tools';
import { buildGraphicPolygons, GraphicSpecSchema, seamXAt } from '../graphics/garment-graphics';
import { GarmentGraphicsService } from '../graphics/garment-graphics.service';
import { JerseyDesignStateService } from '../jersey-design-state.service';
import { GarmentSetDocumentSchema } from './garment-set-document.schema';
import { GarmentSetService } from './garment-set.service';

const boundary = new BoundaryService(new SvgBoundaryParser(), new PlacementValidator());
const boundaryTools = new JerseyBoundaryTools(boundary);
const state = new JerseyDesignStateService(boundaryTools);
const graphics = new GarmentGraphicsService(boundary);
const garmentSet = new GarmentSetService(state, graphics, boundary, boundaryTools);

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
    expect(context.textPaths).toEqual([]);
    expect(context.imageSlots).toEqual([]);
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
    bands.forEach((p) => p.points.forEach((pt) => expect(pt.y).toBeLessThan(0.45)));

    const front = await graphics.getRegionShape('basketball', 'FRONT_BODY');
    expect(() => buildGraphicPolygons(GraphicSpecSchema.parse({ id: 's', primitive: 'seam-stripes', regionId: 'FRONT_BODY', color: '#FFFFFF' }), front)).toThrow(/no outer side seam/);
    await expect(graphics.render('basketball', GraphicSpecSchema.parse({ id: 's', primitive: 'seam-panel', regionId: 'FRONT_BODY', color: '#FFFFFF' }))).rejects.toThrow(/not allowed/);
  });

  it('crosses the seam with leg-sash / leg-chevron and runs seam-symbols down it', async () => {
    const left = await graphics.getRegionShape('basketball-pant', 'LEFT_PANT');
    const spec = (raw: Record<string, unknown>) => GraphicSpecSchema.parse({ id: 'g', regionId: 'LEFT_PANT', color: '#F2C200', ...raw });

    const sash = buildGraphicPolygons(spec({ primitive: 'leg-sash', y: 0.55, angle: 30, secondaryColor: '#FFFFFF' }), left);
    expect(sash.map((p) => p.role)).toEqual(['leg-sash', 'leg-sash-piping', 'leg-sash-piping']);
    // The band runs across both halves of the unfolded leg (left and right of the seam).
    const xs = sash[0].points.map((p) => p.x);
    expect(Math.min(...xs)).toBeLessThan(0.1);
    expect(Math.max(...xs)).toBeGreaterThan(0.9);

    const chevron = buildGraphicPolygons(spec({ primitive: 'leg-chevron', y: 0.7, count: 2 }), left);
    expect(chevron).toHaveLength(2);
    // The apex (the lowest point of a downward V) sits on the seam.
    const apex = chevron[0].points.reduce((a, b) => (b.y > a.y ? b : a));
    expect(Math.abs(apex.x - seamXAt(left, 0.7))).toBeLessThan(0.02);

    const symbols = buildGraphicPolygons(spec({ primitive: 'seam-symbols', symbol: 'star', count: 5 }), left);
    expect(symbols).toHaveLength(5);
    for (const p of symbols) {
      const cx = p.points.reduce((s, q) => s + q.x, 0) / p.points.length;
      const cy = p.points.reduce((s, q) => s + q.y, 0) / p.points.length;
      expect(Math.abs(cx - seamXAt(left, cy))).toBeLessThan(0.03);
    }

    // Mirrored on the right leg, rendered on both legs.
    const rendered = await graphics.render('basketball-pant', spec({ primitive: 'leg-sash', angle: 30, counterpart: 'mirror' }));
    expect(rendered.regions).toEqual(['LEFT_PANT', 'RIGHT_PANT']);
  });
});

describe('GarmentSetService', () => {
  it('resolves products and their pieces (single garments are one-piece sets)', () => {
    expect(garmentSet.resolveProduct('suit').pieces.map((p) => [p.id, p.template])).toEqual([['jersey', 'basketball'], ['pant', 'basketball-pant']]);
    expect(garmentSet.resolveProduct('basketball').id).toBe('basketball-jersey');
    expect(garmentSet.resolveProduct('jersey').id).toBe('basketball-jersey');
    expect(garmentSet.resolveProduct('shorts').id).toBe('basketball-pant');
    expect(garmentSet.resolveProduct('篮球短裤').id).toBe('basketball-pant');
    // Unknown labels keep the historical jersey behaviour.
    expect(garmentSet.resolveProduct('sportswear').id).toBe('basketball-jersey');
    expect(garmentSet.resolveProduct(undefined).id).toBe('basketball-jersey');
  });

  it('selects target pieces in product order and rejects unknown ones', () => {
    const suit = garmentSet.resolveProduct('basketball-suit');
    expect(garmentSet.resolveTargetPieces(suit).map((p) => p.id)).toEqual(['jersey', 'pant']);
    expect(garmentSet.resolveTargetPieces(suit, ['pant', 'jersey']).map((p) => p.id)).toEqual(['jersey', 'pant']);
    expect(garmentSet.resolveTargetPieces(suit, ['pant']).map((p) => p.id)).toEqual(['pant']);
    expect(() => garmentSet.resolveTargetPieces(garmentSet.resolveProduct('basketball-pant'), ['jersey'])).toThrow(BadRequestException);
    expect(garmentSet.incomingLink(suit, 'pant')?.from).toBe('jersey');
    expect(garmentSet.incomingLink(suit, 'jersey')).toBeUndefined();
  });

  it('only trusts current documents that match the piece template', async () => {
    const suit = garmentSet.resolveProduct('basketball-suit');
    const jersey = await buildJersey();
    const documents = garmentSet.readCurrentDocuments(suit, { jersey, pant: jersey, other: jersey, broken: { nope: 1 } });
    expect(Object.keys(documents)).toEqual(['jersey']);
  });

  it('derives a valid pant baseline from a finished jersey and composes the set', async () => {
    const suit = garmentSet.resolveProduct('basketball-suit');
    const jersey = await buildJersey();
    const pant = await garmentSet.buildLinkedBaseline(jersey, garmentSet.incomingLink(suit, 'pant')!, 'basketball-pant', 'test');

    expect(pant.document.template.productType).toBe('basketball-pant');
    expect(pant.document.template.sourceFile).toBe('basketball-pant-pure.svg');
    expect(pant.document.layers.colorControls).toEqual({ LEFT_PANT: '#0B1F4D', RIGHT_PANT: '#0B1F4D' });
    // Collar/sleeve trim (gold) becomes a seam stripe because the jersey has no side element.
    expect(pant.document.layers.graphics.map((g) => g.primitive).sort()).toEqual(['gradient-fade', 'hem-band', 'seam-stripes']);
    expect(pant.document.layers.graphics.find((g) => g.primitive === 'seam-stripes')?.color).toBe('#E8B430');
    expect(new Set(pant.document.layers.overlays.map((o) => o.regionId))).toEqual(new Set(['LEFT_PANT', 'RIGHT_PANT']));
    expect(pant.skipped.map((s) => s.primitive)).toContain('sash');
    expect(pant.ruleReport.passed).toBe(true);
    expect(pant.document.metadata.explanation).toContain('按上衣设计自动联动');
    expect(garmentSet.describeLinkedResult(pant.document)).toContain('裤侧条（取上衣镶边色）');

    const set = garmentSet.composeSet(suit, { jersey, pant: pant.document }, {
      jersey: { source: 'agent', mapped: [], skipped: [] },
      pant: { source: 'rules', from: 'jersey', mapped: pant.mapped, skipped: pant.skipped },
    });
    expect(GarmentSetDocumentSchema.safeParse(set).success).toBe(true);
    expect(set.productType).toBe('basketball-suit');
    expect(Object.keys(set.pieces)).toEqual(['jersey', 'pant']);
    expect(set.links).toEqual([{ from: 'jersey', to: 'pant', rule: 'jersey-to-pant' }]);
    expect(set.renderHints.keepOnTopRegionIds).toEqual({ jersey: [], pant: [] });
  });

  it('summarizes a piece for the other pieces prompts', async () => {
    const summary = garmentSet.describeDocument(await buildJersey());
    expect(summary).toContain('FRONT_BODY');
    expect(summary).toContain('[sash] sash on FRONT_BODY');
    expect(garmentSet.hasImageArtwork(await buildJersey())).toBe(false);
  });
});
