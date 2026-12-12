import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { ComfyUiProvider } from './providers/comfyui.provider';
import { GeminiImageProvider } from './providers/gemini-image.provider';
import { ZhipuImageProvider } from './providers/zhipu-image.provider';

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
