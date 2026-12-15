import { BoundaryService } from '../boundary/boundary.service';
import { PlacementValidator } from '../boundary/placement-validator.service';
import { SvgBoundaryParser } from '../boundary/svg-boundary.parser';
import { GarmentSetService } from '../agent/garment-set/garment-set.service';
import { GraphicSpecSchema } from '../agent/graphics/garment-graphics';
import { GarmentGraphicsService } from '../agent/graphics/garment-graphics.service';
import { JerseyDesignStateService } from '../agent/jersey-design-state.service';
import type { JerseyDesignDocumentV2 } from '../agent/schemas/jersey-design-document-v2.schema';
import { AiService } from './ai.service';
import { JerseyBoundaryTools } from './tools/jersey-boundary.tools';

const boundary = new BoundaryService(new SvgBoundaryParser(), new PlacementValidator());
const boundaryTools = new JerseyBoundaryTools(boundary);
const state = new JerseyDesignStateService(boundaryTools);
const graphics = new GarmentGraphicsService(boundary);
const garmentSet = new GarmentSetService(state, graphics, boundary, boundaryTools);

const PALETTE = {
  styleDirection: 'navy gold',
  designIntent: 'navy base with gold trims on both pieces',
  palette: [{ color: '#0B1F4D', role: 'dominant' }, { color: '#E8B430', role: 'accent' }],
  visualMotifs: [{ id: 'trim', description: 'gold trims', colors: [] as string[], frontExpression: 'trim', backExpression: 'trim' }],
  frontBackRelationship: 'same trims on both sides',
  typographyDirection: 'bold block',
  notes: [] as string[],
};

async function jerseyDoc(): Promise<JerseyDesignDocumentV2> {
  let doc = await state.createEmptyDocumentV2('basketball');
  doc = state.setVisualDesignSystemV2(doc, PALETTE);
  const allowed = (await boundary.getBoundary('basketball')).garmentRegions.map((r) => r.id);
  doc = state.setRegionColorV2(doc, 'FRONT_BODY', '#0B1F4D', allowed);
  doc = state.setRegionColorV2(doc, 'COLLAR', '#E8B430', allowed);
  const spec = GraphicSpecSchema.parse({ id: 'sides', primitive: 'side-panel', regionId: 'FRONT_BODY', color: '#E8B430', counterpart: 'mirror' });
  return state.upsertGraphicV2(doc, spec, (await graphics.render('basketball', spec)).overlays);
}

async function pantDoc(color = '#222222'): Promise<JerseyDesignDocumentV2> {
  let doc = await state.createEmptyDocumentV2('basketball-pant');
  doc = state.setRegionColorV2(doc, 'LEFT_PANT', color, ['LEFT_PANT', 'RIGHT_PANT']);
  return state.setRegionColorV2(doc, 'RIGHT_PANT', color, ['LEFT_PANT', 'RIGHT_PANT']);
}

const resultOf = (doc: JerseyDesignDocumentV2, explanation: string) => ({
  jerseyColors: doc.layers.colorControls,
  explanation,
  designDocumentV2: doc,
  additionalCostPoints: 0,
});

function makeService() {
  const service = new AiService(
    {} as never, {} as never, {} as never, { resolveProductType: (t: string) => boundaryTools.resolveProductType(t) } as never,
    { isEnabled: () => false } as never, {} as never, graphics, garmentSet,
  );
  const calls: Array<{ productType: string; context: Record<string, any> }> = [];
  const build = jest.fn(async (dto: { productType: string }, _u: number, _t: string, _r: boolean, context: Record<string, any>) => {
    calls.push({ productType: dto.productType, context });
    if (dto.productType === 'basketball') return resultOf(await jerseyDoc(), 'jersey designed');
    // The pant Agent keeps its baseline and adds a waistband.
    let doc = context.initialDocumentV2 ? state.cloneDocumentV2(context.initialDocumentV2) : await pantDoc('#333333');
    const spec = GraphicSpecSchema.parse({ id: 'waist', primitive: 'waistband', regionId: 'LEFT_PANT', color: '#E8B430', counterpart: 'mirror' });
    doc = state.upsertGraphicV2(doc, spec, (await graphics.render('basketball-pant', spec)).overlays);
    return resultOf(doc, 'pant designed');
  });
  (service as unknown as { buildDesignResult: typeof build }).buildDesignResult = build;
  const run = (dto: Record<string, unknown>) => {
    const product = garmentSet.resolveProduct(dto.productType as string);
    const targets = garmentSet.resolveTargetPieces(product, dto.pieces as string[] | undefined);
    return (service as unknown as { designProductPieces: (...args: unknown[]) => Promise<Record<string, any>> })
      .designProductPieces(product, targets, { prompt: 'navy gold', ...dto }, 1, 'test');
  };
  return { run, build, calls };
}

