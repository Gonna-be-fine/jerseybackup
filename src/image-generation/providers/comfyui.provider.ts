import {
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import { OnModuleDestroy } from '@nestjs/common';
import { Agent, fetch as undiciFetch } from 'undici';
import { promises as fs } from 'fs';
import * as path from 'path';

type ComfyUiImage = {
  filename: string;
  subfolder?: string;
  type?: string;
};

@Injectable()
export class ComfyUiProvider implements OnModuleDestroy {
  private readonly logger = new Logger(ComfyUiProvider.name);
  private readonly dispatcher = new Agent();

  async onModuleDestroy() {
    await this.dispatcher.close();
  }

  private request(url: string, init: Record<string, unknown> = {}) {
    return undiciFetch(url, { ...init, dispatcher: this.dispatcher } as any);
  }

  async generateImage(prompt: string, aspectRatio: string): Promise<string> {
    const traceId = randomUUID().slice(0, 8);
    const startedAt = Date.now();
    this.logger.log(`[ComfyUI][${traceId}] REQUEST started aspectRatio=${aspectRatio} promptLength=${prompt.length}`);
    try {
      const result = await this.generateImageInternal(prompt, aspectRatio, traceId);
      this.logger.log(`[ComfyUI][${traceId}] REQUEST completed total=${Date.now() - startedAt}ms`);
      return result;
    } catch (error) {
      this.logger.error(`[ComfyUI][${traceId}] REQUEST failed after ${Date.now() - startedAt}ms: ${error instanceof Error ? error.message : String(error)}`);
      throw error;
    } finally {
      // Keep FLUX loaded between requests by default. Unloading after every image
      // forces the next request to reload model weights and can severely hurt throughput.
      if (process.env.COMFYUI_UNLOAD_AFTER_GENERATION === 'true') {
        await this.releaseModelMemory(traceId);
      } else {
        this.logger.log(
          `[ComfyUI][${traceId}] SKIP release model memory (COMFYUI_UNLOAD_AFTER_GENERATION is not true)`,
        );
      }
    }
  }

  private async releaseModelMemory(traceId: string): Promise<void> {
    const startedAt = Date.now();
    this.logger.log(`[ComfyUI][${traceId}] START release model memory`);
    const baseUrl = (process.env.COMFYUI_BASE_URL || 'http://127.0.0.1:8188').replace(/\/$/, '');
    try {
      const response = await this.request(`${baseUrl}/free`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          unload_models: true,
          free_memory: true,
        }),
      });
      if (!response.ok) {
        this.logger.warn(`ComfyUI memory release request failed: HTTP ${response.status}`);
        return;
      }
      this.logger.log(`[ComfyUI][${traceId}] DONE release model memory (${Date.now() - startedAt}ms)`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(`Could not release ComfyUI model memory: ${message}`);
    }
  }

  private async generateImageInternal(prompt: string, aspectRatio: string, traceId: string): Promise<string> {
    const baseUrl = (process.env.COMFYUI_BASE_URL || 'http://127.0.0.1:8188').replace(/\/$/, '');
    const workflowPath = process.env.COMFYUI_WORKFLOW_PATH?.trim();
    if (!workflowPath) {
      throw new ServiceUnavailableException(
        'COMFYUI_WORKFLOW_PATH is not configured. Export an API-format workflow from ComfyUI first.',
      );
    }

    const absoluteWorkflowPath = path.resolve(process.cwd(), workflowPath);
    const workflowStartedAt = Date.now();
    this.logger.log(`[ComfyUI][${traceId}] START load workflow path=${workflowPath}`);
    const workflowText = await fs.readFile(absoluteWorkflowPath, 'utf8');
    const workflow = JSON.parse(workflowText) as Record<string, any>;
    this.logger.log(`[ComfyUI][${traceId}] DONE load workflow (${Date.now() - workflowStartedAt}ms)`);

    this.setNodeInput(
      workflow,
      process.env.COMFYUI_PROMPT_NODE_ID,
      process.env.COMFYUI_PROMPT_INPUT || 'text',
      prompt,
      true,
    );
    this.setNodeInput(
      workflow,
      process.env.COMFYUI_NEGATIVE_PROMPT_NODE_ID,
      process.env.COMFYUI_NEGATIVE_PROMPT_INPUT || 'text',
      process.env.COMFYUI_NEGATIVE_PROMPT || '',
      false,
    );
    this.setNodeInput(
      workflow,
      process.env.COMFYUI_SEED_NODE_ID,
      process.env.COMFYUI_SEED_INPUT || 'seed',
      Math.floor(Math.random() * 2 ** 31),
      false,
    );

    const dimensions = this.getDimensions(aspectRatio);
    this.setNodeInput(
      workflow,
      process.env.COMFYUI_WIDTH_NODE_ID,
      process.env.COMFYUI_WIDTH_INPUT || 'width',
      dimensions.width,
      false,
    );
    this.setNodeInput(
      workflow,
      process.env.COMFYUI_HEIGHT_NODE_ID,
      process.env.COMFYUI_HEIGHT_INPUT || 'height',
      dimensions.height,
      false,
    );

    const clientId = randomUUID();
    const submitStartedAt = Date.now();
    this.logger.log(`[ComfyUI][${traceId}] START submit workflow`);
    const submitResponse = await this.request(`${baseUrl}/prompt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: workflow, client_id: clientId }),
    });
    const submitBody = (await submitResponse.json()) as {
      prompt_id?: string;
      error?: string | { type?: string; message?: string; details?: string; extra_info?: unknown };
      node_errors?: Record<string, unknown>;
    };
    const errorParts: string[] = [];
    if (typeof submitBody.error === 'string') {
      errorParts.push(submitBody.error);
    } else if (submitBody.error) {
      if (submitBody.error.type) errorParts.push(`type: ${submitBody.error.type}`);
      if (submitBody.error.message) errorParts.push(submitBody.error.message);
      if (submitBody.error.details) errorParts.push(`details: ${submitBody.error.details}`);
      if (submitBody.error.extra_info) {
        errorParts.push(`extra_info: ${JSON.stringify(submitBody.error.extra_info)}`);
      }
    }
    if (submitBody.node_errors && Object.keys(submitBody.node_errors).length) {
      errorParts.push(`node_errors: ${JSON.stringify(submitBody.node_errors)}`);
    }
    if (!submitResponse.ok || !submitBody.prompt_id) {
      const diagnostic = errorParts.join(' | ');
      throw new Error(
        diagnostic ||
          `ComfyUI prompt submission failed: HTTP ${submitResponse.status}. Response: ${JSON.stringify(submitBody)}`,
      );
    }

    const promptId = String(submitBody.prompt_id);
    this.logger.log(`[ComfyUI][${traceId}] DONE submit workflow (${Date.now() - submitStartedAt}ms), promptId=${promptId}`);
    const image = await this.waitForImage(baseUrl, promptId, traceId);
    const downloadStartedAt = Date.now();
    this.logger.log(`[ComfyUI][${traceId}] START download image filename=${image.filename}`);
    const dataUrl = await this.downloadImage(baseUrl, image);
    this.logger.log(`[ComfyUI][${traceId}] DONE download image (${Date.now() - downloadStartedAt}ms)`);
    return dataUrl;
  }

  private setNodeInput(
    workflow: Record<string, any>,
    nodeId: string | undefined,
    inputName: string,
    value: unknown,
    required: boolean,
  ) {
    if (!nodeId) {
      if (required) {
        throw new ServiceUnavailableException(
          'COMFYUI_PROMPT_NODE_ID must identify the positive prompt node in the API workflow.',
        );
      }
      return;
    }

    const node = workflow[nodeId];
    if (!node?.inputs || !(inputName in node.inputs)) {
      throw new Error(
        `ComfyUI workflow node "${nodeId}" does not contain input "${inputName}".`,
      );
    }
    node.inputs[inputName] = value;
  }

  private getDimensions(aspectRatio: string) {
    const [rawWidth, rawHeight] = aspectRatio.split(':').map(Number);
    const ratio =
      Number.isFinite(rawWidth) && Number.isFinite(rawHeight) && rawWidth > 0 && rawHeight > 0
        ? rawWidth / rawHeight
        : 1;
    const maxDimension = Number(process.env.COMFYUI_MAX_IMAGE_DIMENSION) || 1024;
    const scale = maxDimension / Math.max(ratio, 1);
    const width = Math.max(64, Math.round((scale * ratio) / 64) * 64);
    const height = Math.max(64, Math.round(scale / 64) * 64);
    return { width, height };
  }

  private async waitForImage(
    baseUrl: string,
    promptId: string,
    traceId: string,
  ): Promise<ComfyUiImage> {
    const timeoutMs = Number(process.env.COMFYUI_TIMEOUT_MS) || 180000;
    const pollIntervalMs = Number(process.env.COMFYUI_POLL_INTERVAL_MS) || 1000;
    const startedAt = Date.now();
    let lastProgressLogAt = startedAt;
    this.logger.log(`[ComfyUI][${traceId}] START wait for image promptId=${promptId} timeout=${timeoutMs}ms poll=${pollIntervalMs}ms`);

    while (Date.now() - startedAt < timeoutMs) {
      await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
      if (Date.now() - lastProgressLogAt >= 15000) {
        this.logger.log(`[ComfyUI][${traceId}] STILL waiting for image elapsed=${Date.now() - startedAt}ms promptId=${promptId}`);
        lastProgressLogAt = Date.now();
      }
      const response = await this.request(
        `${baseUrl}/history/${encodeURIComponent(promptId)}`,
      );
      if (!response.ok) {
        throw new Error(`ComfyUI history request failed: ${response.status}`);
      }

      const history = await response.json();
      const job = history?.[promptId];
      const outputs = job?.outputs || {};
      const preferredNodeId = process.env.COMFYUI_OUTPUT_NODE_ID;
      const preferredOutput = preferredNodeId
        ? outputs[preferredNodeId]
        : undefined;
      const outputNodes = preferredOutput
        ? [preferredOutput]
        : Object.values(outputs);
      const image = (outputNodes as any[])
        .flatMap((output) => output?.images || [])
        .find((item) => item?.filename);

      if (image) {
        this.logger.log(`[ComfyUI][${traceId}] DONE wait for image (${Date.now() - startedAt}ms)`);
        return image as ComfyUiImage;
      }

      const status = job?.status?.status_str;
      if (status === 'error') {
        throw new Error('ComfyUI workflow execution failed. Check the ComfyUI server logs.');
      }
    }

    throw new Error(`ComfyUI image generation timed out after ${timeoutMs}ms.`);
  }

  private async downloadImage(
    baseUrl: string,
    image: ComfyUiImage,
  ): Promise<string> {
    const query = new URLSearchParams({
      filename: image.filename,
      subfolder: image.subfolder || '',
      type: image.type || 'output',
    });
    const response = await this.request(`${baseUrl}/view?${query.toString()}`);
    if (!response.ok) {
      throw new Error(`ComfyUI image download failed: ${response.status}`);
    }

    const mimeType =
      response.headers.get('content-type') ||
      this.mimeTypeFromFilename(image.filename);
    const data = Buffer.from(await response.arrayBuffer()).toString('base64');
    return `data:${mimeType};base64,${data}`;
  }

  private mimeTypeFromFilename(filename: string) {
    const extension = path.extname(filename).toLowerCase();
    if (extension === '.jpg' || extension === '.jpeg') return 'image/jpeg';
    if (extension === '.webp') return 'image/webp';
    return 'image/png';
  }
}
