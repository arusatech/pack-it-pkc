/**
 * Attach diagram images from Study PKC blocks to chat replies.
 *
 * Link by **OCR overlap** with the reply passage / query / non-image snippets.
 * Image chunk text is never used as the overlap haystack (avoids self-match).
 * Does not dump OCR into reply text and does not attach every same-page figure.
 */

import { assetToDataUrl, findStudyAsset } from "../study-assets.js";
import type { PkcStudyDocument, StudyBlock } from "../study-types.js";
import type { RankedChunk } from "./hybrid.js";

export interface StudyChatImage {
  src: string;
  caption?: string;
  blockId?: string;
  /**
   * Full searchable text from the figure (OCR “text in image”).
   * Used for overlap matching; hosts should display the PNG, not this string.
   */
  ocrText?: string;
}

const OVERLAP_STOPWORDS = new Set([
  "the",
  "and",
  "from",
  "when",
  "less",
  "than",
  "with",
  "that",
  "this",
  "having",
  "have",
  "been",
  "were",
  "their",
  "them",
  "then",
  "into",
  "onto",
  "over",
  "under",
  "about",
  "after",
  "before",
  "between",
  "through",
  "during",
  "without",
  "within",
  "because",
  "while",
  "where",
  "which",
  "whose",
  "what",
  "when",
  "your",
  "our",
  "for",
  "are",
  "was",
  "were",
  "being",
  "been",
  "does",
  "did",
  "doing",
  "only",
  "just",
  "also",
  "more",
  "most",
  "some",
  "such",
  "than",
  "too",
  "very",
  "can",
  "will",
  "should",
  "would",
  "could",
  "applied",
  "using",
  "used",
  "shown",
  "show",
  "figure",
  "fig",
]);

/** Strong figure anchors — a single shared hit is enough to attach. */
const STRONG_ANCHORS = new Set([
  "daniell",
  "daniel",
  "eext",
  "saltbridge",
  "electrodes",
  "electrolysis",
  "galvanic",
  "voltaic",
  "electrolytic",
]);

/**
 * Collapse whitespace / light markup for overlap comparison.
 * `E_ext`, `Eext`, `$\\ce{E_{ext}}$` → `eext`.
 * Spelling variants: daniel ↔ daniell (common OCR/PDF slip).
 */
export function normalizeOcrOverlapText(text: string): string {
  return text
    .toLowerCase()
    .replace(/\$\\ce\{([^}]*)\}/g, " $1 ")
    .replace(/\$([^$]+)\$/g, " $1 ")
    .replace(/\\[a-z]+\{([^}]*)\}/gi, " $1 ")
    .replace(/[_^{}\\$/]/g, "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(/[^a-z0-9.\s]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    // Canonicalize common electrochemistry OCR/query spellings.
    .replace(/\bdaniell?\b/g, "daniell")
    .replace(/\be[\s._-]*ext\b/g, "eext");
}

function significantTokens(text: string): string[] {
  return normalizeOcrOverlapText(text)
    .split(" ")
    .filter((w) => w.length >= 4 && !OVERLAP_STOPWORDS.has(w));
}

/**
 * Distinctive phrases from OCR suitable for passage overlap checks.
 * Skips tiny stopword-only fragments.
 */
export function ocrOverlapPhrases(ocrText: string): string[] {
  const normalizedLines = ocrText
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .split(/\n+/)
    .map((l) => l.trim())
    .filter(Boolean);

  const phrases: string[] = [];
  const push = (raw: string) => {
    const t = raw.trim();
    if (!t) return;
    const compact = normalizeOcrOverlapText(t);
    if (compact.length < 12) return;
    const words = compact.split(" ").filter((w) => w.length > 2 && !OVERLAP_STOPWORDS.has(w));
    if (words.length < 2 && compact.length < 20) return;
    phrases.push(t);
  };

  for (const line of normalizedLines) {
    push(line);
    for (const sent of line.split(/(?<=[.!?])\s+/)) {
      push(sent);
    }
  }

  const whole = ocrText.trim();
  if (whole) push(whole);

  const seen = new Set<string>();
  const out: string[] = [];
  for (const p of phrases) {
    const key = normalizeOcrOverlapText(p);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(p);
  }
  out.sort((a, b) => normalizeOcrOverlapText(b).length - normalizeOcrOverlapText(a).length);
  return out;
}

