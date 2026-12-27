import { compileShortsReference } from './shorts-reference';

describe('compileShortsReference textures from the shorts own recognition', () => {
  const compile = (elements: unknown[]) => compileShortsReference({ present: true, baseColor: '#111111', elements }).graphics;

  it('reads the tile shape and the slant from the description when there are no hints', () => {
    const [mosaic, shards, stripes] = [
      compile([{ type: 'geometric-mosaic', color: '#ffffff', description: 'Translucent white geometric star/hexagon grid pattern' }])[0],
      compile([{ type: 'geometric-mosaic', color: '#00C3B6', colors: ['#00C3B6', '#0B0E10'], description: 'All-over polygonal shard mosaic pattern' }])[0],
      compile([{ type: 'pinstripes', color: '#A01818', description: 'Diagonal subtle tonal pinstripes running across the legs' }])[0],
    ];
    expect(mosaic).toMatchObject({ primitive: 'geometric-mosaic', tileShape: 'hexagon', regionId: 'LEFT_PANT', counterpart: 'mirror' });
    expect(shards).toMatchObject({ tileShape: 'shard', colors: ['#00C3B6', '#0B0E10'] });
    expect(stripes).toMatchObject({ primitive: 'pinstripes', angle: 30, opacity: 0.7 });
  });

  it('uses the hints like the jersey compiler does', () => {
    const [mosaic] = compile([{ type: 'geometric-mosaic', color: '#ffffff', hints: { shape: 'triangle', size: 'small', overlap: 'none', transparency: 'very-translucent', fadeFrom: 'top', coverage: 'half' } }]);
    expect(mosaic).toMatchObject({ tileShape: 'triangle', columns: 10, overlap: 0, minOpacity: 0.2, solidEdge: 'top', extent: 0.5 });
    const [stripes] = compile([{ type: 'pinstripes', color: '#ffffff', description: 'diagonal', hints: { count: 5, angle: -20 } }]);
    expect(stripes).toMatchObject({ count: 5, angle: -20 });
    const [dots] = compile([{ type: 'halftone', color: '#ffffff', hints: { motif: 'diamond', largestAt: 'sides' } }]);
    expect(dots).toMatchObject({ dotShape: 'diamond', seamCentered: true, extent: 0.14, columns: 16, yStart: 0.04, yEnd: 0.5 });
    expect((dots as Record<string, unknown>).sides).toBeUndefined();
    expect((dots as Record<string, unknown>).solidEdge).toBeUndefined();
  });

  it('maps a checkerboard bbox on the upper outer hip to a seam-centred checker patch', () => {
    const [checker] = compileShortsReference({
      present: true,
      baseColor: '#EAE823',
      box: [0.2, 0.4, 0.8, 0.9],
      elements: [{
        type: 'halftone', color: '#111111',
        description: 'black checkerboard patch on the upper outer hip',
        bbox: [0.21, 0.42, 0.33, 0.55],
        hints: { motif: 'checker' },
      }],
    }).graphics;
    expect(checker).toMatchObject({
      primitive: 'halftone', dotShape: 'checker', regionId: 'LEFT_PANT', counterpart: 'mirror',
      seamCentered: true, extent: 0.23, columns: 44, minDotScale: 0.65, sizeJitter: 0.3,
      yStart: 0.03, yEnd: 0.31, opacity: 1,
    });
    expect((checker as Record<string, unknown>).sides).toBeUndefined();
  });

  it('maps a fuzzy "side panels and hem" checker description to the upper-outer-hip seam patch', () => {
    const [checker] = compileShortsReference({
      present: true,
      baseColor: '#F4DF32',
      elements: [{
        type: 'halftone', color: '#121212',
        description: 'Checkerboard halftone fade on the side panels and hem',
        hints: { motif: 'checker', largestAt: 'bottom', sizeChange: 'uniform', coverage: 'partial', density: 'medium' },
      }],
    }).graphics;
    expect(checker).toMatchObject({
      primitive: 'halftone', dotShape: 'checker', regionId: 'LEFT_PANT', counterpart: 'mirror',
      seamCentered: true, extent: 0.16, columns: 44, minDotScale: 1, sizeJitter: 0.3,
      yStart: 0.04, yEnd: 0.3, opacity: 1,
    });
    expect((checker as Record<string, unknown>).sides).toBeUndefined();
  });

  it('keeps plain vertical pinstripes vertical', () => {
    expect(compile([{ type: 'pinstripes', color: '#ffffff', description: 'thin vertical pinstripes' }])[0]).toMatchObject({ angle: 0 });
  });

  it('compiles a painted brush band on the shorts through the shared compiler', () => {
    const [band] = compile([{
      type: 'paint-band', color: '#F26B1D',
      description: 'hand-painted brush stroke band across the leg',
      hints: { position: 'mid', colors: ['#F26B1D', '#F2C94C'], droplets: 12 },
    }]);
    expect(band).toMatchObject({
      primitive: 'paint-band', regionId: 'LEFT_PANT', counterpart: 'mirror',
      y: 0.5, colors: ['#F26B1D', '#F2C94C'], count: 12,
    });
  });
});
