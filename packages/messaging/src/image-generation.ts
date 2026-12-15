import {
  IMAGE_GENERATION_MAX_CALLS_LIMIT,
  type TurnImageGeneration,
} from "@outcomego/contracts/image-generation";
import { subagentUsesParentConnectors } from "@outcomego/contracts/task-configuration";
import type { PrismaClient } from "@outcomego/db";

export interface TurnImageGenerationEnterprisePolicy {
  policyConfirmed: boolean;
  enabledCapabilities?: readonly string[];
  maxCallsPerTurn?: number | null;
}

export interface ResolveTurnImageGenerationOptions {
  botId: string;
  subagentType?: string | null;
  parentBotId?: string | null;
  spaceMode?: "personal" | "enterprise" | null;
  enterprisePolicy?: TurnImageGenerationEnterprisePolicy | null;
  env?: Readonly<Record<string, string | undefined>>;
}

const isEnterpriseImageSpace = (
  spaceMode?: "personal" | "enterprise" | null,
  env: Readonly<Record<string, string | undefined>> = process.env
): boolean => {
  if (spaceMode === "enterprise") return true;
  const serverKind = env.OUTCOMEGO_SERVER_KIND?.trim().toLowerCase();
  const envSpaceMode = env.OUTCOMEGO_SPACE_MODE?.trim().toLowerCase();
  return serverKind === "enterprise_employee_instance" || envSpaceMode === "enterprise";
};

const normalizeMaxCallsPerTurn = (value: unknown): number | null =>
  typeof value === "number" &&
  Number.isInteger(value) &&
  value >= 1 &&
  value <= IMAGE_GENERATION_MAX_CALLS_LIMIT
    ? value
    : null;

export async function resolveTurnImageGeneration(
  prisma: PrismaClient,
  options: ResolveTurnImageGenerationOptions
): Promise<TurnImageGeneration | null> {
  const { botId, subagentType, parentBotId } = options;
  if (subagentType && !subagentUsesParentConnectors(subagentType)) return null;
  const ownerId = subagentType ? parentBotId : botId;
  if (!ownerId) return null;
  const owner = await prisma.bot.findUnique({
    where: { id: ownerId },
    select: { status: true, imageGenerationEnabled: true },
  });
  if (!owner?.imageGenerationEnabled || owner.status === "archived") return null;

  if (isEnterpriseImageSpace(options.spaceMode, options.env)) {
    const policy = options.enterprisePolicy;
    if (!policy?.policyConfirmed) return null;
    const capabilities = new Set(policy.enabledCapabilities ?? []);
    const canGenerate = capabilities.has("image_generate");
    const canEdit = capabilities.has("image_edit");
    if (!canGenerate && !canEdit) return null;
    return {
      generateModel: {
        providerId: "hub-managed",
        modelId: canGenerate ? "image_generate" : "image_edit",
      },
      editModel: {
        providerId: "hub-managed",
        modelId: canEdit ? "image_edit" : "image_generate",
      },
      maxCallsPerTurn: normalizeMaxCallsPerTurn(policy.maxCallsPerTurn),
    };
  }

  const settings = await prisma.imageGenerationSettings.findUnique({ where: { id: "global" } });
  if (!settings?.providerId || !settings.modelId) return null;
  const generateModel = { providerId: settings.providerId, modelId: settings.modelId };
  const editModel = settings.editProviderId && settings.editModelId
    ? { providerId: settings.editProviderId, modelId: settings.editModelId }
    : generateModel;
  return { generateModel, editModel, maxCallsPerTurn: settings.maxCallsPerTurn };
}