/** Content bigrams (both sides non-stopword) e.g. "daniell cell". */
function contentBigrams(text: string): string[] {
  const words = normalizeOcrOverlapText(text).split(" ").filter(Boolean);
  const out: string[] = [];
  for (let i = 0; i < words.length - 1; i++) {
    const a = words[i]!;
    const b = words[i + 1]!;
    if (OVERLAP_STOPWORDS.has(a) || OVERLAP_STOPWORDS.has(b)) continue;
    if (a.length < 3 || b.length < 3) continue;
    if (Math.max(a.length, b.length) < 4) continue;
    out.push(`${a} ${b}`);
  }
  return out;
}

/** True when a meaningful OCR phrase / topic appears in the passage haystack. */
export function ocrOverlapsPassage(ocrText: string, passageHaystack: string): boolean {
  const hay = normalizeOcrOverlapText(passageHaystack);
  const ocr = normalizeOcrOverlapText(ocrText);
  if (!hay || !ocr) return false;

  for (const phrase of ocrOverlapPhrases(ocrText)) {
    const needle = normalizeOcrOverlapText(phrase);
    if (needle.length >= 16 && hay.includes(needle)) return true;
  }

  // Content bigrams: "daniell cell", "salt bridge", "zinc copper", …
  for (const bigram of contentBigrams(ocrText)) {
    if (hay.includes(bigram)) return true;
  }

  // 3-word content windows
  const ocrWords = ocr.split(" ").filter((w) => w.length > 2);
  if (ocrWords.length >= 3) {
    for (let i = 0; i <= ocrWords.length - 3; i++) {
      const window = ocrWords.slice(i, i + 3).join(" ");
      if (window.length >= 12 && hay.includes(window)) return true;
    }
  }

  // Shared significant tokens: ≥2, or one strong anchor (daniell, eext, …).
  const ocrToks = new Set(significantTokens(ocrText));
  const hayToks = new Set(significantTokens(passageHaystack));
  let shared = 0;
  for (const t of ocrToks) {
    if (!hayToks.has(t)) continue;
    shared += 1;
    if (t.length >= 7 || STRONG_ANCHORS.has(t)) return true;
  }
  return shared >= 2;
}

function imageBlocks(doc: PkcStudyDocument): StudyBlock[] {
  return (doc.blocks ?? []).filter(
    (b) => b.kind === "image" && !!b.assetId && !!findStudyAsset(doc.assets, b.assetId),
  );
}

function imageOcr(block: StudyBlock): string {
  const ocr = (block.ocrText ?? "").trim();
  if (ocr) return ocr;
  // Some packs only store OCR in `content` (caption + OCR merge).
  return stripHostImageLabel((block.content ?? "").trim());
}

function stripHostImageLabel(text: string): string {
  return text.replace(/^Image\s*\([^)]+\)\s*/i, "").trim();
}

/** True when a corpus chunk is an image OCR unit (not textbook prose). */
export function isImageKindChunk(
  doc: PkcStudyDocument,
  chunkId: string,
): boolean {
  const chunk = doc.chunks?.find((c) => c.chunkId === chunkId);
  return chunk?.kind === "image";
}

/**
 * Remove host image markers and duplicated figure captions from reply/snippet text.
 * e.g. `Image (p1-b4)` / `Image(p1-b3)` and back-to-back identical Fig. lines.
 */
export function stripReplyImageArtifacts(text: string): string {
  let s = text.replace(/\bImage\s*\([^)]+\)\s*/gi, "");
  s = s.replace(/!\[[^\]]*Image\s*\([^)]+\)[^\]]*]\([^)]+\)/gi, "");
  s = s.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lines = s.split(/\n/).map((l) => l.trimEnd());
  const deduped: string[] = [];
  let prevNorm = "";
  for (const line of lines) {
    const norm = normalizeOcrOverlapText(line);
    if (norm && norm === prevNorm) continue;
    deduped.push(line);
    prevNorm = norm || prevNorm;
  }
  s = deduped.join("\n");
  return s.replace(/[ \t]{2,}/g, " ").replace(/\n{3,}/g, "\n\n").trim();
}

/**
 * Passage texts suitable for answering: exclude image OCR chunks and strip
 * host `Image (p1-b3)` labels so they never enter extractive/generative replies.
 */
