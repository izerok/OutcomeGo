import {
  ApiError,
  type VoiceLocalModelActionInput,
  type VoiceLocalModelsView,
  type VoiceModelRetention,
} from "@outcomego/contracts";
import type { FetchLike } from "./voice-providers/compatible";

export interface VoiceLocalClientOptions {
  baseUrl?: () => string;
  token?: () => string;
  fetchImpl?: FetchLike;
}

const DEFAULT_VOICE_LOCAL_URL = "http://voice-local:8795";

export class VoiceLocalClient {
  private readonly getBaseUrl: () => string;
  private readonly getToken: () => string;
  private readonly fetchFn: FetchLike;

  constructor(options: VoiceLocalClientOptions = {}) {
    this.getBaseUrl = options.baseUrl ?? (() => (process.env.OUTCOMEGO_VOICE_LOCAL_URL || DEFAULT_VOICE_LOCAL_URL).replace(/\/+$/, ""));
    this.getToken = options.token ?? (() => process.env.OUTCOMEGO_VOICE_LOCAL_TOKEN || "");
    this.fetchFn = options.fetchImpl ?? fetch;
  }

  /** Internal base URL for OpenAI-compatible /v1 inference calls. Never returned to clients. */
  v1BaseUrl(): string {
    return `${this.getBaseUrl()}/v1`;
  }

  /** Internal bearer token for voice-local. Never returned to clients. */
  internalToken(): string {
    return this.getToken();
  }

  private headers(): Record<string, string> {
    const token = this.getToken();
    return token ? { Authorization: `Bearer ${token}` } : {};
  }

  async health(signal?: AbortSignal): Promise<{ alive: boolean; status: "ready" | "degraded" | "unavailable"; loadedModels: string[] }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3_000);
    const onAbort = () => controller.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const response = await this.fetchFn(`${this.getBaseUrl()}/health`, {
        method: "GET",
        headers: this.headers(),
        redirect: "error",
        signal: controller.signal,
      });
      if (!response.ok) return { alive: false, status: "unavailable", loadedModels: [] };
      const data = (await response.json()) as { status?: string; loadedModels?: string[] };
      return {
        alive: true,
        status: data.status === "ready" ? "ready" : "degraded",
        loadedModels: Array.isArray(data.loadedModels) ? data.loadedModels : [],
      };
    } catch {
      return { alive: false, status: "unavailable", loadedModels: [] };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }

  async listModels(retention: VoiceModelRetention = "balanced", signal?: AbortSignal): Promise<VoiceLocalModelsView> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5_000);
    const onAbort = () => controller.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const response = await this.fetchFn(`${this.getBaseUrl()}/models`, {
        method: "GET",
        headers: this.headers(),
        redirect: "error",
        signal: controller.signal,
      });
      if (!response.ok) {
        return {
          available: false,
          health: "unavailable",
          catalogVersion: "",
          retention,
          error: `Local voice service returned HTTP ${response.status}`,
          models: [],
        };
      }
      const payload = (await response.json()) as VoiceLocalModelsView;
      return {
        available: true,
        health: payload.health ?? "ready",
        catalogVersion: payload.catalogVersion ?? "",
        retention: payload.retention ?? retention,
        models: Array.isArray(payload.models) ? payload.models : [],
      };
    } catch {
      return {
        available: false,
        health: "unavailable",
        catalogVersion: "",
        retention,
        error: "Local voice inference service is not running or unreachable",
        models: [],
      };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }

  async modelAction(
    input: VoiceLocalModelActionInput & { retention?: VoiceModelRetention },
    signal?: AbortSignal,
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10_000);
    const onAbort = () => controller.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const response = await this.fetchFn(`${this.getBaseUrl()}/models/actions`, {
        method: "POST",
        headers: { ...this.headers(), "Content-Type": "application/json" },
        body: JSON.stringify(input),
        redirect: "error",
        signal: controller.signal,
      });
      const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
      if (response.status === 409) {
        throw new ApiError(
          409,
          typeof body.code === "string" ? body.code : "voice_model_in_use",
          typeof body.message === "string" ? body.message : "Model is currently in use",
        );
      }
      if (response.status === 404) {
        throw new ApiError(404, "voice_model_not_found", "Requested voice model was not found in catalog");
      }
      if (!response.ok && response.status !== 202) {
        throw new ApiError(
          response.status >= 400 && response.status < 600 ? response.status : 502,
          typeof body.code === "string" ? body.code : "voice_local_error",
          typeof body.message === "string" ? body.message : "Local voice model action failed",
        );
      }
      return { status: response.status, body };
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new ApiError(503, "voice_local_unavailable", "Local voice inference service is not running or unreachable");
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }

  async warmModel(modelId: string, retention: VoiceModelRetention, signal?: AbortSignal): Promise<boolean> {
    try {
      const actionResult = await this.modelAction({ modelId, action: "warm", retention }, signal);
      const body = actionResult.body as { memoryStatus?: string; model?: { memoryStatus?: string } };
      const initialStatus = body.memoryStatus ?? body.model?.memoryStatus;
      if (initialStatus === "ready") return true;
      if (initialStatus === "failed") return false;
      // Poll until the background loader finishes (or times out / aborts).
      const deadline = Date.now() + 15_000;
      while (!signal?.aborted && Date.now() < deadline) {
        const listed = await this.listModels(retention, signal);
        if (!listed.available) return false;
        const entry = listed.models.find(m => m.id === modelId);
        if (!entry) return false;
        if (entry.memoryStatus === "ready") return true;
        if (entry.memoryStatus === "failed" || entry.diskStatus === "not_installed") return false;
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      return false;
    } catch {
      return false;
    }
  }

  async syncRetention(retention: VoiceModelRetention, signal?: AbortSignal): Promise<void> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3_000);
    const onAbort = () => controller.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      await this.fetchFn(`${this.getBaseUrl()}/retention`, {
        method: "POST",
        headers: { ...this.headers(), "Content-Type": "application/json" },
        body: JSON.stringify({ retention }),
        redirect: "error",
        signal: controller.signal,
      });
    } catch {
      // Optional service may not be running; safe to ignore during settings save.
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }

  async acquireLease(modelId: string, signal?: AbortSignal): Promise<boolean> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15_000);
    const onAbort = () => controller.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const response = await this.fetchFn(`${this.getBaseUrl()}/leases`, {
        method: "POST",
        headers: { ...this.headers(), "Content-Type": "application/json" },
        body: JSON.stringify({ modelId, action: "acquire" }),
        redirect: "error",
        signal: controller.signal,
      });
      return response.ok;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }

  async releaseLease(modelId: string): Promise<void> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3_000);
    try {
      await this.fetchFn(`${this.getBaseUrl()}/leases`, {
        method: "POST",
        headers: { ...this.headers(), "Content-Type": "application/json" },
        body: JSON.stringify({ modelId, action: "release" }),
        redirect: "error",
        signal: controller.signal,
      });
    } catch {
      // Best-effort release on disconnect.
    } finally {
      clearTimeout(timer);
    }
  }
}
