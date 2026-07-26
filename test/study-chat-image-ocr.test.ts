import { describe, expect, it } from "vitest";
import { answerStudyQuestion } from "../src/pkc/study-chat/answer.js";
import { PKC_STUDY_VERSION, type PkcStudyDocument } from "../src/pkc/study-types.js";

function makeDoc(): PkcStudyDocument {
  const png = Uint8Array.from(
    atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="),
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
          "The Daniell cell is a galvanic cell that converts chemical energy into electrical energy using zinc and copper electrodes.",
        bbox: { x: 0, y: 0, w: 1, h: 0.2 },
      },
      {
        id: "b-img",
        page: 1,
        kind: "image",
        assetId: "a1",
        title: "Daniell cell",
        content: "Zn(s) | Zn2+(aq) || Cu2+(aq) | Cu(s)",
        ocrText: "Zn(s) | Zn2+(aq) || Cu2+(aq) | Cu(s)",
        bbox: { x: 0, y: 0.2, w: 1, h: 0.5 },
      },
    ],
    chunks: [
      {
        chunkId: "c-text",
        blockId: "b-text",
        page: 1,
        kind: "text",
        text:
          "The Daniell cell is a galvanic cell that converts chemical energy into electrical energy using zinc and copper electrodes.",
      },
      {
        chunkId: "c-img",
        blockId: "b-img",
        page: 1,
        kind: "image",
        text: "Daniell cell\n\nZn(s) | Zn2+(aq) || Cu2+(aq) | Cu(s)",
      },
    ],
    flashCards: [],
    mcqs: [],
    assets: [{ id: "a1", mimeType: "image/png", data: png }],
    games: [],
    models: { chat: null },
    stats: {
      blockCount: 2,
      chunkCount: 2,
      assetCount: 1,
      flashCardCount: 0,
      mcqCount: 0,
      gameCount: 0,
    },
    warnings: [],
  };
}

describe("answerStudyQuestion image OCR", () => {
  it("includes text-in-image when Daniell cell figure is attached", async () => {
    const result = await answerStudyQuestion({
      doc: makeDoc(),
      query: "Daniel cell",
      provider: null,
      useVectors: false,
      pipeline: { minLexicalOverlap: 0.3, minVectorScore: 0.99 },
    });

    expect(result.mode).not.toBe("no-context");
    expect(result.images?.length).toBeGreaterThan(0);
    expect(result.images?.[0]?.ocrText).toMatch(/Zn/);
    expect(result.text).toMatch(/Zn/);
  });
});
