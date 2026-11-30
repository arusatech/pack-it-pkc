/**
 * Text generation: OS built-in model first (Apple Intelligence / Gemini Nano via
 * `@capacitor/local-llm`), GGUF via llama-cpp-pro only when that returns nothing.
 * The GGUF chat model is downloaded/loaded lazily, inside complete(), and only on fallback.
 * Embeddings and model loading pass straight through to the GGUF provider.
 */

import type { DownloadProgress } from "./download-model.js";
import { ensureModelReady, getActiveModelId, getLoadedModelId } from "./model-session.js";
import {
  getSystemLlmEngine,
  getSystemLlmStatus,
  trySystemLlmComplete,
  type SystemLlmRequest,
  type TextGenerationEngine,
} from "./system-llm.js";
import type {
  ChatMessage,
  CompletionOptions,
  GgufInferenceProvider,
  InferencePlatform,
  LoadModelOptions,
  VisionRequest,
} from "./types.js";

export type FallbackProviderOptions = {
  /** GGUF chat model loaded on fallback. Default: `getActiveModelId()` at load time. */
  chatModelId?: string;
  /** Forwarded to `ensureModelReady` (default true there). */
  requireChatCapable?: boolean;
  nCtx?: number;
  nBatch?: number;
  nGpuLayers?: number;
  onStatus?: (message: string) => void;
  onProgress?: (progress: DownloadProgress) => void;
  /** Sent through `onStatus` right before the GGUF model is downloaded/loaded. */
  loadingMessage?: string;
  /** Fail the GGUF load after this many ms. */
  loadTimeoutMs?: number;
  /**
   * When false, never call `ensureModelReady`; the host manages the GGUF model.
   * Default true.
   */
  loadGguf?: boolean;
  /** When false, skip the OS model and always use GGUF. Default true. */
  useSystemLlm?: boolean;
};

/**
 * A provider that already routes chat to the OS model (e.g. HybridCapacitorProvider)
 * and can hand out its GGUF-only side for fallback.
 */
export type GgufFallbackSource = GgufInferenceProvider & {
  getGgufProvider(): Promise<GgufInferenceProvider>;
};

export type CompletionResult = {
  text: string;
  engine: TextGenerationEngine;
};

const FALLBACK_BRAND = Symbol.for("@annadata/pack-it-pkc:fallback-provider");

const CHATML_MARKER = /<\|im_start\|>|<\|im_end\|>/;

/** Plain-text request for the OS model, or null when there is nothing suitable to send. */
function toSystemRequest(
  messages: ChatMessage[],
  options?: CompletionOptions,
): SystemLlmRequest | null {
  const base = { temperature: options?.temperature, maxTokens: options?.maxTokens };
  const userPrompt = options?.userPrompt?.trim();
  if (userPrompt) {
    return { ...base, instructions: options?.instructions, prompt: userPrompt };
  }

  const system = messages
    .filter((m) => m.role === "system")
    .map((m) => m.content)
    .join("\n")
    .trim();
  const rest = messages
    .filter((m) => m.role !== "system")
    .map((m) => m.content)
    .join("\n")
    .trim();
  const instructions = [options?.instructions?.trim(), system].filter(Boolean).join("\n") || undefined;
  if (rest) return { ...base, instructions, prompt: rest };

  // Raw prompt only: usable when it is plain text, not a ChatML template.
  const raw = options?.prompt?.trim();
  if (raw && !CHATML_MARKER.test(raw)) return { ...base, instructions, prompt: raw };
  return null;
}

/** Drop the OS-model-only fields before handing options to GGUF. */
function ggufOptions(options?: CompletionOptions): CompletionOptions | undefined {
  if (!options) return options;
  const { instructions: _i, userPrompt: _u, ...rest } = options;
  return rest;
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(
      () => reject(new Error(`${label} timed out after ${Math.round(ms / 1000)}s`)),
      ms,
    );
    promise.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (err) => {
        clearTimeout(t);
        reject(err);
      },
    );
  });
}

export class FallbackInferenceProvider implements GgufInferenceProvider {
  readonly platform: InferencePlatform;

  /** Engine that produced the most recent completion. */
  lastEngine: TextGenerationEngine | null = null;
  /** Every engine that produced a completion through this instance. */
  readonly usedEngines = new Set<TextGenerationEngine>();
  /** Set when the GGUF chat model failed to download/load. Later fallbacks fail fast. */
  ggufLoadError: Error | null = null;

  unloadModel?: (contextId?: number) => Promise<void>;
  embedText?: (text: string) => Promise<number[]>;
  describeImage?: (request: VisionRequest) => Promise<string | null>;
  describeDocument?: (request: VisionRequest) => Promise<string | null>;

  private ggufReadyFor: string | null = null;
  private ggufLoading: Promise<void> | null = null;
  private ggufTargetPromise: Promise<GgufInferenceProvider> | null = null;

