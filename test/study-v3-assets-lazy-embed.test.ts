import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { packStudyPkc, unpackStudyPkc } from "../src/pkc/pack-study.js";
import { isPkcMagicV2, PKC_MAGIC_V2 } from "../src/pkc/pack.js";
import { PKC_STUDY_VERSION, type PkcStudyDocument } from "../src/pkc/study-types.js";
import { assetToDataUrl, pkcAssetRef } from "../src/pkc/study-assets.js";
import {
  clearStudyVectorIndexCache,
  retrieveStudyContext,
} from "../src/pkc/study-chat/retrieve.js";
import {
  clearDefaultStudyEmbeddingCache,
  fingerprintStudyCorpus,
} from "../src/pkc/study-chat/embed-chunks.js";
import * as sessionMod from "../src/inference/model-session.js";
import type { GgufInferenceProvider } from "../src/inference/types.js";

function tinyPng(): Uint8Array {
  return Uint8Array.from(
    atob(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    ),
    (c) => c.charCodeAt(0),
  );
}

function studyDoc(partial: Partial<PkcStudyDocument> = {}): PkcStudyDocument {
  const png = tinyPng();
  return {
    version: PKC_STUDY_VERSION,
    title: partial.title ?? "Study",
    source: partial.source ?? "a.pdf",
    createdAt: partial.createdAt ?? "2026-01-01T00:00:00.000Z",
    markdown: partial.markdown ?? `![fig](${pkcAssetRef("img-1")})`,
    blocks: partial.blocks ?? [
      {
        id: "img-1-block",
        page: 0,
        kind: "image",
        content: "figure",
        assetId: "img-1",
        bbox: { x: 0, y: 0, w: 1, h: 1 },
      },
    ],
    chunks: partial.chunks ?? [
      {
        chunkId: "c1",
        blockId: "img-1-block",
        page: 0,
        kind: "image",
        text: "zinc anode copper cathode",
      },
    ],
    flashCards: partial.flashCards ?? [],
    mcqs: partial.mcqs ?? [],
    assets: partial.assets ?? [{ id: "img-1", mimeType: "image/png", data: png }],
    games: partial.games ?? [],
    models: partial.models ?? { chat: null },
    stats: partial.stats ?? {
      blockCount: 1,
      chunkCount: 1,
      assetCount: 1,
      flashCardCount: 0,
      mcqCount: 0,
      gameCount: 0,
    },
  };
}

describe("Study PKC v3 container", () => {
  it("round-trips packStudyPkc/unpackStudyPkc with raw assets", () => {
    const doc = studyDoc();
    const bytes = packStudyPkc(doc);
    expect(isPkcMagicV2(bytes)).toBe(true);
    expect(bytes[3]).toBe(PKC_MAGIC_V2[3]);

    const out = unpackStudyPkc(bytes);
    expect(out.version).toBe(3);
    expect(out.assets).toHaveLength(1);
    expect(Array.from(out.assets[0]!.data)).toEqual(Array.from(doc.assets[0]!.data));
    expect(out.markdown).toContain("pkc-asset:img-1");
    expect(out.markdown).not.toMatch(/data:image\//);
    expect(out.chunks[0]).not.toHaveProperty("embedding");
    expect(out.stats.assetCount).toBe(1);
  });

  it("rejects legacy study version in catalog", () => {
    const doc = studyDoc();
    const bad = { ...doc, version: 2 as unknown as 3 };
    expect(() => packStudyPkc(bad as PkcStudyDocument)).toThrow(/Unsupported study PKC version/);
  });
});

describe("lazy corpus embeddings", () => {
  beforeEach(() => {
    clearStudyVectorIndexCache();
    clearDefaultStudyEmbeddingCache();
    vi.spyOn(sessionMod, "ensureEmbeddingModelReady").mockResolvedValue({
      modelId: "bge",
      path: "/tmp/bge.gguf",
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("embeds corpus on first retrieve and hits cache on second", async () => {
    let embedCalls = 0;
    const provider: GgufInferenceProvider = {
      async complete() {
        return "";
      },
      async embedText(text: string) {
        embedCalls += 1;
        const v = [text.length, text.charCodeAt(0) || 0, text.charCodeAt(1) || 0, 1];
        const norm = Math.hypot(...v) || 1;
        return v.map((x) => x / norm);
      },
    };

    const doc = studyDoc({
      chunks: [
        { chunkId: "a", blockId: "b", page: 0, kind: "text", text: "zinc electrode reaction" },
        { chunkId: "b", blockId: "b", page: 0, kind: "text", text: "copper cathode reduction" },
      ],
      assets: [],
      blocks: [],
      markdown: "zinc electrode reaction",
    });

    const first = await retrieveStudyContext(doc, "zinc electrode", {
      provider,
      useVectors: true,
      pipeline: { embeddingDimensions: 4, minVectorScore: 0, minLexicalOverlap: 0 },
    });
    expect(embedCalls).toBeGreaterThanOrEqual(2);
    expect(first.embeddingsFromCache).toBe(false);

    const callsAfterFirst = embedCalls;
    const second = await retrieveStudyContext(doc, "copper cathode", {
      provider,
      useVectors: true,
      pipeline: { embeddingDimensions: 4, minVectorScore: 0, minLexicalOverlap: 0 },
    });
    expect(second.embeddingsFromCache).toBe(true);
    expect(embedCalls - callsAfterFirst).toBe(1);
    expect(fingerprintStudyCorpus(doc.chunks)).toMatch(/^[0-9a-f]{8}$/);
  });

  it("isolates cache by content fingerprint", async () => {
    const provider: GgufInferenceProvider = {
      async complete() {
        return "";
      },
      async embedText() {
        return [1, 0, 0, 0];
      },
    };
    const a = studyDoc({
      chunks: [{ chunkId: "a", blockId: "b", page: 0, kind: "text", text: "alpha text" }],
      assets: [],
      blocks: [],
    });
    const b = studyDoc({
      chunks: [{ chunkId: "a", blockId: "b", page: 0, kind: "text", text: "beta text" }],
      assets: [],
      blocks: [],
    });
    expect(fingerprintStudyCorpus(a.chunks)).not.toBe(fingerprintStudyCorpus(b.chunks));

    await retrieveStudyContext(a, "alpha", {
      provider,
      pipeline: { embeddingDimensions: 4, minVectorScore: 0, minLexicalOverlap: 0 },
    });
    const r = await retrieveStudyContext(b, "beta", {
      provider,
      pipeline: { embeddingDimensions: 4, minVectorScore: 0, minLexicalOverlap: 0 },
    });
    expect(r.embeddingsFromCache).toBe(false);
  });

  it("does not embed when useVectors is false", async () => {
    let embeds = 0;
    const provider: GgufInferenceProvider = {
      async complete() {
        return "";
      },
      async embedText() {
        embeds += 1;
        return [1, 0, 0, 0];
      },
    };
    const doc = studyDoc({
      chunks: [{ chunkId: "a", blockId: "b", page: 0, kind: "text", text: "electrochemical cell zinc" }],
      assets: [],
      blocks: [],
    });
    await retrieveStudyContext(doc, "zinc", {
      provider,
      useVectors: false,
      pipeline: { minLexicalOverlap: 0, minVectorScore: 0 },
    });
    expect(embeds).toBe(0);
  });
});

describe("asset helpers", () => {
  it("round-trips asset to data URL", () => {
    const png = tinyPng();
    const url = assetToDataUrl({ id: "x", mimeType: "image/png", data: png });
    expect(url.startsWith("data:image/png;base64,")).toBe(true);
  });
});
