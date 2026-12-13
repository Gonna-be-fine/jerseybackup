import { Module } from '@nestjs/common';
import { CloudflareImageProvider } from './providers/cloudflare-image.provider';
import { ComfyUiProvider } from './providers/comfyui.provider';
import { GeminiImageProvider } from './providers/gemini-image.provider';
import { ZhipuImageProvider } from './providers/zhipu-image.provider';
import { ImageGenerationService } from './image-generation.service';

@Module({
  providers: [
    GeminiImageProvider,
    ComfyUiProvider,
    ZhipuImageProvider,
    CloudflareImageProvider,
    ImageGenerationService,
  ],
  exports: [ImageGenerationService],
})
export class ImageGenerationModule {}
