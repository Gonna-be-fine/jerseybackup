import { hemCutTop } from './reference-artwork';

describe('hemCutTop', () => {
  const garment = { x: 0.134, y: 0.057, width: 0.367, height: 0.608 };

  it('does not cut the whole width when shorts only cover a corner (FUERZA front)', () => {
    expect(hemCutTop({ occluderTop: 0.528, occluders: [[0.33, 0.528, 0.51, 0.665]] }, garment)).toBeUndefined();
  });

  it('cuts when the shorts span the hem', () => {
    expect(hemCutTop({ occluderTop: 0.55, occluders: [[0.12, 0.55, 0.5, 0.665]] }, garment)).toBeCloseTo(0.55);
    expect(hemCutTop({ occluders: [[0.12, 0.55, 0.5, 0.665]] }, garment)).toBeCloseTo(0.55);
  });

  it('trusts occluderTop when no occluder boxes were given', () => {
    expect(hemCutTop({ occluderTop: 0.5 }, garment)).toBeCloseTo(0.5);
    expect(hemCutTop({}, garment)).toBeUndefined();
  });
});
