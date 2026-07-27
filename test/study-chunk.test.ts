import { describe, expect, it } from "vitest";
import {
  chunkStudyBlocks,
  estimateTokenCount,
  packSentencesIntoChunks,
  textsForStudyBlock,
  STUDY_CHUNK_OVERLAP_TOKENS,
  STUDY_CHUNK_SIZE_TOKENS,
} from "../src/pkc/study-chunk.js";
import { toStudyBlock } from "../src/pkc/study-from-blocks.js";
import { resolveStudyChatImages } from "../src/pkc/study-chat/images.js";
import {
  STUDY_RAG_FUSE_TOP_K,
  STUDY_RAG_TEMPERATURE,
  STUDY_RAG_VECTOR_TOP_K,
  USEARCH_CONNECTIVITY,
} from "../src/pkc/study-rag-config.js";
import type { PkcStudyDocument, StudyBlock } from "../src/pkc/study-types.js";
import { PKC_STUDY_VERSION } from "../src/pkc/study-types.js";
import type { PdfImageBlock, PdfTableBlock } from "../src/pdf/pdf-block-types.js";

describe("packSentencesIntoChunks", () => {
  it("uses 512-token windows with 64-token overlap", () => {
    expect(STUDY_CHUNK_SIZE_TOKENS).toBe(512);
    expect(STUDY_CHUNK_OVERLAP_TOKENS).toBe(64);

    const sentences = Array.from({ length: 12 }, (_, i) =>
      `Sentence number ${i + 1} about electrochemistry and galvanic cells. `.repeat(8).trim(),
    );
    const chunks = packSentencesIntoChunks(sentences, 512, 64);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) {
      expect(estimateTokenCount(c)).toBeLessThanOrEqual(512 + 40);
    }
    if (chunks.length >= 2) {
      const aWords = new Set(chunks[0]!.split(/\s+/).slice(-20));
      const bWords = chunks[1]!.split(/\s+/).slice(0, 40);
      expect(bWords.some((w) => aWords.has(w))).toBe(true);
    }
  });
});

describe("Smol RAG defaults", () => {
  it("keeps retrieval Top_K and generation conservative for small n_ctx", () => {
    expect(STUDY_RAG_VECTOR_TOP_K).toBe(8);
    expect(STUDY_RAG_FUSE_TOP_K).toBe(3);
    expect(STUDY_RAG_TEMPERATURE).toBe(0.1);
    expect(USEARCH_CONNECTIVITY).toBe(16);
  });
});

const bbox = { x: 0, y: 0, w: 10, h: 10 };

