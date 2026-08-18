/**
 * Document-type parser registry — mirrors `src/convert/converters/index.ts`'s
 * register-and-dispatch pattern. Each {@link DocumentTypeParser} scores its own confidence
 * against the recognized words; the highest-confidence parser above a floor wins, else
 * `generic_id` is the fallback.
 */

import type { DocumentTypeParser, KycDocumentType, KycOcrWord } from "../types.js";
import { panParser } from "./pan.js";
import { aadhaarParser } from "./aadhaar.js";
import { genericIdParser } from "./generic-id.js";

export const DOCUMENT_TYPE_PARSERS: DocumentTypeParser[] = [panParser, aadhaarParser, genericIdParser];

const DETECT_CONFIDENCE_FLOOR = 0.3;

export function getDocumentTypeParser(id: KycDocumentType): DocumentTypeParser {
  const parser = DOCUMENT_TYPE_PARSERS.find((p) => p.id === id);
  if (!parser) throw new Error(`Unknown KYC document type parser: ${id}`);
  return parser;
}

/** Highest-confidence parser for the given words/text, falling back to generic_id. */
export function detectDocumentType(
  words: KycOcrWord[],
  fullText: string,
): { parser: DocumentTypeParser; confidence: number } {
  let best: { parser: DocumentTypeParser; confidence: number } | null = null;
  for (const parser of DOCUMENT_TYPE_PARSERS) {
    if (parser.id === "generic_id") continue;
    const confidence = parser.detect(words, fullText);
    if (!best || confidence > best.confidence) best = { parser, confidence };
  }
  if (best && best.confidence >= DETECT_CONFIDENCE_FLOOR) return best;
  return { parser: genericIdParser, confidence: genericIdParser.detect(words, fullText) };
}

// ── Shared layout helpers for label-proximity field extraction ─────────────

export interface KycTextLine {
  text: string;
  words: KycOcrWord[];
  /** Average normalized y of the line's words. */
  y: number;
}

/**
 * Group words into reading-order lines by y-proximity, then sort left-to-right within each
 * line. Works uniformly whether words came from the PDF text layer or Tesseract OCR, since
 * both are normalized to `[0,1]` bboxes at the ingest boundary.
 */
export function reconstructLines(words: KycOcrWord[], lineToleranceFrac = 0.012): KycTextLine[] {
  const sorted = [...words].sort((a, b) => a.bbox.y - b.bbox.y || a.bbox.x - b.bbox.x);
  const lines: KycTextLine[] = [];

  for (const word of sorted) {
    const centerY = word.bbox.y + word.bbox.h / 2;
    let line = lines.find((l) => Math.abs(l.y - centerY) <= lineToleranceFrac);
    if (!line) {
      line = { text: "", words: [], y: centerY };
      lines.push(line);
    }
    line.words.push(word);
    line.y = (line.y * (line.words.length - 1) + centerY) / line.words.length;
  }

  for (const line of lines) {
    line.words.sort((a, b) => a.bbox.x - b.bbox.x);
    line.text = line.words.map((w) => w.text).join(" ");
  }
  lines.sort((a, b) => a.y - b.y);
  return lines;
}

export function fullTextFromLines(lines: KycTextLine[]): string {
  return lines.map((l) => l.text).join("\n");
}

/**
 * Find the first line matching `labelPattern`; return the remainder of that line after the
 * label (if any non-empty text follows it), else the next line's full text. Common OCR layout
 * for ID cards: either "Name: John Doe" on one line, or "Name" label with the value on the
 * line below.
 */
export function findLabeledValue(lines: KycTextLine[], labelPattern: RegExp): { value: string; index: number } | null {
  for (let i = 0; i < lines.length; i++) {
    const match = lines[i]!.text.match(labelPattern);
    if (!match) continue;
    const remainder = lines[i]!.text.slice((match.index ?? 0) + match[0].length).trim().replace(/^[:\-]\s*/, "");
    if (remainder) return { value: remainder, index: i };
    const next = lines[i + 1];
    if (next?.text.trim()) return { value: next.text.trim(), index: i + 1 };
  }
  return null;
}

/** Average confidence of the words backing a line (for extraction-confidence scoring). */
export function lineConfidence(line: KycTextLine): number {
  if (!line.words.length) return 0;
  return line.words.reduce((sum, w) => sum + w.confidence, 0) / line.words.length;
}

export function dominantSource(line: KycTextLine): "pdf-text" | "ocr" {
  const ocrCount = line.words.filter((w) => w.source === "ocr").length;
  return ocrCount * 2 > line.words.length ? "ocr" : "pdf-text";
}
