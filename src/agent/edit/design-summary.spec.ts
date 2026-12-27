import { BoundaryService } from '../../boundary/boundary.service';
import { PlacementValidator } from '../../boundary/placement-validator.service';
import { SvgBoundaryParser } from '../../boundary/svg-boundary.parser';
import { JerseyBoundaryTools } from '../../ai/tools/jersey-boundary.tools';
import type { ImageGenerationService } from '../../image-generation/image-generation.service';
import { GarmentGraphicsService } from '../graphics/garment-graphics.service';
import { JerseyDesignStateService } from '../jersey-design-state.service';
import type { JerseyDesignDocumentV2 } from '../schemas/jersey-design-document-v2.schema';
import { JerseyDesignStateTools, type JerseyDesignToolContextV2 } from '../tools/jersey-design-state.tools';
import { carryOverDecalAssets, currentDesignColors, diffDesignDocuments, ensureLayerIds, restoreGraphicChildOverlays, summarizeDesignDocument } from './design-summary';

const boundary = new BoundaryService(new SvgBoundaryParser(), new PlacementValidator());
const boundaryTools = new JerseyBoundaryTools(boundary);
const state = new JerseyDesignStateService(boundaryTools);
const graphics = new GarmentGraphicsService(boundary);
const stateTools = new JerseyDesignStateTools(state, { isEnabled: () => false } as unknown as ImageGenerationService, graphics);

type AnyTool = { name: string; invoke: (args: unknown) => Promise<string> };

const text = (targetPathId: 'TEAM_NAME' | 'NUMBER_FRONT', value: string) => ({
  text: value, targetPathId, targetRegion: 'FRONT_BODY', x: 0.5, y: targetPathId === 'TEAM_NAME' ? 0.3 : 0.55,
  fill: '#FFFFFF', fontSize: 60, isCurved: false, curveValue: 0,
});

async function jerseyWithLayers() {
  const empty = await state.createEmptyDocumentV2('basketball');
  let doc: JerseyDesignDocumentV2 = state.parseDocumentV2({
    ...empty,
    layers: {
      ...empty.layers,
      colorControls: { FRONT_BODY: '#111111' },
      texts: [text('TEAM_NAME', 'NETS'), text('NUMBER_FRONT', '23')],
      decals: [{ id: 'crest', role: 'team crest', targetSlotId: 'LOGO_TEAM', designIdea: 'shield crest', imagenPrompt: 'a shield crest', scale: 0.3, assetUrl: 'http://x/crest.png', mimeType: 'image/png', status: 'completed' }],
    },
  });
  const tools = await toolsFor(() => doc, (next) => { doc = next; }, 'basketball');
  await tools('add_graphic').invoke({ id: 'pin', primitive: 'pinstripes', regionId: 'FRONT_BODY', color: '#1D3FBF', count: 9, counterpart: 'mirror' });
  return { get: () => doc, set: (next: JerseyDesignDocumentV2) => { doc = next; }, tools };
}

async function toolsFor(get: () => JerseyDesignDocumentV2, set: (d: JerseyDesignDocumentV2) => void, productType: string) {
  const context = await boundary.getBoundary(productType);
  const regionsWith = (op: string) => context.garmentRegions.filter((r) => r.allowedOperations.includes(op)).map((r) => r.id);
  const ctx: JerseyDesignToolContextV2 = {
    getDocument: get,
    setDocument: set,
    allowedPhysicalRegionIds: context.garmentRegions.map((r) => r.id),
    addGeneratedAsset: () => undefined,
    productType,
    textRegionIds: regionsWith('text'),
    decalRegionIds: regionsWith('decal'),
    enableEditTools: true,
    focusLayerIds: ['pin'],
  };
  const tools = stateTools.getLangChainToolsV2(ctx) as unknown as AnyTool[];
  return (name: string) => {
    const found = tools.find((t) => t.name === name);
    if (!found) throw new Error(`tool ${name} missing`);
    return found;
  };
}

