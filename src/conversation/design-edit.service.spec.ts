import { BoundaryService } from '../boundary/boundary.service';
import { PlacementValidator } from '../boundary/placement-validator.service';
import { SvgBoundaryParser } from '../boundary/svg-boundary.parser';
import { JerseyBoundaryTools } from '../ai/tools/jersey-boundary.tools';
import { GarmentSetService } from '../agent/garment-set/garment-set.service';
import { GarmentGraphicsService } from '../agent/graphics/garment-graphics.service';
import { JerseyDesignStateService } from '../agent/jersey-design-state.service';
import type { JerseyDesignDocumentV2 } from '../agent/schemas/jersey-design-document-v2.schema';
import { JerseyDesignStateTools } from '../agent/tools/jersey-design-state.tools';
import type { ImageGenerationService } from '../image-generation/image-generation.service';
import { DesignEditService } from './design-edit.service';

jest.mock('../common/generated-image-storage', () => ({
  persistGeneratedImage: jest.fn(async () => 'http://x/new-logo.png'),
}));

const boundary = new BoundaryService(new SvgBoundaryParser(), new PlacementValidator());
const boundaryTools = new JerseyBoundaryTools(boundary);
const state = new JerseyDesignStateService(boundaryTools);
const graphics = new GarmentGraphicsService(boundary);
const garmentSet = new GarmentSetService(state, graphics, boundary, boundaryTools);

type AnyTool = { name: string; invoke: (args: unknown) => Promise<string> };
type Call = [string, Record<string, unknown>];

/**
 * A fake Agent that executes a scripted list of tool calls with the REAL
 * design-state tools, exactly as generateDesignDocument would wire them.
 */
function scriptedAgent(calls: Call[], text = '已完成修改。') {
  const imageGeneration = { isEnabled: () => false } as unknown as ImageGenerationService;
  const stateTools = new JerseyDesignStateTools(state, imageGeneration, graphics);
  const generateDesignDocument = jest.fn(async (
    _system: string, _user: string, template: string, _a: unknown, _b: unknown, _trace: string,
    options: { initialDocumentV2: JerseyDesignDocumentV2; extraTools: AnyTool[]; focusLayerIds?: string[] },
  ) => {
    let doc = state.cloneDocumentV2(options.initialDocumentV2);
    const context = await boundary.getBoundary(template);
    const regionsWith = (op: string) => context.garmentRegions.filter((r) => r.allowedOperations.includes(op)).map((r) => r.id);
    const tools = [
      ...(stateTools.getLangChainToolsV2({
        getDocument: () => doc,
        setDocument: (next) => { doc = state.parseDocumentV2(next); },
        allowedPhysicalRegionIds: context.garmentRegions.map((r) => r.id),
        addGeneratedAsset: () => undefined,
        productType: template,
        textRegionIds: regionsWith('text'),
        decalRegionIds: regionsWith('decal'),
        enableEditTools: true,
        focusLayerIds: options.focusLayerIds,
      }) as unknown as AnyTool[]),
      ...options.extraTools,
    ];
    for (const [name, args] of calls) {
      const selected = tools.find((t) => t.name === name);
      if (!selected) throw new Error(`scripted tool ${name} is not registered`);
      await selected.invoke(args);
    }
    return { text, toolResults: [], generatedAssets: [], designDocumentV2: doc, designDocument: undefined, designRuleReport: undefined };
  });
  return {
    generateDesignDocument,
    getTemplateBoundary: (template: string) => boundaryTools.getJerseyBoundary({ productType: template }),
    resolveProductType: (template: string) => boundaryTools.resolveProductType(template),
  };
}

function makeService(calls: Call[], options: { imageFails?: boolean; balance?: number } = {}) {
  const agent = scriptedAgent(calls);
  const imageGeneration = {
    isEnabled: () => true,
    beginDesignRequest: jest.fn(),
    endDesignRequest: jest.fn(async () => undefined),
    generateImage: jest.fn(async () => {
      if (options.imageFails) throw new Error('provider exploded');
      return 'data:image/png;base64,AAAA';
    }),
  };
  const points = {
    consumePoints: jest.fn(async () => undefined),
    refundPoints: jest.fn(async () => undefined),
    getBalance: jest.fn(async () => ({ pointsBalance: options.balance ?? 100 })),
  };
  const tasks = {
    create: (value: Record<string, unknown>) => ({ ...value }),
    save: jest.fn(async (value: Record<string, unknown>) => ({ id: 7, ...value })),
  };
  const service = new DesignEditService(
    agent as never, state, garmentSet, imageGeneration as never, points as never, tasks as never,
  );
  return { service, agent, imageGeneration, points };
}