describe("textsForStudyBlock + chunkStudyBlocks (all kinds → RAG)", () => {
  it("indexes image ocrText only (never content Image labels)", () => {
    const image: StudyBlock = {
      id: "img1",
      page: 0,
      kind: "image",
      title: "Galvanic cell",
      content: "Image (p1-b3)\n\nZn | Zn2+ || Cu2+ | Cu",
      ocrText: "Zn | Zn2+ || Cu2+ | Cu",
      assetId: "asset-img1",
      bbox,
    };
    const texts = textsForStudyBlock(image);
    expect(texts).toEqual(["Zn | Zn2+ || Cu2+ | Cu"]);
    expect(texts.join(" ")).not.toMatch(/Image\s*\(/);

    const chunks = chunkStudyBlocks([image]);
    expect(chunks.length).toBeGreaterThan(0);
    expect(chunks.every((c) => c.kind === "image" && c.blockId === "img1")).toBe(true);
    expect(chunks.some((c) => /Zn/.test(c.text))).toBe(true);
    expect(chunks.every((c) => !/Image\s*\(/.test(c.text))).toBe(true);
  });

  it("skips image blocks with empty ocrText", () => {
    const image: StudyBlock = {
      id: "img-empty",
      page: 0,
      kind: "image",
      content: "Image (p1-b9)\n\ncaption only",
      assetId: "asset-x",
      bbox,
    };
    expect(textsForStudyBlock(image)).toEqual([]);
    expect(chunkStudyBlocks([image])).toEqual([]);
  });

  it("indexes formula content only (not title)", () => {
    const formula: StudyBlock = {
      id: "f1",
      page: 0,
      kind: "formula",
      title: "Water",
      content: "H2O",
      bbox,
    };
    expect(textsForStudyBlock(formula)).toEqual(["H2O"]);
  });

  it("indexes qa, math, formula, and table text", () => {
    const blocks: StudyBlock[] = [
      {
        id: "qa1",
        page: 0,
        kind: "qa",
        content: "",
        question: "What is a galvanic cell?",
        answer: "A cell that converts chemical energy to electrical energy.",
        bbox,
      },
      {
        id: "math1",
        page: 0,
        kind: "math",
        content: "E = E^\\circ - \\frac{RT}{nF}\\ln Q",
        bbox,
      },
      {
        id: "f1",
        page: 0,
        kind: "formula",
        title: "Water",
        content: "H2O",
        bbox,
      },
      {
        id: "t1",
        page: 0,
        kind: "table",
        content: "| Metal | E° |\n| Zn | -0.76 |",
        bbox,
      },
    ];
    const chunks = chunkStudyBlocks(blocks);
    const qaTexts = chunks.filter((c) => c.blockId === "qa1").map((c) => c.text).join("\n");
    expect(qaTexts).toMatch(/galvanic/i);
    expect(qaTexts).toMatch(/chemical energy/i);
    expect(chunks.some((c) => c.blockId === "math1" && c.text.includes("E = E"))).toBe(true);
    expect(chunks.some((c) => c.blockId === "f1" && /H2O/.test(c.text))).toBe(true);
    expect(chunks.some((c) => c.blockId === "t1" && /Metal/.test(c.text))).toBe(true);
  });

  it("indexes future/unknown kinds via content fallback", () => {
    const mystery = {
      id: "x1",
      page: 0,
      kind: "text",
      content: "Future block body with enough characters for indexing.",
      bbox,
    } as StudyBlock;
    // Simulate a new kind string that still carries content (default branch).
    (mystery as { kind: string }).kind = "callout";
    const chunks = chunkStudyBlocks([mystery]);
    expect(chunks.length).toBeGreaterThan(0);
    expect(chunks[0]!.text).toMatch(/Future block/);
  });
});

describe("toStudyBlock maps OCR and table rows", () => {
  it("merges image ocrText into StudyBlock for RAG", () => {
    const pdfImage: PdfImageBlock = {
      id: "p0-b1",
      type: "image",
      page: 0,
      bbox,
      content: "Figure caption",
      title: "Cell diagram",
      width: 100,
      height: 80,
      dataUrl: "data:image/webp;base64,xxx",
      ocrText: "Anode Zinc cathode Copper",
    };
    const study = toStudyBlock(pdfImage);
    expect(study.kind).toBe("image");
    expect(study.assetId).toBeUndefined(); // no assets collector passed
    expect(study.ocrText).toMatch(/Anode Zinc/);
    expect(study.content).toMatch(/Figure caption/);
    expect(study.content).toMatch(/Anode Zinc/);
    // Indexing uses ocrText only (not content/title).
    expect(textsForStudyBlock(study)).toEqual(["Anode Zinc cathode Copper"]);

    const assets: import("../src/pkc/study-types.js").StudyAsset[] = [];
    const byHash = new Map<string, string>();
    const withAsset = toStudyBlock(pdfImage, assets, byHash);
    expect(withAsset.assetId).toBeTruthy();
    expect(assets).toHaveLength(1);
    expect(assets[0]!.mimeType).toMatch(/^image\//);
  });

  it("fills table content from rows when content empty", () => {
    const pdfTable: PdfTableBlock = {
      id: "p0-t1",
      type: "table",
      page: 0,
      bbox,
      content: "",
      rows: [
        ["Ion", "Potential"],
        ["Zn2+", "-0.76"],
      ],
    };
    const study = toStudyBlock(pdfTable);
    expect(study.kind).toBe("table");
    expect(study.content).toMatch(/Potential/);
    expect(chunkStudyBlocks([study]).length).toBeGreaterThan(0);
  });
});

describe("resolveStudyChatImages attaches by OCR overlap", () => {
  it("attaches the figure when passage overlaps ocrText", () => {
    const pngA = new TextEncoder().encode("AAA");
    const pngB = new TextEncoder().encode("BBB");
    const doc: PkcStudyDocument = {
      version: PKC_STUDY_VERSION,
      title: "t",
      source: "s",
      createdAt: "2026-01-01T00:00:00.000Z",
      markdown: "",
      blocks: [
        {
          id: "img-a",
          page: 0,
          kind: "image",
          content: "Image (img-a)\n\nZn anode diagram",
          ocrText: "Fig. 2.1: Daniell cell having electrodes of zinc and copper",
          assetId: "a1",
          bbox,
        },
        {
          id: "img-b",
          page: 0,
          kind: "image",
          content: "Image (img-b)\n\nunrelated",
          ocrText: "Salt bridge cathode anode when voltage is applied",
          assetId: "b1",
          bbox,
        },
      ],
      chunks: [
        {
          chunkId: "text_c0",
          blockId: "t1",
          page: 0,
          kind: "text",
          text: "See Fig. 2.1: Daniell cell having electrodes of zinc and copper dipping in solutions.",
        },
      ],
      flashCards: [],
      mcqs: [],
      assets: [
        { id: "a1", mimeType: "image/png", data: pngA },
        { id: "b1", mimeType: "image/png", data: pngB },
      ],
      games: [],
      models: { chat: null },
      stats: {
        blockCount: 2,
        chunkCount: 1,
        assetCount: 2,
        flashCardCount: 0,
        mcqCount: 0,
        gameCount: 0,
      },
    };

    const passage =
      "See Fig. 2.1: Daniell cell having electrodes of zinc and copper dipping in solutions.";
    const images = resolveStudyChatImages(
      doc,
      [{ chunkId: "text_c0", text: passage, score: 0.9 }],
      3,
      passage,
    );
    expect(images).toHaveLength(1);
    expect(images[0]!.blockId).toBe("img-a");
    expect(images[0]!.src).toContain("base64");
  });

  it("does not attach unrelated same-page figures without OCR overlap", () => {
    const pngA = new TextEncoder().encode("AAA");
    const pngB = new TextEncoder().encode("BBB");
    const doc: PkcStudyDocument = {
      version: PKC_STUDY_VERSION,
      title: "t",
      source: "s",
      createdAt: "2026-01-01T00:00:00.000Z",
      markdown: "",
      blocks: [
        {
          id: "img-a",
          page: 1,
          kind: "image",
          content: "Image (p1-b3)",
          ocrText: "Fig. 2.1: Daniell cell having electrodes of zinc and copper",
          assetId: "a1",
          bbox,
        },
        {
          id: "img-b",
          page: 1,
          kind: "image",
          content: "Image (p1-b4)",
          ocrText: "When E_ext is less than 1.1 V electrons flow from Zn to Cu",
          assetId: "b1",
          bbox,
        },
      ],
      chunks: [
        {
          chunkId: "text_c0",
          blockId: "t1",
          page: 1,
          kind: "text",
          text: "A galvanic cell converts chemical energy into electrical energy without showing a figure caption.",
        },
        {
          chunkId: "img-b_c0",
          blockId: "img-b",
          page: 1,
          kind: "image",
          text: "When E_ext is less than 1.1 V electrons flow from Zn to Cu",
        },
      ],
      flashCards: [],
      mcqs: [],
      assets: [
        { id: "a1", mimeType: "image/png", data: pngA },
        { id: "b1", mimeType: "image/png", data: pngB },
      ],
      games: [],
      models: { chat: null },
      stats: {
        blockCount: 2,
        chunkCount: 2,
        assetCount: 2,
        flashCardCount: 0,
        mcqCount: 0,
        gameCount: 0,
      },
    };

    const passage =
      "A galvanic cell converts chemical energy into electrical energy without showing a figure caption.";
    // Image chunk is ranked (would previously self-match) — must NOT attach without passage overlap.
    const images = resolveStudyChatImages(
      doc,
      [
        { chunkId: "text_c0", text: passage, score: 0.9 },
        { chunkId: "img-b_c0", text: "When E_ext is less than 1.1 V electrons flow from Zn to Cu", score: 0.85 },
      ],
      3,
      passage,
    );
    expect(images).toEqual([]);
  });
});
