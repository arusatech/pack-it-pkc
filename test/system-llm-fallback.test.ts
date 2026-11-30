import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const plugin = vi.hoisted(() => ({
  systemAvailability: vi.fn(),
  download: vi.fn(),
  prompt: vi.fn(),
}));
vi.mock("@capacitor/local-llm", () => ({ LocalLLM: plugin }));

import * as sessionMod from "../src/inference/model-session.js";
import {
  createFallbackProvider,
  isSystemLlmAvailable,
} from "../src/inference/fallback-provider.js";
import {
  SYSTEM_LLM_MAX_OUTPUT_TOKENS,
  SYSTEM_LLM_MAX_PROMPT_CHARS,
  getSystemLlmStatus,
  registerSystemLlmLoader,
  resetSystemLlmState,
  trySystemLlmComplete,
} from "../src/inference/system-llm.js";
import type { GgufInferenceProvider } from "../src/inference/types.js";
import { answerStudyQuestion } from "../src/pkc/study-chat/answer.js";
import * as replyMod from "../src/pkc/study-chat/reply.js";
import { clearStudyVectorIndexCache } from "../src/pkc/study-chat/retrieve.js";
import { createHybridCapacitorProvider } from "../src/inference/hybrid-capacitor-provider.js";
import { llmPlainToLatex } from "../src/pdf/math-llm-assist.js";
import { llmPlainToMhchem } from "../src/pdf/chemistry-llm-assist.js";
import { PKC_STUDY_VERSION, type PkcStudyDocument } from "../src/pkc/study-types.js";

function useMockedPlugin(): void {
  registerSystemLlmLoader(() => import("@capacitor/local-llm"));
}

function setPlatform(p: "android" | "ios" | "web" | null): void {
  const g = globalThis as { Capacitor?: unknown };
  if (p) g.Capacitor = { getPlatform: () => p };
  else delete g.Capacitor;
}

function codedError(code: string): Error {
  return Object.assign(new Error(code), { code });
}

function makeGguf() {
  const complete = vi.fn(async () => "GGUF answer.");
  const loadModel = vi.fn(async () => undefined);
  const embedText = vi.fn(async () => [0.1, 0.2]);
  const provider = {
    platform: "capacitor" as const,
    loadModel,
    complete,
    embedText,
  } satisfies GgufInferenceProvider;
  return { provider, complete, loadModel, embedText };
}

function mockEnsureReady() {
  return vi.spyOn(sessionMod, "ensureModelReady").mockResolvedValue({
    modelId: "smol",
    path: "/tmp/smol.gguf",
  });
}

function makeDoc(): PkcStudyDocument {
  const text =
    "Zinc metal displaces copper ions from aqueous copper sulfate solution during a redox reaction.";
  return {
    version: PKC_STUDY_VERSION,
    title: "t",
    source: "s",
    createdAt: "2026-01-01T00:00:00.000Z",
    markdown: text,
    blocks: [],
    chunks: [{ chunkId: "c1", blockId: "b1", page: 1, kind: "text", text }],
    flashCards: [],
    mcqs: [],
    assets: [],
    games: [],
    models: { chat: null },
    stats: {
      blockCount: 0,
      chunkCount: 1,
      assetCount: 0,
      flashCardCount: 0,
      mcqCount: 0,
      gameCount: 0,
    },
  };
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
  clearStudyVectorIndexCache();
});

