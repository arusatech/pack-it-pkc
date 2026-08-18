import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createHybridCapacitorProvider,
  splitLocalLlmPrompt,
  type LocalLlmPlugin,
} from "../src/inference/hybrid-capacitor-provider.js";
import { ensureModelReady, clearLoadedModelId } from "../src/inference/model-session.js";
import { SYSTEM_LOCAL_LLM_CHAT_ID, type GgufInferenceProvider, type LoadModelOptions } from "../src/inference/types.js";
import * as downloadMod from "../src/inference/download-model.js";

function fakeGguf(opts?: {
  complete?: () => Promise<string>;
  embed?: () => Promise<number[]>;
}): GgufInferenceProvider & { loads: LoadModelOptions[]; completes: number } {
  const loads: LoadModelOptions[] = [];
  const state = { completes: 0, loads };
  const provider: GgufInferenceProvider & { loads: LoadModelOptions[]; completes: number } = {
    platform: "capacitor",
    loads,
    get completes() {
      return state.completes;
    },
    async loadModel(o) {
      loads.push(o);
    },
    async complete() {
      state.completes += 1;
      if (opts?.complete) return opts.complete();
      return "gguf-reply";
    },
    async embedText() {
      if (opts?.embed) return opts.embed();
      return [0.1, 0.2, 0.3];
    },
  };
  return provider;
}

function fakeLocal(status: "available" | "unavailable" | "downloadable", promptImpl?: () => Promise<string>): LocalLlmPlugin & {
  prompts: number;
} {
  const state = { prompts: 0, status };
  return {
    get prompts() {
      return state.prompts;
    },
    async systemAvailability() {
      return { status: state.status };
    },
    async download() {
      state.status = "available";
    },
    async prompt() {
      state.prompts += 1;
      if (promptImpl) return { text: await promptImpl() };
      return { text: "local-reply" };
    },
    async endSession() {},
    async warmup() {},
  };
}

describe("splitLocalLlmPrompt", () => {
  it("uses options.prompt for RAG ChatML blobs", () => {
    const { instructions, prompt } = splitLocalLlmPrompt([], { prompt: "<|im_start|>user\nQ" });
    expect(instructions).toBeUndefined();
    expect(prompt).toContain("Q");
  });

  it("maps system messages to instructions", () => {
    const { instructions, prompt } = splitLocalLlmPrompt([
      { role: "system", content: "Be brief." },
      { role: "user", content: "Hi" },
    ]);
    expect(instructions).toBe("Be brief.");
    expect(prompt).toBe("Hi");
  });
});

describe("createHybridCapacitorProvider", () => {
  afterEach(() => {
    clearLoadedModelId();
    vi.restoreAllMocks();
  });

  it("routes complete() to Local LLM when available and does not load GGUF", async () => {
    const local = fakeLocal("available");
    const gguf = fakeGguf();
    const hybrid = await createHybridCapacitorProvider({ localLlm: local, gguf });
    expect(hybrid.skipChatGgufDownload).toBe(true);

    const text = await hybrid.complete([{ role: "user", content: "Hello" }]);
    expect(text).toBe("local-reply");
    expect(local.prompts).toBe(1);
    expect(gguf.completes).toBe(0);
    expect(gguf.loads).toHaveLength(0);
  });

  it("falls back to GGUF chat when Local LLM is unavailable", async () => {
    const local = fakeLocal("unavailable");
    const gguf = fakeGguf();
    const hybrid = await createHybridCapacitorProvider({ localLlm: local, gguf });
    expect(hybrid.skipChatGgufDownload).toBe(false);

    const text = await hybrid.complete([{ role: "user", content: "Hello" }]);
    expect(text).toBe("gguf-reply");
    expect(local.prompts).toBe(0);
    expect(gguf.completes).toBe(1);
  });

  it("falls back to GGUF when Local LLM prompt throws", async () => {
    const local = fakeLocal("available", async () => {
      throw new Error("BUSY");
    });
    const gguf = fakeGguf();
    const hybrid = await createHybridCapacitorProvider({ localLlm: local, gguf });

    const text = await hybrid.complete([{ role: "user", content: "Hello" }]);
    expect(text).toBe("gguf-reply");
    expect(gguf.completes).toBe(1);
  });

  it("always embeds via GGUF", async () => {
    const local = fakeLocal("available");
    const gguf = fakeGguf();
    const hybrid = await createHybridCapacitorProvider({ localLlm: local, gguf });

    const vec = await hybrid.embedText("chunk");
    expect(vec).toEqual([0.1, 0.2, 0.3]);
    expect(local.prompts).toBe(0);
  });

  it("ensureModelReady skips SmolLM download when the system LLM is ready", async () => {
    const downloadSpy = vi.spyOn(downloadMod, "downloadModel");
    const local = fakeLocal("available");
    const gguf = fakeGguf();
    const hybrid = await createHybridCapacitorProvider({ localLlm: local, gguf });

    const result = await ensureModelReady(hybrid);
    expect(result.modelId).toBe(SYSTEM_LOCAL_LLM_CHAT_ID);
    expect(result.path).toBe("");
    expect(downloadSpy).not.toHaveBeenCalled();
  });
});
