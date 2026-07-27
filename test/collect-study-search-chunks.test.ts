import { describe, expect, it } from "vitest";
import { collectStudySearchChunks } from "../src/pkc/study-chat/retrieve.js";
import { PKC_STUDY_VERSION, type PkcStudyDocument } from "../src/pkc/study-types.js";

function doc(partial: Partial<PkcStudyDocument>): PkcStudyDocument {
  return {
    version: PKC_STUDY_VERSION,
    title: "t",
    source: "t",
    createdAt: "2026-01-01T00:00:00.000Z",
    markdown: partial.markdown ?? "",
    blocks: [],
    chunks: partial.chunks ?? [],
    flashCards: partial.flashCards ?? [],
    mcqs: partial.mcqs ?? [],
    assets: [],
    games: [],
    models: { chat: null },
    stats: {
      blockCount: 0,
      chunkCount: partial.chunks?.length ?? 0,
      assetCount: 0,
      flashCardCount: partial.flashCards?.length ?? 0,
      mcqCount: partial.mcqs?.length ?? 0,
      gameCount: 0,
    },
    warnings: [],
  };
}

describe("collectStudySearchChunks", () => {
  it("indexes study chunks but not flash cards or MCQs", () => {
    const out = collectStudySearchChunks(
      doc({
        chunks: [
          {
            chunkId: "c1",
            blockId: "b1",
            page: 1,
            kind: "text",
            text: "Chemical reactions produce useful substances in industry.",
          },
        ],
        flashCards: [
          {
            id: "f1",
            blockId: "b2",
            page: 1,
            info: "Chemical flash prompt",
            solution: { text: "flash answer" },
          },
        ],
        mcqs: [
          {
            id: "m1",
            blockId: "b3",
            page: 1,
            question: "What do Chemical reactions can be used to produce?",
            options: ["A", "B", "C", "D"],
            answerIndex: 0,
            explanation: "because industry",
          },
        ],
      }),
    );

    expect(out).toHaveLength(1);
    expect(out[0]!.chunkId).toBe("c1");
    expect(out.some((c) => c.chunkId.startsWith("flash:"))).toBe(false);
    expect(out.some((c) => c.chunkId.startsWith("mcq:"))).toBe(false);
    expect(out[0]!.text).toContain("industry");
  });
});
