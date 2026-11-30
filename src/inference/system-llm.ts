/**
 * OS built-in text model via `@capacitor/local-llm`:
 * Apple Intelligence (iOS) / Gemini Nano (Android).
 *
 * The plugin is an optional peer. This module never imports it with a literal
 * specifier, so web / Node bundles of the package root build and run without it.
 * Capacitor hosts make it reachable in one of two ways:
 *   - `setSystemLlmPlugin(LocalLLM)` (explicit; recommended), or
 *   - importing `@annadata/pack-it-pkc/inference/local-llm`, which registers a loader.
 */

import { loadOptionalModule } from "../utils/optional-import.js";
import { withTimeout } from "../utils/with-timeout.js";
import type { ChatMessage, CompletionOptions } from "./types.js";

export type SystemLlmAvailability = "available" | "unavailable" | "notready" | "downloadable";

/**
 * - `available` / `unavailable` / `notready` / `downloadable`: plugin `systemAvailability()` result.
 * - `unsupported`: plugin missing, web, or the platform has no OS model.
 * - `error`: availability check timed out or failed for another reason (temporary).
 */
export type SystemLlmStatus = SystemLlmAvailability | "unsupported" | "error";

/** Which model produced a completion. */
export type TextGenerationEngine = "apple-intelligence" | "gemini-nano" | "llama-cpp-pro";
export type SystemLlmEngine = Exclude<TextGenerationEngine, "llama-cpp-pro">;

/** Subset of the `@capacitor/local-llm` `LocalLLM` plugin used here. */
export type SystemLlmPlugin = {
  systemAvailability: () => Promise<{ status: SystemLlmAvailability }>;
  download?: () => Promise<void>;
  prompt: (options: {
    sessionId?: string;
    instructions?: string;
    prompt: string;
    options?: { temperature?: number; maximumOutputTokens?: number };
  }) => Promise<{ text: string }>;
};

export type SystemLlmRequest = {
  /** Plain-text system rules. */
  instructions?: string;
  /** Plain-text user prompt (passages + question). */
  prompt: string;
  temperature?: number;
  maxTokens?: number;
};

/** Android's `maximumOutputTokens` limit; applied on every platform. */
export const SYSTEM_LLM_MAX_OUTPUT_TOKENS = 256;
/** Prompt budget in characters (OS models have ~4k tokens of context). */
export const SYSTEM_LLM_MAX_PROMPT_CHARS = 4000;
/** Give up on a prompt after this long and fall back to GGUF. */
export const SYSTEM_LLM_PROMPT_TIMEOUT_MS = 45_000;
/** Re-check non-final availability results after this long. */
export const SYSTEM_LLM_RECHECK_MS = 30_000;
const AVAILABILITY_TIMEOUT_MS = 5_000;

/** Plugin error codes meaning "this platform will never have an OS model". */
const UNSUPPORTED_ERROR_CODES = new Set([
  "UNIMPLEMENTED",
  "UNAVAILABLE",
  "LOCAL_LLM_UNSUPPORTED_PLATFORM",
  "LOCAL_LLM_WEB_NOT_SUPPORTED",
]);

const PLUGIN_SPECIFIER = "@capacitor/local-llm";

type PluginModule = { LocalLLM?: SystemLlmPlugin } | null | undefined;
type PluginLoader = () => Promise<PluginModule>;

/**
 * Shared across bundle copies (ESM root, CJS root, `inference/local-llm` subpath)
 * so a plugin registered through one entry is visible to the others.
 */
type SharedState = {
  /** `undefined` = not injected; `null` = explicitly disabled. */
  injected: SystemLlmPlugin | null | undefined;
  loader: PluginLoader | null;
  /** Holder object: Capacitor plugin proxies answer `.then`, so never resolve a promise with one. */
  resolved: Promise<{ plugin: SystemLlmPlugin | null }> | null;
  status: { value: SystemLlmStatus; at: number } | null;
  statusInFlight: Promise<SystemLlmStatus> | null;
  download: Promise<void> | null;
};

const STATE_KEY = Symbol.for("@annadata/pack-it-pkc:system-llm");

function state(): SharedState {
  const g = globalThis as unknown as Record<symbol, SharedState | undefined>;
  let s = g[STATE_KEY];
  if (!s) {
    s = {
      injected: undefined,
      loader: null,
      resolved: null,
      status: null,
      statusInFlight: null,
      download: null,
    };
    g[STATE_KEY] = s;
  }
  return s;
}

