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
    expect(dots).toMatchObject({ dotShape: 'diamond', solidEdge: 'bottom' });
    expect((dots as Record<string, unknown>).sides).toBeUndefined();
  });

  it('keeps plain vertical pinstripes vertical', () => {
    expect(compile([{ type: 'pinstripes', color: '#ffffff', description: 'thin vertical pinstripes' }])[0]).toMatchObject({ angle: 0 });
  });
});
