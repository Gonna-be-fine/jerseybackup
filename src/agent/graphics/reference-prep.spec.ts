import sharp = require('sharp');
import { buildFabricMask, fillOutsideMask, prepareFabricImage, GENERIC_TANK_OUTLINE } from './reference-prep';

const GRID_W = 96;
const GRID_H = 128;
const at = (mask: Uint8Array, u: number, v: number) => mask[Math.min(GRID_H - 1, Math.floor(v * GRID_H)) * GRID_W + Math.min(GRID_W - 1, Math.floor(u * GRID_W))];

describe('fabric pre-processing before image generation', () => {
  it('keeps only printed body fabric: no neck, background, side panels or text', () => {
    const plain = buildFabricMask({ outline: GENERIC_TANK_OUTLINE });
    expect(at(plain, 0.5, 0.6)).toBe(1);      // chest / belly
    expect(at(plain, 0.5, 0.05)).toBe(0);     // neck opening
    expect(at(plain, 0.03, 0.15)).toBe(0);    // background outside the armhole
    expect(at(plain, 0.01, 0.7)).toBe(0);     // side seam trim (eroded)

    const panels = buildFabricMask({ outline: GENERIC_TANK_OUTLINE, sidePanels: [{ width: 0.08, sides: 'both' }] });
    expect(at(panels, 0.08, 0.7)).toBe(0);
    expect(at(panels, 0.92, 0.7)).toBe(0);
    expect(at(panels, 0.5, 0.7)).toBe(1);

    const text = buildFabricMask({
      outline: GENERIC_TANK_OUTLINE,
      crop: { x: 0.1, y: 0.1, width: 0.4, height: 0.5 },
      textBoxes: [{ x: 0.2, y: 0.3, width: 0.2, height: 0.06 }], // whole-image coords
    });
    expect(at(text, 0.5, 0.48)).toBe(0); // inside the text box (crop coords)
    expect(at(text, 0.5, 0.8)).toBe(1);
  });

  it('fills everything outside the mask with mirrored print (no background color left)', async () => {
    // Synthetic catalog shot: grey background, a blue/yellow striped body.
    const W = 200;
    const H = 260;
    const raw = Buffer.alloc(W * H * 3);
    const mask = buildFabricMask({ outline: GENERIC_TANK_OUTLINE });
    for (let y = 0; y < H; y += 1) {
      for (let x = 0; x < W; x += 1) {
        const inBody = at(mask, x / W, y / H) === 1;
        const i = (y * W + x) * 3;
        const stripe = Math.floor(x / 10) % 2 === 0;
        raw[i] = inBody ? (stripe ? 20 : 240) : 128;
        raw[i + 1] = inBody ? (stripe ? 40 : 200) : 128;
        raw[i + 2] = inBody ? (stripe ? 200 : 20) : 128;
      }
    }
    const filled = Buffer.from(raw);
    const kept = fillOutsideMask(filled, W, H, 3, mask);
    expect(kept).toBeGreaterThan(0.3);
    let grey = 0;
    for (let i = 0; i < filled.length; i += 3) if (filled[i] === 128 && filled[i + 1] === 128 && filled[i + 2] === 128) grey += 1;
    expect(grey / (W * H)).toBeLessThan(0.01);

    const png = await sharp(raw, { raw: { width: W, height: H, channels: 3 } }).png().toBuffer();
    const result = await prepareFabricImage(png, { crop: { x: 0, y: 0, width: 1, height: 1 }, outline: GENERIC_TANK_OUTLINE });
    expect(result.dataUrl.startsWith('data:image/png;base64,')).toBe(true);
    expect(result.width).toBe(W);
  });
});
