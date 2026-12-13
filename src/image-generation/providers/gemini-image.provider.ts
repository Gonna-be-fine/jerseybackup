import {
  Injectable,
  Logger,
  OnModuleDestroy,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Agent, Dispatcher, ProxyAgent, fetch as undiciFetch } from 'undici';
import { nearestAspectRatio as snapRatio, parseDataUrl, type ImageEditRequest } from '../image-edit.types';

const SUPPORTED_RATIOS = ['1:1', '2:3', '3:2', '3:4', '4:3', '4:5', '5:4', '9:16', '16:9'];
function nearestAspectRatio(width: number, height: number): string {
  const target = width / Math.max(1, height);
  return SUPPORTED_RATIOS.reduce((best, r) => {
    const [a, b] = r.split(':').map(Number);
    const [ba, bb] = best.split(':').map(Number);
    return Math.abs(Math.log(a / b / target)) < Math.abs(Math.log(ba / bb / target)) ? r : best;
  }, '1:1');
}

const REQUEST_TIMEOUT_MS = Number(process.env.GEMINI_IMAGE_TIMEOUT_MS) || 180_000;
const CONNECT_TIMEOUT_MS = Number(process.env.GEMINI_CONNECT_TIMEOUT_MS) || 30_000;
const MAX_NETWORK_RETRIES = Math.max(
  0,
  Number(process.env.GEMINI_IMAGE_RETRIES ?? 1),
);

@Injectable()
export class GeminiImageProvider implements OnModuleDestroy {
  private readonly logger = new Logger(GeminiImageProvider.name);
  private readonly dispatcher: Dispatcher;

  constructor() {
    const proxyUrl =
      process.env.GEMINI_PROXY_URL?.trim() ||
      process.env.HTTPS_PROXY?.trim() ||
      process.env.https_proxy?.trim() ||
      process.env.HTTP_PROXY?.trim() ||
      process.env.http_proxy?.trim();

    this.dispatcher = proxyUrl
      ? new ProxyAgent({
          uri: proxyUrl,
          connectTimeout: CONNECT_TIMEOUT_MS,
          headersTimeout: REQUEST_TIMEOUT_MS,
          bodyTimeout: REQUEST_TIMEOUT_MS,
        })
      : new Agent({
          connectTimeout: CONNECT_TIMEOUT_MS,
          headersTimeout: REQUEST_TIMEOUT_MS,
          bodyTimeout: REQUEST_TIMEOUT_MS,
        });

    this.logger.log(
      proxyUrl
        ? 'Gemini image provider initialized with configured proxy.'
        : 'Gemini image provider initialized without a proxy.',
    );
  }

  async onModuleDestroy() {
    await this.dispatcher.close();
  }

  async generateImage(prompt: string, aspectRatio: string): Promise<string> {
    return this.requestImage([{ text: prompt }], snapRatio(aspectRatio, SUPPORTED_RATIOS));
  }

  /** Reference edit: the image is sent inline; a crop is described in words. */
  async editImage(request: ImageEditRequest): Promise<string> {
    const { mimeType, buffer } = parseDataUrl(request.referenceDataUrl);
    const c = request.crop;
    const region = c
      ? ` Use ONLY the region of the photo from ${Math.round(c.x * 100)}% to ${Math.round((c.x + c.width) * 100)}% horizontally and ${Math.round(c.y * 100)}% to ${Math.round((c.y + c.height) * 100)}% vertically (measured from the top-left); ignore everything outside it.`
      : '';
    const avoid = request.negativePrompt ? ` Avoid: ${request.negativePrompt}.` : '';
    return this.requestImage([
      { text: request.prompt + region + avoid },
      { inlineData: { mimeType, data: buffer.toString('base64') } },
    ], nearestAspectRatio(request.width, request.height));
  }

  private async requestImage(parts: unknown[], aspectRatio: string): Promise<string> {
    const apiKey = process.env.GEMINI_API_KEY?.trim();
    if (!apiKey) {
      throw new ServiceUnavailableException('GEMINI_API_KEY is not configured.');
    }

    const model = process.env.GEMINI_IMAGE_MODEL || 'gemini-2.5-flash-image';
    const baseUrl =
      process.env.GEMINI_API_BASE ||
      'https://generativelanguage.googleapis.com/v1beta';
    const url = `${baseUrl}/models/${model}:generateContent?key=${apiKey}`;

    const payload = JSON.stringify({
      contents: [{ parts }],
      generationConfig: {
        imageConfig: { aspectRatio },
      },
    });

    let response: Awaited<ReturnType<typeof undiciFetch>> | undefined;
    let lastError: unknown;

    for (let attempt = 0; attempt <= MAX_NETWORK_RETRIES; attempt += 1) {
      const startedAt = Date.now();
      try {
        this.logger.log(
          `Gemini image request started (model=${model}, attempt=${attempt + 1}/${MAX_NETWORK_RETRIES + 1}).`,
        );

        response = await undiciFetch(url, {
          method: 'POST',
          dispatcher: this.dispatcher,
          headers: { 'Content-Type': 'application/json' },
          body: payload,
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });

        this.logger.log(
          `Gemini image response received (status=${response.status}, elapsed=${Date.now() - startedAt}ms).`,
        );
        break;
      } catch (error) {
        lastError = error;
        const message = error instanceof Error ? error.message : String(error);
        const code = (error as { cause?: { code?: string }; code?: string })?.cause?.code
          || (error as { code?: string })?.code
          || 'UNKNOWN';

        this.logger.warn(
          `Gemini image network request failed (code=${code}, elapsed=${Date.now() - startedAt}ms): ${message}`,
        );

        if (attempt >= MAX_NETWORK_RETRIES || !this.isRetryableNetworkError(error)) {
          throw new ServiceUnavailableException(
            `Gemini image service is unreachable: ${message}. Check GEMINI_PROXY_URL / HTTPS_PROXY and outbound network access.`,
          );
        }

        // A connection timeout occurs before an HTTP response is received.
        // Retry once after a short backoff to tolerate transient network failures.
        await new Promise((resolve) => setTimeout(resolve, 1000 * (attempt + 1)));
      }
    }

    if (!response) {
      const message = lastError instanceof Error ? lastError.message : String(lastError);
      throw new ServiceUnavailableException(
        `Gemini image request failed: ${message}`,
      );
    }

    const responseText = await response.text();
    let body: any;
    try {
      body = responseText ? JSON.parse(responseText) : {};
    } catch {
      throw new Error(
        `Gemini image service returned invalid JSON (HTTP ${response.status}).`,
      );
    }

    if (!response.ok) {
      const message =
        body?.error?.message || `Gemini image request failed: ${response.status}`;
      throw new Error(message);
    }

    const imagePart = body?.candidates?.[0]?.content?.parts?.find(
      (part: any) => part.inlineData?.data,
    );
    if (!imagePart?.inlineData?.data) {
      throw new Error('Gemini did not return an image.');
    }

    const mimeType = imagePart.inlineData.mimeType || 'image/png';
    return `data:${mimeType};base64,${imagePart.inlineData.data}`;
  }

  private isRetryableNetworkError(error: unknown) {
    const value = error as {
      code?: string;
      cause?: { code?: string };
    };
    const code = value?.cause?.code || value?.code || '';
    return (
      code.startsWith('UND_ERR_') ||
      ['ECONNRESET', 'ECONNREFUSED', 'EAI_AGAIN', 'ETIMEDOUT'].includes(code)
    );
  }
}