const textLayer = (targetPathId: 'TEAM_NAME' | 'NUMBER_FRONT', value: string) => ({
  text: value, targetPathId, targetRegion: 'FRONT_BODY', x: 0.5, y: targetPathId === 'TEAM_NAME' ? 0.3 : 0.55,
  fill: '#FFFFFF', fontSize: 60, isCurved: false, curveValue: 0,
});

async function jerseyDoc(): Promise<JerseyDesignDocumentV2> {
  const empty = await state.createEmptyDocumentV2('basketball');
  const withLayers = state.parseDocumentV2({
    ...empty,
    layers: {
      ...empty.layers,
      colorControls: { FRONT_BODY: '#111111', BACK_BODY: '#111111' },
      texts: [textLayer('TEAM_NAME', 'NETS'), textLayer('NUMBER_FRONT', '23')],
      decals: [{ id: 'crest', role: 'team crest', targetSlotId: 'LOGO_TEAM', designIdea: 'shield crest', imagenPrompt: 'a shield crest', scale: 0.3, assetUrl: 'http://x/crest.png', mimeType: 'image/png', status: 'completed' }],
    },
  });
  const spec = { id: 'sash', primitive: 'sash' as const, regionId: 'FRONT_BODY', color: '#C8102E', opacity: 1, counterpart: 'mirror' as const };
  const rendered = await graphics.render('basketball', spec);
  return state.upsertGraphicV2(withLayers, spec, rendered.overlays);
}

async function pantDoc(): Promise<JerseyDesignDocumentV2> {
  const empty = await state.createEmptyDocumentV2('basketball-pant');
  const withDecal = state.parseDocumentV2({
    ...empty,
    layers: {
      ...empty.layers,
      colorControls: { LEFT_PANT: '#111111', RIGHT_PANT: '#111111' },
      decals: [{ id: 'leg-logo', role: 'leg logo', targetRegion: 'RIGHT_PANT', x: 0.7, y: 0.8, designIdea: 'star', imagenPrompt: 'a star emblem', scale: 0.3, assetUrl: 'http://x/star.png', mimeType: 'image/png', status: 'completed' }],
    },
  });
  const spec = { id: 'side', primitive: 'seam-stripes' as const, regionId: 'LEFT_PANT', color: '#FFFFFF', opacity: 1, counterpart: 'mirror' as const, count: 2 };
  const rendered = await graphics.render('basketball-pant', spec);
  return state.upsertGraphicV2(withDecal, spec, rendered.overlays);
}

