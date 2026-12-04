import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { ComfyUiProvider } from './providers/comfyui.provider';
import { GeminiImageProvider } from './providers/gemini-image.provider';

@Injectable()
export class ImageGenerationService {
  private readonly logger = new Logger(ImageGenerationService.name);

  constructor(
    private readonly geminiProvider: GeminiImageProvider,
    private readonly comfyUiProvider: ComfyUiProvider,
  ) {}

  async generateImage(prompt: string, aspectRatio: string): Promise<string> {
    const traceId = randomUUID().slice(0, 8);
    const startedAt = Date.now();
    const provider = (
      process.env.IMAGE_GENERATION_PROVIDER || 'gemini'
    ).toLowerCase();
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
        default:
          throw new ServiceUnavailableException(
            `Unsupported IMAGE_GENERATION_PROVIDER "${provider}". Use "gemini" or "comfyui".`,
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
