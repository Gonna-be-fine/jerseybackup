import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { randomUUID } from 'crypto';
import sharp = require('sharp');
import { ComfyUiProvider } from './providers/comfyui.provider';
import { GeminiImageProvider } from './providers/gemini-image.provider';
import { ZhipuImageProvider } from './providers/zhipu-image.provider';
import { parseDataUrl, type ImageEditRequest, type ImageInpaintRequest } from './image-edit.types';

@Injectable()
export class ImageGenerationService {
  private readonly logger = new Logger(ImageGenerationService.name);
  private activeDesignRequests = 0;

  constructor(
    private readonly geminiProvider: GeminiImageProvider,
    private readonly comfyUiProvider: ComfyUiProvider,
    private readonly zhipuProvider: ZhipuImageProvider,
  ) {}

  private getProvider(): string {
    return (process.env.IMAGE_GENERATION_PROVIDER || 'gemini').trim().toLowerCase();
  }

  /**
   * IMAGE_GENERATION_PROVIDER=none (or off/skip) disables raster generation,
   * e.g. on a laptop without ComfyUI. Callers should skip image steps.
   */
  isEnabled(): boolean {
    return !['none', 'off', 'skip', 'disabled'].includes(this.getProvider());
  }

  beginDesignRequest(): void {
    this.activeDesignRequests += 1;
    this.logger.log(`[Image Generation] Active design requests=${this.activeDesignRequests}`);
  }

  async endDesignRequest(): Promise<void> {
    this.activeDesignRequests = Math.max(0, this.activeDesignRequests - 1);
    this.logger.log(`[Image Generation] Design request finished; active=${this.activeDesignRequests}`);
    if (this.activeDesignRequests > 0) return;

    const provider = this.getProvider();
    if (provider !== 'comfyui') return;
    await this.comfyUiProvider.releaseModelMemory();
  }

  /** Whether the active provider can use a reference image (others fall back to text). */
  supportsReferenceEdit(): boolean {
    return ['comfyui', 'gemini'].includes(this.getProvider());
  }

  /** Whether the active provider can inpaint (repaint only a masked area). */
  supportsInpaint(): boolean {
    return ['comfyui', 'gemini'].includes(this.getProvider());
  }

  /**
   * Repaint only the white part of the mask. ComfyUI does real inpainting;
   * Gemini gets the holes painted magenta and an instruction to fill them,
   * then its answer is resized and composited back so every unmasked pixel
   * stays the original.
   */
  async inpaintImage(request: ImageInpaintRequest): Promise<string> {
    const traceId = randomUUID().slice(0, 8);
    const startedAt = Date.now();
    const provider = this.getProvider();
    if (!this.supportsInpaint()) {
      throw new ServiceUnavailableException(`IMAGE_GENERATION_PROVIDER=${provider} 不支持局部重绘。`);
    }
    this.logger.log(`[Image Inpaint][${traceId}] START provider=${provider} ${request.width}x${request.height}`);
    try {
      let result: string;
      if (provider === 'comfyui') {
        result = await this.comfyUiProvider.inpaintImage(request);
      } else {
        const image = parseDataUrl(request.imageDataUrl).buffer;
        const mask = await sharp(parseDataUrl(request.maskDataUrl).buffer).resize(request.width, request.height).greyscale().extractChannel(0).raw().toBuffer();
        const holes = await sharp(image).resize(request.width, request.height).removeAlpha().raw().toBuffer();
        for (let i = 0; i < mask.length; i += 1) {
          if (mask[i] > 127) { holes[i * 3] = 255; holes[i * 3 + 1] = 0; holes[i * 3 + 2] = 255; }
        }
        const marked = await sharp(holes, { raw: { width: request.width, height: request.height, channels: 3 } }).png().toBuffer();
        const edited = await this.geminiProvider.editImage({
          referenceDataUrl: `data:image/png;base64,${marked.toString('base64')}`,
          prompt: `${request.prompt} The solid magenta (#FF00FF) areas are holes: fill them with a seamless continuation of the surrounding print. Keep every other area exactly as it is. No magenta may remain.`,
          negativePrompt: request.negativePrompt,
          width: request.width,
          height: request.height,
        });
        result = await compositeOutsideMask(request.imageDataUrl, edited, request.maskDataUrl, request.width, request.height);
      }
      this.logger.log(`[Image Inpaint][${traceId}] DONE provider=${provider} (${Date.now() - startedAt}ms)`);
      return result;
    } catch (error) {
      this.logger.error(`[Image Inpaint][${traceId}] FAIL provider=${provider} (${Date.now() - startedAt}ms): ${error instanceof Error ? error.message : String(error)}`);
      throw error;
    }
  }