describe("FallbackInferenceProvider", () => {
  it("built-in model answers: GGUF is never loaded or called", async () => {
    useMockedPlugin();
    setPlatform("ios");
    plugin.systemAvailability.mockResolvedValue({ status: "available" });
    plugin.prompt.mockResolvedValue({ text: "  System answer.  " });
    const ready = mockEnsureReady();
    const g = makeGguf();

    const llm = createFallbackProvider(g.provider, { chatModelId: "smol" });
    const res = await llm.completeDetailed(
      [
        { role: "system", content: "Rules." },
        { role: "user", content: "Question?" },
      ],
      { maxTokens: 999, temperature: 0.2 },
    );

    expect(res).toEqual({ text: "System answer.", engine: "apple-intelligence" });
    expect(ready).not.toHaveBeenCalled();
    expect(g.complete).not.toHaveBeenCalled();
    expect(g.loadModel).not.toHaveBeenCalled();
    expect(plugin.prompt).toHaveBeenCalledWith({
      instructions: "Rules.",
      prompt: "Question?",
      options: { temperature: 0.2, maximumOutputTokens: SYSTEM_LLM_MAX_OUTPUT_TOKENS },
    });
    expect(await isSystemLlmAvailable()).toBe(true);
  });

  it("prefers instructions + userPrompt over the ChatML prompt for the built-in model", async () => {
    useMockedPlugin();
    plugin.systemAvailability.mockResolvedValue({ status: "available" });
    plugin.prompt.mockResolvedValue({ text: "ok" });
    const g = makeGguf();

    await createFallbackProvider(g.provider).complete([], {
      prompt: "<|im_start|>system\nx<|im_end|>",
      instructions: "Plain rules",
      userPrompt: "Plain prompt",
    });
    const sent = plugin.prompt.mock.calls[0]![0];
    expect(sent.instructions).toBe("Plain rules");
    expect(sent.prompt).toBe("Plain prompt");
  });

  it.each([
    ["unavailable", () => plugin.systemAvailability.mockResolvedValue({ status: "unavailable" })],
    ["notready", () => plugin.systemAvailability.mockResolvedValue({ status: "notready" })],
    [
      "prompt error",
      () => {
        plugin.systemAvailability.mockResolvedValue({ status: "available" });
        plugin.prompt.mockRejectedValue(codedError("LOCAL_LLM_RESPONSE_IN_PROGRESS"));
      },
    ],
    [
      "empty text",
      () => {
        plugin.systemAvailability.mockResolvedValue({ status: "available" });
        plugin.prompt.mockResolvedValue({ text: "   " });
      },
    ],
    [
      "availability error",
      () => plugin.systemAvailability.mockRejectedValue(new Error("bridge hiccup")),
    ],
  ])("falls back to GGUF when the built-in model is %s", async (_label, arrange) => {
    useMockedPlugin();
    arrange();
    const ready = mockEnsureReady();
    const g = makeGguf();

    const llm = createFallbackProvider(g.provider, { chatModelId: "smol", nCtx: 1024 });
    const res = await llm.completeDetailed([], {
      prompt: "<|im_start|>user\nq<|im_end|>",
      userPrompt: "q",
      instructions: "rules",
      maxTokens: 50,
    });

    expect(res).toEqual({ text: "GGUF answer.", engine: "llama-cpp-pro" });
    expect(ready).toHaveBeenCalledWith(g.provider, "smol", expect.objectContaining({ nCtx: 1024 }));
    // OS-only fields are stripped before GGUF.
    expect(g.complete).toHaveBeenCalledWith([], {
      prompt: "<|im_start|>user\nq<|im_end|>",
      maxTokens: 50,
    });
  });

  it("falls back to GGUF when the built-in model takes longer than 45 s", async () => {
    vi.useFakeTimers();
    useMockedPlugin();
    plugin.systemAvailability.mockResolvedValue({ status: "available" });
    plugin.prompt.mockReturnValue(new Promise(() => {}));
    mockEnsureReady();
    const g = makeGguf();

    const pending = createFallbackProvider(g.provider).completeDetailed([], { userPrompt: "q" });
    await vi.advanceTimersByTimeAsync(44_000);
    expect(g.complete).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_500);
    await expect(pending).resolves.toEqual({ text: "GGUF answer.", engine: "llama-cpp-pro" });
  });

  it("passes embedText and loadModel straight through to GGUF", async () => {
    useMockedPlugin();
    plugin.systemAvailability.mockResolvedValue({ status: "available" });
    const g = makeGguf();
    const llm = createFallbackProvider(g.provider);

    await expect(llm.embedText!("hello")).resolves.toEqual([0.1, 0.2]);
    await llm.loadModel({ modelPath: "/m/bge.gguf", embedding: true });
    expect(g.embedText).toHaveBeenCalledWith("hello");
    expect(g.loadModel).toHaveBeenCalledWith({ modelPath: "/m/bge.gguf", embedding: true });
    expect(plugin.prompt).not.toHaveBeenCalled();

    const noEmbed = createFallbackProvider({
      platform: "capacitor",
      loadModel: async () => undefined,
      complete: async () => "",
    });
    expect(noEmbed.embedText).toBeUndefined();
  });

  it("stops retrying the GGUF load after it fails once", async () => {
    useMockedPlugin();
    plugin.systemAvailability.mockResolvedValue({ status: "unavailable" });
    const ready = vi
      .spyOn(sessionMod, "ensureModelReady")
      .mockRejectedValue(new Error("Not enough memory"));
    const g = makeGguf();
    const llm = createFallbackProvider(g.provider);

    await expect(llm.complete([], { userPrompt: "a" })).rejects.toThrow("Not enough memory");
    await expect(llm.complete([], { userPrompt: "b" })).rejects.toThrow("Not enough memory");
    expect(ready).toHaveBeenCalledTimes(1);
    expect(llm.ggufLoadError?.message).toBe("Not enough memory");
  });
});

