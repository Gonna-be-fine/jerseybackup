import {
  Injectable,
  OnModuleDestroy,
  ServiceUnavailableException,
  Logger,
} from '@nestjs/common';
import { ChatOpenAI } from '@langchain/openai';
import { Agent, fetch as undiciFetch } from 'undici';

const REQUEST_TIMEOUT_MS =
  Number(process.env.ZHIPU_TIMEOUT_MS) || 180_000;
const MAX_OUTPUT_TOKENS =
  Number(process.env.ZHIPU_MAX_OUTPUT_TOKENS) || 4096;
const REASONING_EFFORT =
  process.env.ZHIPU_REASONING_EFFORT?.trim() || 'low';

/**
 * Text model backend for every agent / router / chat call.
 *   LLM_PROVIDER=zhipu (default): ZHIPUAI_API_KEY + ZHIPU_MODEL + ZHIPU_BASE_URL.
 *   LLM_PROVIDER=nvidia: NVIDIA NIM (OpenAI-compatible), by default
 *     https://integrate.api.nvidia.com/v1 with z-ai/glm-5.3-flash.
 *     Key: NVIDIA_API_KEY (or LLM_API_KEY); LLM_BASE_URL / LLM_MODEL override.
 *   LLM_PROVIDER=cloudbase: Tencent CloudBase AI (OpenAI-compatible), base URL
 *     https://<CLOUDBASE_ENV_ID>.api.tcloudbasegateway.com/v1/ai/cloudbase,
 *     key CLOUDBASE_API_KEY, default model hy3 (LLM_MODEL overrides; the model
 *     must be enabled in the console: AI -> text models).
 *   LLM_PROVIDER=openai-compatible: any other endpoint, LLM_API_KEY +
 *     LLM_BASE_URL + LLM_MODEL required.
 */
export interface ChatModelBackend {
  provider: string;
  apiKey?: string;
  baseURL: string;
  model?: string;
}

export function resolveChatModelBackend(modelOverride?: string): ChatModelBackend {
  const provider = (process.env.LLM_PROVIDER || 'zhipu').trim().toLowerCase();
  if (provider === 'zhipu') {
    return {
      provider,
      apiKey: process.env.ZHIPUAI_API_KEY?.trim(),
      baseURL: process.env.ZHIPU_BASE_URL?.trim() || 'https://open.bigmodel.cn/api/paas/v4',
      model: modelOverride?.trim() || process.env.ZHIPU_MODEL?.trim(),
    };
  }
  const nvidia = provider === 'nvidia';
  const cloudbase = provider === 'cloudbase';
  const envId = process.env.CLOUDBASE_ENV_ID?.trim();
  return {
    provider,
    apiKey: (process.env.LLM_API_KEY || (nvidia ? process.env.NVIDIA_API_KEY : cloudbase ? process.env.CLOUDBASE_API_KEY : '') || '').trim() || undefined,
    baseURL: (process.env.LLM_BASE_URL?.trim()
      || (nvidia ? 'https://integrate.api.nvidia.com/v1' : cloudbase && envId ? `https://${envId}.api.tcloudbasegateway.com/v1/ai/cloudbase` : '')).replace(/\/$/, ''),
    // Per-call overrides name Zhipu models (e.g. ZHIPU_ROUTER_MODEL): one model here.
    model: process.env.LLM_MODEL?.trim() || (nvidia ? 'z-ai/glm-5.3-flash' : cloudbase ? 'hy3' : undefined),
  };
}

/**
 * OpenAI-compatible Chat Completions endpoint (Zhipu by default, see
 * resolveChatModelBackend).
 *
 * We intentionally use ChatOpenAI instead of the old ChatZhipuAI community
 * integration: the latter is in the sunset package and does not expose the
 * tool-calling capability required by this agent.
 */
@Injectable()
export class ZhipuChatModelProvider implements OnModuleDestroy {
  private readonly logger = new Logger(ZhipuChatModelProvider.name);

  /**
   * Keep Undici's transport timeouts slightly above the OpenAI SDK timeout.
   * The same dispatcher is reused by all model instances created by this
   * provider.
   */
  private readonly dispatcher = new Agent({
    headersTimeout: REQUEST_TIMEOUT_MS + 10_000,
    bodyTimeout: REQUEST_TIMEOUT_MS + 10_000,
    connectTimeout: 15_000,
  });