  constructor(
    readonly gguf: GgufInferenceProvider,
    private readonly options: FallbackProviderOptions = {},
  ) {
    this.platform = gguf.platform;
    // Brand via a registry symbol so detection works across ESM/CJS bundle copies.
    Object.defineProperty(this, FALLBACK_BRAND, { value: true });
    // Mirror optional members so `"embedText" in provider` style checks still work.
    if (typeof gguf.unloadModel === "function") {
      this.unloadModel = (contextId) => gguf.unloadModel!(contextId);
    }
    if (typeof gguf.embedText === "function") {
      this.embedText = (text) => gguf.embedText!(text);
    }
    if (typeof gguf.describeImage === "function") {
      this.describeImage = (req) => gguf.describeImage!(req);
    }
    if (typeof gguf.describeDocument === "function") {
      this.describeDocument = (req) => gguf.describeDocument!(req);
    }
  }

  get skipChatGgufDownload(): boolean | undefined {
    return this.gguf.skipChatGgufDownload;
  }

  loadModel(options: LoadModelOptions): Promise<void> {
    return this.gguf.loadModel(options);
  }

  async complete(messages: ChatMessage[], options?: CompletionOptions): Promise<string> {
    return (await this.completeDetailed(messages, options)).text;
  }

  /** Like complete(), plus which engine answered. */
  async completeDetailed(
    messages: ChatMessage[],
    options?: CompletionOptions,
  ): Promise<CompletionResult> {
    if (this.options.useSystemLlm !== false) {
      const request = toSystemRequest(messages, options);
      if (request) {
        const text = await trySystemLlmComplete(request);
        if (text) return this.record(text, getSystemLlmEngine());
      }
    }

    const target = await this.ggufTarget();
    await this.ensureGgufChat(target);
    const text = await target.complete(messages, ggufOptions(options));
    return this.record(text, "llama-cpp-pro");
  }

  private record(text: string, engine: TextGenerationEngine): CompletionResult {
    this.lastEngine = engine;
    this.usedEngines.add(engine);
    return { text, engine };
  }

  /**
   * Provider used for GGUF fallback. For a HybridCapacitorProvider this is its GGUF
   * side: the OS model was already tried (with a timeout), and the hybrid would
   * otherwise retry it with the ChatML prompt and no timeout.
   */
  private ggufTarget(): Promise<GgufInferenceProvider> {
    if (!this.ggufTargetPromise) {
      const source = this.gguf as Partial<GgufFallbackSource>;
      this.ggufTargetPromise =
        typeof source.getGgufProvider === "function"
          ? source.getGgufProvider.call(this.gguf)
          : Promise.resolve(this.gguf);
      // Allow a retry if creating the GGUF side failed.
      this.ggufTargetPromise.catch(() => {
        this.ggufTargetPromise = null;
      });
    }
    return this.ggufTargetPromise;
  }

  private async ensureGgufChat(target: GgufInferenceProvider): Promise<void> {
    if (this.options.loadGguf === false) return;
    if (this.ggufLoadError) throw this.ggufLoadError;
    const modelId = this.options.chatModelId ?? getActiveModelId();
    // Embedding loads clear the session's loaded chat id; reload chat after them.
    if (this.ggufReadyFor === modelId && getLoadedModelId() === modelId) return;
    if (!this.ggufLoading) {
      this.ggufLoading = this.loadGgufChat(target, modelId).finally(() => {
        this.ggufLoading = null;
      });
    }
    return this.ggufLoading;
  }

  private async loadGgufChat(target: GgufInferenceProvider, modelId: string): Promise<void> {
    const o = this.options;
    if (o.loadingMessage) o.onStatus?.(o.loadingMessage);
    const ready = ensureModelReady(target, modelId, {
      requireChatCapable: o.requireChatCapable,
      onStatus: o.onStatus,
      onProgress: o.onProgress,
      nCtx: o.nCtx,
      nBatch: o.nBatch,
      nGpuLayers: o.nGpuLayers,
    });
    try {
      const res = o.loadTimeoutMs
        ? await withTimeout(ready, o.loadTimeoutMs, `Chat model ${modelId}`)
        : await ready;
      this.ggufReadyFor = res.modelId;
    } catch (err) {
      this.ggufLoadError = err instanceof Error ? err : new Error(String(err));
      throw this.ggufLoadError;
    }
  }
}

export function isFallbackProvider(provider: unknown): provider is FallbackInferenceProvider {
  return !!provider && (provider as Record<symbol, unknown>)[FALLBACK_BRAND] === true;
}

/** Wrap a GGUF provider so text generation tries the OS built-in model first. */
export function createFallbackProvider(
  gguf: GgufInferenceProvider,
  options: FallbackProviderOptions = {},
): FallbackInferenceProvider {
  return new FallbackInferenceProvider(gguf, options);
}

/** Return `provider` if it is already a fallback provider, otherwise wrap it. */
export function asFallbackProvider(
  provider: GgufInferenceProvider,
  options: FallbackProviderOptions = {},
): FallbackInferenceProvider {
  return isFallbackProvider(provider) ? provider : new FallbackInferenceProvider(provider, options);
}

/** True when the OS built-in model can answer right now. Never throws. */
export async function isSystemLlmAvailable(): Promise<boolean> {
  return (await getSystemLlmStatus()) === "available";
}