describe("getSystemLlmStatus / trySystemLlmComplete", () => {
  it("'downloadable' on Android starts the download once and does not block", async () => {
    useMockedPlugin();
    setPlatform("android");
    plugin.systemAvailability.mockResolvedValue({ status: "downloadable" });
    plugin.download.mockReturnValue(new Promise(() => {})); // never finishes
    mockEnsureReady();
    const g = makeGguf();
    const llm = createFallbackProvider(g.provider);

    await expect(llm.completeDetailed([], { userPrompt: "q" })).resolves.toEqual({
      text: "GGUF answer.",
      engine: "llama-cpp-pro",
    });

    // Re-check after the 30 s window: still downloadable, download not restarted.
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + 31_000);
    await llm.complete([], { userPrompt: "q2" });
    expect(plugin.systemAvailability).toHaveBeenCalledTimes(2);
    expect(plugin.download).toHaveBeenCalledTimes(1);
    expect(plugin.prompt).not.toHaveBeenCalled();
  });

  it("does not start a download on iOS", async () => {
    useMockedPlugin();
    setPlatform("ios");
    plugin.systemAvailability.mockResolvedValue({ status: "downloadable" });
    expect(await getSystemLlmStatus()).toBe("downloadable");
    expect(plugin.download).not.toHaveBeenCalled();
  });

  it("caches 'unsupported' for the session", async () => {
    useMockedPlugin();
    plugin.systemAvailability.mockRejectedValue(codedError("UNIMPLEMENTED"));
    expect(await getSystemLlmStatus()).toBe("unsupported");

    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + 10 * 60_000);
    expect(await getSystemLlmStatus()).toBe("unsupported");
    expect(await trySystemLlmComplete({ prompt: "q" })).toBeNull();
    expect(plugin.systemAvailability).toHaveBeenCalledTimes(1);
  });

  it.each(["UNAVAILABLE", "LOCAL_LLM_UNSUPPORTED_PLATFORM", "LOCAL_LLM_WEB_NOT_SUPPORTED"])(
    "treats %s as unsupported",
    async (code) => {
      useMockedPlugin();
      plugin.systemAvailability.mockRejectedValue(codedError(code));
      expect(await getSystemLlmStatus()).toBe("unsupported");
    },
  );

  it("caches 'available' and re-checks other results after 30 s", async () => {
    useMockedPlugin();
    plugin.systemAvailability.mockResolvedValueOnce({ status: "notready" });
    plugin.systemAvailability.mockResolvedValue({ status: "available" });
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);

    expect(await getSystemLlmStatus()).toBe("notready");
    clock.mockReturnValue(now + 29_000);
    expect(await getSystemLlmStatus()).toBe("notready");
    clock.mockReturnValue(now + 31_000);
    expect(await getSystemLlmStatus()).toBe("available");
    clock.mockReturnValue(now + 10 * 60_000);
    expect(await getSystemLlmStatus()).toBe("available");
    expect(plugin.systemAvailability).toHaveBeenCalledTimes(2);
  });

  it("treats an availability timeout as temporary", async () => {
    vi.useFakeTimers();
    useMockedPlugin();
    plugin.systemAvailability.mockReturnValue(new Promise(() => {}));
    const pending = getSystemLlmStatus();
    await vi.advanceTimersByTimeAsync(6_000);
    expect(await pending).toBe("error");
  });

  it("caps output tokens at 256 and keeps the prompt within ~4000 characters", async () => {
    useMockedPlugin();
    plugin.systemAvailability.mockResolvedValue({ status: "available" });
    plugin.prompt.mockResolvedValue({ text: "ok" });

    const long = "x".repeat(9000) + "QUESTION_AT_END";
    expect(await trySystemLlmComplete({ prompt: long, maxTokens: 4096 })).toBe("ok");
    const sent = plugin.prompt.mock.calls[0]![0];
    expect(sent.options.maximumOutputTokens).toBe(256);
    expect(sent.prompt.length).toBeLessThanOrEqual(SYSTEM_LLM_MAX_PROMPT_CHARS);
    expect(sent.prompt.endsWith("QUESTION_AT_END")).toBe(true);
  });

  it("never throws, even if the plugin throws synchronously", async () => {
    useMockedPlugin();
    plugin.systemAvailability.mockResolvedValue({ status: "available" });
    plugin.prompt.mockImplementation(() => {
      throw new Error("sync boom");
    });
    await expect(trySystemLlmComplete({ prompt: "q" })).resolves.toBeNull();
  });
});