  /**
   * LangChain/OpenAI uses Node's global Fetch types, while the standalone
   * Undici package exposes its own Request/Response types. Adapt the boundary
   * types here; the actual request is still handled by Undici and uses the
   * dispatcher supplied through fetchOptions.
   */
  private readonly fetchWithDispatcher: typeof fetch = async (input, init) => {
    // Inspect only the outgoing tool schema, never prompts, messages, or API keys.
    const requestBody = init?.body;
    if (typeof requestBody === 'string') {
      try {
        const payload = JSON.parse(requestBody);
        if (Array.isArray(payload.tools)) {
          const toolNames = payload.tools
            .map((tool: any) => tool?.function?.name || tool?.name)
            .filter(Boolean);
          const panelOverlaySchema = payload.tools.find(
            (tool: any) => tool?.function?.name === 'add_panel_overlay',
          );
          this.logger.log(
            `[Zhipu HTTP] outgoing tool names=${toolNames.join(', ')}`,
          );
          if (panelOverlaySchema) {
            this.logger.log(
              `[Zhipu HTTP] outgoing add_panel_overlay schema=${JSON.stringify(panelOverlaySchema)}`,
            );
          } else {
            this.logger.warn('[Zhipu HTTP] add_panel_overlay is not present in outgoing tools.');
          }
        }
      } catch (error) {
        this.logger.warn(
          `[Zhipu HTTP] Could not inspect outgoing tool schema: ${error instanceof Error ? error.message : String(error)}; bodyType=${typeof requestBody}`,
        );
      }
    } else {
      this.logger.warn(
        `[Zhipu HTTP] Request body is not a string; outgoing tool schema not inspected (bodyType=${typeof requestBody}).`,
      );
    }

    return undiciFetch(
      input as unknown as Parameters<typeof undiciFetch>[0],
      {
        ...(init ?? {}),
        dispatcher: this.dispatcher,
      } as Parameters<typeof undiciFetch>[1],
    ) as unknown as ReturnType<typeof fetch>;
  };

  async onModuleDestroy() {
    await this.dispatcher.close();
  }

  createChatModel(
    modelOverride?: string,
    additionalModelKwargs: Record<string, unknown> = {},
  ) {
    const backend = resolveChatModelBackend(modelOverride);
    const { apiKey, model } = backend;
    if (!apiKey) {
      throw new ServiceUnavailableException(
        backend.provider === 'zhipu' ? 'ZHIPUAI_API_KEY is not configured.' : `LLM_API_KEY${backend.provider === 'nvidia' ? ' (or NVIDIA_API_KEY)' : backend.provider === 'cloudbase' ? ' (or CLOUDBASE_API_KEY)' : ''} is not configured.`,
      );
    }
    if (!model || !backend.baseURL) {
      throw new ServiceUnavailableException(
        backend.provider === 'zhipu'
          ? 'ZHIPU_MODEL is not configured. Set it to a model enabled for your Zhipu account.'
          : 'LLM_BASE_URL and LLM_MODEL must be configured for LLM_PROVIDER=' + backend.provider + '.',
      );
    }

    // GLM-5.3 family cannot disable thinking; use its supported low reasoning
    // effort to leave more of the output budget for the actual SVG.
    const isGlm53Family = backend.provider === 'zhipu' && /glm[-.]?5[.-]3/i.test(model);
    const modelKwargs = isGlm53Family
      ? { reasoning_effort: REASONING_EFFORT }
      : undefined;

    return new ChatOpenAI({
      model,
      apiKey,
      temperature: 0.25,
      timeout: REQUEST_TIMEOUT_MS,
      // Do not retry a long SVG generation request automatically.
      maxRetries: 0,
      maxTokens: MAX_OUTPUT_TOKENS,
      ...((modelKwargs || Object.keys(additionalModelKwargs).length > 0)
        ? { modelKwargs: { ...(modelKwargs ?? {}), ...additionalModelKwargs } }
        : {}),
      configuration: {
        baseURL: backend.baseURL,
        fetch: this.fetchWithDispatcher,
        fetchOptions: {
          dispatcher: this.dispatcher,
        },
      },
    });
  }
}
