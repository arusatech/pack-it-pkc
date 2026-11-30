import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const plugin = vi.hoisted(() => ({
  systemAvailability: vi.fn(),
  download: vi.fn(),
  prompt: vi.fn(),
}));
vi.mock("@capacitor/local-llm", () => ({ LocalLLM: plugin }));

import { createHybridCapacitorProvider } from "../src/inference/hybrid-capacitor-provider.js";
import {
  SYSTEM_LLM_PROMPT_TIMEOUT_MS,
  SYSTEM_LLM_RECHECK_MS,
  getSystemLlmStatus,
  registerSystemLlmLoader,
  resetSystemLlmState,
  toSystemLlmRequest,
  trySystemLlmComplete,
} from "../src/inference/system-llm.js";
import type { GgufInferenceProvider } from "../src/inference/types.js";
import { TimeoutError, withTimeout } from "../src/utils/with-timeout.js";

function setPlatform(p: "android" | "ios" | null): void {
  const g = globalThis as { Capacitor?: unknown };
  if (p) g.Capacitor = { getPlatform: () => p };
  else delete g.Capacitor;
}

function codedError(code: string): Error {
  return Object.assign(new Error(code), { code });
}

function makeGguf() {
  const complete = vi.fn(async () => "GGUF answer.");
  const provider = {
    platform: "capacitor" as const,
    loadModel: vi.fn(async () => undefined),
    complete,
    embedText: vi.fn(async () => [0.1]),
  } satisfies GgufInferenceProvider;
  return { provider, complete };
}

beforeEach(() => {
  resetSystemLlmState();
  setPlatform(null);
  plugin.systemAvailability.mockReset();
  plugin.download.mockReset();
  plugin.prompt.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  resetSystemLlmState();
  setPlatform(null);
});

describe("OS model back-off after a failure", () => {
  it("a timeout skips the OS model for the re-check window instead of 45 s per call", async () => {
    setPlatform("ios");
    registerSystemLlmLoader(() => import("@capacitor/local-llm"));
    plugin.systemAvailability.mockResolvedValue({ status: "available" });
    plugin.prompt.mockReturnValue(new Promise(() => {}));
    vi.useFakeTimers();

    const first = trySystemLlmComplete({ prompt: "card 1" });
    await vi.advanceTimersByTimeAsync(SYSTEM_LLM_PROMPT_TIMEOUT_MS + 1);
    await expect(first).resolves.toBeNull();

    // Inside the window: immediate null, no second prompt.
    await expect(trySystemLlmComplete({ prompt: "card 2" })).resolves.toBeNull();
    await expect(getSystemLlmStatus()).resolves.toBe("error");
    expect(plugin.prompt).toHaveBeenCalledTimes(1);

    // After the window: status is re-checked and the OS model answers again.
    plugin.prompt.mockResolvedValue({ text: "back" });
    await vi.advanceTimersByTimeAsync(SYSTEM_LLM_RECHECK_MS + 1);
    await expect(trySystemLlmComplete({ prompt: "card 3" })).resolves.toBe("back");
  });

  it("an error (e.g. AICore BUSY) backs off; an empty reply does not", async () => {
    setPlatform("android");
    registerSystemLlmLoader(() => import("@capacitor/local-llm"));
    plugin.systemAvailability.mockResolvedValue({ status: "available" });

    plugin.prompt.mockResolvedValueOnce({ text: "   " });
    await expect(trySystemLlmComplete({ prompt: "q" })).resolves.toBeNull();
    await expect(getSystemLlmStatus()).resolves.toBe("available");

    plugin.prompt.mockRejectedValueOnce(codedError("LOCAL_LLM_UNKNOWN_ERROR"));
    await expect(trySystemLlmComplete({ prompt: "q" })).resolves.toBeNull();
    await expect(getSystemLlmStatus()).resolves.toBe("error");
  });
});

describe("toSystemLlmRequest", () => {
  it("prefers userPrompt + instructions", () => {
    expect(
      toSystemLlmRequest([{ role: "user", content: "ignored" }], {
        userPrompt: " q ",
        instructions: "rules",
        maxTokens: 10,
      }),
    ).toEqual({ instructions: "rules", prompt: "q", temperature: undefined, maxTokens: 10 });
  });

  it("maps system messages to instructions and the rest to the prompt", () => {
    expect(
      toSystemLlmRequest([
        { role: "system", content: "Be brief." },
        { role: "user", content: "Hi" },
      ]),
    ).toMatchObject({ instructions: "Be brief.", prompt: "Hi" });
  });

  it("returns null for a ChatML-only prompt, keeps a plain raw prompt", () => {
    expect(toSystemLlmRequest([], { prompt: "<|im_start|>user\nq<|im_end|>" })).toBeNull();
    expect(toSystemLlmRequest([], { prompt: "plain question" })).toMatchObject({ prompt: "plain question" });
  });
});

describe("HybridCapacitorProvider uses the shared OS-model path", () => {
  it("sends no session id and sends ChatML-only prompts straight to GGUF", async () => {
    setPlatform("ios");
    plugin.systemAvailability.mockResolvedValue({ status: "available" });
    plugin.prompt.mockResolvedValue({ text: "os reply" });
    const g = makeGguf();
    const hybrid = await createHybridCapacitorProvider({ gguf: g.provider });

    expect(await hybrid.complete([{ role: "user", content: "Hi" }])).toBe("os reply");
    expect(plugin.prompt.mock.calls[0]![0]).not.toHaveProperty("sessionId");

    expect(await hybrid.complete([], { prompt: "<|im_start|>user\nq<|im_end|>" })).toBe("GGUF answer.");
    expect(plugin.prompt).toHaveBeenCalledTimes(1);
  });

  it("checks availability once per window, not on every complete()", async () => {
    setPlatform("ios");
    plugin.systemAvailability.mockResolvedValue({ status: "available" });
    plugin.prompt.mockResolvedValue({ text: "ok" });
    const hybrid = await createHybridCapacitorProvider({ gguf: makeGguf().provider });

    await hybrid.complete([{ role: "user", content: "a" }]);
    await hybrid.complete([{ role: "user", content: "b" }]);
    await hybrid.complete([{ role: "user", content: "c" }]);
    expect(plugin.systemAvailability).toHaveBeenCalledTimes(1);
  });

  it("never forwards the OS-only fields to GGUF", async () => {
    setPlatform("ios");
    plugin.systemAvailability.mockResolvedValue({ status: "unavailable" });
    const g = makeGguf();
    const hybrid = await createHybridCapacitorProvider({ gguf: g.provider });

    await hybrid.complete([], { prompt: "<|im_start|>q", instructions: "rules", userPrompt: "q", maxTokens: 5 });
    expect(g.complete).toHaveBeenCalledWith([], { prompt: "<|im_start|>q", maxTokens: 5 });
  });
});

describe("withTimeout", () => {
  it("rejects with TimeoutError and a labelled message", async () => {
    vi.useFakeTimers();
    const p = withTimeout(new Promise(() => {}), 2000, "Chat model smol");
    const assertion = expect(p).rejects.toThrow(/Chat model smol timed out after 2s/);
    await vi.advanceTimersByTimeAsync(2001);
    await assertion;
    await expect(withTimeout(Promise.reject(new Error("x")), 10)).rejects.toThrow("x");
  });

  it("resolves before the deadline", async () => {
    await expect(withTimeout(Promise.resolve(7), 1000)).resolves.toBe(7);
    expect(new TimeoutError("t")).toBeInstanceOf(Error);
  });
});