describe('design summary helpers', () => {
  it('gives id-less texts stable unique ids', async () => {
    const { get } = await jerseyWithLayers();
    const { document, assigned } = ensureLayerIds(get());
    expect(document.layers.texts.map((t) => t.id)).toEqual(['text-team_name', 'text-number_front']);
    expect(assigned).toEqual(['text-team_name', 'text-number_front']);
    expect(ensureLayerIds(document).assigned).toEqual([]);
  });

  it('reports the colors the garment uses now, base colors first', async () => {
    const { get } = await jerseyWithLayers();
    expect(currentDesignColors(get())).toEqual(['#111111', '#FFFFFF', '#1D3FBF']);
    expect(summarizeDesignDocument(get())).toContain('当前实际用色(多→少): #111111, #FFFFFF, #1D3FBF');
  });

  it('summarizes one line per layer with ids, Chinese text purposes and focus', async () => {
    const { get } = await jerseyWithLayers();
    const summary = summarizeDesignDocument(ensureLayerIds(get()).document, { focusLayerIds: ['pin'], slotLabels: { LOGO_TEAM: '前衣身上部偏左', LOGO_BACK: '后衣身上部居中' } });
    expect(summary).toContain('[pin] pinstripes FRONT_BODY(前衣身) #1D3FBF');
    expect(summary).toContain('count=9');
    expect(summary).toContain('[text-team_name] 胸前队名 "NETS"');
    expect(summary).toContain('[text-number_front] 胸前号码 "23"');
    expect(summary).toContain('[crest] LOGO_TEAM(前衣身上部偏左)');
    expect(summary).toContain('空闲 logo 位: LOGO_BACK(后衣身上部居中)');
    expect(summary).toContain('当前焦点(上一轮刚改过): pin');
    // Generated stripe overlays are not listed one by one.
    expect(summary).not.toMatch(/\[pin-[^\]]*\] shape/);
  });

  it('diffs by layer id and reports a graphic once, not its overlays', async () => {
    const { get, set, tools } = await jerseyWithLayers();
    const before = ensureLayerIds(get()).document;
    set(before);
    await tools('update_graphic').invoke({ id: 'pin', patch: { count: 13 } });
    await tools('remove_design_layer').invoke({ layerId: 'text-number_front' });
    await tools('set_region_color').invoke({ regionId: 'FRONT_BODY', color: '#222222' });
    expect(diffDesignDocuments(before, get())).toEqual([
      { op: 'update', kind: 'color', id: 'FRONT_BODY' },
      { op: 'update', kind: 'graphic', id: 'pin' },
      { op: 'remove', kind: 'text', id: 'text-number_front' },
    ]);
  });

  it('restores child overlays when a client round-trip keeps the graphic but drops them', async () => {
    const { get } = await jerseyWithLayers();
    const before = ensureLayerIds(get()).document;
    const pinOverlays = before.layers.overlays.filter((overlay) => overlay.groupId === 'pin');
    expect(pinOverlays.length).toBeGreaterThan(0);

    const dropped = state.parseDocumentV2({
      ...before,
      layers: {
        ...before.layers,
        overlays: before.layers.overlays.filter((overlay) => overlay.groupId !== 'pin'),
        texts: before.layers.texts.map((text, index) => index === 0 ? { ...text, x: 0.7 } : text),
      },
    });
    const { document, restored } = restoreGraphicChildOverlays(before, dropped);
    expect(restored.sort()).toEqual(pinOverlays.map((overlay) => overlay.id).sort());
    expect(document.layers.overlays.filter((overlay) => overlay.groupId === 'pin')).toHaveLength(pinOverlays.length);
    expect(document.layers.texts[0].x).toBe(0.7);

    // Deleting one child overlay on purpose (siblings survive) is not restored.
    expect(pinOverlays.length).toBeGreaterThan(1);
    const deletedOne = state.parseDocumentV2({
      ...before,
      layers: { ...before.layers, overlays: before.layers.overlays.filter((overlay) => overlay.id !== pinOverlays[0].id) },
    });
    const keptDeletion = restoreGraphicChildOverlays(before, deletedOne);
    expect(keptDeletion.restored).toEqual([]);
    expect(keptDeletion.document.layers.overlays.some((overlay) => overlay.id === pinOverlays[0].id)).toBe(false);

    // Removing the graphic itself is a real deletion and keeps its children removed.
    const removedGraphic = state.parseDocumentV2({
      ...before,
      layers: {
        ...before.layers,
        graphics: before.layers.graphics.filter((graphic) => graphic.id !== 'pin'),
        overlays: before.layers.overlays.filter((overlay) => overlay.groupId !== 'pin'),
      },
    });
    expect(restoreGraphicChildOverlays(before, removedGraphic).restored).toEqual([]);
  });

  it('reports child overlays lost under an unchanged graphic and lists orphan grouped overlays', async () => {
    const { get } = await jerseyWithLayers();
    const before = ensureLayerIds(get()).document;
    const pinOverlays = before.layers.overlays.filter((overlay) => overlay.groupId === 'pin');
    const droppedOne = state.parseDocumentV2({
      ...before,
      layers: { ...before.layers, overlays: before.layers.overlays.filter((overlay) => overlay.id !== pinOverlays[0].id) },
    });
    expect(diffDesignDocuments(before, droppedOne)).toEqual([
      { op: 'remove', kind: 'overlay', id: pinOverlays[0].id },
    ]);

    const orphaned = state.parseDocumentV2({
      ...before,
      layers: { ...before.layers, graphics: before.layers.graphics.filter((graphic) => graphic.id !== 'pin') },
    });
    expect(summarizeDesignDocument(orphaned)).toContain(`[${pinOverlays[0].id}] shape`);
  });

  it('keeps logo images when only placement changes and regenerates new artwork', async () => {
    const { get } = await jerseyWithLayers();
    const before = get();
    const moved = state.parseDocumentV2({
      ...before,
      layers: { ...before.layers, decals: [{ ...before.layers.decals[0], targetSlotId: 'LOGO_BACK', assetUrl: undefined, status: undefined }] },
    });
    const kept = carryOverDecalAssets(before, moved);
    expect(kept.needsImage).toEqual([]);
    expect(kept.document.layers.decals[0]).toMatchObject({ targetSlotId: 'LOGO_BACK', assetUrl: 'http://x/crest.png', status: 'completed' });

    const swapped = state.parseDocumentV2({
      ...before,
      layers: { ...before.layers, decals: [{ ...before.layers.decals[0], designIdea: 'cute rabbit', imagenPrompt: 'a cute rabbit mascot' }] },
    });
    const regenerated = carryOverDecalAssets(before, swapped);
    expect(regenerated.needsImage).toEqual(['crest']);
    expect(regenerated.document.layers.decals[0].assetUrl).toBeUndefined();
  });
});

