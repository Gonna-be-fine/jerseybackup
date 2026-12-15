import { buildShortsRealizationPrompt, compileShortsReference, reuseJerseyArtwork } from './shorts-reference';
import type { JerseyDesignDocumentV2 } from '../schemas/jersey-design-document-v2.schema';

const image = (id: string, regionId: string, url: string) => ({
  id, groupId: id.replace(/-[fb]$/, ''), type: 'image', regionId, asset: { url, mimeType: 'image/png' },
  position: { x: 0, y: 0.1, width: 1, height: 0.9 }, fit: 'cover', rotation: 0, opacity: 1, zIndex: -1,
});
const jersey = (overlays: unknown[]) => ({ layers: { overlays, graphics: [] } }) as unknown as JerseyDesignDocumentV2;

describe('shorts print from the jersey artwork (KMC)', () => {
  const KMC = {
    present: true,
    baseColor: '#0C347B',
    artwork: { present: true, description: 'Matching radial burst pattern of cyan and dark teal geometric slashes across both legs of the shorts.', printKind: 'placement', colors: ['#0C347B', '#14A5EE'] },
  };

  it('treats a print across both legs as all-over, even when called placement', () => {
    expect(compileShortsReference(KMC).artwork?.printKind).toBe('repeat');
    const logo = compileShortsReference({ ...KMC, artwork: { ...KMC.artwork, description: 'small tiger head on the lower left leg' } });
    expect(logo.artwork?.printKind).toBe('placement');
  });

  it('lays the jersey back artwork over both legs, full cover, under the vectors', () => {
    const doc = jersey([
      image('ref-art-front-1-f', 'FRONT_BODY', 'http://x/front.png'),
      image('ref-art-back-2-b', 'BACK_BODY', 'http://x/back.png'),
      { id: 'side', type: 'shape', regionId: 'FRONT_BODY', fill: '#ffffff', points: [] },
    ]);
    const overlays = reuseJerseyArtwork(doc);
    expect(overlays.map((o) => [o.regionId, o.asset.url, o.fit, o.zIndex])).toEqual([
      ['LEFT_PANT', 'http://x/back.png', 'cover', -1],
      ['RIGHT_PANT', 'http://x/back.png', 'cover', -1],
    ]);
    expect(overlays[0].position).toEqual({ x: 0, y: 0, width: 1, height: 1 });
    expect(reuseJerseyArtwork(jersey([image('ref-art-front-1-f', 'FRONT_BODY', 'http://x/front.png')]))[0].asset.url).toBe('http://x/front.png');
    expect(reuseJerseyArtwork(jersey([]))).toEqual([]);
    expect(reuseJerseyArtwork(undefined)).toEqual([]);
  });

  it('tells the shorts Agent not to generate the print again', () => {
    const prompt = buildShortsRealizationPrompt({ originalPrompt: 'x', compiled: compileShortsReference(KMC), shortsAnalysis: {}, allowArtwork: false, artworkProvided: true });
    expect(prompt).toContain('is added by the backend on both legs');
    expect(prompt).not.toContain('Recreate it with generate_panel_overlay');
  });
});
