import { BoundaryService } from '../boundary/boundary.service';
import { PlacementValidator } from '../boundary/placement-validator.service';
import { SvgBoundaryParser } from '../boundary/svg-boundary.parser';
import { GarmentSetService } from '../agent/garment-set/garment-set.service';
import { GarmentGraphicsService } from '../agent/graphics/garment-graphics.service';
import { JerseyDesignStateService } from '../agent/jersey-design-state.service';
import { AiService } from './ai.service';
import { JerseyBoundaryTools } from './tools/jersey-boundary.tools';

const boundary = new BoundaryService(new SvgBoundaryParser(), new PlacementValidator());
const boundaryTools = new JerseyBoundaryTools(boundary);
const state = new JerseyDesignStateService(boundaryTools);
const graphics = new GarmentGraphicsService(boundary);
const garmentSet = new GarmentSetService(state, graphics, boundary, boundaryTools);

const IMAGE = 'data:image/png;base64,iVBORw0KGgo=';
const JERSEY_ANALYSIS = {
  backVisible: false,
  front: { baseColor: '#0B1F4D', collarColor: '#E8B430', trimColor: '#E8B430', elements: [], artwork: { present: false } },
  back: {},
};
const SHORTS = { present: true, baseColor: '#0B1F4D', side: { type: 'stripes', colors: ['#E8B430'], count: 1, width: 'medium' } };

function makeService(analysis: Record<string, unknown>) {
  const agent = {
    resolveProductType: (t: string) => boundaryTools.resolveProductType(t),
    getTemplateBoundary: (t: string) => boundaryTools.getJerseyBoundary({ productType: t }),
  };
  const service = new AiService(
    { getBalance: async () => ({ pointsBalance: 100 }) } as never, {} as never, {} as never, agent as never,
    { isEnabled: () => false, beginDesignRequest: () => undefined, endDesignRequest: async () => undefined } as never,
    {} as never, graphics, garmentSet,
  );
  const s = service as unknown as Record<string, unknown>;
  const charge = jest.fn(async () => undefined);
  Object.assign(s, {
    createTask: async () => ({ id: 1 }),
    chargeForTask: charge,
    completeTask: async () => undefined,
    refundForFailedTask: async () => undefined,
    failTask: async () => undefined,
    persistConceptImage: async () => '/ref.png',
    analyzeConceptImagePart: async () => analysis,
    buildReferenceArtworkOverlays: async () => ({ overlays: [], generated: 0, skipped: [], previews: {} }),
  });
  const calls: Array<{ productType: string; prompt: string; context: Record<string, any> }> = [];
  s.buildDesignResult = jest.fn(async (dto: { productType: string; prompt: string }, _u: number, _t: string, _r: boolean, context: Record<string, any>) => {
    calls.push({ productType: dto.productType, prompt: dto.prompt, context });
    const doc = context.initialDocumentV2 ? state.cloneDocumentV2(context.initialDocumentV2) : await state.createEmptyDocumentV2(dto.productType);
    return {
      jerseyColors: doc.layers.colorControls,
      explanation: dto.productType + ' done',
      designDocumentV2: doc,
      designDocument: dto.productType === 'basketball' ? await state.createEmptyDocument('basketball') : undefined,
      additionalCostPoints: 0,
    };
  });
  const realize = async (dto: Record<string, unknown>) => {
    const out = await service.realizeReferenceImage(1, { imageDataUrl: IMAGE, ...dto } as never);
    return { ...out, result: out.result as Record<string, any> };
  };
  return { realize, calls, charge };
}

describe('AiService reference realization per piece', () => {
  it('a single jersey keeps the previous flow: same prompt, no piece context', async () => {
    const { realize, calls } = makeService({ ...JERSEY_ANALYSIS, shorts: SHORTS });
    const { result } = await realize({ productType: 'jersey' });
    expect(calls).toHaveLength(1);
    expect(calls[0].productType).toBe('basketball');
    expect(calls[0].prompt).toContain('Recreate the reference image the customer selected as an editable jersey');
    expect(calls[0].context).toEqual({});
    expect(result.designDocument).toBeDefined();
    expect((result as Record<string, any>).design.designedPieces).toEqual(['jersey']);
  });

  it('a suit rebuilds the jersey and the shorts from the photo', async () => {
    const { realize, calls } = makeService({ ...JERSEY_ANALYSIS, shorts: SHORTS });
    const { result } = await realize({ productType: 'suit' });
    expect(calls.map((c) => c.productType)).toEqual(['basketball', 'basketball-pant']);
    // The shorts are in the photo, so the jersey gets no "shorts follow you" note.
    expect(calls[0].context.sourceNotes).toBeUndefined();
    expect(calls[1].prompt).toContain('Recreate the shorts of the reference image');
    expect(calls[1].prompt).toContain('"primitive":"seam-stripes"');
    expect(calls[1].context.initialDocumentV2).toBeUndefined();
    expect(calls[1].context.references.map((r: { pieceId: string }) => r.pieceId)).toEqual(['jersey']);
    const design = (result as Record<string, any>).design;
    expect(design.designedPieces).toEqual(['jersey', 'pant']);
    expect(design.pieces.pant.link.mapped[0]).toContain('按参考图还原');
    expect(result.message).toContain('上衣和球裤');
  });

  it('a suit photo without shorts derives the shorts from the rebuilt jersey', async () => {
    const { realize, calls } = makeService({ ...JERSEY_ANALYSIS, shorts: { present: false } });
    const { result } = await realize({ productType: 'suit' });
    expect(calls.map((c) => c.productType)).toEqual(['basketball', 'basketball-pant']);
    expect(calls[0].context.sourceNotes?.[0]).toContain('matching suit');
    expect(calls[1].context.initialDocumentV2).toBeDefined();
    expect((result as Record<string, any>).design.pieces.pant.link).toMatchObject({ source: 'agent', from: 'jersey' });
  });

  it('a shorts-only product rebuilds the shorts and has no V1 document', async () => {
    const { realize, calls } = makeService({ ...JERSEY_ANALYSIS, shorts: SHORTS });
    const { result } = await realize({ productType: 'pant', primaryText: '23' });
    expect(calls.map((c) => c.productType)).toEqual(['basketball-pant']);
    expect(calls[0].prompt).toContain('add the customer text exactly ("23")');
    expect(result.designDocument).toBeUndefined();
    expect(result.message).toContain('球裤');
  });

  it('rejects a shorts-only request when the photo has no shorts, before charging', async () => {
    const { realize, charge } = makeService({ ...JERSEY_ANALYSIS, shorts: { present: false } });
    await expect(realize({ productType: 'pant' })).rejects.toThrow('没有识别到短裤');
    expect(charge).not.toHaveBeenCalled();
  });
});
