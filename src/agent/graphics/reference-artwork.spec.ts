import { planReferenceArtwork, routeReferenceAnalysis, toBox, validGarmentBoxes, GARMENT_PRINT_PROMPT, PLACEMENT_PRINT_PROMPT, REPEAT_PRINT_PROMPT } from './reference-artwork';
import { compileReferenceAnalysis } from './reference-compiler';
import { boxToPixels, getImageSize } from '../../image-generation/image-edit.types';

const plan = (analysis: any) => planReferenceArtwork(compileReferenceAnalysis(analysis), analysis);

describe('reference artwork planner', () => {
  it('plans a repeat print from a front-only photo onto both panels', () => {
    const jobs = plan({
      backVisible: false,
      front: { baseColor: '#FFFFFF', elements: [{
        type: 'complex-artwork', color: '#B9B4C9', description: 'Full-coverage fluid marble swirl texture',
        hints: { printKind: 'repeat', bbox: [0.55, 0.38, 0.85, 0.56] },
      }] },
    });
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ printKind: 'repeat', regionIds: ['FRONT_BODY', 'BACK_BODY'], width: 1024, height: 1024, prompt: REPEAT_PRINT_PROMPT });
    expect(jobs[0].crop!.x).toBeCloseTo(0.55);
    expect(jobs[0].crop!.width).toBeCloseTo(0.3);
  });

  it('uses the single-composition prompt and a portrait canvas for placement prints', () => {
    const jobs = plan({
      backVisible: true,
      front: { baseColor: '#1D3FBF', elements: [{ type: 'complex-artwork', color: '#38C8F0', description: 'Abstract radial sunburst of cyan rays across the full front', hints: { bbox: [0.18, 0.13, 0.47, 0.56] } }] },
      back: { baseColor: '#1D3FBF', elements: [{ type: 'complex-artwork', color: '#38C8F0', description: 'Matching radial burst across the back', hints: {} }] },
    });
    expect(jobs).toHaveLength(2);
    expect(jobs[0]).toMatchObject({ printKind: 'placement', width: 768, height: 1216, regionIds: ['FRONT_BODY'] });
    expect(jobs[0].prompt).toBe(PLACEMENT_PRINT_PROMPT);
    expect(jobs[1].crop).toBeUndefined(); // no bbox -> text-only generation
    expect(jobs[1].regionIds).toEqual(['BACK_BODY']);
  });

  it('uses the same whole-garment path for every kind of print, with no pattern-specific rules', () => {
    const garments = { front: [0.05, 0.05, 0.5, 0.62], back: [0.52, 0.05, 0.95, 0.62] };
    for (const [printKind, description] of [
      ['repeat', 'Green and black woodland camouflage over the whole body'],
      ['placement', 'Large tiger head illustration centred on the chest'],
      ['placement', 'Abstract radial burst of cyan lines from the neckline'],
    ] as const) {
      const jobs = plan({
        backVisible: true,
        front: { garmentBox: garments.front, elements: [{ type: 'complex-artwork', description, hints: { printKind, bbox: [0.1, 0.3, 0.3, 0.5] } }] },
        back: { garmentBox: garments.back, elements: [{ type: 'complex-artwork', description, hints: { printKind } }] },
      });
      // A matching all-over texture is generated once and reused on the back.
      expect(jobs).toHaveLength(printKind === 'repeat' ? 1 : 2);
      if (printKind === 'repeat') expect(jobs[0].regionIds).toEqual(['FRONT_BODY', 'BACK_BODY']);
      for (const job of jobs) {
        expect(job.cropSource).toBe('garment');
        expect(job.prompt.startsWith(GARMENT_PRINT_PROMPT)).toBe(true);
        expect(job.prompt).toContain(description);
        expect(job.prompt).not.toMatch(/radial center|second center|rays never/i);
        expect(job.negativePrompt).toContain('white background');
        expect(job.negativePrompt).not.toContain('repeated pattern');
        expect(job).toMatchObject({ width: 768, height: 1216 });
      }
    }
  });

  it('reuses one repeat texture for a matching back element and ignores vector elements', () => {
    const jobs = plan({
      backVisible: true,
      front: { baseColor: '#5A0F1E', elements: [
        { type: 'side-panel', color: '#111111', hints: {} },
        { type: 'complex-artwork', color: '#6B1426', description: 'Subtle tone-on-tone damask floral pattern covering the front body', hints: { printKind: 'repeat', bbox: [0.1, 0.5, 0.4, 0.7] } },
      ] },
      back: { baseColor: '#5A0F1E', elements: [
        { type: 'complex-artwork', color: '#6B1426', description: 'Subtle tone-on-tone damask pattern matching the front body', hints: { printKind: 'repeat' } },
      ] },
    });
    expect(jobs).toHaveLength(1);
    expect(jobs[0].regionIds).toEqual(['FRONT_BODY', 'BACK_BODY']);
  });

  it('prefers the whole garment view over a small element bbox', () => {
    // Real KMC case: Gemini gave a 15% x 20% patch of a radial burst.
    const jobs = plan({
      backVisible: true,
      front: { garmentBox: [0.05, 0.05, 0.5, 0.62], baseColor: '#0A3674', elements: [{
        type: 'complex-artwork', color: '#1CA9E6', description: 'Abstract radial burst of cyan lines originating near the neckline',
        hints: { printKind: 'placement', bbox: [0.11, 0.42, 0.26, 0.62] },
      }] },
      back: { baseColor: '#0A3674', elements: [{
        type: 'complex-artwork', color: '#1CA9E6', description: 'Radial burst across the back',
        hints: { printKind: 'placement', bbox: [0.52, 0.48, 0.64, 0.68] },
      }] },
    });
    expect(jobs[0].cropSource).toBe('garment');
    // Whole garment kept; the garment prompt asks for a full-bleed print.
    expect(jobs[0].crop).toEqual({ x: 0.05, y: 0.05, width: 0.45, height: 0.57 });
    expect(jobs[0].prompt.startsWith(GARMENT_PRINT_PROMPT)).toBe(true);
    expect(jobs[0].panelBox).toEqual({ x: 0, y: 0, width: 1, height: 1 });
    // No garmentBox on the back -> falls back to the element bbox.
    expect(jobs[1].cropSource).toBe('element');
  });

  it('normalizes percent and object boxes and rejects degenerate ones', () => {
    expect(toBox([0, 0, 1, 1])).toEqual({ x: 0, y: 0, width: 1, height: 1 });
    // Formats seen from Gemini on the sample set.
    expect(toBox([[0.2, 0.2, 0.53, 0.73]])).toEqual(toBox([0.2, 0.2, 0.53, 0.73]));
    expect(toBox([[0.1, 0, 0.5, 0.6], [0.1, 0.55, 0.5, 1]])).toEqual(toBox([0.1, 0, 0.5, 0.6])); // jersey + shorts
    expect(toBox([133, 115, 484, 554])!.x).toBeCloseTo(0.133); // Gemini 0-1000
    expect(toBox(['158', '149', '446', '716'])!.height).toBeCloseTo(0.567);
    expect(toBox([[51.8, 20.2, 79.1, 72.8]])!.x).toBeCloseTo(0.518); // percent
    expect(toBox('[0.1, 0.2, 0.5, 0.7]')).toEqual(toBox([0.1, 0.2, 0.5, 0.7]));
  });

  it('asks the model to extend the composition when shorts cover the hem', () => {
    const jobs = plan({
      backVisible: true,
      front: { garmentBox: [0.05, 0.05, 0.5, 0.62], occluderTop: null, baseColor: '#0A3674', elements: [{
        type: 'complex-artwork', color: '#1CA9E6', description: 'Radial burst from the neckline', hints: { printKind: 'placement' },
      }] },
      back: { garmentBox: [0.52, 0.08, 0.92, 0.62], occluderTop: 0.45, baseColor: '#0A3674', elements: [{
        type: 'complex-artwork', color: '#1CA9E6', description: 'Radial burst across the back', hints: { printKind: 'placement' },
      }] },
    });
    expect(jobs[0].occluded).toBe(false);
    expect(jobs[0].prompt).not.toContain('was hidden');
    expect(jobs[1].occluded).toBe(true);
    // Occluded crops keep their bottom at the occluder.
    expect(jobs[1].crop!.y + jobs[1].crop!.height).toBeCloseTo(0.44);
    expect(jobs[1].prompt).toContain('top 67%');
    expect(jobs[1].negativePrompt).toContain('waistband');
  });

  it('routes a side to one whole-panel image when the library can only approximate it', () => {
    // Lenon Jake case: overlapping translucent diamonds + gradient + ornamented side panels.
    const routed = routeReferenceAnalysis({
      backVisible: true,
      front: { garmentBox: [0.1, 0.12, 0.48, 0.6], baseColor: '#0B1A2A', elements: [
        { type: 'halftone', libraryFit: 'approximate', color: '#4A7FA8', description: 'large overlapping translucent diamonds', hints: { motif: 'diamond' } },
        { type: 'gradient-fade', libraryFit: 'exact', color: '#0B0F14', description: 'black top fading to blue', hints: { solidEdge: 'top', colors: ['#0B0F14', '#5B8DB8'] } },
        { type: 'side-panel', libraryFit: 'approximate', color: '#0B0F14', description: 'black side panel with a column of circular ornaments', hints: {} },
      ] },
      back: { garmentBox: [0.52, 0.12, 0.9, 0.6], baseColor: '#0B1A2A', elements: [
        { type: 'pinstripes', libraryFit: 'exact', color: '#FFFFFF', description: 'thin stripes', hints: { count: 9 } },
      ] },
    }, 1);
    expect(routed.routing.front.mode).toBe('image');
    // Print elements merge into one image; the side panel stays a vector.
    expect(routed.front.elements.map((e: any) => e.type)).toEqual(['complex-artwork', 'side-panel']);
    expect(routed.front.elements[0].description).toContain('overlapping translucent diamonds');
    expect(routed.front.elements[0].description).not.toContain('circular ornaments');
    expect(routed.front.elements[0].hints.colors).toEqual(expect.arrayContaining(['#4A7FA8', '#5B8DB8']));
    expect(routed.routing.front.vectorElements).toEqual(['side-panel']);
    expect(routed.routing.back.mode).toBe('vector');

    const compiled = compileReferenceAnalysis(routed);
    expect(compiled.graphics.filter((g) => g.regionId === 'FRONT_BODY').map((g) => g.primitive)).toEqual(['side-panel']);
    const jobs = planReferenceArtwork(compiled, routed);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ side: 'front', cropSource: 'garment' });
  });

  it('drops subtle background textures instead of sending the whole side to the image model', () => {
    // Cavaliers case: exact halftone + "subtle diagonal pinstripe texture" made both sides image-only.
    const routed = routeReferenceAnalysis({
      backVisible: true,
      front: { garmentBox: [0.1, 0.1, 0.48, 0.6], baseColor: '#0B0B0F', elements: [
        { type: 'halftone', libraryFit: 'exact', color: '#F2B20C', description: 'Gradient halftone dots on the left flank', hints: { motif: 'circle' } },
        { type: 'complex-artwork', libraryFit: 'approximate', color: '#1A1A1A', description: 'Subtle diagonal pinstripe or slash texture across the black base', hints: {} },
        { type: 'complex-artwork', color: '#860038', description: 'Cavaliers team logo on the chest', bbox: [0.18, 0.2, 0.42, 0.32], hints: {} },
      ] },
      back: { garmentBox: [0.52, 0.1, 0.9, 0.6], baseColor: '#0B0B0F', elements: [
        { type: 'complex-artwork', libraryFit: 'approximate', color: '#2A0F15', description: 'Tone-on-tone damask pattern covering the back', hints: { printKind: 'repeat' } },
      ] },
    });
    expect(routed.routing.front.mode).toBe('vector');
    expect(routed.front.elements.map((e: any) => e.type)).toEqual(['halftone', 'pinstripes']);
    expect(routed.front.textBoxes).toEqual([[0.18, 0.2, 0.42, 0.32]]); // logo box masked in fabric prep
    expect(routed.routing.back.mode).toBe('image'); // damask is a real pattern, not a subtle texture
  });

  it('sends only the approximate elements to the image path when no garment box exists', () => {
    const routed = routeReferenceAnalysis({
      backVisible: false,
      front: { baseColor: '#000000', elements: [
        { type: 'halftone', libraryFit: 'approximate', color: '#22CCDD', description: 'overlapping diamonds', hints: { bbox: [0.2, 0.3, 0.5, 0.6] } },
        { type: 'side-panel', libraryFit: 'exact', color: '#111111', description: 'plain side panel', hints: {} },
      ] },
    });
    expect(routed.routing.front.mode).toBe('mixed');
    expect(routed.front.elements.map((e: any) => e.type)).toEqual(['complex-artwork', 'side-panel']);
  });

  it('ignores garment boxes that do not look like a jersey body', () => {
    // The bad KMC run: a wide strip over the top of the front, the shorts for the back.
    const analysis = {
      backVisible: true,
      front: { garmentBox: [0.02, 0.0, 0.6, 0.38], elements: [{ type: 'complex-artwork', description: 'Radial burst', hints: { printKind: 'placement', bbox: [0.1, 0.1, 0.4, 0.5] } }] },
      back: { garmentBox: [0.05, 0.5, 0.7, 0.92], elements: [{ type: 'complex-artwork', description: 'Radial burst on the back', hints: { printKind: 'placement' } }] },
    };
    const check = validGarmentBoxes(analysis);
    expect(check.front).toBeUndefined();
    expect(check.back).toBeUndefined();
    const jobs = plan(analysis);
    expect(jobs[0].cropSource).toBe('element');
    expect(jobs[1].cropSource).toBe('none');
    // A real catalog shot: two tall boxes side by side are kept.
    const ok = validGarmentBoxes({ front: { garmentBox: [0.05, 0.05, 0.5, 0.62] }, back: { garmentBox: [0.52, 0.05, 0.95, 0.62] } });
    expect(ok.front && ok.back).toBeTruthy();
  });

  it('normalizes percent boxes and rejects degenerate ones', () => {
    expect(toBox([10, 20, 60, 80])).toEqual({ x: 0.1, y: 0.2, width: 0.5, height: 0.6 });
    expect(toBox({ x: 0.2, y: 0.1, width: 0.5, height: 0.9 })).toEqual({ x: 0.2, y: 0.1, width: 0.5, height: 0.9 });
    expect(toBox([0.5, 0.5, 0.51, 0.9])).toBeUndefined();
    expect(toBox('nope')).toBeUndefined();
  });
});

describe('image size helpers', () => {
  it('reads PNG and JPEG sizes from headers', () => {
    const png = Buffer.alloc(32);
    png.writeUInt32BE(0x89504e47, 0);
    png.writeUInt32BE(735, 16);
    png.writeUInt32BE(746, 20);
    expect(getImageSize(png)).toEqual({ width: 735, height: 746 });

    const jpeg = Buffer.from([
      0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00,
      0xff, 0xc0, 0x00, 0x11, 0x08, 0x02, 0xea, 0x02, 0xdf, 0x03, 0, 0, 0, 0, 0, 0,
    ]);
    expect(getImageSize(jpeg)).toEqual({ width: 735, height: 746 });
  });

  it('converts a normalized box to pixels', () => {
    expect(boxToPixels({ x: 0.5, y: 0.25, width: 0.5, height: 0.5 }, { width: 800, height: 400 })).toEqual({ x: 400, y: 100, width: 400, height: 200 });
  });
});