describe("web / plugin not installed", () => {
  it("plugin not installed: unsupported, GGUF only", async () => {
    // No loader registered; the real package is not installed in this repo.
    mockEnsureReady();
    const g = makeGguf();
    expect(await getSystemLlmStatus()).toBe("unsupported");
    const res = await createFallbackProvider(g.provider).completeDetailed([], { userPrompt: "q" });
    expect(res.engine).toBe("llama-cpp-pro");
    expect(plugin.systemAvailability).not.toHaveBeenCalled();
  });

  it("web: plugin web stub throws LOCAL_LLM_WEB_NOT_SUPPORTED, GGUF only", async () => {
    useMockedPlugin();
    setPlatform("web");
    plugin.systemAvailability.mockRejectedValue(codedError("LOCAL_LLM_WEB_NOT_SUPPORTED"));
    mockEnsureReady();
    const g = makeGguf();
    const llm = createFallbackProvider(g.provider);

    expect((await llm.completeDetailed([], { userPrompt: "q" })).engine).toBe("llama-cpp-pro");
    expect((await llm.completeDetailed([], { userPrompt: "q" })).engine).toBe("llama-cpp-pro");
    expect(plugin.systemAvailability).toHaveBeenCalledTimes(1);
    expect(plugin.prompt).not.toHaveBeenCalled();
  });
});

describe("answerStudyQuestion engine", () => {
  async function ask(onStatus?: (m: string) => void) {
    vi.spyOn(replyMod, "extractStudyReplyFromContext").mockReturnValue(null);
    const g = makeGguf();
    g.complete.mockResolvedValue("Zinc displaces copper ions from copper sulfate.");
    const result = await answerStudyQuestion({
      doc: makeDoc(),
      query: "zinc copper sulfate",
      provider: g.provider,
      useVectors: false,
      pipeline: { minLexicalOverlap: 0.1, nPredict: 400 },
      onStatus,
    });
    return { result, g };
  }

  it.each([
    ["android", "gemini-nano"],
    ["ios", "apple-intelligence"],
  ] as const)("%s built-in model → engine %s, no GGUF load", async (platform, engine) => {
    useMockedPlugin();
    setPlatform(platform);
    plugin.systemAvailability.mockResolvedValue({ status: "available" });
    plugin.prompt.mockResolvedValue({ text: "Zinc displaces copper from copper sulfate." });
    const ready = mockEnsureReady();
    const statuses: string[] = [];

    const { result, g } = await ask((m) => statuses.push(m));

    expect(result.mode).toBe("generative");
    expect(result.engine).toBe(engine);
    expect(result.text).toContain("Zinc displaces copper");
    expect(ready).not.toHaveBeenCalled();
    expect(g.complete).not.toHaveBeenCalled();
    expect(statuses).not.toContain("Loading chat model…");

    const sent = plugin.prompt.mock.calls[0]![0];
    expect(sent.instructions).toBe(replyMod.STUDY_CHAT_RAG_SYSTEM_RULES);
    expect(sent.prompt).not.toMatch(/<\|im_start\|>/);
    expect(sent.prompt).toContain("[1] Zinc metal displaces copper ions");
    expect(sent.prompt).toContain("Question: zinc copper sulfate");
    expect(sent.options.maximumOutputTokens).toBe(256);
  });

  it("built-in model unavailable → engine llama-cpp-pro with the ChatML prompt", async () => {
    useMockedPlugin();
    plugin.systemAvailability.mockResolvedValue({ status: "unavailable" });
    const ready = mockEnsureReady();
    const statuses: string[] = [];

    const { result, g } = await ask((m) => statuses.push(m));

    expect(result.mode).toBe("generative");
    expect(result.engine).toBe("llama-cpp-pro");
    expect(ready).toHaveBeenCalledTimes(1);
    expect(statuses).toContain("Loading chat model…");
    const opts = g.complete.mock.calls[0]![1] as Record<string, unknown>;
    expect(String(opts.prompt)).toMatch(/^<\|im_start\|>system/);
    expect(opts).not.toHaveProperty("userPrompt");
    expect(opts.maxTokens).toBe(400);
  });

  it("extractive replies have no engine", async () => {
    useMockedPlugin();
    plugin.systemAvailability.mockResolvedValue({ status: "available" });
    const result = await answerStudyQuestion({
      doc: makeDoc(),
      query: "zinc copper sulfate",
      provider: makeGguf().provider,
      useVectors: false,
      pipeline: { minLexicalOverlap: 0.1 },
    });
    expect(result.mode).toBe("extractive");
    expect(result.engine).toBeUndefined();
    expect(plugin.prompt).not.toHaveBeenCalled();
  });
});