describe('DesignEditService', () => {
  it('scenario 5: adds a rabbit logo to the jersey, generates only that image, touches nothing else', async () => {
    const before = await jerseyDoc();
    const { service, agent, imageGeneration } = makeService([
      ['add_decal', { id: 'rabbit', role: 'mascot logo', targetSlotId: 'LOGO_TOP_LEFT', designIdea: 'cute bunny', imagenPrompt: 'a cute cartoon bunny mascot emblem', scale: 0.3 }],
    ]);
    const result = await service.edit({ message: '上衣添加一个可爱的小兔子logo', productType: 'suit', pieceId: 'jersey', document: before });

    expect(result.status).toBe('done');
    expect(result.changes).toEqual([{ op: 'add', kind: 'decal', id: 'rabbit' }]);
    expect(imageGeneration.generateImage).toHaveBeenCalledTimes(1);
    const rabbit = result.designDocumentV2.layers.decals.find((d) => d.id === 'rabbit')!;
    expect(rabbit).toMatchObject({ assetUrl: 'http://x/new-logo.png', status: 'completed' });
    expect(typeof (rabbit as { leftRatio?: number }).leftRatio).toBe('number');
    // The crest keeps its image; the sash geometry is untouched.
    expect(result.designDocumentV2.layers.decals.find((d) => d.id === 'crest')!.assetUrl).toBe('http://x/crest.png');
    expect(result.designDocumentV2.layers.overlays.filter((o) => o.groupId === 'sash')).toEqual(before.layers.overlays.filter((o) => o.groupId === 'sash'));
    expect(result.focusLayerIds).toEqual(['rabbit']);

    const [system, , template, , , , options] = agent.generateDesignDocument.mock.calls[0];
    expect(template).toBe('basketball');
    expect(system).toContain('[sash] sash FRONT_BODY');
    expect(options).toMatchObject({ ruleRepair: 'off', enableEditTools: true, maxModelRounds: 6 });
    expect((options as unknown as { includeToolNames: string[] }).includeToolNames).not.toContain('get_design_state');
    expect((options as unknown as { includeToolNames: string[] }).includeToolNames).not.toContain('set_visual_design_system');
  });

  it('scenario 6: deletes the chest team name of a document whose texts had no ids', async () => {
    const { service } = makeService([['remove_design_layer', { layerId: 'text-team_name' }]]);
    const result = await service.edit({ message: '上衣删除胸口的队名', productType: 'jersey', document: await jerseyDoc() });
    expect(result.assignedLayerIds).toEqual(['text-team_name', 'text-number_front']);
    expect(result.changes).toEqual([{ op: 'remove', kind: 'text', id: 'text-team_name' }]);
    expect(result.designDocumentV2.layers.texts.map((t) => t.text)).toEqual(['23']);
    // Only a removal: the previous focus no longer has a referent.
    const again = await service.edit({ message: '删掉队名', productType: 'jersey', document: await jerseyDoc(), focusLayerIds: ['sash'] });
    expect(again.focusLayerIds).toEqual([]);
  });

  it('scenario 7: swaps the pant icon in place without rebuilding the pant from the jersey', async () => {
    const before = await pantDoc();
    const { service, agent, imageGeneration } = makeService([
      ['update_decal', { id: 'leg-logo', patch: { designIdea: 'lightning bolt', imagenPrompt: 'a lightning bolt emblem' } }],
    ]);
    const result = await service.edit({ message: '裤子换个图标', productType: 'suit', pieceId: 'pant', document: before });

    expect(agent.generateDesignDocument.mock.calls[0][2]).toBe('basketball-pant');
    expect(result.pieceId).toBe('pant');
    expect(result.changes).toEqual([{ op: 'update', kind: 'decal', id: 'leg-logo' }]);
    expect(imageGeneration.generateImage).toHaveBeenCalledTimes(1);
    expect(result.designDocumentV2.layers.decals[0]).toMatchObject({ targetRegion: 'RIGHT_PANT', x: 0.7, y: 0.8, assetUrl: 'http://x/new-logo.png' });
    expect(result.designDocumentV2.layers.graphics).toEqual(before.layers.graphics);
  });

  it('asks instead of guessing and discards any change made in the same turn', async () => {
    const before = await jerseyDoc();
    const { service } = makeService([
      ['set_region_color', { regionId: 'FRONT_BODY', color: '#FF0000' }],
      ['ask_user', { question: '胸口有队名和号码，要删哪个？', options: ['删队名', '删号码', '都删'] }],
    ]);
    const result = await service.edit({ message: '删掉胸口的文字', productType: 'jersey', document: before });
    expect(result.status).toBe('clarify');
    expect(result.question?.options).toEqual(['删队名', '删号码', '都删']);
    expect(result.changes).toEqual([]);
    expect(result.designDocumentV2.layers.colorControls.FRONT_BODY).toBe('#111111');
  });

  it('rejects a document of another template than the piece', async () => {
    const { service } = makeService([]);
    await expect(service.edit({ message: '裤子换个图标', productType: 'suit', pieceId: 'pant', document: await jerseyDoc() }))
      .rejects.toThrow(/does not match/);
  });

  it('keeps a dragged logo position, recomputes it when the logo changes slot', async () => {
    const dragged = await jerseyDoc();
    Object.assign(dragged.layers.decals[0], { leftRatio: 0.81, topRatio: 0.12 });
    const keep = makeService([['update_decal', { id: 'crest', patch: { scale: 0.4 } }]]);
    const kept = await keep.service.edit({ message: '队徽大一点', productType: 'jersey', document: dragged });
    expect(kept.designDocumentV2.layers.decals[0]).toMatchObject({ scale: 0.4, leftRatio: 0.81, topRatio: 0.12 });

    const move = makeService([['update_decal', { id: 'crest', patch: { targetSlotId: 'LOGO_BACK' } }]]);
    const moved = await move.service.edit({ message: '队徽放到背面', productType: 'jersey', document: dragged });
    const crest = moved.designDocumentV2.layers.decals[0] as { leftRatio?: number; topRatio?: number };
    expect(crest.leftRatio).not.toBe(0.81);
    expect(typeof crest.topRatio).toBe('number');
  });

  it('tells the Agent about hand-made layers as read-only context', async () => {
    const { service, agent } = makeService([]);
    await service.edit({
      message: '删掉胸口的 MVP',
      productType: 'jersey',
      document: await jerseyDoc(),
      manualLayers: [{ kind: 'text', text: 'MVP', regionId: 'FRONT_BODY' }, { kind: 'logo', name: 'my-logo.png', regionId: null }],
    });
    const system = agent.generateDesignDocument.mock.calls[0][0] as string;
    expect(system).toContain('Added by hand by the customer');
    expect(system).toContain('- text "MVP" on FRONT_BODY(前衣身)');
    expect(system).toContain('- logo/image "my-logo.png"');
  });

  describe('points', () => {
    it('charges the edit plus each logo image', async () => {
      const { service, points } = makeService([
        ['add_decal', { id: 'rabbit', role: 'mascot', targetSlotId: 'LOGO_TOP_LEFT', designIdea: 'bunny', imagenPrompt: 'a cute bunny emblem', scale: 0.3 }],
      ]);
      const response = await service.runForUser(1, { message: '加兔子logo', productType: 'jersey', document: await jerseyDoc() });
      expect(response.costPoints).toBe(10);
      expect(points.consumePoints).toHaveBeenCalledTimes(2);
      expect(points.refundPoints).not.toHaveBeenCalled();
    });

    it('refunds a failed logo image but keeps the edit', async () => {
      const { service, points } = makeService([
        ['add_decal', { id: 'rabbit', role: 'mascot', targetSlotId: 'LOGO_TOP_LEFT', designIdea: 'bunny', imagenPrompt: 'a cute bunny emblem', scale: 0.3 }],
      ], { imageFails: true });
      const response = await service.runForUser(1, { message: '加兔子logo', productType: 'jersey', document: await jerseyDoc() });
      expect(response.costPoints).toBe(2);
      expect(points.refundPoints).toHaveBeenCalledWith(1, 8, 'ai_design_edit', expect.any(String));
      expect(response.result.designDocumentV2.layers.decals.find((d) => d.id === 'rabbit')!.status).toBe('failed');
    });

    it('skips the logo image when the balance is too low', async () => {
      const { service, imageGeneration } = makeService([
        ['add_decal', { id: 'rabbit', role: 'mascot', targetSlotId: 'LOGO_TOP_LEFT', designIdea: 'bunny', imagenPrompt: 'a cute bunny emblem', scale: 0.3 }],
      ], { balance: 3 });
      const response = await service.runForUser(1, { message: '加兔子logo', productType: 'jersey', document: await jerseyDoc() });
      expect(imageGeneration.generateImage).not.toHaveBeenCalled();
      expect(response.costPoints).toBe(2);
      expect(response.result.reply).toContain('积分不足');
    });

    it('a clarifying question is free', async () => {
      const { service, points } = makeService([
        ['ask_user', { question: '删哪个？', options: ['队名', '号码'] }],
      ]);
      const response = await service.runForUser(1, { message: '删掉胸口的文字', productType: 'jersey', document: await jerseyDoc() });
      expect(response.costPoints).toBe(0);
      expect(points.refundPoints).toHaveBeenCalledWith(1, 2, 'ai_design_edit', expect.any(String));
    });
  });
});
