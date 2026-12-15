import { buildSiblingPrompt, orderExtractJobs } from './reference-artwork';

describe('heavily occluded sides follow the other side', () => {
  it('runs light sides first and lets a heavy side follow the other light side', () => {
    // FUERZA: front 56% smoothed (huge team name + crest), back 26%.
    expect(orderExtractJobs([
      { id: 'ref-art-front-1', side: 'front', ratio: 0.56 },
      { id: 'ref-art-back-2', side: 'back', ratio: 0.26 },
    ], 0.5)).toEqual([
      { id: 'ref-art-back-2', heavy: false, siblings: [] },
      { id: 'ref-art-front-1', heavy: true, siblings: ['ref-art-back-2'] },
    ]);
  });

  it('keeps both sides when neither is heavy, and has no sibling when both are', () => {
    const light = orderExtractJobs([{ id: 'f', side: 'front', ratio: 0.44 }, { id: 'b', side: 'back', ratio: 0.26 }], 0.5);
    expect(light.map((o) => [o.id, o.heavy])).toEqual([['b', false], ['f', false]]);
    const heavy = orderExtractJobs([{ id: 'f', side: 'front', ratio: 0.7 }, { id: 'b', side: 'back', ratio: 0.6 }], 0.5);
    expect(heavy.every((o) => o.heavy && o.siblings.length === 0)).toBe(true);
  });

  it('never takes a sibling from the same side', () => {
    const out = orderExtractJobs([{ id: 'f1', side: 'front', ratio: 0.2 }, { id: 'f2', side: 'front', ratio: 0.8 }], 0.5);
    expect(out.find((o) => o.id === 'f2')).toEqual({ id: 'f2', heavy: true, siblings: [] });
  });

  it('asks for the matching print of this side, in this side layout', () => {
    const prompt = buildSiblingPrompt({ side: 'front', otherSide: 'back', description: 'Magenta claw shapes across the chest', baseColor: '#331456', motifColors: ['#331456', '#DB2777'] });
    expect(prompt).toContain('flat sublimation print of the back panel');
    expect(prompt).toContain('matching flat print for the front panel');
    expect(prompt).toContain('The front print: Magenta claw shapes across the chest');
    expect(prompt).toContain('do not simply copy the back panel');
    expect(prompt).toContain('Background and dominant color: #331456');
    expect(prompt).toContain('The motifs use only #DB2777');
  });
});