describe("buildStudyRagPlainPrompt", () => {
  it("applies per-passage limits [900, 600, 500, 400, 300] and stays ≤ 4000 chars", () => {
    // Fill characters that never occur in the prompt's fixed text.
    const fill = ["@", "%", "~", "&", "=", "#"];
    const snippets = fill.map((c) => c.repeat(2000));
    const { instructions, prompt } = replyMod.buildStudyRagPlainPrompt("what?", snippets);
    expect(instructions).toBe(replyMod.STUDY_CHAT_RAG_SYSTEM_RULES);
    expect(prompt.length).toBeLessThanOrEqual(4000);
    const lens = fill.slice(0, 5).map((c) => prompt.split(c).length - 1);
    expect(lens).toEqual([900, 600, 500, 400, 300]);
    expect(prompt).not.toContain("#");
    expect(prompt.endsWith("Question: what?")).toBe(true);
  });
});

describe("call sites skip GGUF when the built-in model answers", () => {
  beforeEach(() => {
    useMockedPlugin();
    plugin.systemAvailability.mockResolvedValue({ status: "available" });
  });

  it("llmPlainToLatex", async () => {
    plugin.prompt.mockResolvedValue({ text: "$x^{2}$" });
    const ready = mockEnsureReady();
    const g = makeGguf();
    const out = await llmPlainToLatex("x2", g.provider, { loadModelIfNeeded: true });
    expect(out).toContain("x^{2}");
    expect(ready).not.toHaveBeenCalled();
    expect(g.complete).not.toHaveBeenCalled();
  });

  it("llmPlainToMhchem", async () => {
    plugin.prompt.mockResolvedValue({ text: "\\ce{Zn + Cu^2+ -> Zn^2+ + Cu}" });
    const ready = mockEnsureReady();
    const g = makeGguf();
    const out = await llmPlainToMhchem("Zn + Cu2+ -> Zn2+ + Cu", g.provider, {
      loadModelIfNeeded: true,
    });
    expect(out).toContain("\\ce{");
    expect(ready).not.toHaveBeenCalled();
    expect(g.complete).not.toHaveBeenCalled();
  });

  it("llmPlainToLatex falls back and loads GGUF only when loadModelIfNeeded", async () => {
    plugin.systemAvailability.mockResolvedValue({ status: "unavailable" });
    const ready = mockEnsureReady();
    const g = makeGguf();
    g.complete.mockResolvedValue("$y$");
    await llmPlainToLatex("y", g.provider, {});
    expect(ready).not.toHaveBeenCalled();
    expect(g.complete).toHaveBeenCalledTimes(1);
    await llmPlainToLatex("y", g.provider, { loadModelIfNeeded: true, modelId: "smol" });
    expect(ready).toHaveBeenCalledWith(g.provider, "smol", expect.anything());
  });
});