export function passageTextsForAnswer(
  doc: PkcStudyDocument,
  rankedChunks: RankedChunk[],
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const ranked of rankedChunks) {
    if (isImageKindChunk(doc, ranked.chunkId)) continue;
    const cleaned = stripReplyImageArtifacts(ranked.text);
    if (!cleaned) continue;
    const key = normalizeOcrOverlapText(cleaned).slice(0, 160);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
  }
  return out;
}

export type ResolveStudyChatImagesOptions = {
  maxImages?: number;
  /** Final reply text (preferred overlap target). */
  passageText?: string;
  /** User query — helps attach figures when the reply is a short heading. */
  query?: string;
};

/**
 * Resolve up to `maxImages` figures whose OCR overlaps the reply / query /
 * non-image ranked passages. Image chunk text is never used as haystack.
 */
export function resolveStudyChatImages(
  doc: PkcStudyDocument,
  rankedChunks: RankedChunk[],
  maxImagesOrOpts: number | ResolveStudyChatImagesOptions = 3,
  passageText?: string,
): StudyChatImage[] {
  const opts: ResolveStudyChatImagesOptions =
    typeof maxImagesOrOpts === "number"
      ? { maxImages: maxImagesOrOpts, passageText }
      : maxImagesOrOpts;
  const maxImages = opts.maxImages ?? 3;
  const images = imageBlocks(doc);
  if (!images.length) return [];

  const nonImagePassages = passageTextsForAnswer(doc, rankedChunks);
  const haystack = [opts.passageText ?? "", opts.query ?? "", ...nonImagePassages]
    .map((t) => stripReplyImageArtifacts(t))
    .filter(Boolean)
    .join("\n\n");
  if (!haystack.trim() && !rankedChunks.length && !(opts.query ?? "").trim()) return [];

  const byId = new Map(images.map((b) => [b.id, b]));
  const seen = new Set<string>();
  const out: StudyChatImage[] = [];

  const tryAdd = (block: StudyBlock | undefined, caption?: string) => {
    if (!block?.assetId || seen.has(block.assetId) || out.length >= maxImages) return;
    const asset = findStudyAsset(doc.assets, block.assetId);
    if (!asset) return;
    seen.add(block.assetId);
    const ocr = imageOcr(block);
    const label =
      caption ||
      block.title ||
      stripHostImageLabel(ocr).slice(0, 120) ||
      "Figure";
    out.push({
      src: assetToDataUrl(asset),
      caption: stripReplyImageArtifacts(label).slice(0, 160) || "Figure",
      blockId: block.id,
      ocrText: ocr || undefined,
    });
  };

  // Prefer figures whose image-chunk ranked for this query AND OCR overlaps query/reply.
  for (const ranked of rankedChunks) {
    if (out.length >= maxImages) break;
    if (!isImageKindChunk(doc, ranked.chunkId)) continue;
    const chunk = doc.chunks?.find((c) => c.chunkId === ranked.chunkId);
    const img = chunk?.blockId ? byId.get(chunk.blockId) : undefined;
    const ocr = img ? imageOcr(img) : (ranked.text ?? "").trim();
    if (!img) continue;
    // Ranked image chunk for this query is enough when OCR/query overlap,
    // or when the chunk text itself matches the query (retrieval already picked it).
    const ocrOrChunk = ocr || (ranked.text ?? "").trim();
    if (!ocrOrChunk) continue;
    if (
      (haystack.trim() && ocrOverlapsPassage(ocrOrChunk, haystack))
      || (opts.query && ocrOverlapsPassage(ocrOrChunk, opts.query))
    ) {
      tryAdd(img, img?.title || stripHostImageLabel(ocrOrChunk).slice(0, 80));
    }
  }

  if (haystack.trim() || (opts.query ?? "").trim()) {
    const probe = haystack.trim() || (opts.query ?? "");
    for (const img of images) {
      if (out.length >= maxImages) break;
      const ocr = imageOcr(img);
      if (!ocr) continue;
      if (ocrOverlapsPassage(ocr, probe)) {
        tryAdd(img, img.title || stripHostImageLabel(ocr).slice(0, 80));
      }
    }
  }

  for (const ranked of rankedChunks) {
    if (out.length >= maxImages) break;
    if (!ranked.chunkId.startsWith("flash:")) continue;
    const id = ranked.chunkId.slice("flash:".length);
    const fc = doc.flashCards?.find((c) => c.id === id);
    for (const imageId of fc?.solution?.imageIds ?? []) {
      tryAdd(byId.get(imageId), fc?.info?.slice(0, 80));
    }
  }

  return out;
}
