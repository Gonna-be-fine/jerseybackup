import {
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import { OnModuleDestroy } from '@nestjs/common';
import { Agent, FormData, fetch as undiciFetch } from 'undici';
import { promises as fs } from 'fs';
import * as path from 'path';
import { boxToPixels, getImageSize, parseDataUrl, type ImageEditRequest, type ImageInpaintRequest } from '../image-edit.types';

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
    }
  }

  /**
   * Reference-image edit with the FLUX.2 Klein edit workflow
   * (COMFYUI_EDIT_WORKFLOW_PATH). The reference is uploaded to ComfyUI and,
   * when a crop is given, an ImageCrop node is inserted after LoadImage.
   */
  async editImage(request: ImageEditRequest): Promise<string> {
    const traceId = randomUUID().slice(0, 8);
    const startedAt = Date.now();
    const baseUrl = (process.env.COMFYUI_BASE_URL || 'http://127.0.0.1:8188').replace(/\/$/, '');
    const workflowPath = process.env.COMFYUI_EDIT_WORKFLOW_PATH?.trim() || 'workflows/flux2-klein-4b-edit-api.json';
    const workflow = JSON.parse(await fs.readFile(path.resolve(process.cwd(), workflowPath), 'utf8')) as Record<string, any>;
    const refNodeId = process.env.COMFYUI_REFERENCE_IMAGE_NODE_ID || '80';
    if (!workflow[refNodeId]?.inputs || !('image' in workflow[refNodeId].inputs)) {
      throw new Error(`ComfyUI edit workflow has no LoadImage node "${refNodeId}" (set COMFYUI_REFERENCE_IMAGE_NODE_ID).`);
    }
    this.logger.log(`[ComfyUI][${traceId}] START edit ${request.width}x${request.height} crop=${request.crop ? 'yes' : 'no'}`);

    const { mimeType, buffer } = parseDataUrl(request.referenceDataUrl);
    workflow[refNodeId].inputs.image = await this.uploadImage(baseUrl, buffer, mimeType, traceId);

    if (request.crop) {
      const px = boxToPixels(request.crop, getImageSize(buffer));
      const cropNodeId = `${refNodeId}_crop`;
      // Rewire every consumer of the loaded image to the cropped image.
      for (const node of Object.values(workflow)) {
        for (const [key, value] of Object.entries((node as any).inputs || {})) {
          if (Array.isArray(value) && value[0] === refNodeId && value[1] === 0) (node as any).inputs[key] = [cropNodeId, 0];
        }
      }
      workflow[cropNodeId] = { class_type: 'ImageCrop', inputs: { image: [refNodeId, 0], ...px } };
    }

    this.setNodeInput(workflow, process.env.COMFYUI_PROMPT_NODE_ID, process.env.COMFYUI_PROMPT_INPUT || 'text', request.prompt, true);
    this.setNodeInput(workflow, process.env.COMFYUI_NEGATIVE_PROMPT_NODE_ID, process.env.COMFYUI_NEGATIVE_PROMPT_INPUT || 'text',
      request.negativePrompt ?? process.env.COMFYUI_NEGATIVE_PROMPT ?? '', false);
    this.setNodeInput(workflow, process.env.COMFYUI_SEED_NODE_ID, process.env.COMFYUI_SEED_INPUT || 'seed', Math.floor(Math.random() * 2 ** 31), false);
    const snap = (v: number) => Math.max(64, Math.round(v / 64) * 64);
    this.setNodeInput(workflow, process.env.COMFYUI_WIDTH_NODE_ID, process.env.COMFYUI_WIDTH_INPUT || 'width', snap(request.width), false);
    this.setNodeInput(workflow, process.env.COMFYUI_HEIGHT_NODE_ID, process.env.COMFYUI_HEIGHT_INPUT || 'height', snap(request.height), false);
    // Speed knobs for the edit workflow (e.g. distilled FLUX.2 Klein: 4 steps, cfg 1).
    const setByClass = (classType: string, input: string, value: unknown) => {
      for (const node of Object.values(workflow)) {
        if ((node as any)?.class_type === classType && (node as any).inputs && input in (node as any).inputs) (node as any).inputs[input] = value;
      }
    };
    const steps = Number(process.env.COMFYUI_EDIT_STEPS);
    if (steps > 0) setByClass('Flux2Scheduler', 'steps', Math.round(steps));
    const cfg = Number(process.env.COMFYUI_EDIT_CFG);
    if (cfg > 0) setByClass('CFGGuider', 'cfg', cfg);
    if (process.env.COMFYUI_EDIT_UNET?.trim()) setByClass('UNETLoader', 'unet_name', process.env.COMFYUI_EDIT_UNET.trim());

    try {
      const result = await this.executeWorkflow(baseUrl, workflow, traceId);
      this.logger.log(`[ComfyUI][${traceId}] DONE edit total=${Date.now() - startedAt}ms`);
      return result;
    } catch (error) {
      this.logger.error(`[ComfyUI][${traceId}] edit failed after ${Date.now() - startedAt}ms: ${error instanceof Error ? error.message : String(error)}`);
      throw error;
    }
  }

  /**
   * Inpaint with the FLUX.2 Klein inpaint workflow (COMFYUI_INPAINT_WORKFLOW_PATH):
   * only the white part of the mask is repainted from the surrounding context,
   * every other pixel is composited back unchanged. Image and mask must be the
   * same size (the backend already scales them to the output size).
   */
  async inpaintImage(request: ImageInpaintRequest): Promise<string> {
    const traceId = randomUUID().slice(0, 8);
    const startedAt = Date.now();
    const baseUrl = (process.env.COMFYUI_BASE_URL || 'http://127.0.0.1:8188').replace(/\/$/, '');
    const workflowPath = process.env.COMFYUI_INPAINT_WORKFLOW_PATH?.trim() || 'workflows/flux2-klein-4b-inpaint-api.json';
    const workflow = JSON.parse(await fs.readFile(path.resolve(process.cwd(), workflowPath), 'utf8')) as Record<string, any>;
    const imageNodeId = process.env.COMFYUI_REFERENCE_IMAGE_NODE_ID || '80';
    const maskNodeId = process.env.COMFYUI_MASK_IMAGE_NODE_ID || '85';
    for (const id of [imageNodeId, maskNodeId]) {
      if (!workflow[id]?.inputs || !('image' in workflow[id].inputs)) {
        throw new Error(`ComfyUI inpaint workflow has no LoadImage node "${id}" (set COMFYUI_REFERENCE_IMAGE_NODE_ID / COMFYUI_MASK_IMAGE_NODE_ID).`);
      }
    }
    this.logger.log(`[ComfyUI][${traceId}] START inpaint ${request.width}x${request.height}`);
    const image = parseDataUrl(request.imageDataUrl);
    const mask = parseDataUrl(request.maskDataUrl);
    workflow[imageNodeId].inputs.image = await this.uploadImage(baseUrl, image.buffer, image.mimeType, traceId);
    workflow[maskNodeId].inputs.image = await this.uploadImage(baseUrl, mask.buffer, mask.mimeType, traceId);

    this.setNodeInput(workflow, process.env.COMFYUI_PROMPT_NODE_ID, process.env.COMFYUI_PROMPT_INPUT || 'text', request.prompt, true);
    this.setNodeInput(workflow, process.env.COMFYUI_NEGATIVE_PROMPT_NODE_ID, process.env.COMFYUI_NEGATIVE_PROMPT_INPUT || 'text',
      request.negativePrompt ?? process.env.COMFYUI_NEGATIVE_PROMPT ?? '', false);
    this.setNodeInput(workflow, process.env.COMFYUI_SEED_NODE_ID, process.env.COMFYUI_SEED_INPUT || 'seed', Math.floor(Math.random() * 2 ** 31), false);
    // The scheduler uses the image size; it must match the uploaded image exactly.
    this.setNodeInput(workflow, process.env.COMFYUI_WIDTH_NODE_ID, process.env.COMFYUI_WIDTH_INPUT || 'width', request.width, false);
    this.setNodeInput(workflow, process.env.COMFYUI_HEIGHT_NODE_ID, process.env.COMFYUI_HEIGHT_INPUT || 'height', request.height, false);
    const setByClass = (classType: string, input: string, value: unknown) => {
      for (const node of Object.values(workflow)) {
        if ((node as any)?.class_type === classType && (node as any).inputs && input in (node as any).inputs) (node as any).inputs[input] = value;
      }
    };
    const steps = Number(process.env.COMFYUI_EDIT_STEPS);
    if (steps > 0) setByClass('Flux2Scheduler', 'steps', Math.round(steps));
    const cfg = Number(process.env.COMFYUI_EDIT_CFG);
    if (cfg > 0) setByClass('CFGGuider', 'cfg', cfg);
    if (process.env.COMFYUI_EDIT_UNET?.trim()) setByClass('UNETLoader', 'unet_name', process.env.COMFYUI_EDIT_UNET.trim());

    try {
      const result = await this.executeWorkflow(baseUrl, workflow, traceId);
      this.logger.log(`[ComfyUI][${traceId}] DONE inpaint total=${Date.now() - startedAt}ms`);
      return result;
    } catch (error) {
      this.logger.error(`[ComfyUI][${traceId}] inpaint failed after ${Date.now() - startedAt}ms: ${error instanceof Error ? error.message : String(error)}`);
      throw error;
    }
  }

  private async uploadImage(baseUrl: string, buffer: Buffer, mimeType: string, traceId: string): Promise<string> {
    const ext = mimeType.includes('jpeg') ? 'jpg' : mimeType.includes('webp') ? 'webp' : 'png';
    const form = new FormData();
    form.append('image', new Blob([new Uint8Array(buffer)], { type: mimeType }), `jersey-ref-${randomUUID()}.${ext}`);
    form.append('overwrite', 'true');
    const response = await this.request(`${baseUrl}/upload/image`, { method: 'POST', body: form });
    const body = (await response.json().catch(() => ({}))) as { name?: string; subfolder?: string };
    if (!response.ok || !body.name) throw new Error(`ComfyUI image upload failed: HTTP ${response.status}`);
    this.logger.log(`[ComfyUI][${traceId}] uploaded reference ${body.name}`);
    return body.subfolder ? `${body.subfolder}/${body.name}` : body.name;
  }

  async releaseModelMemory(traceId = randomUUID().slice(0, 8)): Promise<void> {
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

    return this.executeWorkflow(baseUrl, workflow, traceId);
  }

  private async executeWorkflow(baseUrl: string, workflow: Record<string, any>, traceId: string): Promise<string> {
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
