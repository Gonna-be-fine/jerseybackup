import { Injectable, Logger, OnModuleDestroy, ServiceUnavailableException } from '@nestjs/common';
import { randomUUID } from 'crypto';
import sharp = require('sharp');
import { Agent, Dispatcher, FormData, ProxyAgent, fetch as undiciFetch } from 'undici';
import { compositeOutsideMask, growAndFeatherMask, pushPullFill } from '../image-compose';
import { boxToPixels, getImageSize, parseDataUrl, type ImageEditRequest, type ImageInpaintRequest } from '../image-edit.types';

/**
 * Cloudflare Workers AI image provider (REST API, no Worker needed).
 *
 * Default model: FLUX.2 [klein] 4B, the same model the local ComfyUI
 * workflows run, so it can replace ComfyUI on a machine without a GPU.
 * FLUX.2 models on Workers AI take multipart form data: prompt, width,
 * height and up to 4 reference images named input_image_0..3.
 *
 * The hosted model has no mask input, so inpainting is emulated: the holes
 * are pre-filled from their surroundings, the whole image is sent as a
 * reference with an instruction to repaint the smudges, and the result is
 * composited back so every unmasked pixel stays the original.
 *
 * Env:
 *   CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_API_TOKEN (Workers AI read/edit)
 *   CLOUDFLARE_IMAGE_MODEL      default @cf/black-forest-labs/flux-2-klein-4b
 *   CLOUDFLARE_API_BASE         default https://api.cloudflare.com/client/v4
 *   CLOUDFLARE_PROXY_URL        proxy for api.cloudflare.com; "none" = direct (default: HTTPS_PROXY)
 *   CLOUDFLARE_MAX_IMAGE_DIMENSION  longest output side, default 1024
 *   CLOUDFLARE_INPUT_MAX_DIMENSION  longest side of each reference image, default 1024
 *   CLOUDFLARE_IMAGE_TIMEOUT_MS / CLOUDFLARE_IMAGE_RETRIES
 */
export const DEFAULT_CLOUDFLARE_IMAGE_MODEL = '@cf/black-forest-labs/flux-2-klein-4b';

type FetchLike = (url: string, init: Record<string, unknown>) => Promise<{
  ok: boolean;
  status: number;
  headers: { get(name: string): string | null };
  arrayBuffer(): Promise<ArrayBuffer>;
}>;

const env = (...names: string[]) => names.map((n) => process.env[n]?.trim()).find(Boolean);
const intEnv = (name: string, fallback: number) => {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? Math.round(v) : fallback;
};

/** Output size for an aspect ratio string, longest side = max, multiples of 16. */
export function cloudflareDimensions(aspectRatio: string, max = intEnv('CLOUDFLARE_MAX_IMAGE_DIMENSION', 1024)) {
  const [w, h] = String(aspectRatio).split(':').map(Number);
  const ratio = w > 0 && h > 0 ? w / h : 1;
  return fitDimensions(ratio * 1000, 1000, max, true);
}

/** Scale (width, height) so the longest side is at most (or, with enlarge, exactly) max, snapped to multiples of 16. */
export function fitDimensions(width: number, height: number, max: number, enlarge = false) {
  const fit = max / Math.max(width, height);
  const scale = enlarge ? fit : Math.min(1, fit);
  const snap = (v: number) => Math.max(256, Math.round((v * scale) / 16) * 16);
  return { width: snap(width), height: snap(height) };
}

