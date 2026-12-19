import { dirname, join } from "node:path";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { RetryBudget } from "@outcomego/contracts";
import {
  IMAGE_TEST_UPSTREAM_TIMEOUT_MS,
  type ImageGenerationTestInput,
  type ImageGenerationTestResult,
  type ImageProviderView,
} from "@outcomego/contracts/image-generation";
import type { ComputerEnterprisePolicyEnvelope } from "@outcomego/contracts/service-protocol";
import { resolveAccountSlotCredential, type AccountSlot } from "../account-pool";
import { configFile } from "../chat-provider-registry";
import { ModelExecutionGateway } from "../model-execution-gateway";
import { requestOpenAIImage } from "./openai-adapter";
import { requestOpenRouterImage } from "./openrouter-adapter";
import { adapterFor, listImageModels, prepareProvider, type PreparedImageProvider } from "./providers";
import type { ImageFetch, ImageRequest, ImageResult } from "./response";
import { IMAGE_TEST_PROMPTS, SAMPLE_IMAGE } from "./sample-image";

const adapters = { openai: requestOpenAIImage, openrouter: requestOpenRouterImage, codex: requestOpenAIImage };

export class ImageGenerationService {
  private readonly gateway: ModelExecutionGateway;
  private readonly agentDir: string;
  private readonly accountPoolPath: string;
  private readonly authPath: string;
  private personalAccountPoolLoaded = false;

  constructor(
    private readonly modelRuntime: () => ModelRuntime,
    private readonly modelsPath: string,
    private readonly fetchImpl: ImageFetch = fetch,
    gateway?: ModelExecutionGateway,
    options?: { accountPoolPath?: string; authPath?: string }
  ) {
    this.gateway = gateway ?? new ModelExecutionGateway({ fetchImpl });
    this.agentDir = dirname(modelsPath);
    this.accountPoolPath = options?.accountPoolPath ?? join(this.agentDir, "account-pool.json");
    this.authPath = options?.authPath ?? join(this.agentDir, "auth.json");
  }

  private async ensurePersonalAccountPoolLoaded(): Promise<void> {
    if (this.personalAccountPoolLoaded || this.gateway.isEnterpriseMode()) return;
    this.personalAccountPoolLoaded = true;
    await this.gateway.accountPool.mergeFromFile(this.accountPoolPath, this.authPath);
  }

  async providers(requestSignal: AbortSignal): Promise<ImageProviderView[]> {
    this.gateway.assertPersonalLocalConfigAllowed();
    const signal = AbortSignal.any([requestSignal, AbortSignal.timeout(12_000)]);
    const { runtime, custom } = await this.configuredProviders(signal);
    const supported = runtime.getProviders().filter(({ id }) => adapterFor(id, custom));
    const catalog = await Promise.all(supported.map(async (provider): Promise<ImageProviderView | null> => {
      const prepared = await prepareProvider(runtime, provider, custom, signal).catch(() => null);
      if (!prepared) return null;
      const row = { providerId: provider.id, name: custom[provider.id]?.name ?? provider.name };
      try {
        const models = await listImageModels(prepared, this.fetchImpl, signal);
        return models.length
          ? { ...row, models }
          : { ...row, models, message: "No image models were listed. Enter a model ID manually." };
      } catch (error) {
        return {
          ...row, models: [],
          message: signal.aborted ? "Loading the provider's image models timed out." : (error as Error).message,
        };
      }
    }));
    return catalog.filter((provider) => provider !== null);
  }

  async verify(providerId: string, signal: AbortSignal) {
    this.gateway.assertPersonalLocalConfigAllowed();
    await this.prepare(providerId, signal);
  }

  async prepare(
    providerId: string,
    signal: AbortSignal,
    slot?: AccountSlot | null
  ): Promise<PreparedImageProvider> {
    this.gateway.assertPersonalLocalConfigAllowed();
    const { runtime, custom } = await this.configuredProviders(signal);
    const provider = runtime.getProvider(providerId);
    if (!provider) throw new Error("The selected image provider does not exist.");
    const resolvedCredential = await resolveAccountSlotCredential(slot, {
      agentDir: this.agentDir,
      authPath: this.authPath,
    });
    const override =
      resolvedCredential && resolvedCredential.source !== "legacy_default"
        ? {
            apiKey: resolvedCredential.apiKey,
            headers: resolvedCredential.headers,
            baseUrl: resolvedCredential.baseUrl,
            authType: resolvedCredential.authType,
          }
        : null;
    return prepareProvider(runtime, provider, custom, signal, override);
  }

  request(prepared: PreparedImageProvider, input: ImageRequest, signal: AbortSignal) {
    signal.throwIfAborted();
    return adapters[prepared.kind](prepared, input, this.fetchImpl, signal);
  }

  async execute(input: {
    mode: "generate" | "edit";
    providerId?: string;
    modelId?: string;
    prompt: string;
    size?: string;
    images: ImageRequest["images"];
    enterprisePolicy?: ComputerEnterprisePolicyEnvelope | null;
    retryBudget?: RetryBudget | null;
    signal: AbortSignal;
  }): Promise<ImageResult> {
    if (!this.gateway.isEnterpriseMode(input.enterprisePolicy)) {
      await this.ensurePersonalAccountPoolLoaded();
    }
    return this.gateway.executeImageGeneration({
      mode: input.mode,
      providerId: input.providerId,
      modelId: input.modelId,
      prompt: input.prompt,
      size: input.size,
      images: input.images,
      enterprisePolicy: input.enterprisePolicy,
      retryBudget: input.retryBudget,
      signal: input.signal,
      personalExecute: async (slot) => {
        if (!input.providerId || !input.modelId) {
          throw new Error("Image provider and model are required in personal mode.");
        }
        const provider = await this.prepare(input.providerId, input.signal, slot);
        input.signal.throwIfAborted();
        return this.request(
          provider,
          { modelId: input.modelId, prompt: input.prompt, size: input.size, images: input.images },
          input.signal
        );
      },
    });
  }

  async test(input: ImageGenerationTestInput, requestSignal: AbortSignal): Promise<ImageGenerationTestResult> {
    this.gateway.assertPersonalLocalConfigAllowed();
    const start = performance.now();
    const timeout = AbortSignal.timeout(IMAGE_TEST_UPSTREAM_TIMEOUT_MS);
    const signal = AbortSignal.any([requestSignal, timeout]);
    try {
      const provider = await this.prepare(input.providerId, signal);
      await this.request(provider, {
        modelId: input.modelId,
        prompt: IMAGE_TEST_PROMPTS[input.mode],
        images: input.mode === "edit" ? [SAMPLE_IMAGE] : [],
      }, signal);
      return { ok: true, message: "The provider returned a valid image.", durationMs: Math.round(performance.now() - start) };
    } catch (error) {
      const message = timeout.aborted ? "The image test timed out after 120 seconds." :
        requestSignal.aborted ? "The image test was cancelled." : (error as Error).message;
      return { ok: false, message, durationMs: Math.round(performance.now() - start) };
    }
  }

  private async configuredProviders(signal: AbortSignal) {
    const runtime = this.modelRuntime();
    await runtime.refresh({ allowNetwork: false, signal }).catch(() => {
      signal.throwIfAborted();
      throw new Error("Could not load image provider connections.");
    });
    const config = await configFile(this.modelsPath);
    return { runtime, custom: config.providers ?? {} };
  }
}