describe('AiService product pieces', () => {
  it('designs a whole suit: jersey from scratch, pant from the linked baseline', async () => {
    const { run, calls } = makeService();
    const result = await run({ productType: 'suit' });

    expect(calls.map((c) => c.productType)).toEqual(['basketball', 'basketball-pant']);
    expect(calls[0].context.initialDocumentV2).toBeUndefined();
    expect(calls[0].context.sourceNotes?.[0]).toContain('matching suit');
    const pant = calls[1].context;
    expect(pant.fixedVisualSystem).toBe(true);
    expect(pant.allowImageArtwork).toBe(false);
    // Baseline: the jersey side panel became a seam panel.
    expect(pant.initialDocumentV2.layers.graphics.map((g: { primitive: string }) => g.primitive)).toContain('seam-panel');
    expect(pant.references.map((r: { pieceId: string }) => r.pieceId)).toEqual(['jersey']);

    expect(result.productType).toBe('basketball-suit');
    expect(result.designedPieces).toEqual(['jersey', 'pant']);
    expect(result.designDocumentV2.template.productType).toBe('basketball');
    expect(result.pieces.pant.link).toMatchObject({ source: 'agent', from: 'jersey' });
    expect(result.pieces.pant.designDocumentV2.visualDesignSystem).toEqual(PALETTE);
    expect(Object.keys(result.garmentSet.pieces)).toEqual(['jersey', 'pant']);
    expect(result.explanation).toContain('【上衣】');
    expect(result.explanation).toContain('【球裤】');
  });

  it('linkedDesign=rules ships the pant baseline without a model call', async () => {
    const { run, calls } = makeService();
    const result = await run({ productType: 'suit', linkedDesign: 'rules' });
    expect(calls.map((c) => c.productType)).toEqual(['basketball']);
    expect(result.pieces.pant.link.source).toBe('rules');
  });

  it('edits only the pant of a suit, using the current jersey as reference', async () => {
    const { run, calls } = makeService();
    const jersey = await jerseyDoc();
    const result = await run({ productType: 'basketball-suit', pieces: ['pant'], currentDocuments: { jersey } });

    expect(calls.map((c) => c.productType)).toEqual(['basketball-pant']);
    expect(calls[0].context.initialDocumentV2).toBeDefined();
    expect(result.designedPieces).toEqual(['pant']);
    expect(result.designDocumentV2.template.productType).toBe('basketball-pant');
    expect(result.garmentSet.pieceInfo.jersey.source).toBe('kept');
    expect(result.garmentSet.pieces.jersey).toEqual(jersey);
  });

  it('edits only the jersey of a suit and keeps the current pant', async () => {
    const { run, calls } = makeService();
    const pant = await pantDoc();
    const result = await run({ productType: 'suit', pieces: ['jersey'], currentDocuments: { pant } });
    expect(calls.map((c) => c.productType)).toEqual(['basketball']);
    // The pant is not re-designed, so the jersey gets no "shorts follow you" note.
    expect(calls[0].context.sourceNotes).toEqual([]);
    expect(calls[0].context.references.map((r: { pieceId: string }) => r.pieceId)).toEqual(['pant']);
    expect(result.garmentSet.pieces.pant).toEqual(pant);
    expect(result.garmentSet.pieceInfo.pant.source).toBe('kept');
  });

  it('designs a shorts-only product from scratch with its own palette', async () => {
    const { run, calls } = makeService();
    const result = await run({ productType: 'basketball-pant' });
    expect(calls.map((c) => c.productType)).toEqual(['basketball-pant']);
    expect(calls[0].context.initialDocumentV2).toBeUndefined();
    expect(calls[0].context.fixedVisualSystem).toBe(false);
    expect(calls[0].context.productLabel).toBeUndefined();
    expect(result.designedPieces).toEqual(['pant']);
  });

  it('a failing follower piece keeps the leader and reports the error; the Agent failure falls back to the baseline', async () => {
    const { run, build } = makeService();
    const original = build.getMockImplementation()!;
    build.mockImplementation(async (dto, ...rest) => {
      if (dto.productType === 'basketball-pant') throw new Error('model timeout');
      return original(dto, ...rest);
    });
    const result = await run({ productType: 'suit' });
    expect(result.designedPieces).toEqual(['jersey', 'pant']);
    expect(result.pieces.pant.link).toMatchObject({ source: 'rules', agentError: 'model timeout' });
    expect(result.pieceErrors).toEqual({});
  });

  it('a failing primary piece fails the request', async () => {
    const { run, build } = makeService();
    build.mockImplementation(async () => { throw new Error('jersey failed'); });
    await expect(run({ productType: 'suit' })).rejects.toThrow('jersey failed');
  });
});