describe("wrapping createHybridCapacitorProvider()", () => {
  const CHATML =
    "<|im_start|>system\nrules<|im_end|>\n<|im_start|>user\nq<|im_end|>\n<|im_start|>assistant\n";

  // The hybrid entry registers the plugin loader itself; no setSystemLlmPlugin needed.
  const hybridWith = (g: ReturnType<typeof makeGguf>) =>
    createHybridCapacitorProvider({ gguf: g.provider });

  it("OS model hangs: falls back to the hybrid's GGUF after 45 s, OS tried once", async () => {
    setPlatform("ios");
    plugin.systemAvailability.mockResolvedValue({ status: "available" });
    plugin.prompt.mockReturnValue(new Promise(() => {}));
    const ready = mockEnsureReady();
    const g = makeGguf();
    const hybrid = await hybridWith(g);

    vi.useFakeTimers();
    let settled: unknown = "pending";
    void createFallbackProvider(hybrid)
      .completeDetailed([], { prompt: CHATML, instructions: "rules", userPrompt: "q" })
      .then((r) => {
        settled = r;
      });
    await vi.advanceTimersByTimeAsync(46_000);

    expect(settled).toEqual({ text: "GGUF answer.", engine: "llama-cpp-pro" });
    expect(plugin.prompt).toHaveBeenCalledTimes(1);
    expect(plugin.prompt.mock.calls[0]![0].prompt).toBe("q");
    // GGUF loads on the hybrid's GGUF side, not through the hybrid's OS path.
    expect(ready).toHaveBeenCalledWith(g.provider, expect.anything(), expect.anything());
  });

  it("OS model errors: GGUF answers, OS not retried with the ChatML prompt", async () => {
    setPlatform("ios");
    plugin.systemAvailability.mockResolvedValue({ status: "available" });
    plugin.prompt.mockRejectedValue(codedError("LOCAL_LLM_UNKNOWN_ERROR"));
    mockEnsureReady();
    const g = makeGguf();
    const hybrid = await hybridWith(g);

    const res = await createFallbackProvider(hybrid).completeDetailed([], {
      prompt: CHATML,
      instructions: "rules",
      userPrompt: "q",
    });
    expect(res).toEqual({ text: "GGUF answer.", engine: "llama-cpp-pro" });
    expect(plugin.prompt).toHaveBeenCalledTimes(1);
    expect(g.complete).toHaveBeenCalledWith([], { prompt: CHATML });
  });

  it("OS model available: answerStudyQuestion uses it, GGUF untouched", async () => {
    setPlatform("android");
    plugin.systemAvailability.mockResolvedValue({ status: "available" });
    plugin.prompt.mockResolvedValue({ text: "Zinc displaces copper from copper sulfate." });
    vi.spyOn(replyMod, "extractStudyReplyFromContext").mockReturnValue(null);
    const ready = mockEnsureReady();
    const g = makeGguf();
    const hybrid = await hybridWith(g);

    const result = await answerStudyQuestion({
      doc: makeDoc(),
      query: "zinc copper sulfate",
      provider: hybrid,
      useVectors: false,
      pipeline: { minLexicalOverlap: 0.1 },
    });
    expect(result.engine).toBe("gemini-nano");
    expect(plugin.prompt).toHaveBeenCalledTimes(1);
    expect(ready).not.toHaveBeenCalled();
    expect(g.complete).not.toHaveBeenCalled();
  });

  it("Android 'downloadable': creating the hybrid doesn't wait, one download total", async () => {
    setPlatform("android");
    plugin.systemAvailability.mockResolvedValue({ status: "downloadable" });
    plugin.download.mockReturnValue(new Promise(() => {})); // never finishes
    mockEnsureReady();
    const g = makeGguf();

    vi.useFakeTimers();
    let hybrid: Awaited<ReturnType<typeof createHybridCapacitorProvider>> | null = null;
    void createHybridCapacitorProvider({ gguf: g.provider }).then((h) => {
      hybrid = h;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(hybrid).not.toBeNull();
    expect(hybrid!.skipChatGgufDownload).toBe(false);

    // Direct hybrid calls and wrapped calls both reply via GGUF meanwhile.
    expect(await hybrid!.complete([], { prompt: CHATML })).toBe("GGUF answer.");
    const res = await createFallbackProvider(hybrid!).completeDetailed([], {
      prompt: CHATML,
      userPrompt: "q",
    });
    expect(res.engine).toBe("llama-cpp-pro");
    expect(plugin.download).toHaveBeenCalledTimes(1);
  });
});
