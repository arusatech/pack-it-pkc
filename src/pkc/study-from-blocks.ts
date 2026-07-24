import type { PdfBlock, PdfDocumentBlocks, PdfImageBlock, PdfQaBlock, PdfTableBlock } from "../pdf/pdf-block-types.js";
import { blocksToMarkdown, tableRowsToMarkdown } from "../pdf/pdf-blocks-to-markdown.js";
import { asQaBlock, isQaSegment } from "../pdf/pdf-qa.js";
import {
  contentHasChemistryMarkup,
  normalizeChemistryMarkupForStudy,
} from "../pdf/chemistry-normalize.js";
import type { StudyBlock, StudyBlockKind } from "./study-types.js";

function kindForBlock(block: PdfBlock): StudyBlockKind {
  if (block.type === "qa" || isQaSegment(block)) return "qa";
  if (block.segmentTag === "formula") return "formula";
  if (block.segmentTag === "math") return "math";
  if (block.type === "image" || block.segmentTag === "image") return "image";
  if (block.type === "table" || block.segmentTag === "table") return "table";
  if (block.type === "heading") return "heading";
  if (block.type === "list") return "list";
  return "text";
}

function contentFormatFor(block: PdfBlock, content: string): StudyBlock["contentFormat"] {
  if (block.contentFormat === "mhchem" || block.contentFormat === "latex" || block.contentFormat === "mixed") {
    return block.contentFormat;
  }
  if (contentHasChemistryMarkup(content)) return "mixed";
  return block.contentFormat ?? "plain";
}

/** Unique non-empty strings, preserving order. */
function uniqNonEmpty(parts: Array<string | undefined | null>): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of parts) {
    const t = (raw ?? "").trim();
    if (!t || seen.has(t)) continue;
    seen.add(t);
    out.push(t);
  }
  return out;
}

/**
 * Map a canvas/PDF block into a StudyBlock with **searchable text** filled.
 * Image OCR, table rows, QA pairs, formula/math, and plain prose all land in
 * fields that {@link textsForStudyBlock} / BGE / USearch consume.
 */
export function toStudyBlock(block: PdfBlock): StudyBlock {
  const kind = kindForBlock(block);
  const normalizedContent = normalizeChemistryMarkupForStudy(block.content ?? "");
  const base: StudyBlock = {
    id: block.id,
    page: block.page,
    kind,
    title: block.title,
    content: normalizedContent,
    bbox: { ...block.bbox },
    contentFormat: contentFormatFor(block, normalizedContent),
  };

  if (kind === "qa") {
    const qa: PdfQaBlock = block.type === "qa" ? block : asQaBlock(block);
    base.question = normalizeChemistryMarkupForStudy(qa.question.content);
    base.answer = normalizeChemistryMarkupForStudy(qa.answer.content);
    base.content = uniqNonEmpty([base.question, base.answer]).join("\n\n");
    base.contentFormat = contentFormatFor(block, base.content);
    return base;
  }

  if (kind === "table") {
    const table = block as PdfTableBlock;
    if (!base.content.trim() && Array.isArray(table.rows) && table.rows.length) {
      base.content = normalizeChemistryMarkupForStudy(tableRowsToMarkdown(table.rows));
    }
    return base;
  }

  if (kind === "image") {
    const image = block as PdfImageBlock;
    const ocr = normalizeChemistryMarkupForStudy(image.ocrText ?? "").trim();
    const caption = normalizedContent.trim();
    base.ocrText = ocr || undefined;
    // Searchable body: caption + OCR (deduped). Title stays on `title` for chunking.
    base.content = uniqNonEmpty([caption, ocr]).join("\n\n");
    if (image.dataUrl) base.dataUrl = image.dataUrl;
    return base;
  }

  return base;
}

/** Flatten PdfDocumentBlocks into ordered StudyBlock[] plus markdown. */
export function blocksToStudyDocumentParts(doc: PdfDocumentBlocks): {
  blocks: StudyBlock[];
  markdown: string;
} {
  const blocks: StudyBlock[] = [];
  for (let pageIndex = 0; pageIndex < doc.pageCount; pageIndex++) {
    const page = doc.pages[String(pageIndex)];
    if (!page) continue;
    for (const blockId of page.order) {
      const block = page.blocks[blockId];
      if (!block) continue;
      blocks.push(toStudyBlock(block));
    }
  }
  return {
    blocks,
    markdown: blocksToMarkdown(doc),
  };
}
