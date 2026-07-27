import { describe, expect, it } from "vitest";
import { answerStudyQuestion } from "../src/pkc/study-chat/answer.js";
import { PKC_STUDY_VERSION, type PkcStudyDocument } from "../src/pkc/study-types.js";

function makeDoc(): PkcStudyDocument {
  const png = Uint8Array.from(
    atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="),
    (c) => c.charCodeAt(0),
  );
  const png2 = Uint8Array.from(
    atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="),
    (c) => c.charCodeAt(0),
  );
  return {
    version: PKC_STUDY_VERSION,
    title: "Electrochemistry",
    source: "test",
    createdAt: "2026-01-01T00:00:00.000Z",
    markdown: "",
    blocks: [
      {
        id: "b-text",
        page: 1,
        kind: "text",
        content:
          "The Daniell cell is a galvanic cell that converts chemical energy into electrical energy using zinc and copper electrodes.\n\nFig. 2.1: Daniell cell having electrodes of zinc and copper dipping in the solutions of their respective salts.",
        bbox: { x: 0, y: 0, w: 1, h: 0.2 },
      },
      {
        id: "b-img",
        page: 1,
        kind: "image",
        assetId: "a1",
        title: "Daniell cell",
        content:
          "Image (p1-b3)\n\nFig. 2.1: Daniell cell having electrodes of zinc and copper dipping in the solutions of their respective salts.",
        ocrText:
          "Fig. 2.1: Daniell cell having electrodes of zinc and copper dipping in the solutions of their respective salts.",
        bbox: { x: 0, y: 0.2, w: 1, h: 0.5 },
      },
      {
        id: "b-img2",
        page: 1,
        kind: "image",
        assetId: "a2",
        content: "Image (p1-b4)\n\nUnrelated panel about salt bridge voltage",
        ocrText: "When E_ext is less than 1.1 V electrons flow from Zn rod to Cu rod",
        bbox: { x: 0, y: 0.7, w: 1, h: 0.3 },
      },
    ],
    chunks: [
      {
        chunkId: "c-text",
        blockId: "b-text",
        page: 1,
        kind: "text",
        text:
          "The Daniell cell is a galvanic cell that converts chemical energy into electrical energy using zinc and copper electrodes.\n\nFig. 2.1: Daniell cell having electrodes of zinc and copper dipping in the solutions of their respective salts.",
      },
      {
        chunkId: "c-img",
        blockId: "b-img",
        page: 1,
        kind: "image",
        text:
          "Fig. 2.1: Daniell cell having electrodes of zinc and copper dipping in the solutions of their respective salts.",
      },
    ],
    flashCards: [],
    mcqs: [],
    assets: [
      { id: "a1", mimeType: "image/png", data: png },
      { id: "a2", mimeType: "image/png", data: png2 },
    ],
    games: [],
    models: { chat: null },
    stats: {
      blockCount: 3,
      chunkCount: 2,
      assetCount: 2,
      flashCardCount: 0,
      mcqCount: 0,
      gameCount: 0,
    },
    warnings: [],
  };
}

