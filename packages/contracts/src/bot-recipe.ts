export const DISALLOWED_ENTERPRISE_TEMPLATE_FIELDS = [
  "inferenceProvider",
  "inferenceModel",
  "inferenceReasoning",
  "model",
  "modelId",
  "providerId",
  "plannerModel",
  "reviewerModel",
  "utilityModel",
  "routineModel",
  "apiKey",
  "credentials",
  "processSecrets",
  "budget",
  "cost",
  "price",
  "quotaLimit",
  "approvedBy",
  "approvedAt",
  "approvalProof",
  "assignedComputerId",
  "machineId",
  "defaultDirectory",
  "draftAllowedRecipients",
] as const;

const DISALLOWED_FIELD_SET = new Set<string>(DISALLOWED_ENTERPRISE_TEMPLATE_FIELDS);

const stripRecursive = (
  value: unknown,
  prefix: string,
  strippedFields: string[]
): unknown => {
  if (Array.isArray(value)) {
    return value.map((item, index) => stripRecursive(item, `${prefix}[${index}]`, strippedFields));
  }
  if (!value || typeof value !== "object") {
    return value;
  }
  const output: Record<string, unknown> = {};
  for (const [key, entryValue] of Object.entries(value as Record<string, unknown>)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (DISALLOWED_FIELD_SET.has(key)) {
      strippedFields.push(path);
      continue;
    }
    output[key] = stripRecursive(entryValue, path, strippedFields);
  }
  return output;
};

/**
 * Recursively strips disallowed model bindings, credentials, budgets, historical approvals,
 * and machine bindings from a template payload before enterprise export or import.
 */
export function stripDisallowedTemplateFields<T extends Record<string, unknown>>(
  raw: T
): { sanitized: Record<string, unknown>; strippedFields: string[] } {
  const strippedFields: string[] = [];
  const sanitized = stripRecursive(raw, "", strippedFields) as Record<string, unknown>;
  return { sanitized, strippedFields };
}

export interface BotRecipe {
  profile: { name: string; description: string; avatarColor?: string; avatarShape?: string };
  memory: Array<{ kind?: "profile" | "log"; createdAt?: string; content: string }>;
  skills: Array<{ name: string; description?: string; content: string }>;
  routines: Array<{ slug: string; name?: string; description: string; content: string }>;
  plugins: Array<{ pluginId: string; name?: string; description?: string }>;
  gettingStarted?: { skill: string };
  visibility: "public" | "team";
  /** Optional enterprise sanitization metadata; omitted for legacy personal recipes. */
  capabilityHints?: Array<"reasoning" | "image" | "voice" | "browser">;
  sourceTemplateId?: string;
  sourceTemplateVersion?: string;
  sanitizedAt?: string;
}
export function parseBotRecipe(raw: unknown): BotRecipe {
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || JSON.stringify(raw).length > 200_000)
    throw new Error("A recipe of at most 200000 characters is required");
  const obj = (raw: unknown) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw))
      throw new Error("Invalid recipe item");
    return raw as Record<string, unknown>;
  };
  const str = (raw: unknown, maximum: number, required = true): string | undefined => {
    if (raw === undefined && !required) return undefined;
    if (typeof raw !== "string" || !raw.trim() || raw.length > maximum)
      throw new Error("Invalid recipe text");
    return raw.trim();
  };
  const input = obj(raw),
    profile = obj(input.profile);
  const list = (key: string) => {
    if (!Array.isArray(input[key]) || input[key].length > 100)
      throw new Error(`Invalid recipe ${key}`);
    return input[key].map(obj);
  };
  const recipe: BotRecipe = {
    profile: {
      name: str(profile.name, 120)!,
      description: str(profile.description, 2000)!,
      avatarColor: str(profile.avatarColor, 32, false),
      avatarShape: str(profile.avatarShape, 32, false),
    },
    memory: list("memory")
      .filter(
        (item) =>
          typeof item.content === "string" && !/^\[(?:note|episode)\]/i.test(item.content.trim())
      )
      .map((item) => {
        if (item.kind !== undefined && !["profile", "log"].includes(String(item.kind)))
          throw new Error("Only profile and log memories can be shared");
        return {
          content: str(item.content, 4000)!,
          kind: item.kind as "profile" | "log" | undefined,
          createdAt: str(item.createdAt, 40, false),
        };
      }),
    skills: list("skills")
      .filter(
        (item) =>
          typeof item.content === "string" &&
          item.content.trim() &&
          !/^---/.test(item.content.trim())
      )
      .map((item) => ({
        name: str(item.name, 80)!,
        description: str(item.description, 1000, false),
        content: str(item.content, 32000)!,
      })),
    routines: list("routines")
      .filter(
        (item) =>
          typeof item.content === "string" &&
          item.content.trim() &&
          !/^[{[]/.test(item.content.trim())
      )
      .map((item) => ({
        slug: str(item.slug, 120)!,
        name: str(item.name, 120, false),
        description: str(item.description, 1000)!,
        content: str(item.content, 32000)!,
      })),
    plugins: list("plugins").map((item) => ({ pluginId: str(item.pluginId, 200)! })),
    visibility: input.visibility === "public" ? "public" : "team",
  };
  if (input.visibility !== undefined && !["team", "public"].includes(String(input.visibility)))
    throw new Error("Choose team or public visibility");
  if (input.gettingStarted !== undefined) {
    const skill = str(obj(input.gettingStarted).skill, 120)!;
    if (!recipe.skills.some((item) => item.name === skill))
      throw new Error("gettingStarted must name an included skill");
    recipe.gettingStarted = { skill };
  }
  if (input.capabilityHints !== undefined) {
    if (!Array.isArray(input.capabilityHints)) throw new Error("Invalid recipe capabilityHints");
    const allowedHints = new Set(["reasoning", "image", "voice", "browser"]);
    recipe.capabilityHints = input.capabilityHints.map((hint) => {
      if (typeof hint !== "string" || !allowedHints.has(hint))
        throw new Error("Invalid recipe capability hint");
      return hint as "reasoning" | "image" | "voice" | "browser";
    });
  }
  if (input.sourceTemplateId !== undefined) {
    recipe.sourceTemplateId = str(input.sourceTemplateId, 160, false);
  }
  if (input.sourceTemplateVersion !== undefined) {
    recipe.sourceTemplateVersion = str(input.sourceTemplateVersion, 64, false);
  }
  if (input.sanitizedAt !== undefined) {
    recipe.sanitizedAt = str(input.sanitizedAt, 64, false);
  }
  return recipe;
}
