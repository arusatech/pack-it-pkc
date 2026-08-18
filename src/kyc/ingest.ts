/**
 * KYC document ingest: PDF path reuses the existing MuPDF block extractor + word-position
 * machinery; plain-image path (the dominant mobile-capture case) is new — MuPDF has no
 * structural tagging for a flat photo, so the whole image becomes one `needsOcr` page.
 *
 * All word bboxes are normalized to `[0,1]` fractions of page/image width+height here, at the
 * ingest boundary, so downstream field parsers never need to know which engine (MuPDF digital
 * text layer vs. Tesseract OCR) produced them.
 */

import mupdf from "mupdf";
import { detectFromMagicBytes } from "../detect/magic-bytes.js";
import { extractPdfBlocks } from "../pdf/pdf-extractor.js";
import { pageToWords } from "../pdf/mupdf-words.js";
import type { PdfWord } from "../pdf/pdf-word-types.js";
import type { PdfDocumentBlocks } from "../pdf/pdf-block-types.js";
import { parseDataUrl } from "../pkc/study-assets.js";
import type { KycIngestResult, KycIngestedPage, KycInputKind, KycOcrWord } from "./types.js";

export interface KycIngestMeta {
  mimetype?: string;
  filename?: string;
}

export function detectKycInputKind(bytes: Uint8Array, meta: KycIngestMeta = {}): KycInputKind {
  const magic = detectFromMagicBytes(bytes);
  if (magic?.mime === "application/pdf") return "pdf";
  const mime = (meta.mimetype ?? "").toLowerCase();
  const filename = (meta.filename ?? "").toLowerCase();
  if (mime === "application/pdf" || mime === "application/x-pdf" || filename.endsWith(".pdf")) {
    return "pdf";
  }
  return "image";
}

function normalizePdfWord(w: PdfWord, pageWidth: number, pageHeight: number): KycOcrWord {
  const width = pageWidth || 1;
  const height = pageHeight || 1;
  return {
    text: w.text,
    bbox: {
      x: w.x0 / width,
      y: w.top / height,
      w: (w.x1 - w.x0) / width,
      h: (w.bottom - w.top) / height,
    },
    confidence: 1,
    source: "pdf-text",
  };
}

/** Largest embedded photo (by page-normalized area) across all pages — the KYC document photo candidate. */
async function pickCandidateDocPhoto(bytes: Uint8Array): Promise<KycIngestResult["candidateDocPhoto"]> {
  let doc: PdfDocumentBlocks;
  try {
    doc = await extractPdfBlocks(bytes);
  } catch {
    return null;
  }

  let best: { dataUrl: string; page: number; x: number; y: number; w: number; h: number; area: number } | null =
    null;
  for (const [pageKey, page] of Object.entries(doc.pages)) {
    for (const block of Object.values(page.blocks)) {
      if (block.type !== "image" || !block.dataUrl) continue;
      const pageW = page.width || 1;
      const pageH = page.height || 1;
      const area = (block.bbox.w / pageW) * (block.bbox.h / pageH);
      if (!best || area > best.area) {
        best = {
          dataUrl: block.dataUrl,
          page: Number(pageKey),
          x: block.bbox.x / pageW,
          y: block.bbox.y / pageH,
          w: block.bbox.w / pageW,
          h: block.bbox.h / pageH,
          area,
        };
      }
    }
  }
  if (!best) return null;

  const parsed = parseDataUrl(best.dataUrl);
  if (!parsed) return null;
  return {
    data: parsed.data,
    mimeType: parsed.mimeType,
    bbox: { x: best.x, y: best.y, w: best.w, h: best.h },
    page: best.page,
  };
}

async function ingestPdf(bytes: Uint8Array): Promise<KycIngestResult> {
  const doc = mupdf.Document.openDocument(bytes, "application/pdf");
  const pages: KycIngestedPage[] = [];
  try {
    const pageCount = doc.countPages();
    for (let i = 0; i < pageCount; i++) {
      const page = doc.loadPage(i);
      try {
        const bounds = page.getBounds();
        const pageWidth = bounds[2]! - bounds[0]!;
        const pageHeight = bounds[3]! - bounds[1]!;

        const { words: rawWords } = pageToWords(page);
        const words = rawWords.map((w) => normalizePdfWord(w, pageWidth, pageHeight));

        // Render at a resolution good enough for OCR fallback / face-region search without
        // ballooning memory on large PDFs.
        const scale = pageWidth > 0 ? Math.min(4, 1600 / pageWidth) : 2;
        const matrix = mupdf.Matrix.scale(scale, scale);
        const pixmap = page.toPixmap(matrix, mupdf.ColorSpace.DeviceRGB, false);
        let imageBytes: Uint8Array;
        try {
          imageBytes = pixmap.asPNG();
        } finally {
          pixmap.destroy();
        }

        pages.push({
          index: i,
          imageBytes,
          width: Math.round(pageWidth * scale),
          height: Math.round(pageHeight * scale),
          words,
          needsOcr: words.length === 0,
        });
      } finally {
        page.destroy();
      }
    }
  } finally {
    doc.destroy();
  }

  const candidateDocPhoto = await pickCandidateDocPhoto(bytes);
  const warnings: string[] = [];
  if (pages.every((p) => p.needsOcr)) {
    warnings.push("No digital text layer found on any page — this looks like a scanned PDF; OCR is required.");
  }
  return { kind: "pdf", pages, candidateDocPhoto, warnings };
}

// ── Plain-image (jpg/png) ingest — MuPDF has no structural tagging for a flat photo ────────

