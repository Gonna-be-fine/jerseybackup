import sharp = require('sharp');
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

interface MakeServiceOptions {
  imageService?: Record<string, any>;
  repository?: Record<string, any>;
  persistConceptImage?: (dataUrl: string, folder?: string) => Promise<string>;
  loadConceptImagePart?: (url: string) => Promise<{ data: string; mimeType: string }>;
  onDesign?: (
    dto: { productType: string; prompt: string },
    context: Record<string, any>,
    result: Record<string, any>,
  ) => void;
}

const STYLIZED_LETTERING_ANALYSIS = {
  backVisible: false,
  front: {
    garmentBox: [0.1, 0.1, 0.5, 0.7],
    elements: [],
    artwork: { present: false },
    lettering: [
      {
        text: 'BATANG ONIPIP',
        role: 'team-name',
        color: '#FFFFFF',
        outlineColor: '#111111',
        style: 'script',
        angle: -18,
        stylized: true,
        box: [0.18, 0.22, 0.38, 0.4],
      },
      { text: '38', role: 'number', color: '#FFFFFF', style: 'block', box: [0.18, 0.42, 0.34, 0.56] },
    ],
  },
  back: {},
  shorts: SHORTS,
};

/** Flat generated lettering canvas with a keyable border and white artwork. */
async function flatLetteringDataUrl(background = '#000000', foreground = '#FFFFFF') {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="256" height="128">
    <rect width="256" height="128" fill="${background}"/>
    <rect x="48" y="24" width="160" height="80" fill="${foreground}"/>
  </svg>`;
  const png = await sharp(Buffer.from(svg)).png().toBuffer();
  return `data:image/png;base64,${png.toString('base64')}`;
}

function makeService(analysis: Record<string, unknown>, options: MakeServiceOptions = {}) {
  const agent = {
    resolveProductType: (t: string) => boundaryTools.resolveProductType(t),
    getTemplateBoundary: (t: string) => boundaryTools.getJerseyBoundary({ productType: t }),
  };
  const repository = {
    findOne: async () => null,
    save: async (value: unknown) => value,
    ...(options.repository || {}),
  };
  const service = new AiService(
    { getBalance: async () => ({ pointsBalance: 100 }) } as never, {} as never, repository as never, agent as never,
    {
      isEnabled: () => false,
      beginDesignRequest: () => undefined,
      endDesignRequest: async () => undefined,
      ...(options.imageService || {}),
    } as never,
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
    persistConceptImage: options.persistConceptImage || (async () => '/ref.png'),
    loadConceptImagePart: options.loadConceptImagePart || (async () => ({ data: IMAGE.split(',')[1], mimeType: 'image/png' })),
    analyzeConceptImagePart: async () => analysis,
    buildReferenceArtworkOverlays: async () => ({ overlays: [], generated: 0, skipped: [], previews: {} }),
  });
  const calls: Array<{ productType: string; prompt: string; context: Record<string, any> }> = [];
  s.buildDesignResult = jest.fn(async (dto: { productType: string; prompt: string }, _u: number, _t: string, _r: boolean, context: Record<string, any>) => {
    calls.push({ productType: dto.productType, prompt: dto.prompt, context });
    const doc = context.initialDocumentV2 ? state.cloneDocumentV2(context.initialDocumentV2) : await state.createEmptyDocumentV2(dto.productType);
    const result: Record<string, any> = {
      jerseyColors: doc.layers.colorControls,
      explanation: dto.productType + ' done',
      designDocumentV2: doc,
      designDocument: dto.productType === 'basketball' ? await state.createEmptyDocument('basketball') : undefined,
      additionalCostPoints: 0,
    };
    options.onDesign?.(dto, context, result);
    return result;
  });
  const realize = async (dto: Record<string, unknown>) => {
    const out = await service.realizeReferenceImage(1, { imageDataUrl: IMAGE, ...dto } as never);
    return { ...out, result: out.result as Record<string, any> };
  };
  return { realize, calls, charge, service };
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

describe('reference lettering restoration', () => {
  it('excludes stylized lettering from add_text instructions when image lettering is available', () => {
    const { service } = makeService(STYLIZED_LETTERING_ANALYSIS);
    const prompt = (service as unknown as Record<string, any>).buildConceptRealizationPrompt(
      'recreate',
      STYLIZED_LETTERING_ANALYSIS,
      { name: 'reference image' },
      {},
      undefined,
      { letteringImages: true },
    ) as string;
    expect(prompt).toContain('Stylized reference lettering added by the backend as image layers');
    expect(prompt).toContain('"BATANG ONIPIP"');
    expect(prompt).toContain('do NOT call add_text for it');
    expect(prompt).not.toContain('"targetPathId":"TEAM_NAME"');
    // Plain reference number still uses add_text (front + hidden back copy).
    expect(prompt).toContain('"targetPathId":"NUMBER_FRONT"');
    expect(prompt).toContain('"targetPathId":"NUMBER_BACK"');

    const fallbackPrompt = (service as unknown as Record<string, any>).buildConceptRealizationPrompt(
      'recreate',
      STYLIZED_LETTERING_ANALYSIS,
      { name: 'reference image' },
      {},
      undefined,
      { letteringImages: false },
    ) as string;
    expect(fallbackPrompt).toContain('"targetPathId":"TEAM_NAME"');
    expect(fallbackPrompt).not.toContain('Stylized reference lettering added by the backend');
  });

  it('generates a stylized lettering image overlay and removes the duplicate fixed-font layer', async () => {
    const editImage = jest.fn(async () => flatLetteringDataUrl());
    const { realize } = makeService(STYLIZED_LETTERING_ANALYSIS, {
      imageService: {
        isEnabled: () => true,
        supportsReferenceEdit: () => true,
        editImage,
      },
      persistConceptImage: async (_dataUrl, folder) => (folder === 'panel-overlays' ? '/letter.png' : '/ref.png'),
      onDesign: (_dto, _context, result) => {
        const texts = [{
          id: 'agent-team-text',
          text: 'BATANG ONIPIP',
          targetPathId: 'TEAM_NAME',
          targetRegion: 'FRONT_BODY',
          x: 0.5,
          y: 0.3,
          fill: '#FFFFFF',
          fontSize: 42,
          isCurved: false,
          curveValue: 0,
        }];
        result.texts = texts;
        result.designDocumentV2.layers.texts = texts;
        result.designDocument.layers.texts = texts;
      },
    });
    const { result } = await realize({ productType: 'jersey', skipArtwork: true });
    const design = result.design as Record<string, any>;
    expect(editImage).not.toHaveBeenCalled(); // skipArtwork disables image lettering too

    const { result: fullResult } = await makeService(STYLIZED_LETTERING_ANALYSIS, {
      imageService: {
        isEnabled: () => true,
        supportsReferenceEdit: () => true,
        editImage,
      },
      persistConceptImage: async (_dataUrl, folder) => (folder === 'panel-overlays' ? '/letter.png' : '/ref.png'),
      onDesign: (_dto, _context, result) => {
        const texts = [{
          id: 'agent-team-text',
          text: 'BATANG ONIPIP',
          targetPathId: 'TEAM_NAME',
          targetRegion: 'FRONT_BODY',
          x: 0.5,
          y: 0.3,
          fill: '#FFFFFF',
          fontSize: 42,
          isCurved: false,
          curveValue: 0,
        }, {
          id: 'agent-custom-text',
          text: '  batang   onipip ',
          targetPathId: 'CUSTOM',
          targetRegion: 'FRONT_BODY',
          x: 0.5,
          y: 0.34,
          fill: '#FFFFFF',
          fontSize: 42,
          isCurved: false,
          curveValue: 0,
        }];
        result.texts = texts;
        result.designDocumentV2.layers.texts = texts;
        result.designDocument.layers.texts = texts;
      },
    }).realize({ productType: 'jersey' });

    expect(editImage).toHaveBeenCalledTimes(1);
    expect(editImage).toHaveBeenCalledWith(expect.objectContaining({
      referenceDataUrl: expect.stringContaining('data:image/png;base64,'),
      crop: expect.objectContaining({ x: expect.any(Number), y: expect.any(Number) }),
      prompt: expect.stringContaining('BATANG ONIPIP'),
      fallbackPrompt: expect.stringContaining('BATANG ONIPIP'),
    }));
    const fullDesign = fullResult.design as Record<string, any>;
    expect(fullDesign.designDocumentV2.layers.overlays).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: 'ref-letter-front-team-name-f',
        groupId: 'ref-letter-front-team-name',
        type: 'image',
        regionId: 'FRONT_BODY',
        asset: { url: '/letter.png', mimeType: 'image/png' },
        position: { x: 0.2, y: 0.2, width: 0.5, height: 0.3 },
        fit: 'contain',
        rotation: 0,
        opacity: 1,
        zIndex: 10,
      }),
    ]));
    expect(fullDesign.panelImages).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'ref-letter-front-team-name-f', assetUrl: '/letter.png' }),
    ]));
    const texts = fullDesign.designDocumentV2.layers.texts;
    expect(texts.map((text: any) => text.targetPathId).sort()).toEqual(['NUMBER_BACK', 'NUMBER_FRONT']);
    expect(texts.some((text: any) => text.text === 'BATANG ONIPIP')).toBe(false);
    expect(texts.every((text: any) => String(text.id).startsWith('ref-text-'))).toBe(true);
    expect(fullDesign.texts).toEqual(texts);
    expect(fullDesign.designDocument.layers.texts).toEqual(texts);
    expect(fullDesign.referenceLettering).toMatchObject({
      generated: 1,
      coveredTargetPathIds: ['TEAM_NAME'],
    });
    expect(fullDesign.additionalCostPoints).toBe(8);
    expect(design.referenceLettering).toMatchObject({ generated: 0, disabledByRequest: true });
  });

  it('restores editable text layers when image lettering fails', async () => {
    const editImage = jest.fn(async () => {
      throw new Error('provider boom');
    });
    const { realize } = makeService(STYLIZED_LETTERING_ANALYSIS, {
      imageService: {
        isEnabled: () => true,
        supportsReferenceEdit: () => true,
        editImage,
      },
    });
    const { result } = await realize({ productType: 'jersey' });
    const design = result.design as Record<string, any>;
    const texts = design.designDocumentV2.layers.texts;
    // The Agent left out every text layer; all reference calls are restored as editable text.
    expect(editImage).toHaveBeenCalledTimes(1);
    expect(texts).toHaveLength(3);
    expect(texts).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: 'ref-text-team-name',
        text: 'BATANG ONIPIP',
        targetPathId: 'TEAM_NAME',
        targetRegion: 'FRONT_BODY',
        fill: '#FFFFFF',
        fontFamily: 'Marguerite',
        isCurved: false,
        curveValue: 0,
      }),
      expect.objectContaining({ id: 'ref-text-number-front', text: '38', targetPathId: 'NUMBER_FRONT' }),
      expect.objectContaining({ id: 'ref-text-number-back', text: '38', targetPathId: 'NUMBER_BACK' }),
    ]));
    expect(design.texts).toEqual(texts);
    expect(design.designDocument.layers.texts).toEqual(texts);
    expect(design.referenceLettering.generated).toBe(0);
    expect(design.referenceLettering.skipped[0].reason).toContain('provider boom');
    expect(design.additionalCostPoints).toBe(0);
  });

  it('does not add reference lettering when customer text overrides it', async () => {
    const editImage = jest.fn(async () => flatLetteringDataUrl());
    const { realize, calls } = makeService(STYLIZED_LETTERING_ANALYSIS, {
      imageService: {
        isEnabled: () => true,
        supportsReferenceEdit: () => true,
        editImage,
      },
      onDesign: (_dto, _context, result) => {
        const texts = [{
          id: 'customer-text',
          text: '23',
          targetPathId: 'TEAM_NAME',
          targetRegion: 'FRONT_BODY',
          x: 0.5,
          y: 0.3,
          fill: '#FFFFFF',
          fontSize: 42,
          isCurved: false,
          curveValue: 0,
        }];
        result.texts = texts;
        result.designDocumentV2.layers.texts = texts;
        result.designDocument.layers.texts = texts;
      },
    });
    const { result } = await realize({ productType: 'jersey', primaryText: '23' });
    const design = result.design as Record<string, any>;
    expect(calls[0].prompt).toContain('add the customer text exactly ("23")');
    expect(calls[0].prompt).not.toContain('Stylized reference lettering added by the backend');
    expect(editImage).not.toHaveBeenCalled();
    expect(design.designDocumentV2.layers.overlays).toEqual([]);
    expect(design.designDocumentV2.layers.texts.map((text: any) => text.text)).toEqual(['23']);
    expect(design.referenceLettering).toBeUndefined();
    expect(design.additionalCostPoints).toBe(0);
  });
});