function clearCaches(s: SharedState): void {
  s.resolved = null;
  s.status = null;
  s.statusInFlight = null;
  s.download = null;
}

/**
 * Provide the `LocalLLM` plugin object (`import { LocalLLM } from "@capacitor/local-llm"`).
 * Pass `null` to disable the OS model, `undefined` to go back to auto-loading.
 * Clears cached availability.
 */
export function setSystemLlmPlugin(plugin: SystemLlmPlugin | null | undefined): void {
  const s = state();
  s.injected = plugin;
  clearCaches(s);
}

/** Register a loader that returns the plugin module (used by the `inference/local-llm` entry). */
export function registerSystemLlmLoader(loader: PluginLoader): void {
  const s = state();
  s.loader = loader;
  if (s.injected === undefined) clearCaches(s);
}

/** Reset plugin, loader and caches. Intended for tests. */
export function resetSystemLlmState(): void {
  const s = state();
  s.injected = undefined;
  s.loader = null;
  clearCaches(s);
}

function isPlugin(value: unknown): value is SystemLlmPlugin {
  const p = value as SystemLlmPlugin | null | undefined;
  return !!p && typeof p.systemAvailability === "function" && typeof p.prompt === "function";
}

async function resolvePlugin(): Promise<{ plugin: SystemLlmPlugin | null }> {
  const s = state();
  if (s.injected !== undefined) return { plugin: s.injected };
  if (!s.resolved) {
    s.resolved = (async () => {
      const loaders: PluginLoader[] = [];
      if (s.loader) loaders.push(s.loader);
      loaders.push(() => loadOptionalModule<PluginModule>(PLUGIN_SPECIFIER));
      for (const load of loaders) {
        try {
          const mod = await load();
          if (isPlugin(mod?.LocalLLM)) return { plugin: mod.LocalLLM };
        } catch {
          /* not installed / not bundled */
        }
      }
      return { plugin: null };
    })();
  }
  return s.resolved;
}

type CapacitorGlobal = { getPlatform?: () => string };

function runtimePlatform(): "android" | "ios" | "web" | "unknown" {
  const cap = (globalThis as { Capacitor?: CapacitorGlobal }).Capacitor;
  const p = typeof cap?.getPlatform === "function" ? cap.getPlatform() : null;
  if (p === "android" || p === "ios" || p === "web") return p;
  const ua = typeof navigator !== "undefined" ? navigator.userAgent ?? "" : "";
  if (/android/i.test(ua)) return "android";
  if (/iphone|ipad|ipod/i.test(ua)) return "ios";
  return "unknown";
}

/** Engine label for a system-model answer on this device. */
export function getSystemLlmEngine(): SystemLlmEngine {
  return runtimePlatform() === "android" ? "gemini-nano" : "apple-intelligence";
}

function errorCode(err: unknown): string | null {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : null;
}

function isUnsupportedError(err: unknown): boolean {
  const code = errorCode(err);
  return code != null && UNSUPPORTED_ERROR_CODES.has(code);
}

function isFinal(status: SystemLlmStatus): boolean {
  return status === "available" || status === "unsupported";
}

/**
 * Start the Android model download once per session, in the background (not awaited).
 * Shared by this module and the hybrid provider's adapter. No-op off Android.
 */
export function startSystemLlmDownload(plugin: Pick<SystemLlmPlugin, "download">): void {
  maybeStartDownload(plugin);
}

function maybeStartDownload(plugin: Pick<SystemLlmPlugin, "download">): void {
  const s = state();
  if (s.download || typeof plugin.download !== "function") return;
  if (runtimePlatform() !== "android") return;
  let p: Promise<void>;
  try {
    p = Promise.resolve(plugin.download());
  } catch {
    return;
  }
  s.download = p.then(
    () => {
      // Pick up the new status on the next call instead of waiting 30 s.
      if (state().status?.value === "downloadable") state().status = null;
    },
    () => {
      /* failed: allow a later retry */
      if (state().download === s.download) state().download = null;
    },
  );
}

