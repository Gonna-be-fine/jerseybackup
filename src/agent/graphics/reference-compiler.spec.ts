import { compileReferenceAnalysis, normalizeHexColor } from './reference-compiler';

describe('reference compiler', () => {
  it('normalizes hex colors without #', () => {
    expect(normalizeHexColor('0066cc')).toBe('#0066CC');
    expect(normalizeHexColor('#fff')).toBe('#FFFFFF');
    expect(normalizeHexColor('blue')).toBeUndefined();
  });

  it('compiles overlapping translucent diamonds and ornamented side panels (Lenon Jake style)', () => {
    const compiled = compileReferenceAnalysis({
      backVisible: true,
      front: {
        baseColor: '#0B0F14',
        elements: [
          { type: 'gradient-fade', libraryFit: 'exact', color: '#5B8DB8', hints: { solidEdge: 'bottom', coverage: 'most', colors: ['#5B8DB8', '#0B0F14'] } },
          { type: 'geometric-mosaic', libraryFit: 'exact', color: '#3E6E99', description: 'large overlapping translucent argyle diamonds',
            hints: { shape: 'diamond', size: 'large', proportion: 'tall', overlap: 'heavy', transparency: 'translucent', colors: ['#1B3A5C', '#3E6E99', '#6FA3CC'], fadeFrom: 'bottom', coverage: 'most' } },
          { type: 'side-panel', libraryFit: 'exact', color: '#0B0F14', description: 'black side panel with a column of circular medallions',
            hints: { width: 'narrow', edgeColor: '#7FE0D8', ornament: 'medallion', ornamentColor: '#7FE0D8', ornamentCount: 9 } },
        ],
      },
      back: { baseColor: '#0B0F14', elements: [] },
    });
    const mosaic = compiled.graphics.find((g) => g.primitive === 'geometric-mosaic')!;
    expect(mosaic).toMatchObject({ tileShape: 'diamond', columns: 5, tileAspect: 1.7, overlap: 0.45, minOpacity: 0.4, solidEdge: 'bottom', extent: 0.8 });
    expect(mosaic.colors).toEqual(['#1B3A5C', '#3E6E99', '#6FA3CC']);
    const panel = compiled.graphics.find((g) => g.primitive === 'side-panel')!;
    expect(panel).toMatchObject({ ornament: 'medallion', ornamentColor: '#7FE0D8', ornamentCount: 9, secondaryColor: '#7FE0D8' });
    expect(compiled.unresolved).toHaveLength(0);
  });

  it('merges left/right side-panel copies and fills a missing color (real Gemini output)', () => {
    const panel = (bbox: number[]) => ({ type: 'side-panel', libraryFit: 'approximate', description: 'Side panel with circular medallions', bbox,
      hints: { width: 'medium', edgeColor: '#40e0d0', ornament: 'medallion', ornamentColor: '#40e0d0', ornamentCount: 11 } });
    const compiled = compileReferenceAnalysis({
      backVisible: true,
      front: { garmentBox: [0.09, 0.09, 0.48, 0.6], baseColor: '#111822', elements: [panel([0.09, 0.26, 0.13, 0.59]), panel([0.44, 0.26, 0.48, 0.59])] },
      back: { garmentBox: [0.52, 0.1, 0.9, 0.6], baseColor: '#111822', elements: [panel([0.86, 0.26, 0.9, 0.6])] },
    });
    expect(compiled.unresolved).toHaveLength(0);
    const front = compiled.graphics.filter((g) => g.regionId !== 'BACK_BODY' && g.primitive === 'side-panel');
    expect(front).toHaveLength(1);
    expect(front[0]).toMatchObject({ sides: 'both', color: '#111822', ornament: 'medallion' });
    const back = compiled.graphics.filter((g) => g.regionId === 'BACK_BODY');
    // One listed copy defaults to a symmetric pair; it then merges with the front.
    expect(back).toHaveLength(0);
    expect(front[0].counterpart).toBe('same');
  });

  it('drops logos and trim-only yokes, keeps a shallow real yoke, and maps multi-color side panels', () => {
    const compiled = compileReferenceAnalysis({
      backVisible: false,
      front: { baseColor: '#D32F2F', elements: [
        { type: 'complex-artwork', color: '#1A237E', description: 'Rockets team logo graphic centered on the chest', hints: { printKind: 'placement' } },
        { type: 'shoulder-yoke', color: '#F1B434', description: 'Gold piping stripe running along the armhole and collar trim', hints: {} },
        { type: 'shoulder-yoke', color: '#FFFFFF', description: 'White upper shoulder section', hints: { edgeShape: 'flat' } },
        { type: 'side-panel', color: '#F5A623', description: 'Multi-colored paint stroke side panel', hints: { width: 'medium', colors: ['#F5A623', '#1E5AA8', '#D0021B'] } },
      ] },
    });
    expect(compiled.unresolved).toHaveLength(0);
    expect(compiled.graphics.map((g) => g.primitive)).toEqual(['shoulder-yoke', 'side-panel']);
    expect(compiled.graphics[0]).toMatchObject({ color: '#FFFFFF', depth: 0.22 });
    expect(compiled.graphics[1]).toMatchObject({ width: 0.08, colors: ['#F5A623', '#1E5AA8', '#D0021B'] });
  });

  it('maps curved flank stripes and curved side panels to panelShape', () => {
    const compiled = compileReferenceAnalysis({
      backVisible: false,
      front: { baseColor: '#D32F2F', elements: [
        { type: 'chevron', color: '#FFFFFF', description: 'Curved sweeping white accent stripes on the flanks.', hints: { position: 'mid', direction: 'up', count: 2 } },
        { type: 'side-panel', color: '#1A237E', description: 'Curved side panel wrapping around the lower flanks', hints: { width: 'wide', pipingCount: 2, edgeColor: '#FFFFFF' } },
        { type: 'side-panel', color: '#0B1D3A', description: 'Side panel', hints: { shape: 'hourglass' } },
        { type: 'side-panel', color: '#84F706', description: 'Curved lime green side panels sweeping up towards the armpits.', hints: { width: 'wide' } },
      ] },
    });
    expect(compiled.unresolved).toHaveLength(0);
    const [stripe, curved, hour, crescent] = compiled.graphics;
    expect(crescent).toMatchObject({ panelShape: 'crescent', width: 0.13 });
    expect(stripe).toMatchObject({ primitive: 'side-panel', panelShape: 'bow', width: 0.05, color: '#FFFFFF' });
    expect(curved).toMatchObject({ primitive: 'side-panel', panelShape: 'flare', width: 0.13, accentLines: 2, secondaryColor: '#FFFFFF' });
    expect(hour).toMatchObject({ panelShape: 'hourglass' });
  });

  it('maps curved bands across the body to a curved sash', () => {
    const compiled = compileReferenceAnalysis({
      backVisible: false,
      front: { baseColor: '#C8102E', elements: [
        { type: 'sash', color: '#FFFFFF', description: 'White band', hints: { from: 'left-shoulder', to: 'center-hem', curve: 'strong', bulge: 'down', accentLines: 1 } },
        { type: 'custom-shape', color: '#1A237E', description: 'Curved navy swoosh band sweeping from the right armpit to the left hem', hints: {} },
        { type: 'sash', color: '#111111', description: 'Straight black diagonal band', hints: {} },
      ] },
    });
    expect(compiled.unresolved).toHaveLength(0);
    const [white, navy, black] = compiled.graphics;
    expect(white).toMatchObject({ primitive: 'sash', to: 'center-hem', curve: 0.2, accentLines: 1 });
    expect(navy).toMatchObject({ primitive: 'sash', curve: 0.12 });
    expect(black.curve).toBeUndefined();
  });

  it('defaults a front-only sash to mirrored on the back when the back view shows no matching band', () => {
    // Regression: the vision model repeatedly reports a diagonal sash on the
    // front of a set that clearly carries the same band on the back too, but
    // misses it on the back view. Rather than silently dropping it from the
    // back, mirror it by default and flag the guess in notes.
    const compiled = compileReferenceAnalysis({
      backVisible: true,
      front: {
        baseColor: '#2A363F',
        elements: [{ type: 'sash', color: '#C4A96B', description: 'Gold diagonal sash framing the team name.', hints: { from: 'left-armpit', to: 'center-hem', width: 'wide', accentLines: 1 } }],
      },
      back: { baseColor: '#2A363F', elements: [] },
    });
    expect(compiled.unresolved).toHaveLength(0);
    expect(compiled.graphics).toHaveLength(1);
    expect(compiled.graphics[0]).toMatchObject({ primitive: 'sash', counterpart: 'mirror' });
    expect(compiled.notes.some((n) => n.includes('mirrored it onto the back'))).toBe(true);
  });

  it('maps a sash that widens or narrows along its run to the right taper sign', () => {
    // Regression: the sash case dropped any taper hint entirely, so a band
    // that is narrow at the shoulder/armpit and flares wider toward the hem
    // (a common real look) always rendered at a constant width.
    const explicit = compileReferenceAnalysis({
      backVisible: false,
      front: { baseColor: '#1A1A1A', elements: [
        { type: 'sash', color: '#C4A96B', description: 'Gold band', hints: { from: 'left-armpit', to: 'center-hem', taper: -0.4 } },
      ] },
    });
    expect(explicit.graphics[0]).toMatchObject({ primitive: 'sash', taper: -0.4 });

    const wordedWide = compileReferenceAnalysis({
      backVisible: false,
      front: { baseColor: '#1A1A1A', elements: [
        { type: 'sash', color: '#C4A96B', description: 'Gold sash, narrow near the shoulder and widening toward the hem', hints: { from: 'left-armpit', to: 'center-hem' } },
      ] },
    });
    expect(wordedWide.graphics[0].taper).toBeLessThan(0);

    const wordedBlade = compileReferenceAnalysis({
      backVisible: false,
      front: { baseColor: '#1A1A1A', elements: [
        { type: 'sash', color: '#C4A96B', description: 'Gold sash tapering to a pointed blade tip at the hem', hints: { from: 'left-armpit', to: 'center-hem' } },
      ] },
    });
    expect(wordedBlade.graphics[0].taper).toBeGreaterThan(0);

    const plain = compileReferenceAnalysis({
      backVisible: false,
      front: { baseColor: '#1A1A1A', elements: [
        { type: 'sash', color: '#C4A96B', description: 'Plain gold band', hints: { from: 'left-armpit', to: 'center-hem' } },
      ] },
    });
    expect(plain.graphics[0].taper).toBeUndefined();
  });

  it('a "chevron" whose box spans most of the body is really one long diagonal sash, not a V', () => {
    // Regression: a vision model sometimes labels one long diagonal band
    // "chevron" without any curve/sweep/diagonal wording (e.g. it reads as a
    // V-ish shape near where it starts). Text-only detection would miss this;
    // the box geometry (tall AND wide) is a reliable tell regardless of wording.
    const compiled = compileReferenceAnalysis({
      backVisible: false,
      front: {
        garmentBox: [0.1, 0.08, 0.5, 0.62], baseColor: '#2B2F38',
        elements: [
          {
            type: 'chevron', color: '#D4AF6A', description: 'Gold V-shaped band with team name lettering',
            bbox: [0.12, 0.1, 0.46, 0.58], hints: { position: 'mid', direction: 'down', count: 1 },
          },
        ],
      },
    });
    expect(compiled.unresolved).toHaveLength(0);
    expect(compiled.graphics).toHaveLength(1);
    expect(compiled.graphics[0]).toMatchObject({ primitive: 'sash', color: '#D4AF6A' });
  });

  it('keeps a genuinely compact chevron as chevron even without curve wording', () => {
    const compiled = compileReferenceAnalysis({
      backVisible: false,
      front: {
        garmentBox: [0.1, 0.08, 0.5, 0.62], baseColor: '#2B2F38',
        elements: [
          {
            type: 'chevron', color: '#D4AF6A', description: 'Gold V-shaped band on the lower chest',
            bbox: [0.15, 0.4, 0.45, 0.48], hints: { position: 'mid', direction: 'down', count: 1 },
          },
        ],
      },
    });
    expect(compiled.unresolved).toHaveLength(0);
    expect(compiled.graphics[0]).toMatchObject({ primitive: 'chevron' });
  });

  it('compiles a front-only halftone photo into colors + one mirrored graphic', () => {
    const compiled = compileReferenceAnalysis({
      backVisible: false,
      front: {
        baseColor: 'FFFFFF', collarColor: 'FFFFFF', trimColor: '111111',
        elements: [{ type: 'halftone', color: '1E4FD8', hints: { motif: 'diamond', largestAt: 'top', sizeChange: 'shrinking', coverage: 'full', density: 'medium' } }],
      },
    });
    expect(compiled.colors).toEqual({
      FRONT_BODY: '#FFFFFF', BACK_BODY: '#FFFFFF', COLLAR: '#FFFFFF', LEFT_SLEEVE: '#111111', RIGHT_SLEEVE: '#111111',
    });
    expect(compiled.graphics).toHaveLength(1);
    expect(compiled.graphics[0]).toMatchObject({
      primitive: 'halftone', dotShape: 'diamond', solidEdge: 'top', extent: 1, columns: 11, counterpart: 'same', color: '#1E4FD8',
    });
  });

  it('reclassifies a repeated diamond "custom-shape" as halftone', () => {
    const compiled = compileReferenceAnalysis({
      backVisible: false,
      front: { baseColor: '#FFFFFF', elements: [{ type: 'custom-shape', color: '#0066CC', description: 'Repeating blue diamond pattern covering entire front' }] },
    });
    expect(compiled.graphics[0]).toMatchObject({ primitive: 'halftone', dotShape: 'diamond', extent: 1 });
    expect(compiled.unresolved).toHaveLength(0);
  });

  it('merges matching front/back elements and keeps true singles', () => {
    const compiled = compileReferenceAnalysis({
      backVisible: true,
      front: { baseColor: '#1D428A', elements: [
        { type: 'sash', color: '#C8102E', hints: { from: 'left-shoulder', to: 'right-hem', width: 'wide' } },
        { type: 'custom-shape', color: '#FFFFFF', description: 'single star on chest' },
      ] },
      back: { baseColor: '#1D428A', elements: [
        { type: 'sash', color: '#C8102E', hints: {} },
        { type: 'hem-band', color: '#FFFFFF', hints: { count: 2 } },
      ] },
    });
    const prims = compiled.graphics.map((g) => `${g.primitive}:${g.regionId}:${g.counterpart}`);
    expect(prims).toEqual(['sash:FRONT_BODY:same', 'hem-band:BACK_BODY:none']);
    expect(compiled.graphics[0].width).toBe(0.22);
    expect(compiled.unresolved).toEqual([expect.objectContaining({ type: 'custom-shape', side: 'front' })]);
  });

  it('compiles multi-color stacked hem bands from hints', () => {
    const compiled = compileReferenceAnalysis({
      backVisible: false,
      front: { baseColor: '#111111', elements: [
        { type: 'hem-band', color: '#C8102E', description: 'three horizontal bands at the hem', hints: { colors: ['#111111', '#FFFFFF', '#C8102E'] } },
      ] },
    });
    expect(compiled.graphics[0]).toMatchObject({ primitive: 'hem-band', count: 3, colors: ['#111111', '#FFFFFF', '#C8102E'] });
  });

  it('localizes a side checkerboard to the lower flanks from its bbox', () => {
    const compiled = compileReferenceAnalysis({
      backVisible: false,
      front: {
        garmentBox: [0.1, 0.1, 0.5, 0.9],
        baseColor: '#F5D033',
        elements: [{
          type: 'halftone', color: '#111111',
          description: 'black checkerboard squares along the lower side seams',
          bbox: [0.14, 0.55, 0.46, 0.89],
          hints: { motif: 'checker', largestAt: 'sides' },
        }],
      },
    });
    expect(compiled.graphics[0]).toMatchObject({ dotShape: 'checker', sides: 'both', sizeJitter: 0.3, columns: 44, extent: 0.16 });
    expect(compiled.graphics[0].yStart).toBeGreaterThan(0.4);
    expect(compiled.graphics[0].yStart).toBeLessThan(0.65);
    expect(compiled.graphics[0].yEnd).toBeUndefined();
  });

  it('confines a side halftone to the lower body from wording when there is no bbox', () => {
    const compiled = compileReferenceAnalysis({
      backVisible: false,
      front: {
        baseColor: '#F5D033',
        elements: [{
          type: 'halftone', color: '#111111',
          description: 'black checkerboard squares on the lower side seams',
          hints: { motif: 'checker', largestAt: 'sides' },
        }],
      },
    });
    expect(compiled.graphics[0]).toMatchObject({ dotShape: 'checker', sides: 'both', yStart: 0.68, sizeJitter: 0.3, columns: 44, extent: 0.16 });
  });

  it('localizes "checkerboard fade at the lower side seams" even when hints say bottom / dissolve none', () => {
    const compiled = compileReferenceAnalysis({
      backVisible: false,
      front: {
        baseColor: '#F4DF32',
        elements: [{
          type: 'halftone', color: '#121212',
          description: 'Checkerboard halftone fade pattern at the lower side seams',
          hints: { motif: 'checker', largestAt: 'bottom', sizeChange: 'uniform', coverage: 'partial', density: 'medium', dissolve: 'none' },
        }],
      },
    });
    expect(compiled.graphics[0]).toMatchObject({
      primitive: 'halftone', dotShape: 'checker', sides: 'both', solidEdge: 'left',
      extent: 0.16, columns: 44, minDotScale: 1, sizeJitter: 0.3, yStart: 0.68,
    });
  });

  it('keeps the sash direction the back view shows', () => {
    // covered below
  });

  it('maps side-panel piping and an arched chest band', () => {
    // (see below)
  });

  it('maps stars and lightning along the flanks to side-symbols', () => {
    const compiled = compileReferenceAnalysis({
      backVisible: false,
      front: { baseColor: '#0B1F3A', elements: [
        { type: 'complex-artwork', color: '#F2E6C9', description: 'Vertical column of cream five-pointed stars aligned vertically down each side panel', hints: {} },
        { type: 'custom-shape', color: '#FFFFFF', description: 'Bold white jagged lightning bolt graphic running vertically along both side seams from shoulders to hem.', hints: {} },
        { type: 'custom-shape', color: '#FFFFFF', description: 'Large partial five-pointed star positioned along each flank, outlined in red', secondaryColor: '#C8102E', hints: {} },
        { type: 'custom-shape', color: '#FFFFFF', description: 'Large partial five-pointed star along each flank at the mid-torso/ribcage, filled with white and outlined in gold', hints: {} },
      ] },
    });
    expect(compiled.unresolved).toHaveLength(0);
    expect(compiled.graphics[0]).toMatchObject({ primitive: 'side-symbols', symbol: 'star', count: 5, sides: 'both' });
    expect(compiled.graphics[1]).toMatchObject({ primitive: 'side-symbols', symbol: 'bolt', count: 1, length: 0.8 });
    expect(compiled.graphics[2]).toMatchObject({ primitive: 'side-symbols', symbol: 'star', count: 1, width: 0.24, secondaryColor: '#C8102E' });
    expect(compiled.graphics[3]).toMatchObject({ primitive: 'side-symbols', secondaryColor: '#D4AF37', y: 0.42 });
  });

  it('maps side-panel piping and an arched chest band (fields)', () => {
    const compiled = compileReferenceAnalysis({
      backVisible: false,
      front: { baseColor: '#1F2633', elements: [
        { type: 'side-panel', color: '#FFFFFF', secondaryColor: '#C8102E', description: 'White side stripe with red edge', hints: { width: 'narrow' } },
        { type: 'custom-shape', color: '#FFFFFF', description: 'Horizontal arched white band across the upper chest', hints: {} },
      ] },
    });
    expect(compiled.unresolved).toHaveLength(0);
    expect(compiled.graphics[0]).toMatchObject({ primitive: 'side-panel', secondaryColor: '#C8102E', width: 0.05 });
    expect(compiled.graphics[1]).toMatchObject({ primitive: 'chest-band', curve: 0.08, y: 0.3 });
  });

  it('keeps the sash direction the back view shows (same/mirror)', () => {
    const sash = { type: 'sash', color: '#AB2C36', hints: { from: 'right-shoulder', to: 'left-hem', width: 'wide' } };
    const same = compileReferenceAnalysis({ backVisible: true, front: { baseColor: '#1F2633', elements: [sash] }, back: { baseColor: '#1F2633', elements: [sash] } });
    expect(same.graphics[0].counterpart).toBe('same');
    const flipped = compileReferenceAnalysis({
      backVisible: true,
      front: { baseColor: '#1F2633', elements: [sash] },
      back: { baseColor: '#1F2633', elements: [{ ...sash, hints: { from: 'left-shoulder', to: 'right-hem' } }] },
    });
    expect(flipped.graphics[0].counterpart).toBe('mirror');
  });

  it('maps a two-tone body with a spiky edge to color-split, placed from its bbox', () => {
    const compiled = compileReferenceAnalysis({
      backVisible: false,
      front: {
        baseColor: '#FFFFFF',
        garmentBox: [0.1, 0.1, 0.5, 0.7],
        elements: [
          { type: 'color-split', color: '#1D2A5C', description: 'navy lower body with white streaks shooting up into the white top', bbox: [0.1, 0.4, 0.5, 0.7],
            hints: { solidColorSide: 'bottom', edge: 'spikes', spikeLength: 'long', count: 24 } },
        ],
      },
    });
    expect(compiled.unresolved).toHaveLength(0);
    const split = compiled.graphics[0];
    expect(split).toMatchObject({ primitive: 'color-split', solidEdge: 'bottom', edgeShape: 'spikes', count: 24, length: 0.3, counterpart: 'same' });
    // bbox top at 50% of the body, base line lower because the bbox includes the spike tips.
    expect(split.y).toBeGreaterThan(0.6);
    expect(split.y).toBeLessThan(0.75);
  });

  it('maps wavy / torn / zigzag splits with edge stripes and infers the solid side', () => {
    const compiled = compileReferenceAnalysis({
      backVisible: false,
      front: { baseColor: '#FFFFFF', elements: [
        { type: 'color-split', color: '#111111', description: 'black upper body ending in a wavy edge with yellow and blue stripes', hints: { position: 0.4, stripeColors: ['#F2C94C', '#3FA7D6'], amplitude: 'small' } },
        { type: 'shoulder-yoke', color: '#2E3F6E', description: 'darker shoulder block with a zigzag lower edge', hints: { depth: 'upper-chest' } },
        { type: 'chest-band', color: '#F2C94C', description: 'rough yellow brush stroke band across the chest', hints: { position: 'chest', thickness: 'wide' } },
        { type: 'chest-band', color: '#2E9E4A', description: 'group of thin chest stripes', hints: { count: 3, colors: ['#2E9E4A', '#F2C94C', '#2E9E4A'] } },
      ] },
    });
    expect(compiled.unresolved).toHaveLength(0);
    expect(compiled.graphics[0]).toMatchObject({ primitive: 'color-split', solidEdge: 'top', y: 0.4, edgeShape: 'wave', amplitude: 0.018, colors: ['#F2C94C', '#3FA7D6'] });
    expect(compiled.graphics[1]).toMatchObject({ primitive: 'shoulder-yoke', edgeShape: 'zigzag' });
    expect(compiled.graphics[2]).toMatchObject({ primitive: 'paint-band', y: 0.4, height: 0.11, curve: 0, amplitude: 0.022 });
    expect(compiled.graphics[3]).toMatchObject({ primitive: 'chest-band', count: 3, colors: ['#2E9E4A', '#F2C94C', '#2E9E4A'] });
  });

  it('compiles painted brush bands and the new ornament motifs, keeping plain torn chest bands', () => {
    const compiled = compileReferenceAnalysis({
      backVisible: false,
      front: { baseColor: '#1B2040', elements: [
        { type: 'paint-band', color: '#F26B1D', description: 'hand-painted orange brush stroke across the chest with paint splatter', hints: { position: 'chest', thickness: 'wide', shape: 'arched', colors: ['#F26B1D', '#F2C94C'], droplets: 22, dotSize: 0.02, angle: 6 } },
        { type: 'chest-band', color: '#FFFFFF', description: 'white torn-edge chest band', hints: { edge: 'torn', position: 'chest', thickness: 'medium' } },
        { type: 'custom-shape', color: '#111111', description: 'black painted brush stroke band across the chest', hints: { thickness: 'medium' } },
        { type: 'ornament-band', color: '#C8102E', description: 'red flame border of repeating fire tongues down both side seams', hints: { layout: 'side-bands' } },
        { type: 'ornament-band', color: '#E8B430', description: 'all-over four-leaf clover rows', hints: { layout: 'rows', rowHeight: 'small' } },
        { type: 'ornament-band', color: '#FFFFFF', description: 'black and white houndstooth border down the side seams', hints: { layout: 'side-bands', width: 'narrow' } },
        { type: 'ornament-band', color: '#1D4ED8', description: 'diagonal slash hatch border along the side seams', hints: { layout: 'side-bands' } },
      ] },
    });
    expect(compiled.unresolved).toHaveLength(0);
    const [painted, torn, styled, flames, clover, houndstooth, slashes] = compiled.graphics;
    expect(painted).toMatchObject({ primitive: 'paint-band', y: 0.4, height: 0.11, curve: 0.05, angle: 6, colors: ['#F26B1D', '#F2C94C'], count: 22, dotSize: 0.02 });
    expect(torn).toMatchObject({ primitive: 'chest-band', edgeShape: 'torn', curve: 0 });
    expect(styled).toMatchObject({ primitive: 'paint-band', height: 0.07 });
    expect(flames).toMatchObject({ primitive: 'ornament-band', motif: 'flames', layout: 'side-bands' });
    expect(clover).toMatchObject({ primitive: 'ornament-band', motif: 'clover', layout: 'rows' });
    expect(houndstooth).toMatchObject({ primitive: 'ornament-band', motif: 'houndstooth', layout: 'side-bands', width: 0.06 });
    expect(slashes).toMatchObject({ primitive: 'ornament-band', motif: 'slashes', layout: 'side-bands' });
  });

  it('maps seam stripes, sawtooth teeth, hatch ornaments, star rows and honeycomb dots', () => {
    const compiled = compileReferenceAnalysis({
      backVisible: false,
      front: { baseColor: '#1E7B3A', elements: [
        { type: 'side-stripes', color: '#C8102E', description: 'red white black racing stripes down each side', hints: { count: 3, colors: ['#C8102E', '#FFFFFF', '#111111'], thickness: 'thin' } },
        { type: 'side-symbols', color: '#F2C94C', description: 'sawtooth teeth along both side seams', hints: { colors: ['#F2C94C', '#FFFFFF'] } },
        { type: 'side-panel', color: '#FFFFFF', description: 'white side panel with orange diagonal hatch bars', hints: { ornamentColor: '#F26B1D' } },
        { type: 'custom-shape', color: '#C8102E', description: 'a row of small red stars across the upper chest', hints: {} },
        { type: 'halftone', color: '#111111', description: 'honeycomb dots biggest along the side seams', hints: { largestAt: 'sides', density: 'dense' } },
      ] },
    });
    expect(compiled.unresolved).toHaveLength(0);
    const [stripes, teeth, panel, row, dots] = compiled.graphics;
    expect(stripes).toMatchObject({ primitive: 'side-stripes', count: 3, width: 0.008, sides: 'both', colors: ['#C8102E', '#FFFFFF', '#111111'] });
    expect(teeth).toMatchObject({ primitive: 'side-symbols', symbol: 'triangle', count: 8, sides: 'both', colors: ['#F2C94C', '#FFFFFF'] });
    expect(teeth.x).toBeUndefined();
    expect(panel).toMatchObject({ primitive: 'side-panel', ornament: 'slash', ornamentColor: '#F26B1D' });
    expect(row).toMatchObject({ primitive: 'symbol-row', symbol: 'star' });
    expect(dots).toMatchObject({ primitive: 'halftone', dotShape: 'hexagon', solidEdge: 'left', sides: 'both' });
  });

  it('preserves each decorative star in a chest cluster around a wordmark', () => {
    const stars = [
      [0.18, 0.34, 0.24, 0.42],
      [0.25, 0.29, 0.31, 0.37],
      [0.34, 0.36, 0.40, 0.44],
      [0.42, 0.30, 0.48, 0.38],
      [0.51, 0.35, 0.57, 0.43],
    ];
    const compiled = compileReferenceAnalysis({
      backVisible: false,
      front: {
        baseColor: '#142B65',
        garmentBox: [0.1, 0.1, 0.9, 0.9],
        elements: stars.map((bbox, index) => ({
          type: 'custom-shape',
          color: '#FFFFFF',
          description: `Individual decorative five-pointed star ${index + 1} framing the central team wordmark`,
          bbox,
          hints: { symbol: 'star' },
        })),
      },
    });

    expect(compiled.graphics).toHaveLength(5);
    expect(compiled.graphics).toEqual(expect.arrayContaining([
      expect.objectContaining({ primitive: 'symbol-row', symbol: 'star', count: 1, color: '#FFFFFF' }),
    ]));
    expect(compiled.unresolved).toHaveLength(0);
  });

  it('mirrors a left/right half split onto the back unless the back says otherwise', () => {
    const half = { type: 'color-split', color: '#1E7B3A', description: 'left half green', hints: { solidColorSide: 'left', position: 0.5 } };
    const frontOnly = compileReferenceAnalysis({ backVisible: false, front: { baseColor: '#111111', elements: [half] } });
    expect(frontOnly.graphics[0]).toMatchObject({ primitive: 'color-split', solidEdge: 'left', x: 0.5, counterpart: 'mirror' });
    const both = compileReferenceAnalysis({ backVisible: true, front: { baseColor: '#111111', elements: [half] }, back: { baseColor: '#111111', elements: [half] } });
    expect(both.graphics[0].counterpart).toBe('same');
  });

  // The vision prompt tells the model to put a whole-panel print only in the
  // dedicated `artwork` field, never duplicated into `elements`. A model that
  // obeys that (as opposed to an older/looser output that also lists it as a
  // complex-artwork element) used to leave planReferenceArtwork nothing to
  // find, silently dropping the print (reference-269: the back's maple-leaf
  // never got planned while the front's sunflower happened to still be
  // duplicated into elements that run).
  it('picks up a complex-artwork print from the dedicated artwork field, not just elements', () => {
    const compiled = compileReferenceAnalysis({
      backVisible: true,
      front: {
        baseColor: '#0A1828',
        elements: [{ type: 'side-panel', color: '#1E6B54', description: 'side panel', hints: {} }],
        artwork: { present: true, description: 'Sunflower graphic on the right chest', printKind: 'placement', colors: ['#F9BC13', '#4B2E05'], bbox: [0.28, 0.74, 0.34, 0.82] },
      },
      back: {
        baseColor: '#0A1828',
        elements: [{ type: 'halftone', color: '#FFFFFF', description: 'splatter dots', hints: {} }],
        artwork: { present: true, description: 'Abstract colorful maple leaf emblem', printKind: 'placement', colors: ['#E63946', '#1D3557'] },
      },
    });
    const front = compiled.unresolved.find((u) => u.side === 'front' && u.type === 'complex-artwork');
    expect(front).toMatchObject({ description: 'Sunflower graphic on the right chest', color: '#F9BC13' });
    expect(front?.hints).toMatchObject({ printKind: 'placement', bbox: [0.28, 0.74, 0.34, 0.82] });
    const back = compiled.unresolved.find((u) => u.side === 'back' && u.type === 'complex-artwork');
    expect(back).toMatchObject({ description: 'Abstract colorful maple leaf emblem', color: '#E63946' });
    // Already duplicated into elements (older/looser model output): no second, duplicate entry.
    const dup = compileReferenceAnalysis({
      front: { baseColor: '#000', elements: [{ type: 'complex-artwork', color: '#111', description: 'x', hints: {} }], artwork: { present: true, description: 'x' } },
    });
    expect(dup.unresolved.filter((u) => u.type === 'complex-artwork')).toHaveLength(1);
  });
});
