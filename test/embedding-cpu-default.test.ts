import { afterEach, describe, expect, it, vi } from "vitest";
import { ensureEmbeddingModelReady } from "../src/inference/model-session.js";
import * as downloadMod from "../src/inference/download-model.js";
import { DEFAULT_OFFLINE_MODEL_ID } from "../src/inference/model-catalog.js";
import type { GgufInferenceProvider, LoadModelOptions } from "../src/inference/types.js";

function fakeProvider(captured: LoadModelOptions[]): GgufInferenceProvider {
  return {
    platform: "capacitor",
    async loadModel(opts: LoadModelOptions) {
      captured.push(opts);
    },
    async complete() {
      return "";
    },
    async embedText() {
      return [0, 0, 0];
    },
  } as unknown as GgufInferenceProvider;
}

describe("ensureEmbeddingModelReady GPU offload", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("loads the embedding model on CPU (nGpuLayers=0) by default", async () => {
    vi.spyOn(downloadMod, "getModelLocalPath").mockResolvedValue("/tmp/bge.gguf");
    const captured: LoadModelOptions[] = [];

    await ensureEmbeddingModelReady(fakeProvider(captured), DEFAULT_OFFLINE_MODEL_ID);

    expect(captured).toHaveLength(1);
    expect(captured[0]?.embedding).toBe(true);
    expect(captured[0]?.nGpuLayers).toBe(0);
  });

  it("honors an explicit nGpuLayers override", async () => {
    vi.spyOn(downloadMod, "getModelLocalPath").mockResolvedValue("/tmp/bge.gguf");
    const captured: LoadModelOptions[] = [];

    await ensureEmbeddingModelReady(fakeProvider(captured), DEFAULT_OFFLINE_MODEL_ID, {
      nGpuLayers: 99,
    });

    expect(captured[0]?.nGpuLayers).toBe(99);
  });
});
