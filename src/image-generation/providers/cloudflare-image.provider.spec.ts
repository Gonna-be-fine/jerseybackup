import { ServiceUnavailableException } from '@nestjs/common';
import sharp = require('sharp');
import { pushPullFill } from '../image-compose';
import { nearestAspectRatio } from '../image-edit.types';
import { CloudflareImageProvider, cloudflareDimensions, DEFAULT_CLOUDFLARE_IMAGE_MODEL } from './cloudflare-image.provider';

const png = async (w: number, h: number, rgb: [number, number, number]) =>
  sharp({ create: { width: w, height: h, channels: 3, background: { r: rgb[0], g: rgb[1], b: rgb[2] } } }).png().toBuffer();
const dataUrl = (buf: Buffer) => `data:image/png;base64,${buf.toString('base64')}`;

describe('CloudflareImageProvider', () => {
  const saved = { ...process.env };
  let calls: Array<{ url: string; init: any }>;
  let reply: (call: { url: string; init: any }) => Promise<{ status: number; body: Buffer; type: string }>;
  let provider: CloudflareImageProvider;

  beforeEach(() => {
    process.env.CLOUDFLARE_ACCOUNT_ID = 'acc123';
    process.env.CLOUDFLARE_API_TOKEN = 'tok456';
    process.env.CLOUDFLARE_PROXY_URL = 'none';
    process.env.CLOUDFLARE_IMAGE_RETRIES = '1';
    delete process.env.CLOUDFLARE_IMAGE_MODEL;
    delete process.env.CLOUDFLARE_MAX_IMAGE_DIMENSION;
    calls = [];
    provider = new CloudflareImageProvider();
    (provider as any).fetchImpl = async (url: string, init: any) => {
      const call = { url, init };
      calls.push(call);
      const r = await reply(call);
      return { ok: r.status < 400, status: r.status, headers: { get: () => r.type }, arrayBuffer: async () => r.body.buffer.slice(r.body.byteOffset, r.body.byteOffset + r.body.byteLength) };
    };
  });

  afterEach(async () => {
    await provider.onModuleDestroy();
    process.env = { ...saved };
  });

  const jsonImage = async (w: number, h: number, rgb: [number, number, number]) => {
    const image = (await png(w, h, rgb)).toString('base64');
    return { status: 200, type: 'application/json', body: Buffer.from(JSON.stringify({ success: true, result: { image } })) };
  };

  it('posts a multipart text-to-image request with bearer auth and parses the base64 result', async () => {
    reply = () => jsonImage(64, 64, [10, 20, 30]);
    const result = await provider.generateImage('a navy jersey print', '2:3');
    expect(result).toMatch(/^data:image\/png;base64,/);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`https://api.cloudflare.com/client/v4/accounts/acc123/ai/run/${DEFAULT_CLOUDFLARE_IMAGE_MODEL}`);
    expect(calls[0].init.headers.Authorization).toBe('Bearer tok456');
    const form = calls[0].init.body;
    expect(form.get('prompt')).toBe('a navy jersey print');
    expect(Number(form.get('height'))).toBe(1024);
    expect(Number(form.get('width')) % 16).toBe(0);
    expect(Number(form.get('width'))).toBeLessThan(1024);
    expect(form.get('input_image_0')).toBeNull();
  });

  it('crops and downsizes the reference image into input_image_0 for edits', async () => {
    reply = () => jsonImage(64, 64, [0, 0, 0]);
    const reference = dataUrl(await png(2000, 1000, [200, 50, 50]));
    await provider.editImage({ referenceDataUrl: reference, prompt: 'flat print', negativePrompt: 'text', width: 1536, height: 1536, crop: { x: 0.5, y: 0, width: 0.5, height: 1 } });
    const form = calls[0].init.body;
    expect(form.get('prompt')).toBe('flat print Avoid: text.');
    expect(Number(form.get('width'))).toBe(1024); // capped at the max dimension
    const input = Buffer.from(await form.get('input_image_0').arrayBuffer());
    const meta = await sharp(input).metadata();
    expect(Math.max(meta.width!, meta.height!)).toBe(1000); // 1000x1000 crop, under the 1024 cap
    expect(meta.width).toBe(meta.height); // 1000x1000 crop
  });

  it('emulates inpainting: unmasked pixels stay the original, masked ones come from the model', async () => {
    reply = () => jsonImage(128, 128, [0, 255, 0]);
    const W = 128;
    const H = 128;
    const image = dataUrl(await png(W, H, [200, 0, 0]));
    const maskRaw = Buffer.alloc(W * H);
    for (let y = 40; y < 88; y += 1) for (let x = 40; x < 88; x += 1) maskRaw[y * W + x] = 255;
    const mask = dataUrl(await sharp(maskRaw, { raw: { width: W, height: H, channels: 1 } }).png().toBuffer());
    const out = await provider.inpaintImage({ imageDataUrl: image, maskDataUrl: mask, prompt: 'fabric', width: W, height: H });
    const px = await sharp(Buffer.from(out.split(',')[1], 'base64')).removeAlpha().raw().toBuffer();
    const at = (x: number, y: number) => Array.from(px.subarray((y * W + x) * 3, (y * W + x) * 3 + 3));
    expect(at(5, 5)).toEqual([200, 0, 0]);
    expect(at(64, 64)).toEqual([0, 255, 0]);
    // The model got a reference whose holes were pre-filled (no black hole left).
    const input = await sharp(Buffer.from(await calls[0].init.body.get('input_image_0').arrayBuffer())).removeAlpha().raw().toBuffer();
    expect(input[0]).toBeGreaterThan(150);
    expect(calls[0].init.body.get('prompt')).toContain('blurry smudges');
  });

  it('retries once on 429 / 5xx and reports Cloudflare errors', async () => {
    let n = 0;
    reply = async () => {
      n += 1;
      if (n === 1) return { status: 503, type: 'application/json', body: Buffer.from(JSON.stringify({ success: false, errors: [{ message: 'capacity' }] })) };
      return jsonImage(32, 32, [1, 2, 3]);
    };
    await expect(provider.generateImage('x', '1:1')).resolves.toMatch(/^data:image/);
    expect(calls).toHaveLength(2);

    reply = async () => ({ status: 400, type: 'application/json', body: Buffer.from(JSON.stringify({ success: false, errors: [{ message: 'bad prompt' }] })) });
    calls = [];
    await expect(provider.generateImage('x', '1:1')).rejects.toThrow(/HTTP 400.*bad prompt/);
    expect(calls).toHaveLength(1); // 4xx is not retried
  });

  it('accepts a binary image response', async () => {
    const body = await png(16, 16, [9, 9, 9]);
    reply = async () => ({ status: 200, type: 'image/png', body });
    await expect(provider.generateImage('x', '1:1')).resolves.toBe(dataUrl(body));
  });

  it('requires account id and token', async () => {
    delete process.env.CLOUDFLARE_ACCOUNT_ID;
    reply = () => jsonImage(8, 8, [0, 0, 0]);
    expect(CloudflareImageProvider.isConfigured()).toBe(false);
    await expect(provider.generateImage('x', '1:1')).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(calls).toHaveLength(0);
  });

  it('sizes outputs from the aspect ratio in multiples of 16', () => {
    expect(cloudflareDimensions('1415:2282', 1024)).toEqual({ width: 640, height: 1024 }); // template front panel
    expect(cloudflareDimensions('1415:2388', 1024)).toEqual({ width: 608, height: 1024 }); // template back panel
    expect(nearestAspectRatio('1415:2388', ['1:1', '2:3', '3:4', '9:16'])).toBe('9:16');
    expect(nearestAspectRatio('1415:2282', ['1:1', '2:3', '3:4', '9:16'])).toBe('2:3');
    expect(nearestAspectRatio('3:4', ['1:1', '3:4'])).toBe('3:4');
    expect(cloudflareDimensions('1:1', 1024)).toEqual({ width: 1024, height: 1024 });
    expect(cloudflareDimensions('16:9', 1024)).toEqual({ width: 1024, height: 576 });
    expect(cloudflareDimensions('bad', 768)).toEqual({ width: 768, height: 768 });
  });
});

describe('pushPullFill', () => {
  it('fills holes with the surrounding colors and keeps known pixels', () => {
    const W = 8;
    const H = 4;
    const rgb = Buffer.alloc(W * H * 3);
    const mask = Buffer.alloc(W * H);
    for (let y = 0; y < H; y += 1) {
      for (let x = 0; x < W; x += 1) {
        const p = y * W + x;
        if (x < 4) rgb.set([255, 0, 0], p * 3); else rgb.set([0, 0, 255], p * 3);
        if (x === 3 || x === 4) { mask[p] = 255; rgb.set([0, 255, 0], p * 3); } // hole with garbage
      }
    }
    const out = pushPullFill(rgb, mask, W, H);
    expect(Array.from(out.subarray(0, 3))).toEqual([255, 0, 0]);
    expect(Array.from(out.subarray(7 * 3, 7 * 3 + 3))).toEqual([0, 0, 255]);
    // Hole pixels: no green left, a blend of red and blue.
    const hole = Array.from(out.subarray(3 * 3, 3 * 3 + 3));
    expect(hole[1]).toBe(0);
    expect(hole[0] + hole[2]).toBeGreaterThan(200);
  });
});