function readUint16BE(bytes: Uint8Array, offset: number): number {
  return (bytes[offset]! << 8) | bytes[offset + 1]!;
}
function readUint32BE(bytes: Uint8Array, offset: number): number {
  return (bytes[offset]! << 24) | (bytes[offset + 1]! << 16) | (bytes[offset + 2]! << 8) | bytes[offset + 3]!;
}

/** PNG IHDR chunk: 8-byte signature + 4-byte length + "IHDR" + width(4) + height(4). */
export function pngDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 24) return null;
  const isPng =
    bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
    bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a;
  if (!isPng) return null;
  return { width: readUint32BE(bytes, 16), height: readUint32BE(bytes, 20) };
}

/** Scan JPEG markers for a SOFn (start-of-frame) segment, which carries width/height. */
export function jpegDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 9 < bytes.length) {
    if (bytes[offset] !== 0xff) {
      offset++;
      continue;
    }
    const marker = bytes[offset + 1]!;
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2;
      continue;
    }
    if (marker === 0xd9) break; // EOI
    const segmentLength = readUint16BE(bytes, offset + 2);
    const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isSof) {
      return { height: readUint16BE(bytes, offset + 5), width: readUint16BE(bytes, offset + 7) };
    }
    offset += 2 + segmentLength;
  }
  return null;
}

/**
 * JPEG EXIF orientation tag (0x0112), values 1-8 per the EXIF spec. Returns 1 (normal) when
 * absent or unparseable. Pure byte parsing only — actually rotating pixels needs a canvas
 * (browser) or an image codec (Node), neither of which this platform-neutral module assumes;
 * callers should surface this as a warning and let the host rotate before OCR if needed.
 */
function detectJpegExifOrientation(bytes: Uint8Array): number {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return 1;
  let offset = 2;
  while (offset + 9 < bytes.length) {
    if (bytes[offset] !== 0xff) {
      offset++;
      continue;
    }
    const marker = bytes[offset + 1]!;
    if (marker !== 0xe1) {
      if (marker === 0xd9 || marker === 0xda) break;
      const len = readUint16BE(bytes, offset + 2);
      offset += 2 + len;
      continue;
    }
    const segStart = offset + 4;
    const isExif =
      bytes[segStart] === 0x45 && bytes[segStart + 1] === 0x78 && bytes[segStart + 2] === 0x69 &&
      bytes[segStart + 3] === 0x66 && bytes[segStart + 4] === 0x00 && bytes[segStart + 5] === 0x00;
    if (!isExif) {
      const len = readUint16BE(bytes, offset + 2);
      offset += 2 + len;
      continue;
    }
    const tiffStart = segStart + 6;
    const little = bytes[tiffStart] === 0x49 && bytes[tiffStart + 1] === 0x49;
    const read16 = (o: number) =>
      little ? bytes[o]! | (bytes[o + 1]! << 8) : (bytes[o]! << 8) | bytes[o + 1]!;
    const read32 = (o: number) =>
      little
        ? bytes[o]! | (bytes[o + 1]! << 8) | (bytes[o + 2]! << 16) | (bytes[o + 3]! << 24)
        : readUint32BE(bytes, o);
    const ifd0Offset = tiffStart + read32(tiffStart + 4);
    const entryCount = read16(ifd0Offset);
    for (let i = 0; i < entryCount; i++) {
      const entryOffset = ifd0Offset + 2 + i * 12;
      const tag = read16(entryOffset);
      if (tag === 0x0112) {
        return read16(entryOffset + 8) || 1;
      }
    }
    return 1;
  }
  return 1;
}

/** Best-effort width/height from raw PNG/JPEG header bytes (no decode, no canvas). */
export function imageDimensions(bytes: Uint8Array, mimeType: string): { width: number; height: number } | null {
  return mimeType.includes("jpeg") || mimeType.includes("jpg") ? jpegDimensions(bytes) : pngDimensions(bytes);
}

async function ingestImage(bytes: Uint8Array, mimeType: string): Promise<KycIngestResult> {
  const warnings: string[] = [];
  const isJpeg = mimeType.includes("jpeg") || mimeType.includes("jpg");
  const dims = isJpeg ? jpegDimensions(bytes) : pngDimensions(bytes);
  if (!dims) warnings.push("Could not read image dimensions from header — proceeding with unknown size.");

  if (isJpeg) {
    const orientation = detectJpegExifOrientation(bytes);
    if (orientation !== 1) {
      warnings.push(
        `Image has EXIF orientation ${orientation} (not upright) — rotate before OCR/face-match for best ` +
          "results. This module only parses the tag; actual pixel rotation is a host/canvas concern.",
      );
    }
  }

  const page: KycIngestedPage = {
    index: 0,
    imageBytes: bytes,
    width: dims?.width ?? 0,
    height: dims?.height ?? 0,
    words: [],
    needsOcr: true,
  };

  return {
    kind: "image",
    pages: [page],
    candidateDocPhoto: { data: bytes, mimeType, bbox: { x: 0, y: 0, w: 1, h: 1 }, page: 0 },
    warnings,
  };
}

/** Detect input kind and produce normalized per-page words + raster bytes + a doc-photo candidate. */
export async function extractKycDocumentBlocks(
  bytes: Uint8Array,
  meta: KycIngestMeta = {},
): Promise<KycIngestResult> {
  const kind = detectKycInputKind(bytes, meta);
  if (kind === "pdf") return ingestPdf(bytes);
  const mimeType = meta.mimetype || detectFromMagicBytes(bytes)?.mime || "image/jpeg";
  return ingestImage(bytes, mimeType);
}