function mimeOf(buffer: Buffer): string {
  if (buffer[0] === 0xff && buffer[1] === 0xd8) return 'image/jpeg';
  if (buffer.length > 12 && buffer.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return 'image/png';
}

@Injectable()
export class CloudflareImageProvider implements OnModuleDestroy {
  private readonly logger = new Logger(CloudflareImageProvider.name);
  private readonly dispatcher: Dispatcher;
  /** Overridable in tests. */
  protected fetchImpl: FetchLike = (url, init) => undiciFetch(url, { ...init, dispatcher: this.dispatcher } as any) as any;

  constructor() {
    const configured = process.env.CLOUDFLARE_PROXY_URL?.trim();
    const proxyUrl = configured && configured.toLowerCase() !== 'none'
      ? configured
      : configured ? undefined : env('HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy');
    const timeout = intEnv('CLOUDFLARE_IMAGE_TIMEOUT_MS', 180_000);
    this.dispatcher = proxyUrl
      ? new ProxyAgent({ uri: proxyUrl, connectTimeout: 30_000, headersTimeout: timeout, bodyTimeout: timeout })
      : new Agent({ connectTimeout: 30_000, headersTimeout: timeout, bodyTimeout: timeout });
  }

  async onModuleDestroy() {
    await this.dispatcher.close();
  }

  static isConfigured(): boolean {
    return Boolean(env('CLOUDFLARE_ACCOUNT_ID', 'CF_ACCOUNT_ID') && env('CLOUDFLARE_API_TOKEN', 'CF_API_TOKEN'));
  }

  async generateImage(prompt: string, aspectRatio: string): Promise<string> {
    const { width, height } = cloudflareDimensions(aspectRatio);
    return this.run({ prompt, width, height, images: [], label: 'generate' });
  }

  /** Reference edit: the (cropped) reference is sent as input_image_0. */
  async editImage(request: ImageEditRequest): Promise<string> {
    const { buffer } = parseDataUrl(request.referenceDataUrl);
    let pipeline = sharp(buffer);
    if (request.crop) {
      const size = getImageSize(buffer);
      const px = boxToPixels(request.crop, size);
      const left = Math.min(px.x, Math.max(0, size.width - 1));
      const top = Math.min(px.y, Math.max(0, size.height - 1));
      pipeline = sharp(buffer).extract({ left, top, width: Math.min(px.width, size.width - left), height: Math.min(px.height, size.height - top) });
    }
    const reference = await this.prepareInput(await pipeline.png().toBuffer());
    const { width, height } = fitDimensions(request.width, request.height, intEnv('CLOUDFLARE_MAX_IMAGE_DIMENSION', 1024));
    const avoid = request.negativePrompt ? ` Avoid: ${request.negativePrompt}.` : '';
    return this.run({ prompt: request.prompt + avoid, width, height, images: [reference], label: 'edit' });
  }

  /** Emulated inpaint: pre-fill holes, whole-image edit, composite back outside the mask. */
  async inpaintImage(request: ImageInpaintRequest): Promise<string> {
    const { width: W, height: H } = request;
    const image = await sharp(parseDataUrl(request.imageDataUrl).buffer).resize(W, H, { fit: 'fill' }).removeAlpha().raw().toBuffer();
    const mask = await sharp(parseDataUrl(request.maskDataUrl).buffer).resize(W, H, { fit: 'fill' }).greyscale().extractChannel(0).raw().toBuffer();
    const filled = pushPullFill(image, mask, W, H);
    const reference = await this.prepareInput(await sharp(filled, { raw: { width: W, height: H, channels: 3 } }).png().toBuffer());
    const { width, height } = fitDimensions(W, H, intEnv('CLOUDFLARE_MAX_IMAGE_DIMENSION', 1024));
    const avoid = request.negativePrompt ? ` Avoid: ${request.negativePrompt}.` : '';
    const prompt = `${request.prompt} Some areas of the image are blurry smudges: repaint them as a sharp, seamless continuation of the surrounding print. Keep the layout, colors and every other area exactly as they are.${avoid}`;
    const edited = await this.run({ prompt, width, height, images: [reference], label: 'inpaint' });
    // Feather the seam a little so the repainted patch blends into the original.
    const radius = Math.max(1, Math.round(Math.max(W, H) / 300));
    const soft = await growAndFeatherMask(mask, W, H, radius);
    const softPng = await sharp(soft, { raw: { width: W, height: H, channels: 1 } }).png().toBuffer();
    return compositeOutsideMask(request.imageDataUrl, edited, `data:image/png;base64,${softPng.toString('base64')}`, W, H);
  }

  /** Longest side of each reference image (default 1024; FLUX.2 [dev] documents 512). */
  private async prepareInput(png: Buffer): Promise<Buffer> {
    const max = intEnv('CLOUDFLARE_INPUT_MAX_DIMENSION', 1024);
    return sharp(png).resize(max, max, { fit: 'inside', withoutEnlargement: true }).png().toBuffer();
  }

  private async run(input: { prompt: string; width: number; height: number; images: Buffer[]; label: string }): Promise<string> {
    const accountId = env('CLOUDFLARE_ACCOUNT_ID', 'CF_ACCOUNT_ID');
    const token = env('CLOUDFLARE_API_TOKEN', 'CF_API_TOKEN');
    if (!accountId || !token) {
      throw new ServiceUnavailableException('IMAGE_GENERATION_PROVIDER=cloudflare 需要配置 CLOUDFLARE_ACCOUNT_ID 和 CLOUDFLARE_API_TOKEN。');
    }
    const model = env('CLOUDFLARE_IMAGE_MODEL') || DEFAULT_CLOUDFLARE_IMAGE_MODEL;
    const base = (env('CLOUDFLARE_API_BASE') || 'https://api.cloudflare.com/client/v4').replace(/\/$/, '');
    const url = `${base}/accounts/${accountId}/ai/run/${model}`;
    const retries = Math.max(0, Number(process.env.CLOUDFLARE_IMAGE_RETRIES ?? 1));
    const traceId = randomUUID().slice(0, 8);

    for (let attempt = 0; ; attempt += 1) {
      const startedAt = Date.now();
      // A FormData body can only be sent once: rebuild it per attempt.
      const form = new FormData();
      form.append('prompt', input.prompt.slice(0, 2048));
      form.append('width', String(input.width));
      form.append('height', String(input.height));
      input.images.slice(0, 4).forEach((png, i) => form.append(`input_image_${i}`, new Blob([new Uint8Array(png)], { type: 'image/png' }), `input_${i}.png`));
      this.logger.log(`[Cloudflare][${traceId}] ${input.label} model=${model} ${input.width}x${input.height} refs=${input.images.length} attempt=${attempt + 1}`);
      let retryable = false;
      try {
        const response = await this.fetchImpl(url, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}` },
          body: form,
          signal: AbortSignal.timeout(intEnv('CLOUDFLARE_IMAGE_TIMEOUT_MS', 180_000)),
        });
        const bytes = Buffer.from(await response.arrayBuffer());
        const type = response.headers.get('content-type') || '';
        if (response.ok && type.startsWith('image/')) {
          this.logger.log(`[Cloudflare][${traceId}] DONE ${Date.now() - startedAt}ms (binary)`);
          return `data:${type.split(';')[0]};base64,${bytes.toString('base64')}`;
        }
        let body: any = {};
        try {
          body = JSON.parse(bytes.toString('utf8') || '{}');
        } catch {
          body = { errors: [{ message: bytes.toString('utf8').slice(0, 300) }] };
        }
        const image: string | undefined = body?.result?.image ?? body?.image;
        if (response.ok && typeof image === 'string' && image.length) {
          const raw = image.replace(/^data:[^,]+,/, '');
          this.logger.log(`[Cloudflare][${traceId}] DONE ${Date.now() - startedAt}ms`);
          return `data:${mimeOf(Buffer.from(raw.slice(0, 64), 'base64'))};base64,${raw}`;
        }
        const detail = (Array.isArray(body?.errors) ? body.errors : []).map((e: any) => e?.message || JSON.stringify(e)).join('; ')
          || (response.ok ? 'response contained no image' : `HTTP ${response.status}`);
        retryable = response.status === 429 || response.status >= 500;
        const error = new Error(`Cloudflare Workers AI ${input.label} failed (HTTP ${response.status}): ${detail}`);
        if (!retryable || attempt >= retries) throw error;
        this.logger.warn(`[Cloudflare][${traceId}] ${error.message}; retrying`);
      } catch (error) {
        if (retryable) throw error;
        const code = (error as any)?.cause?.code || (error as any)?.code || '';
        const network = String(code).startsWith('UND_ERR_') || ['ECONNRESET', 'ECONNREFUSED', 'EAI_AGAIN', 'ETIMEDOUT'].includes(code) || (error as any)?.name === 'TimeoutError';
        if (!network) throw error;
        if (attempt >= retries) {
          throw new ServiceUnavailableException(`Cloudflare Workers AI is unreachable (${code || (error as any)?.name}): ${(error as Error).message}. Check CLOUDFLARE_PROXY_URL / HTTPS_PROXY.`);
        }
        this.logger.warn(`[Cloudflare][${traceId}] network error ${code}; retrying`);
      }
      await new Promise((resolve) => setTimeout(resolve, 1000 * (attempt + 1)));
    }
  }
}
