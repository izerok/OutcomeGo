import { ApiError, type WorkspaceModelPolicyView } from "@outcomego/contracts";
import {
  IMAGE_TEST_SERVER_TIMEOUT_MS,
  parseImageGenerationSettingsInput,
  parseImageGenerationTestInput,
  type ImageGenerationSettingsInput,
  type ImageGenerationSettingsView,
  type ImageGenerationTestResult,
  type ImageModelRef,
  type ImageProviderView,
} from "@outcomego/contracts/image-generation";
import { COMPUTER_API_PATHS } from "@outcomego/contracts/service-protocol";
import type { ImageGenerationSettings, PrismaClient } from "@outcomego/db";
import {
  assertModelConfigWritable,
  isEnterpriseModelManaged,
  type WorkspaceModelGovernanceService,
} from "./model-governance";
import type { ComputerFetch } from "./service-utils";

const GLOBAL = { id: "global" } as const;
const NO_CATALOG = "Could not reach the computer for image generation.";
const OLD_COMPUTER = "This computer version does not support image generation.";

function catalogUnavailable(message = NO_CATALOG) {
  return new ApiError(503, "image_catalog_unavailable", message);
}

function settingsView(
  row: ImageGenerationSettings | null,
  providers: ImageProviderView[] = [],
  catalogError: string | null = null
): ImageGenerationSettingsView {
  const model = row?.providerId && row.modelId
    ? { providerId: row.providerId, modelId: row.modelId }
    : null;
  const editModel = model && row?.editProviderId && row.editModelId
    ? { providerId: row.editProviderId, modelId: row.editModelId }
    : null;
  return { model, editModel, effectiveEditModel: editModel ?? model, maxCallsPerTurn: row?.maxCallsPerTurn ?? null, providers, catalogError };
}

function modelsMatch(previous: ImageModelRef | null, next: ImageModelRef) {
  return previous?.providerId === next.providerId && previous.modelId === next.modelId;
}

export class ImageGenerationSettingsService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly computerFetch: ComputerFetch,
    private readonly governance?: Pick<
      WorkspaceModelGovernanceService,
      "getWorkspaceModelPolicy" | "authorizeEnterpriseCapability"
    >
  ) {}

  async view({ catalog }: { catalog: boolean }): Promise<ImageGenerationSettingsView> {
    if (isEnterpriseModelManaged()) {
      const policy: WorkspaceModelPolicyView | null = this.governance
        ? await this.governance.getWorkspaceModelPolicy().catch(() => null)
        : null;
      const enabledCapabilities = policy?.policyConfirmed ? policy.enabledCapabilities : [];
      return {
        model: null,
        editModel: null,
        effectiveEditModel: null,
        maxCallsPerTurn: null,
        providers: [],
        catalogError: null,
        enterpriseManaged: true,
        policyConfirmed: policy?.policyConfirmed ?? false,
        imageGenerateEnabled: enabledCapabilities.includes("image_generate"),
        imageEditEnabled: enabledCapabilities.includes("image_edit"),
      } as ImageGenerationSettingsView;
    }
    const row = await this.prisma.imageGenerationSettings.findUnique({ where: GLOBAL });
    if (!catalog) return settingsView(row);
    try {
      const response = await this.computerFetch(COMPUTER_API_PATHS.imageGenerationProviders, {
        method: "GET",
        signal: AbortSignal.timeout(15_000),
      });
      if (response.status === 404) return settingsView(row, [], OLD_COMPUTER);
      if (!response.ok) return settingsView(row, [], NO_CATALOG);
      const { providers } = await response.json() as { providers?: ImageProviderView[] };
      return Array.isArray(providers) ? settingsView(row, providers) : settingsView(row, [], NO_CATALOG);
    } catch {
      return settingsView(row, [], NO_CATALOG);
    }
  }

  async save(value: unknown): Promise<ImageGenerationSettingsView> {
    assertModelConfigWritable("image_generation_settings");
    let input: ImageGenerationSettingsInput;
    try {
      input = parseImageGenerationSettingsInput(value);
    } catch (error) {
      throw new ApiError(400, "invalid_image_generation_settings", (error as Error).message);
    }
    const previous = await this.view({ catalog: false });
    const verify = new Set<string>();
    if (input.model && !modelsMatch(previous.model, input.model)) verify.add(input.model.providerId);
    if (input.editModel && !modelsMatch(previous.editModel, input.editModel)) verify.add(input.editModel.providerId);
    await Promise.all([...verify].map((providerId) => this.verifyProvider(providerId)));
    const fields = {
      providerId: input.model?.providerId ?? null,
      modelId: input.model?.modelId ?? null,
      editProviderId: input.editModel?.providerId ?? null,
      editModelId: input.editModel?.modelId ?? null,
      maxCallsPerTurn: input.maxCallsPerTurn,
    };
    return settingsView(await this.prisma.imageGenerationSettings.upsert({
      where: GLOBAL,
      create: { ...GLOBAL, ...fields },
      update: fields,
    }));
  }

  async test(value: unknown): Promise<ImageGenerationTestResult> {
    assertModelConfigWritable("image_generation_test");
    let input: ReturnType<typeof parseImageGenerationTestInput>;
    try {
      input = parseImageGenerationTestInput(value);
    } catch (error) {
      throw new ApiError(400, "invalid_image_generation_settings", (error as Error).message);
    }
    const response = await this.post(COMPUTER_API_PATHS.imageGenerationTest, input, IMAGE_TEST_SERVER_TIMEOUT_MS);
    if (!response.ok) throw catalogUnavailable();
    const result = await response.json().catch(() => null) as ImageGenerationTestResult | null;
    if (!result || typeof result.ok !== "boolean" || typeof result.message !== "string" ||
      typeof result.durationMs !== "number") throw catalogUnavailable();
    return { ok: result.ok, message: result.message, durationMs: result.durationMs };
  }

  private async verifyProvider(providerId: string) {
    const response = await this.post(COMPUTER_API_PATHS.imageGenerationVerify, { providerId }, 10_000);
    if (response.status === 400) {
      const body = await response.json().catch(() => null) as { error?: unknown } | null;
      throw new ApiError(
        400,
        "image_provider_unavailable",
        typeof body?.error === "string" ? body.error : "The selected image provider is unavailable."
      );
    }
    if (!response.ok) throw catalogUnavailable();
  }

  private async post(path: string, body: object, timeout: number) {
    const response = await this.computerFetch(path, {
      method: "POST",
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeout),
    }).catch(() => { throw catalogUnavailable(); });
    if (response.status === 404) throw catalogUnavailable(OLD_COMPUTER);
    return response;
  }
}