describe('edit patch tools', () => {
  it('update_graphic changes only the patched parameters and recomputes geometry', async () => {
    const { get, tools } = await jerseyWithLayers();
    const overlaysBefore = get().layers.overlays.filter((o) => o.groupId === 'pin').length;
    // Numbers serialized as strings are coerced.
    const result = JSON.parse(await tools('update_graphic').invoke({ id: 'pin', patch: { count: '13' } }));
    const pin = get().layers.graphics.find((g) => g.id === 'pin')!;
    expect(result.changed).toEqual(['count']);
    expect(pin).toMatchObject({ count: 13, color: '#1D3FBF', counterpart: 'mirror' });
    expect(get().layers.overlays.filter((o) => o.groupId === 'pin').length).toBeGreaterThan(overlaysBefore);
    await expect(tools('update_graphic').invoke({ id: 'nope', patch: { count: 3 } })).rejects.toThrow(/Existing graphics: pin/);
  });

  it('update_text keeps the other text fields and the body region rule', async () => {
    const { get, set, tools } = await jerseyWithLayers();
    set(ensureLayerIds(get()).document);
    await tools('update_text').invoke({ id: 'text-team_name', patch: { text: 'BROOKLYN', fill: '000000' } });
    expect(get().layers.texts[0]).toMatchObject({ text: 'BROOKLYN', fill: '#000000', fontSize: 60, targetRegion: 'FRONT_BODY' });
    await expect(tools('update_text').invoke({ id: 'text-team_name', patch: { targetRegion: 'BACK_BODY' } })).rejects.toThrow(/must use FRONT_BODY/);
  });

  it('update_decal with new artwork drops the stale image; moving keeps it', async () => {
    const { get, tools } = await jerseyWithLayers();
    await tools('update_decal').invoke({ id: 'crest', patch: { scale: 0.4 } });
    expect(get().layers.decals[0]).toMatchObject({ scale: 0.4, assetUrl: 'http://x/crest.png' });
    const result = JSON.parse(await tools('update_decal').invoke({ id: 'crest', patch: { designIdea: 'cute rabbit', imagenPrompt: 'a cute rabbit mascot emblem' } }));
    expect(result.note).toMatch(/generates the image/);
    expect(get().layers.decals[0].assetUrl).toBeUndefined();
    expect(get().layers.decals[0].targetSlotId).toBe('LOGO_TEAM');
    await expect(tools('update_decal').invoke({ id: 'crest', patch: { targetSlotId: 'LOGO_NOWHERE' } })).rejects.toThrow(/Unknown logo slot/);
  });

  it('edit tools stay hidden from the full-design Agent', async () => {
    const empty = await state.createEmptyDocumentV2('basketball');
    const context = await boundary.getBoundary('basketball');
    const names = (stateTools.getLangChainToolsV2({
      getDocument: () => empty,
      setDocument: () => undefined,
      allowedPhysicalRegionIds: context.garmentRegions.map((r) => r.id),
      addGeneratedAsset: () => undefined,
      productType: 'basketball',
    }) as unknown as AnyTool[]).map((t) => t.name);
    expect(names).not.toContain('update_graphic');
    expect(names).not.toContain('get_design_summary');
  });
});
