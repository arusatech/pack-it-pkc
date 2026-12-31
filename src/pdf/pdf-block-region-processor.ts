import { closePageDocument, openPageDocument } from "./page-document.js";
import {
  looksLikeChemistry,
  plainChemistryToMhchem,
} from "./chemistry-normalize.js";
import { detectTables } from "./detect-tables.js";
import { extractFormSegmentsFromWords } from "./extract-form-segments.js";
import { looksLikeMath, plainMathToLatex } from "./math-normalize.js";
import { pageToWords } from "./mupdf-words.js";
import type { PdfBBox, PdfBlock, PdfQaBlock, PdfTableBlock, PdfTextBlock } from "./pdf-block-types.js";
import { tableRowsToMarkdown } from "./pdf-blocks-to-markdown.js";
import { asQaBlock, isQaSegment, qaPart, qaPartsToContent } from "./pdf-qa.js";
import type { PdfPageLike, PdfWord } from "./pdf-word-types.js";

const MAX_IMAGE_SEARCH_TOKENS = 80;

const CHEM_HINT =
  /(?:\b(?:aq|mol|precipitate)\b|->|<->|\([slg]\)|[A-Z][a-z]?\d*[+-]|[A-Z][a-z]?\d+[A-Za-z]|\\ce\{)/i;

/**
 * Formula-tag OCR → mhchem \\ce{…}, or latex when the box is clearly math
 * (integrals / trig) without chemistry markers.
 */
export function processTaggedFormulaText(plain: string): {
  content: string;
  contentFormat: NonNullable<PdfTextBlock["contentFormat"]>;
} {
  const t = plain.trim();
  if (!t) {
    return { content: "\\ce{}", contentFormat: "mhchem" };
  }

  const chemish = looksLikeChemistry(t) || CHEM_HINT.test(t);
  const mathish = looksLikeMath(t);

  if (mathish && !chemish) {
    return {
      content: plainMathToLatex(t, t.length > 40),
      contentFormat: "latex",
    };
  }

  const content = plainChemistryToMhchem(t, { force: true });
  const trimmed = content.trim();
  const contentFormat: NonNullable<PdfTextBlock["contentFormat"]> =
    /^\\ce\{[\s\S]*\}$/.test(trimmed)
      ? "mhchem"
      : /\\ce\{|\$/.test(trimmed)
        ? "mixed"
        : "plain";
  return { content, contentFormat };
}

/** Tokenise OCR / PDF text for image search (annadata-app SegmentProcessor). */
export function extractSearchTokensFromText(rawText: string): string[] {
  if (!rawText.trim()) return [];

  const tokens = rawText
    .split(/[\s,;:.!?()[\]{}"'`|\\/<>@#$%^&*+=~]+/)
    .map((t) => t.trim().toLowerCase())
    .filter((t) => t.length >= 3 && !/^\d+$/.test(t) && /[a-z]/i.test(t));

  const seen = new Set<string>();
  const unique: string[] = [];
  for (const t of tokens) {
    if (!seen.has(t)) {
      seen.add(t);
      unique.push(t);
    }
    if (unique.length >= MAX_IMAGE_SEARCH_TOKENS) break;
  }
  return unique;
}
/** Keep words with horizontal overlap and at least half their height inside the bbox. */
function wordOverlapsBbox(word: PdfWord, bbox: PdfBBox, minVerticalOverlap = 0.5): boolean {
  const bx0 = bbox.x;
  const by0 = bbox.y;
  const bx1 = bbox.x + bbox.w;
  const by1 = bbox.y + bbox.h;

  if (word.x1 <= bx0 || word.x0 >= bx1) return false;

  const overlapTop = Math.max(word.top, by0);
  const overlapBottom = Math.min(word.bottom, by1);
  const overlapH = Math.max(0, overlapBottom - overlapTop);
  const wordH = Math.max(1, word.bottom - word.top);

  return overlapH / wordH >= minVerticalOverlap;
}

function filterWordsInBbox(page: PdfPageLike, bbox: PdfBBox): PdfPageLike {
  const hPad = 2;
  const padded: PdfBBox = {
    x: bbox.x - hPad,
    y: bbox.y,
    w: bbox.w + hPad * 2,
    h: bbox.h,
  };

  const words = page.words.filter((w) => wordOverlapsBbox(w, padded));
  return { width: page.width, words };
}

const RTL = /[\p{Script=Arabic}\p{Script=Hebrew}]/u;

function inReadingOrder(row: PdfWord[]): PdfWord[] {
  const rightToLeft = row.filter((word) => RTL.test(word.text)).length > row.length / 2;
  return [...row].sort((a, b) => (rightToLeft ? b.x0 - a.x0 : a.x0 - b.x0));
}

function wordsToLines(words: PdfWord[]): string[] {
  if (!words.length) return [];

  const yTolerance = 5;
  const rowsByY = new Map<number, PdfWord[]>();

  for (const word of words) {
    const yKey = Math.round(word.top / yTolerance) * yTolerance;
    const row = rowsByY.get(yKey) ?? [];
    row.push(word);
    rowsByY.set(yKey, row);
  }

  return [...rowsByY.keys()]
    .sort((a, b) => a - b)
    .map((yKey) =>
      inReadingOrder(rowsByY.get(yKey) ?? [])
        .map((w) => w.text)
        .join(" ")
        .trim(),
    )
    .filter(Boolean);
}

function largestOverlapSegment<T extends { bbox: PdfBBox }>(segments: T[], bbox: PdfBBox): T | null {
  let best: T | null = null;
  let bestArea = 0;
  const area = bbox.w * bbox.h;

  for (const segment of segments) {
    const x0 = Math.max(bbox.x, segment.bbox.x);
    const y0 = Math.max(bbox.y, segment.bbox.y);
    const x1 = Math.min(bbox.x + bbox.w, segment.bbox.x + segment.bbox.w);
    const y1 = Math.min(bbox.y + bbox.h, segment.bbox.y + segment.bbox.h);
    const overlap = Math.max(0, x1 - x0) * Math.max(0, y1 - y0);
    if (overlap > bestArea) {
      bestArea = overlap;
      best = segment;
    }
  }

  return bestArea >= area * 0.2 ? best : null;
}

/** Re-extract text/table content for a block bbox from the PDF bytes. */
export function processBlockRegionFromPdf(
  pdfBytes: Uint8Array,
  block: PdfBlock,
): Partial<PdfBlock> | null {
  if (block.type === "image" || block.segmentTag === "image") {
    return null;
  }

  const text = extractTextInBboxFromPdf(pdfBytes, block.page, block.bbox);

  const wantTable = block.type === "table" || block.segmentTag === "table";
  if (wantTable) {
    const doc = openPageDocument(pdfBytes);
    try {
      const page = doc.loadPage(block.page);
      try {
        const pageWords = pageToWords(page);
        const region = filterWordsInBbox(pageWords, block.bbox);
        const formTables = () => (extractFormSegmentsFromWords(region) ?? []).filter((s) => s.type === "table");
        const tableSeg = largestOverlapSegment(detectTables(region), block.bbox)
          ?? largestOverlapSegment(formTables(), block.bbox);

        if (tableSeg) {
          const tablePatch: Partial<PdfTableBlock> = {
            type: "table",
            rows: tableSeg.rows,
            content: tableRowsToMarkdown(tableSeg.rows),
          };
          return tablePatch;
        }
      } finally {
        page.destroy();
      }
    } finally {
      closePageDocument(doc);
    }
  }

  const content = text || block.content;

  if (block.type === "qa" || isQaSegment(block)) {
    const qa = block.type === "qa" ? block : asQaBlock(block);
    const questionContent = text || qa.question.content;
    const qaPatch: Partial<PdfQaBlock> = {
      type: "qa",
      segmentTag: "qa",
      question: qaPart(questionContent),
      answer: qa.answer,
      content: qaPartsToContent(questionContent, qa.answer.content),
    };
    return qaPatch;
  }

  if (block.segmentTag === "formula") {
    const plain = text.trim() || stripFormulaPlaceholder(block.content);
    if (!plain) {
      return {
        type: "text",
        segmentTag: "formula",
        contentFormat: "mhchem",
        content: "(formula — no text found; edit manually)",
        lines: ["(formula — no text found; edit manually)"],
      } satisfies Partial<PdfTextBlock>;
    }

    const processed = processTaggedFormulaText(plain);
    const formulaPatch: Partial<PdfTextBlock> = {
      type: "text",
      segmentTag: "formula",
      contentFormat: processed.contentFormat,
      content: processed.content,
      lines: processed.content.split("\n"),
    };
    return formulaPatch;
  }

  if (block.segmentTag === "math") {
    const plain = text.trim() || stripMathPlaceholder(block.content);
    const latex = plain
      ? plainMathToLatex(plain, plain.length > 60)
      : "(math — no text found; edit manually)";
    const mathPatch: Partial<PdfTextBlock> = {
      type: "text",
      segmentTag: "math",
      contentFormat: "latex",
      content: latex,
      lines: latex.split("\n"),
    };
    return mathPatch;
  }

  const textPatch: Partial<PdfTextBlock> = {
    type: block.type === "heading" || block.type === "list" ? block.type : "text",
    content,
    lines: content.split("\n"),
  };
  return textPatch;
}

/** Extract PDF text-layer words inside a page bbox (used for image OCR-from-PDF). */
export function extractTextInBboxFromPdf(
  pdfBytes: Uint8Array,
  pageIndex: number,
  bbox: PdfBBox,
): string {
  const doc = openPageDocument(pdfBytes);
  try {
    if (pageIndex < 0 || pageIndex >= doc.countPages()) return "";
    const page = doc.loadPage(pageIndex);
    try {
      const pageWords = pageToWords(page);
      const region = filterWordsInBbox(pageWords, bbox);
      return wordsToLines(region.words).join("\n").trim();
    } finally {
      page.destroy();
    }
  } finally {
    closePageDocument(doc);
  }
}

/** Image-region text + search tokens from the PDF text layer. */
export function extractImageRegionTextFromPdf(
  pdfBytes: Uint8Array,
  pageIndex: number,
  bbox: PdfBBox,
): { ocrText: string; searchPatternInImage: string[] } {
  const ocrText = extractTextInBboxFromPdf(pdfBytes, pageIndex, bbox);
  return {
    ocrText,
    searchPatternInImage: extractSearchTokensFromText(ocrText),
  };
}

function stripFormulaPlaceholder(content: string): string {
  const t = content.trim();
  if (!t || t === "$$\\cdots$$" || t === "Formula" || t === "\\ce{}") return "";
  // Re-process: unwrap mistaken whole-paragraph \\ce{…} so we can re-normalize.
  if (t.startsWith("\\ce{") && t.endsWith("}")) {
    const inner = t.slice(4, -1);
    if (inner.length > 80 || /\b(the|and|when|such|called|equal|concentration)\b/i.test(inner)) {
      return inner;
    }
  }
  return t;
}

function stripMathPlaceholder(content: string): string {
  const t = content.trim();
  if (!t || t === "$$\\cdots$$" || t === "Math") return "";
  return t;
}
