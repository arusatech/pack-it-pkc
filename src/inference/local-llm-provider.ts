/**
 * Capacitor Local LLM chat backend (Apple Intelligence / Gemini Nano).
 * Not a full inference provider — embeddings stay on BGE GGUF via HybridCapacitorProvider.
 */

import type { ChatMessage, CompletionOptions } from "./types.js";

export type LLMAvailability = "available" | "unavailable" | "notready" | "downloadable";

export type LocalLlmPlugin = {
  systemAvailability: () => Promise<{ status: LLMAvailability }>;
  download?: () => Promise<void>;
  prompt: (options: {
    sessionId?: string;
    instructions?: string;
    prompt: string;
    options?: { temperature?: number; maximumOutputTokens?: number };
  }) => Promise<{ text: string }>;
  endSession?: (options: { sessionId: string }) => Promise<void>;
  warmup?: (options: { sessionId?: string; promptPrefix?: string }) => Promise<void>;
};

export const LOCAL_LLM_SESSION_ID = "pack-it-pkc:local-llm";

const ANDROID_MAX_OUTPUT_TOKENS = 256;
const DOWNLOAD_POLL_MS = 250;
const DOWNLOAD_POLL_ATTEMPTS = 40;

function isAndroidRuntime(): boolean {
  return typeof navigator !== "undefined" && /android/i.test(navigator.userAgent);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function splitLocalLlmPrompt(
  messages: ChatMessage[],
  options?: CompletionOptions,
): { instructions?: string; prompt: string } {
  const system = messages
    .filter((m) => m.role === "system")
    .map((m) => m.content)
    .join("\n")
    .trim();
  const rest = messages.filter((m) => m.role !== "system");
  const prompt =
    options?.prompt?.trim() ||
    rest
      .map((m) => m.content)
      .join("\n")
      .trim();
  return { instructions: system || undefined, prompt };
}

function clampMaxOutputTokens(maxTokens?: number): number | undefined {
  if (maxTokens == null) return undefined;
  if (!isAndroidRuntime()) return maxTokens;
  return Math.min(ANDROID_MAX_OUTPUT_TOKENS, Math.max(1, maxTokens));
}

export class LocalLlmChatAdapter {
  private warmed = false;

  constructor(private readonly plugin: LocalLlmPlugin) {}

  static async tryCreate(): Promise<LocalLlmChatAdapter | null> {
    try {
      const mod = await import("@capacitor/local-llm");
      if (!mod?.LocalLLM?.systemAvailability || !mod.LocalLLM.prompt) return null;
      return new LocalLlmChatAdapter(mod.LocalLLM);
    } catch {
      return null;
    }
  }

  async isAvailable(): Promise<boolean> {
    try {
      let { status } = await this.plugin.systemAvailability();
      if (status === "downloadable" && typeof this.plugin.download === "function") {
        await this.plugin.download();
        for (let i = 0; i < DOWNLOAD_POLL_ATTEMPTS; i++) {
          await sleep(DOWNLOAD_POLL_MS);
          status = (await this.plugin.systemAvailability()).status;
          if (status === "available") return true;
          if (status === "unavailable") return false;
        }
      }
      return status === "available";
    } catch {
      return false;
    }
  }

  async warmup(): Promise<void> {
    if (this.warmed || typeof this.plugin.warmup !== "function") return;
    try {
      await this.plugin.warmup({
        sessionId: LOCAL_LLM_SESSION_ID,
        promptPrefix: "You are a concise study assistant. Answer only from the given context.",
      });
      this.warmed = true;
    } catch {
      /* warmup is optional */
    }
  }

  async endSession(): Promise<void> {
    this.warmed = false;
    if (typeof this.plugin.endSession !== "function") return;
    try {
      await this.plugin.endSession({ sessionId: LOCAL_LLM_SESSION_ID });
    } catch {
      /* ignore */
    }
  }

  async complete(messages: ChatMessage[], options?: CompletionOptions): Promise<string> {
    const { instructions, prompt } = splitLocalLlmPrompt(messages, options);
    if (!prompt) throw new Error("Prompt is required for Local LLM complete().");
    const maxTokens = clampMaxOutputTokens(options?.maxTokens);
    const { text } = await this.plugin.prompt({
      sessionId: LOCAL_LLM_SESSION_ID,
      instructions,
      prompt,
      options: {
        ...(options?.temperature != null ? { temperature: options.temperature } : {}),
        ...(maxTokens != null ? { maximumOutputTokens: maxTokens } : {}),
      },
    });
    return (text ?? "").trim();
  }
}
