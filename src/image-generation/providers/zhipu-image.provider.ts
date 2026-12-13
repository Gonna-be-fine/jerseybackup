import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { nearestAspectRatio } from '../image-edit.types';

/**
 * Zhipu CogView image generation (default: the free cogview-3-flash model).
 * Uses the same ZHIPUAI_API_KEY as the chat models; no proxy required.
 * The API returns a temporary URL, which is downloaded and returned as a
 * data URL so callers can persist it like any other provider's output.
 */
const SIZE_BY_ASPECT: Record<string, string> = {
  '1:1': '1024x1024',
  '3:2': '1440x960',
  '2:3': '960x1440',
  '4:3': '1152x864',
  '3:4': '864x1152',
  '16:9': '1344x768',
  '9:16': '768x1344',
};

@Injectable()
export class ZhipuImageProvider {
  private readonly logger = new Logger(ZhipuImageProvider.name);

  async generateImage(prompt: string, aspectRatio: string): Promise<string> {
    const apiKey = process.env.ZHIPUAI_API_KEY?.trim();
    if (!apiKey) throw new ServiceUnavailableException('ZHIPUAI_API_KEY is not configured.');
    const model = process.env.ZHIPU_IMAGE_MODEL?.trim() || 'cogview-3-flash';
    const baseUrl = (process.env.ZHIPU_BASE_URL?.trim() || 'https://open.bigmodel.cn/api/paas/v4').replace(/\/$/, '');
    const timeoutMs = Number(process.env.ZHIPU_IMAGE_TIMEOUT_MS) || 120_000;
    const size = SIZE_BY_ASPECT[nearestAspectRatio(aspectRatio, Object.keys(SIZE_BY_ASPECT))] || '1024x1024';

    let url: string;
    try {
      url = await this.requestImage(baseUrl, apiKey, model, prompt.slice(0, 1000), size, timeoutMs);
    } catch (error) {
      if (size === '1024x1024') throw error;
      // Some CogView models accept only a fixed size list; retry with the safe default.
      this.logger.warn(`Zhipu image size ${size} rejected, retrying 1024x1024: ${error instanceof Error ? error.message : String(error)}`);
      url = await this.requestImage(baseUrl, apiKey, model, prompt.slice(0, 1000), '1024x1024', timeoutMs);
    }

    const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) throw new ServiceUnavailableException(`Zhipu image download failed: HTTP ${response.status}`);
    const buffer = Buffer.from(await response.arrayBuffer());
    // The URL ends with .png but the payload may be JPEG; trust the bytes.
    const mimeType = buffer[0] === 0xff && buffer[1] === 0xd8
      ? 'image/jpeg'
      : buffer.subarray(0, 4).toString('hex') === '89504e47'
        ? 'image/png'
        : buffer.subarray(8, 12).toString('ascii') === 'WEBP'
          ? 'image/webp'
          : 'image/png';
    return `data:${mimeType};base64,${buffer.toString('base64')}`;
  }

  private async requestImage(
    baseUrl: string,
    apiKey: string,
    model: string,
    prompt: string,
    size: string,
    timeoutMs: number,
  ): Promise<string> {
    const response = await fetch(`${baseUrl}/images/generations`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, prompt, size }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const body: any = await response.json().catch(() => ({}));
    if (!response.ok || !body?.data?.[0]?.url) {
      throw new ServiceUnavailableException(
        `Zhipu image generation failed (HTTP ${response.status}): ${body?.error?.message || JSON.stringify(body).slice(0, 200)}`,
      );
    }
    return body.data[0].url as string;
  }
}