describe("answerStudyQuestion image OCR", () => {
  it("attaches overlapping OCR figure without dumping OCR or Image labels into text", async () => {
    const result = await answerStudyQuestion({
      doc: makeDoc(),
      query: "Daniell cell electrodes of zinc and copper",
      provider: null,
      useVectors: false,
      pipeline: { minLexicalOverlap: 0.3, minVectorScore: 0.99 },
    });

    expect(result.mode).not.toBe("no-context");
    expect(result.text).not.toMatch(/Image\s*\(/i);
    expect(result.text).not.toMatch(/E_ext|Salt bridge|Zn dissolves/i);
    expect(result.images?.some((img) => img.blockId === "b-img")).toBe(true);
    expect(result.images?.some((img) => img.blockId === "b-img2")).toBeFalsy();
    expect(result.text).toMatch(/Daniell cell/i);
  });

  it("does not inline Image labels for a chemicals-style prose hit", async () => {
    const result = await answerStudyQuestion({
      doc: makeDoc(),
      query: "chemicals electrochemical methods batteries",
      provider: null,
      useVectors: false,
      pipeline: { minLexicalOverlap: 0.2, minVectorScore: 0.99 },
    });

    expect(result.text).not.toMatch(/Image\s*\(/i);
    // Intro prose does not share Daniell OCR → no opportunistic figure dump.
    if (result.mode !== "no-context") {
      expect(result.images?.some((img) => img.blockId === "b-img2")).toBeFalsy();
    }
  });

  it("preserves paragraph newlines in extractive replies", async () => {
    const result = await answerStudyQuestion({
      doc: makeDoc(),
      query: "Daniell cell chemical energy",
      provider: null,
      useVectors: false,
      pipeline: {
        minLexicalOverlap: 0.3,
        minVectorScore: 0.99,
        maxReplySentences: 8,
        maxReplyWords: 120,
      },
    });

    expect(result.mode).toBe("extractive");
    expect(result.text).toMatch(/\n/);
    expect(result.text).not.toMatch(/Image\s*\(/i);
  });

  it("attaches Daniell figure for a short heading-style reply", async () => {
    const doc = makeDoc();
    doc.blocks.push({
      id: "b-heading",
      page: 1,
      kind: "text",
      content:
        "2.2 Functioning of Daniell cell when external voltage Eext opposing the cell potential is applied.",
      bbox: { x: 0, y: 0.9, w: 1, h: 0.05 },
    });
    doc.chunks = [
      {
        chunkId: "c-heading",
        blockId: "b-heading",
        page: 1,
        kind: "text",
        text:
          "2.2 Functioning of Daniell cell when external voltage Eext opposing the cell potential is applied.",
      },
      ...doc.chunks,
    ];

    const result = await answerStudyQuestion({
      doc,
      query: "daniell cell",
      provider: null,
      useVectors: false,
      pipeline: { minLexicalOverlap: 0.25, minVectorScore: 0.99 },
    });

    expect(result.mode).toBe("extractive");
    expect(result.text).toMatch(/Daniell cell/i);
    expect(result.text).not.toMatch(/Image\s*\(/i);
    expect(result.images?.some((img) => img.blockId === "b-img")).toBe(true);
  });

  it("attaches figure when OCR spells Daniel but query/heading use Daniell", async () => {
    const doc = makeDoc();
    const img = doc.blocks.find((b) => b.id === "b-img")!;
    img.ocrText = "Fig. 2.1: Daniel cell having electrodes of zinc and copper";
    img.content = "Image (p1-b3)\n\nFig. 2.1: Daniel cell having electrodes of zinc and copper";
    doc.chunks = [
      {
        chunkId: "c-heading",
        blockId: "b-heading",
        page: 1,
        kind: "text",
        text:
          "2.2 Functioning of Daniell cell when external voltage Eext opposing the cell potential is applied.",
      },
    ];
    doc.blocks.push({
      id: "b-heading",
      page: 1,
      kind: "text",
      content:
        "2.2 Functioning of Daniell cell when external voltage Eext opposing the cell potential is applied.",
      bbox: { x: 0, y: 0.9, w: 1, h: 0.05 },
    });

    const result = await answerStudyQuestion({
      doc,
      query: "daniell cell",
      provider: null,
      useVectors: false,
      pipeline: { minLexicalOverlap: 0.25, minVectorScore: 0.99 },
    });

    expect(result.mode).toBe("extractive");
    expect(result.images?.some((img) => img.blockId === "b-img")).toBe(true);
  });

  it("attaches figure when OCR lives only in content (empty ocrText)", async () => {
    const doc = makeDoc();
    const img = doc.blocks.find((b) => b.id === "b-img")!;
    img.ocrText = undefined;
    img.content =
      "Image (p1-b3)\n\nFig. 2.1: Daniell cell having electrodes of zinc and copper dipping in solutions";
    doc.chunks = [
      {
        chunkId: "c-heading",
        blockId: "b-heading",
        page: 1,
        kind: "text",
        text:
          "2.2 Functioning of Daniell cell when external voltage Eext opposing the cell potential is applied.",
      },
    ];
    doc.blocks.push({
      id: "b-heading",
      page: 1,
      kind: "text",
      content:
        "2.2 Functioning of Daniell cell when external voltage Eext opposing the cell potential is applied.",
      bbox: { x: 0, y: 0.9, w: 1, h: 0.05 },
    });

    const result = await answerStudyQuestion({
      doc,
      query: "daniell cell",
      provider: null,
      useVectors: false,
      pipeline: { minLexicalOverlap: 0.25, minVectorScore: 0.99 },
    });

    expect(result.images?.some((img) => img.blockId === "b-img")).toBe(true);
  });
});