async function checkStatus(): Promise<SystemLlmStatus> {
  const { plugin } = await resolvePlugin();
  if (!plugin) return "unsupported";
  try {
    const { status } = await withTimeout(plugin.systemAvailability(), AVAILABILITY_TIMEOUT_MS);
    if (status === "downloadable") maybeStartDownload(plugin);
    if (
      status === "available" ||
      status === "unavailable" ||
      status === "notready" ||
      status === "downloadable"
    ) {
      return status;
    }
    return "error";
  } catch (err) {
    return isUnsupportedError(err) ? "unsupported" : "error";
  }
}

/**
 * Availability of the OS model. `available` and `unsupported` are cached for the
 * session; other results are re-checked after {@link SYSTEM_LLM_RECHECK_MS}.
 * Never throws.
 */
export async function getSystemLlmStatus(): Promise<SystemLlmStatus> {
  const s = state();
  const cached = s.status;
  if (cached && (isFinal(cached.value) || Date.now() - cached.at < SYSTEM_LLM_RECHECK_MS)) {
    return cached.value;
  }
  if (!s.statusInFlight) {
    s.statusInFlight = checkStatus()
      .catch((): SystemLlmStatus => "error")
      .then((value) => {
        const cur = state();
        cur.status = { value, at: Date.now() };
        cur.statusInFlight = null;
        return value;
      });
  }
  return s.statusInFlight;
}

/** Keep the prompt within budget; keeps the tail, where the question usually sits. */
function fitPrompt(prompt: string): string {
  if (prompt.length <= SYSTEM_LLM_MAX_PROMPT_CHARS) return prompt;
  const sep = "\n…\n";
  const tail = 1000;
  const head = SYSTEM_LLM_MAX_PROMPT_CHARS - tail - sep.length;
  return prompt.slice(0, head) + sep + prompt.slice(prompt.length - tail);
}

function clampTokens(maxTokens?: number): number {
  if (maxTokens == null || !Number.isFinite(maxTokens)) return SYSTEM_LLM_MAX_OUTPUT_TOKENS;
  return Math.min(SYSTEM_LLM_MAX_OUTPUT_TOKENS, Math.max(1, Math.floor(maxTokens)));
}

const CHATML_MARKER = /<\|im_start\|>|<\|im_end\|>/;

/**
 * Plain-text OS-model request from a completion call, or `null` when there is nothing
 * suitable to send (e.g. only a ChatML template, which the OS models don't understand).
 * Priority: `options.userPrompt` → non-system `messages` → a non-ChatML `options.prompt`.
 * System messages and `options.instructions` become `instructions`.
 */
export function toSystemLlmRequest(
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

  const raw = options?.prompt?.trim();
  if (raw && !CHATML_MARKER.test(raw)) return { ...base, instructions, prompt: raw };
  return null;
}

/**
 * One-shot completion on the OS model. Never throws.
 * Returns `null` when the model is unavailable, errors, exceeds
 * {@link SYSTEM_LLM_PROMPT_TIMEOUT_MS}, or returns empty text.
 * No session id is sent, so prompts don't share conversation history.
 *
 * After a timeout or error the OS model is skipped for {@link SYSTEM_LLM_RECHECK_MS}
 * (status `error`), so a batch such as flash-card generation does not wait 45 s per item
 * on a hung or quota-limited model (Android AICore returns BUSY under load).
 */
export async function trySystemLlmComplete(request: SystemLlmRequest): Promise<string | null> {
  try {
    const prompt = (request.prompt ?? "").trim();
    if (!prompt) return null;
    if ((await getSystemLlmStatus()) !== "available") return null;
    const { plugin } = await resolvePlugin();
    if (!plugin) return null;

    const instructions = request.instructions?.trim();
    const { text } = await withTimeout(
      plugin.prompt({
        ...(instructions ? { instructions } : {}),
        prompt: fitPrompt(prompt),
        options: {
          ...(request.temperature != null ? { temperature: request.temperature } : {}),
          maximumOutputTokens: clampTokens(request.maxTokens),
        },
      }),
      SYSTEM_LLM_PROMPT_TIMEOUT_MS,
    );
    const out = typeof text === "string" ? text.trim() : "";
    return out || null;
  } catch (err) {
    // `unsupported` is final for the session; anything else backs off until the next re-check.
    state().status = { value: isUnsupportedError(err) ? "unsupported" : "error", at: Date.now() };
    return null;
  }
}
