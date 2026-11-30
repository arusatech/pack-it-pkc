/**
 * Chat: Apple Intelligence / Gemini Nano when available, SmolLM GGUF otherwise.
 * Embeddings: always BGE GGUF.
 */

import { CapacitorGgufProvider } from "./capacitor-provider.js";
import { SMOL_CHAT_MODEL_ID } from "./model-catalog.js";
import { ensureModelReady } from "./model-session.js";
import { LocalLlmChatAdapter, type LocalLlmPlugin } from "./local-llm-provider.js";
import {
  getSystemLlmStatus,
  registerSystemLlmLoader,
  toSystemLlmRequest,
  trySystemLlmComplete,
} from "./system-llm.js";
import type {
  ChatMessage,
  CompletionOptions,
  GgufInferenceProvider,
  GgufProviderFactory,
  LoadModelOptions,
} from "./types.js";

export {
  LocalLlmChatAdapter,
  splitLocalLlmPrompt,
  LOCAL_LLM_SESSION_ID,
  type LocalLlmPlugin,
  type LLMAvailability,
} from "./local-llm-provider.js";
export { SYSTEM_LOCAL_LLM_CHAT_ID } from "./types.js";

export type HybridCapacitorProviderOptions = {
  /** Injected plugin (tests). Omit to load `@capacitor/local-llm`. Pass `null` to disable. */
  localLlm?: LocalLlmPlugin | null;
  /** Existing GGUF provider, or factory invoked lazily on first fallback / embed. */
  gguf?: GgufInferenceProvider | GgufProviderFactory;
};

export class HybridCapacitorProvider implements GgufInferenceProvider {
  readonly platform = "hybrid" as const;

  private systemChatReady = false;
  private local: LocalLlmChatAdapter | null;
  private gguf: GgufInferenceProvider | null;
  private readonly ggufFactory: GgufProviderFactory;

  constructor(args: {
    local: LocalLlmChatAdapter | null;
    gguf: GgufInferenceProvider | null;
    ggufFactory: GgufProviderFactory;
  }) {
    this.local = args.local;
    this.gguf = args.gguf;
    this.ggufFactory = args.ggufFactory;
  }

  get skipChatGgufDownload(): boolean {
    return this.systemChatReady;
  }

  /**
   * Uses the shared, cached availability from `system-llm.ts` (one native round trip per
   * re-check window, 5 s timeout, background Android download) instead of probing the plugin
   * on every call.
   */
  async refreshChatBackend(): Promise<boolean> {
    this.systemChatReady = this.local ? (await getSystemLlmStatus()) === "available" : false;
    return this.systemChatReady;
  }

  private async ensureGguf(): Promise<GgufInferenceProvider> {
    if (!this.gguf) this.gguf = await this.ggufFactory();
    return this.gguf;
  }

  /**
   * The GGUF side only (created on first call). FallbackInferenceProvider uses this
   * so a wrapped hybrid tries the OS model once, not a second time with the ChatML prompt.
   */
  getGgufProvider(): Promise<GgufInferenceProvider> {
    return this.ensureGguf();
  }

  async loadModel(options: LoadModelOptions): Promise<void> {
    if (options.embedding) {
      this.systemChatReady = false;
      const g = await this.ensureGguf();
      await g.loadModel(options);
      return;
    }
    if ((await this.refreshChatBackend()) && this.local) {
      await this.local.warmup();
      return;
    }
    const g = await this.ensureGguf();
    await g.loadModel(options);
  }

  async unloadModel(contextId?: number): Promise<void> {
    if (this.local) await this.local.endSession();
    if (this.gguf && typeof this.gguf.unloadModel === "function") {
      await this.gguf.unloadModel(contextId);
    }
  }

  /**
   * OS model via `trySystemLlmComplete` (45 s timeout, no shared session history, plain-text
   * request only — a ChatML-only prompt goes straight to GGUF), then GGUF.
   */
  async complete(messages: ChatMessage[], options?: CompletionOptions): Promise<string> {
    if (this.local) {
      const request = toSystemLlmRequest(messages, options);
      const text = request ? await trySystemLlmComplete(request) : null;
      if (text) return text;
      this.systemChatReady = (await getSystemLlmStatus()) === "available";
    }
    return this.completeWithGguf(messages, stripSystemLlmFields(options));
  }

  private async completeWithGguf(messages: ChatMessage[], options?: CompletionOptions): Promise<string> {
    const g = await this.ensureGguf();
    try {
      return await g.complete(messages, options);
    } catch (first) {
      await ensureModelReady(g, SMOL_CHAT_MODEL_ID);
      return g.complete(messages, options).catch(() => {
        throw first;
      });
    }
  }

  async embedText(text: string): Promise<number[]> {
    const g = await this.ensureGguf();
    if (typeof g.embedText !== "function") {
      throw new Error("GGUF fallback provider does not implement embedText().");
    }
    return g.embedText(text);
  }
}

/** GGUF providers ignore the OS-model-only fields; drop them so they never reach llama.cpp. */
function stripSystemLlmFields(options?: CompletionOptions): CompletionOptions | undefined {
  if (!options) return options;
  const { instructions: _instructions, userPrompt: _userPrompt, ...rest } = options;
  return rest;
}

function resolveGgufOption(gguf?: GgufInferenceProvider | GgufProviderFactory): {
  instance: GgufInferenceProvider | null;
  factory: GgufProviderFactory;
} {
  if (typeof gguf === "function") return { instance: null, factory: gguf };
  if (gguf) return { instance: gguf, factory: async () => gguf };
  return { instance: null, factory: () => CapacitorGgufProvider.create() };
}

export async function createHybridCapacitorProvider(
  options: HybridCapacitorProviderOptions = {},
): Promise<HybridCapacitorProvider> {
  const local =
    options.localLlm === null
      ? null
      : options.localLlm
        ? new LocalLlmChatAdapter(options.localLlm)
        : await LocalLlmChatAdapter.tryCreate();

  // Let the root-entry fallback provider reach the same plugin: the injected one,
  // or this entry's literal import. `setSystemLlmPlugin()` still takes precedence.
  const injectedLocal = options.localLlm;
  if (injectedLocal) {
    registerSystemLlmLoader(async () => ({ LocalLLM: injectedLocal }));
  } else if (injectedLocal !== null) {
    registerSystemLlmLoader(() => import("@capacitor/local-llm"));
  }

  const { instance, factory } = resolveGgufOption(options.gguf);
  const hybrid = new HybridCapacitorProvider({ local, gguf: instance, ggufFactory: factory });
  await hybrid.refreshChatBackend();
  return hybrid;
}
