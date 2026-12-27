import { BoundaryService } from '../../boundary/boundary.service';
import { PlacementValidator } from '../../boundary/placement-validator.service';
import { SvgBoundaryParser } from '../../boundary/svg-boundary.parser';
import { JerseyBoundaryTools } from '../../ai/tools/jersey-boundary.tools';
import type { ImageGenerationService } from '../../image-generation/image-generation.service';
import { GarmentGraphicsService } from '../graphics/garment-graphics.service';
import { JerseyDesignStateService } from '../jersey-design-state.service';
import type { JerseyDesignDocumentV2 } from '../schemas/jersey-design-document-v2.schema';
import { JerseyDesignStateTools, type JerseyDesignToolContextV2 } from './jersey-design-state.tools';

const boundary = new BoundaryService(new SvgBoundaryParser(), new PlacementValidator());
const boundaryTools = new JerseyBoundaryTools(boundary);
const state = new JerseyDesignStateService(boundaryTools);
const graphics = new GarmentGraphicsService(boundary);
const stateTools = new JerseyDesignStateTools(state, { isEnabled: () => false } as unknown as ImageGenerationService, graphics);

type AnyTool = { name: string; description: string; schema: { safeParse: (v: unknown) => { success: boolean } }; invoke: (args: unknown) => Promise<string> };

async function toolsFor(productType: string) {
  let doc: JerseyDesignDocumentV2 = await state.createEmptyDocumentV2(productType);
  const context = await boundary.getBoundary(productType);
  const regionsWith = (op: string) => context.garmentRegions.filter((r) => r.allowedOperations.includes(op)).map((r) => r.id);
  const ctx: JerseyDesignToolContextV2 = {
    getDocument: () => doc,
    setDocument: (next) => { doc = next; },
    allowedPhysicalRegionIds: context.garmentRegions.map((r) => r.id),
    addGeneratedAsset: () => undefined,
    productType,
    textRegionIds: regionsWith('text'),
    decalRegionIds: regionsWith('decal'),
  };
  const tools = stateTools.getLangChainToolsV2(ctx) as unknown as AnyTool[];
  return { byName: (name: string) => tools.find((t) => t.name === name)!, doc: () => doc };
}

const textArgs = { id: 't1', text: '23', fill: '#FFFFFF', fontSize: 60, isCurved: false, curveValue: 0 };
const decalArgs = { id: 'd1', role: 'primary_badge', designIdea: 'crest', imagenPrompt: 'a crest', scale: 0.3 };

describe('add_text / add_decal per template', () => {
  it('keeps the exact jersey text-path and logo-slot tools on the jersey', async () => {
    const { byName, doc } = await toolsFor('basketball');
    const addText = byName('add_text');
    expect(addText.description).toBe('Add or update editable jersey typography. Coordinates x/y are normalized center coordinates inside targetRegion. Team name/front number use FRONT_BODY; player name/back number use BACK_BODY.');
    // Jersey schema: only the four text paths and the body regions.
    expect(addText.schema.safeParse({ ...textArgs, targetPathId: 'NUMBER_FRONT', targetRegion: 'FRONT_BODY' }).success).toBe(true);
    expect(addText.schema.safeParse({ ...textArgs, targetPathId: 'CUSTOM', targetRegion: 'FRONT_BODY' }).success).toBe(false);
    expect(addText.schema.safeParse({ ...textArgs, targetPathId: 'NUMBER_FRONT', targetRegion: 'COLLAR' }).success).toBe(false);
    await addText.invoke({ ...textArgs, targetPathId: 'NUMBER_FRONT', targetRegion: 'FRONT_BODY', x: 0.5, y: 0.6 });
    expect(doc().layers.texts[0]).toMatchObject({ targetPathId: 'NUMBER_FRONT', targetRegion: 'FRONT_BODY' });

    const addDecal = byName('add_decal');
    expect(addDecal.description).toContain('PREFER targetSlotId');
    expect(addDecal.description).toContain('Only when the customer asks for a position no slot covers');
    // Schema accepts either placement shape; the handler enforces "pick one" and validates it.
    expect(addDecal.schema.safeParse({ ...decalArgs, targetSlotId: 'LOGO_TEAM' }).success).toBe(true);
    expect(addDecal.schema.safeParse({ ...decalArgs, targetRegion: 'FRONT_BODY', x: 0.5, y: 0.5 }).success).toBe(true);
    expect(addDecal.schema.safeParse({ ...decalArgs }).success).toBe(true);

    // Slot path still works exactly as before.
    await addDecal.invoke({ ...decalArgs, id: 'crest-slot', targetSlotId: 'LOGO_TEAM' });
    expect(doc().layers.decals.find((d) => d.id === 'crest-slot')).toMatchObject({ targetSlotId: 'LOGO_TEAM' });

    // Free fallback position now also works on the jersey, for a spot no slot covers.
    await addDecal.invoke({ ...decalArgs, id: 'crest-free', targetRegion: 'FRONT_BODY', x: 0.85, y: 0.85 });
    expect(doc().layers.decals.find((d) => d.id === 'crest-free')).toMatchObject({ targetRegion: 'FRONT_BODY', x: 0.85, y: 0.85 });
    expect(doc().layers.decals.find((d) => d.id === 'crest-free')?.targetSlotId).toBeUndefined();

    // A region the jersey does not expose for decals is still rejected.
    await expect(addDecal.invoke({ ...decalArgs, id: 'crest-bad', targetRegion: 'COLLAR', x: 0.5, y: 0.5 })).rejects.toThrow(/Free position needs targetRegion/);
    // Neither a slot nor a free position: rejected with guidance toward both options.
    await expect(addDecal.invoke({ ...decalArgs, id: 'crest-none' })).rejects.toThrow(/Set targetSlotId/);

    // The jersey add_graphic description has no shorts-only primitives.
    expect(byName('add_graphic').description).not.toContain('seam-stripes');
  });

  it('places free text and crests by region on the shorts', async () => {
    const { byName, doc } = await toolsFor('basketball-pant');
    const addText = byName('add_text');
    expect(addText.description).toMatch(/accepts text \((RIGHT_PANT, LEFT_PANT|LEFT_PANT, RIGHT_PANT)\)/);
    await addText.invoke({ ...textArgs, targetRegion: 'LEFT_PANT', x: 0.3, y: 0.8 });
    expect(doc().layers.texts[0]).toMatchObject({ targetPathId: 'CUSTOM', targetRegion: 'LEFT_PANT', x: 0.3, y: 0.8 });
    await expect(addText.invoke({ ...textArgs, id: 't2', targetRegion: 'FRONT_BODY', x: 0.5, y: 0.5 })).rejects.toThrow(/does not accept text/);

    const addDecal = byName('add_decal');
    await addDecal.invoke({ ...decalArgs, targetRegion: 'RIGHT_PANT', x: 0.7, y: 0.75 });
    expect(doc().layers.decals[0]).toMatchObject({ targetRegion: 'RIGHT_PANT', x: 0.7, y: 0.75 });
    expect(doc().layers.decals[0].targetSlotId).toBeUndefined();

    expect(byName('add_graphic').description).toContain('seam-stripes');
  });
});
