import { randomBytes } from "node:crypto";
import { join, parse } from "node:path";
import { pathToFileURL } from "node:url";
import { GENERATE_IMAGE_TOOL, IMAGE_TOOL_TIMEOUT_MS, parseGenerateImageInput } from "@outcomego/contracts/image-generation";
import { subagentUsesParentConnectors } from "@outcomego/contracts/task-configuration";
import { agentFileIO } from "../agent-file-io";
import { isEnterpriseComputerMode } from "../model-execution-gateway";
import type { ActiveTurn, RuntimeDynamicTool } from "../runtime/types";
import { loadInputImages } from "./input-images";
import type { ImageMimeType } from "./response";
import type { ImageGenerationService } from "./service";

const EXTENSIONS: Record<ImageMimeType, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
};

export function imageGenerationAvailable(active: ActiveTurn): boolean {
  const subagent = active.runtimeProfile === "subagent" || active.subagentType !== null && active.subagentType !== undefined;
  return Boolean(active.imageGeneration) && active.accessMode === "full" && !active.goalThread &&
    (!subagent || subagentUsesParentConnectors(active.subagentType));
}

function outputFileName(filename: string | undefined, mimeType: ImageMimeType): string {
  const cleaned = parse((filename ?? "").replaceAll("\\", "/")).name
    .replace(/[^\p{L}\p{N}._-]/gu, "-").replace(/^[.-]+/, "");
  let stem = "";
  for (const character of Array.from(cleaned).slice(0, 80)) {
    if (Buffer.byteLength(stem + character) > 225) break;
    stem += character;
  }
  const timestamp = new Date().toISOString().slice(0, 19).replaceAll("-", "").replaceAll(":", "").replace("T", "-");
  return `${stem || "image"}-${timestamp}-${randomBytes(4).toString("hex")}.${EXTENSIONS[mimeType]}`;
}

function deliveryHint(active: ActiveTurn, path: string): string {
  if (active.runtimeProfile === "subagent") {
    return `Include the absolute path in your final result for the parent robot: ${path}`;
  }
  if (active.requestSource === "automation") {
    return `If the user should see the image, call WakeParent and include the absolute path and delivery request in message: ${path}`;
  }
  const sendTool = active.directTextReply ? "SendRichMessageToUser" : "SendToUser";
  return `Call ${sendTool} to attach the image at ${pathToFileURL(path).href}.`;
}

export function generateImageTool(
  service: Pick<ImageGenerationService, "prepare" | "request"> & Partial<Pick<ImageGenerationService, "execute">>,
  workspaceRoot: string
): RuntimeDynamicTool {
  return {
    ...GENERATE_IMAGE_TOOL,
    source: "first-party",
    decodeArguments: parseGenerateImageInput,
    async execute(active, _callId, args, signal) {
      const started = performance.now();
      const timeout = AbortSignal.timeout(IMAGE_TOOL_TIMEOUT_MS);
      const turnSignal = active.pluginAbortController?.signal;
      const combined = AbortSignal.any([timeout, ...(signal ? [signal] : []), ...(turnSignal ? [turnSignal] : [])]);
      let mode: "edit" | "generate" = "generate";
      try {
        const input = parseGenerateImageInput(args);
        mode = input.input_images ? "edit" : "generate";
        const configuration = active.imageGeneration;
        if (!configuration || !imageGenerationAvailable(active)) throw new Error("Image generation is unavailable in this turn.");
        const enterprise = isEnterpriseComputerMode(active.enterprisePolicy);
        const { providerId, modelId } = mode === "edit" ? configuration.editModel : configuration.generateModel;
        const images = input.input_images ? await loadInputImages({
          paths: input.input_images,
          cwd: active.cwd,
          workspaceRoot,
          ownerBotId: active.attachmentOwnerBotId ?? active.botId,
          signal: combined,
        }) : [];
        let result;
        if (enterprise) {
          if (!service.execute) {
            throw new Error("hub_unreachable: Enterprise image generation requires ModelExecutionGateway.");
          }
          const limit = configuration.maxCallsPerTurn;
          if (limit !== null && active.imageGenerationCalls >= limit) {
            throw new Error(`This turn has reached its image generation and editing limit of ${limit}.`);
          }
          active.imageGenerationCalls += 1;
          result = await service.execute({
            mode,
            prompt: input.prompt,
            size: input.size,
            images,
            enterprisePolicy: active.enterprisePolicy,
            retryBudget: active.retryBudget,
            signal: combined,
          });
        } else if (service.execute) {
          const limit = configuration.maxCallsPerTurn;
          if (limit !== null && active.imageGenerationCalls >= limit) {
            throw new Error(`This turn has reached its image generation and editing limit of ${limit}.`);
          }
          active.imageGenerationCalls += 1;
          result = await service.execute({
            mode,
            providerId,
            modelId,
            prompt: input.prompt,
            size: input.size,
            images,
            retryBudget: active.retryBudget,
            signal: combined,
          });
        } else {
          const provider = await service.prepare(providerId, combined);
          combined.throwIfAborted();
          const limit = configuration.maxCallsPerTurn;
          if (limit !== null && active.imageGenerationCalls >= limit) {
            throw new Error(`This turn has reached its image generation and editing limit of ${limit}.`);
          }
          active.imageGenerationCalls += 1;
          result = await service.request(provider, { modelId, prompt: input.prompt, size: input.size, images }, combined);
        }
        combined.throwIfAborted();
        const path = join(workspaceRoot, "generated-images", outputFileName(input.filename, result.mimeType));
        await agentFileIO("write", path, combined, result.bytes, { exclusiveRoot: workspaceRoot });
        return {
          content: [{ type: "text", text: `${path} (${result.mimeType}, ${result.bytes.byteLength} bytes)\n${deliveryHint(active, path)}` }],
          details: {
            providerId: enterprise ? "hub-managed" : providerId,
            modelId: enterprise ? (mode === "edit" ? "image_edit" : "image_generate") : modelId,
            mode, inputImageCount: images.length, path,
            mimeType: result.mimeType, bytes: result.bytes.byteLength, durationMs: Math.round(performance.now() - started),
          },
        };
      } catch (error) {
        const prefix = mode === "edit" ? "Image edit failed" : "Image generation failed";
        if (signal?.aborted || turnSignal?.aborted) throw new Error(`${prefix}: cancelled.`);
        if (timeout.aborted) throw new Error(`${prefix}: timed out after 300 seconds.`);
        const reason = error instanceof Error ? error.message : String(error);
        throw new Error(reason.startsWith("(HTTP ") ? `${prefix} ${reason}` : `${prefix}: ${reason}`);
      }
    },
  };
}