describe('AiService piece prompts', () => {
  const env = { key: process.env.ZHIPUAI_API_KEY, model: process.env.ZHIPU_MODEL };
  beforeAll(() => { process.env.ZHIPUAI_API_KEY = 'test'; process.env.ZHIPU_MODEL = 'test'; });
  afterAll(() => { process.env.ZHIPUAI_API_KEY = env.key; process.env.ZHIPU_MODEL = env.model; });

  async function promptFor(productType: string, context: Record<string, unknown> = {}) {
    const generateDesignDocument = jest.fn(async () => ({
      text: 'ok',
      toolResults: [{ name: 'set_region_color', content: '{"updated":true}' }],
      generatedAssets: [],
      designDocument: await state.createEmptyDocument(productType),
      designDocumentV2: await state.createEmptyDocumentV2(productType),
      designRuleReport: { score: 100, passed: true, issues: [] },
    }));
    const agent = {
      resolveProductType: (t: string) => boundaryTools.resolveProductType(t),
      getTemplateBoundary: (t: string) => boundaryTools.getJerseyBoundary({ productType: t }),
      generateDesignDocument,
    };
    const service = new AiService({} as never, {} as never, {} as never, agent as never, { isEnabled: () => false } as never, {} as never, graphics, garmentSet);
    await (service as unknown as { tryBuildToolDrivenDesignResult: (...a: unknown[]) => Promise<unknown> })
      .tryBuildToolDrivenDesignResult({ prompt: 'navy gold', productType, primaryText: 'SHARKS 23' }, 'test', context);
    const [system, user, , , , , options] = generateDesignDocument.mock.calls[0] as unknown as [string, string, string, unknown, unknown, string, { excludeToolNames: string[] }];
    return { system, user, options };
  }

  it('a single jersey keeps the original prompt, request wording and full tool set', async () => {
    const { system, user, options } = await promptFor('basketball', { pieceId: 'jersey', pieceLabel: '上衣' });
    expect(system).toContain('with different scale or placement. Not identical, never unrelated.');
    expect(system).toContain('every solid fill, including COLLAR and sleeves.');
    expect(system).toContain('the default for sashes, diagonal cuts, stripes, side panels, hem bands, chevrons, shoulder yokes');
    expect(system).toContain('Set targetRegion to FRONT_BODY for TEAM_NAME/NUMBER_FRONT');
    expect(system).not.toContain('Other piece of this');
    expect(user).toBe('Customer design request:\nnavy gold');
    expect(options.excludeToolNames).toEqual([]);
  });

  it('a shorts-only product places optional text and crests by region and keeps the required text', async () => {
    const { system, options } = await promptFor('basketball-pant', { pieceId: 'pant', pieceLabel: '球裤' });
    expect(system).toMatch(/add_text: free text placed by region \((RIGHT_PANT, LEFT_PANT|LEFT_PANT, RIGHT_PANT)\)/);
    expect(system).toContain('add_decal: at most 1 here');
    expect(system).toContain('preserve it exactly: SHARKS 23');
    expect(system).not.toContain('TEAM_NAME/NUMBER_FRONT');
    expect(options.excludeToolNames).not.toContain('add_text');
    expect(options.excludeToolNames).not.toContain('add_decal');
  });

  it('suit shorts do not repeat the jersey text unless asked', async () => {
    const baseline = await state.createEmptyDocumentV2('basketball-pant');
    const { system, options } = await promptFor('basketball-pant', {
      pieceId: 'pant', pieceLabel: '球裤', productLabel: '篮球套装', initialDocumentV2: baseline, fixedVisualSystem: true, linkNotes: ['echo the jersey'], allowImageArtwork: false,
    });
    expect(system).toContain('is already on the other piece; do not repeat it here');
    expect(options.excludeToolNames).toEqual(expect.arrayContaining(['set_visual_design_system', 'generate_panel_overlay']));
  });
});