  /**
   * Turn (a region of) a reference photo into new artwork. Text-only
   * providers generate from `fallbackPrompt` instead.
   */
  async editImage(request: ImageEditRequest): Promise<string> {
    const traceId = randomUUID().slice(0, 8);
    const startedAt = Date.now();
    const provider = this.getProvider();
    if (!this.isEnabled()) {
      throw new ServiceUnavailableException(`图片生成已关闭（IMAGE_GENERATION_PROVIDER=${provider}），该步骤已跳过。`);
    }
    this.logger.log(`[Image Edit][${traceId}] START provider=${provider} ${request.width}x${request.height}`);
    try {
      let result: string;
      if (provider === 'comfyui') result = await this.comfyUiProvider.editImage(request);
      else if (provider === 'gemini') result = await this.geminiProvider.editImage(request);
      else {
        const ratio = request.width > request.height * 1.2 ? '3:2' : request.height > request.width * 1.2 ? '2:3' : '1:1';
        result = await this.generateImage(request.fallbackPrompt || request.prompt, ratio);
      }
      this.logger.log(`[Image Edit][${traceId}] DONE provider=${provider} (${Date.now() - startedAt}ms)`);
      return result;
    } catch (error) {
      this.logger.error(`[Image Edit][${traceId}] FAIL provider=${provider} (${Date.now() - startedAt}ms): ${error instanceof Error ? error.message : String(error)}`);
      throw error;
    }
  }

  async generateImage(prompt: string, aspectRatio: string): Promise<string> {
    const traceId = randomUUID().slice(0, 8);
    const startedAt = Date.now();
    const provider = this.getProvider();
    if (!this.isEnabled()) {
      this.logger.warn(`[Image Generation][${traceId}] SKIPPED provider=${provider} (image generation disabled)`);
      throw new ServiceUnavailableException(
        `图片生成已关闭（IMAGE_GENERATION_PROVIDER=${provider}），该步骤已跳过。`,
      );
    }
    this.logger.log(`[Image Generation][${traceId}] START provider=${provider} aspectRatio=${aspectRatio} promptLength=${prompt.length}`);

    try {
      let result: string;
      switch (provider) {
        case 'gemini':
          result = await this.geminiProvider.generateImage(prompt, aspectRatio);
          break;
        case 'comfyui':
          result = await this.comfyUiProvider.generateImage(prompt, aspectRatio);
          break;
        case 'zhipu':
          result = await this.zhipuProvider.generateImage(prompt, aspectRatio);
          break;
        default:
          throw new ServiceUnavailableException(
            `Unsupported IMAGE_GENERATION_PROVIDER "${provider}". Use "gemini", "comfyui", "zhipu" or "none".`,
          );
      }
      this.logger.log(`[Image Generation][${traceId}] DONE provider=${provider} (${Date.now() - startedAt}ms)`);
      return result;
    } catch (error) {
      this.logger.error(`[Image Generation][${traceId}] FAIL provider=${provider} (${Date.now() - startedAt}ms): ${error instanceof Error ? error.message : String(error)}`);
      throw error;
    }
  }
}

/** Original pixels where the mask is black, generated pixels where it is white (soft edges blend). */
export async function compositeOutsideMask(originalDataUrl: string, generatedDataUrl: string, maskDataUrl: string, width: number, height: number): Promise<string> {
  const load = (url: string) => sharp(parseDataUrl(url).buffer).resize(width, height, { fit: 'fill' }).removeAlpha().raw().toBuffer();
  const [original, generated] = await Promise.all([load(originalDataUrl), load(generatedDataUrl)]);
  const mask = await sharp(parseDataUrl(maskDataUrl).buffer).resize(width, height, { fit: 'fill' }).greyscale().extractChannel(0).raw().toBuffer();
  const out = Buffer.alloc(width * height * 3);
  for (let p = 0; p < width * height; p += 1) {
    const a = mask[p] / 255;
    for (let k = 0; k < 3; k += 1) out[p * 3 + k] = Math.round(original[p * 3 + k] * (1 - a) + generated[p * 3 + k] * a);
  }
  const png = await sharp(out, { raw: { width, height, channels: 3 } }).png().toBuffer();
  return `data:image/png;base64,${png.toString('base64')}`;
}
