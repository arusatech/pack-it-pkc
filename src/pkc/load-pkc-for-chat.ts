/**
 * Load Study PKC (v3) or plain markdown PKC (v1) without pulling chat/RAG.
 */

import { isPkcMagicV1, unpackPkc, type PkcDocument } from "./pack.js";
import { unpackStudyPkc } from "./pack-study.js";
import { packSentencesIntoChunks, splitSentences } from "./study-chunk.js";
import { PKC_STUDY_VERSION, type PkcStudyDocument, type RagChunk } from "./study-types.js";

function chunkMarkdown(markdown: string): RagChunk[] {
  const sentences = splitSentences(markdown);
  const units =
    sentences.length > 0
      ? packSentencesIntoChunks(sentences)
      : markdown.trim()
        ? packSentencesIntoChunks([markdown.trim()])
        : [];

  return units.map((text, idx) => ({
    chunkId: `md-${idx}`,
    blockId: `md-${idx}`,
    page: 1,
    kind: "text" as const,
    text,
  }));
}

function pkcDocumentToStudyDoc(doc: PkcDocument): PkcStudyDocument {
  const markdown = typeof doc.markdown === "string" ? doc.markdown : "";
  const chunks = chunkMarkdown(markdown);
  return {
    version: PKC_STUDY_VERSION,
    title: doc.title ?? null,
    source: doc.source ?? null,
    createdAt: doc.createdAt || new Date().toISOString(),
    markdown,
    blocks: [],
    chunks,
    flashCards: [],
    mcqs: [],
    assets: [],
    games: [],
    models: { chat: null },
    stats: {
      blockCount: 0,
      chunkCount: chunks.length,
      assetCount: 0,
      flashCardCount: 0,
      mcqCount: 0,
      gameCount: 0,
    },
    warnings: ["Loaded as plain PKC (markdown only) — no flash cards or MCQs."],
  };
}

/** Load Study PKC (v3) or plain markdown PKC (v1) for chat. */
export function loadPkcForChat(bytes: Uint8Array): PkcStudyDocument {
  // Prefer container magic: v2 = Study, v1 = plain markdown JSON.
  if (!isPkcMagicV1(bytes)) {
    try {
      return unpackStudyPkc(bytes);
    } catch (err) {
      throw new Error(
        `Unsupported PKC file (expected Study PKC v${PKC_STUDY_VERSION}): ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  try {
    const peeked = unpackPkc(bytes) as PkcDocument & { version?: number };
    const version = Number(peeked.version ?? 0);
    // Reject legacy Study v2 that was stored in container v1.
    if (version === 2) {
      throw new Error(
        "Legacy Study PKC v2 is no longer supported. Re-generate with pack-it-pkc ≥ 1.2.4.",
      );
    }
    if (typeof peeked.markdown === "string") return pkcDocumentToStudyDoc(peeked);
  } catch (err) {
    if (err instanceof Error && /Legacy Study PKC v2/.test(err.message)) throw err;
    /* fall through */
  }

  try {
    return unpackStudyPkc(bytes);
  } catch (err) {
    throw new Error(
      `Unsupported PKC file (expected v1 markdown or Study PKC v${PKC_STUDY_VERSION}): ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
}
