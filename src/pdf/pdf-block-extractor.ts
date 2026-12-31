import mupdf, { type Image, type Page, type Rect, type StructuredText } from "mupdf";
import { toBase64 } from "../utils/binary.js";
import { detectTables } from "./detect-tables.js";
import { pageToWords } from "./mupdf-words.js";
import { continuesWord, joinBrokenMarks } from "./page-document.js";
import type {
  ExtractPdfBlocksOptions,
  PdfBBox,
  PdfBlock,
  PdfDocumentBlocks,
  PdfImageBlock,
  PdfPageBlocks,
  PdfTableBlock,
  PdfTextBlock,
} from "./pdf-block-types.js";
import { rectToBbox, sortBlocksByPosition } from "./pdf-block-types.js";
import { tableRowsToMarkdown } from "./pdf-blocks-to-markdown.js";

interface MupdfLineJson {
  text?: string;
  font?: { size?: number };
  bbox?: { x: number; y: number; w: number; h: number };
  /** Every letter is bold. MuPDF only gives the weight of the first one. */
  bold?: boolean;
}

interface MupdfBlockJson {
  type?: string;
  bbox?: { x: number; y: number; w: number; h: number };
  lines?: MupdfLineJson[];
}

interface MupdfStextJson {
  blocks?: MupdfBlockJson[];
}

function bytesToBase64(bytes: Uint8Array): string {
  return toBase64(bytes);
}

function detectListType(text: string): "list" | "text" {
  return /^\s*([•·▪◦\-*]|\d+[.)])\s+\S/.test(text) ? "list" : "text";
}

/** Put lines that MuPDF cut inside a word back together (see `continuesWord`). */
function joinCutLines(lines: MupdfLineJson[]): MupdfLineJson[] {
  const out: MupdfLineJson[] = [];
  for (const line of lines) {
    const last = out[out.length - 1];
    const box = (item: MupdfLineJson) => ({
      x0: item.bbox!.x, x1: item.bbox!.x + item.bbox!.w, top: item.bbox!.y, bottom: item.bbox!.y + item.bbox!.h,
    });
    if (last?.bbox && line.bbox && (/^\p{M}/u.test(line.text ?? "") || continuesWord(box(last), box(line)))) {
      out[out.length - 1] = {
        ...last,
        text: `${last.text ?? ""}${line.text ?? ""}`,
        bbox: lineBbox([last, line], last.bbox),
      };
    } else out.push(line);
  }
  return out;
}

function lineBbox(lines: MupdfLineJson[], fallback: PdfBBox): PdfBBox {
  const boxes = lines.flatMap((line) => line.bbox ?? []);
  if (!boxes.length) return fallback;
  const x = Math.min(...boxes.map((box) => box.x));
  const y = Math.min(...boxes.map((box) => box.y));
  return {
    x,
    y,
    w: Math.max(...boxes.map((box) => box.x + box.w)) - x,
    h: Math.max(...boxes.map((box) => box.y + box.h)) - y,
  };
}

/** Pieces on one row, such as a list number and its text, stay on one line. */
function joinRows(lines: MupdfLineJson[], lineBreak: string): string {
  return lines.reduce((out, line, i) => {
    const [a, b] = [lines[i - 1]?.bbox, line.bbox];
    const sameRow = a && b && Math.abs(a.y + a.h / 2 - (b.y + b.h / 2)) < Math.min(a.h, b.h) * 0.4;
    return `${out}${i === 0 ? "" : sameRow ? " " : lineBreak}${(line.text ?? "").trim()}`;
  }, "");
}

function markBoldLines(stext: StructuredText, json: MupdfStextJson): void {
  const bold: boolean[] = [];
  let letters = 0;
  let boldLetters = 0;
  stext.walk({
    beginLine() {
      letters = 0;
      boldLetters = 0;
    },
    onChar(c, _origin, font) {
      if (!/\p{L}/u.test(c)) return;
      letters += 1;
      if (font.isBold()) boldLetters += 1;
    },
    endLine() {
      bold.push(letters > 0 && boldLetters === letters);
    },
  });
  const lines = (json.blocks ?? []).flatMap((block) => (block.type === "text" ? block.lines ?? [] : []));
  if (lines.length === bold.length) lines.forEach((line, i) => { line.bold = bold[i]; });
}

function textBlocksFromStructuredJson(
  json: MupdfStextJson,
  pageIndex: number,
  headingScale: number,
  pageHeight: number,
): PdfTextBlock[] {
  const text = (line: MupdfLineJson) => (line.text ?? "").trim();
  const lines = (json.blocks ?? []).flatMap((block) => (block.type === "text" ? block.lines ?? [] : [])).filter(text);

  // The size used by most of the text is the body. Bigger or bold short lines are headings.
  const charsBySize = new Map<number, number>();
  for (const line of lines) {
    const size = line.font?.size ?? 12;
    charsBySize.set(size, (charsBySize.get(size) ?? 0) + text(line).length);
  }
  const bodySize = [...charsBySize].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 12;
  const boldIsRare = lines.filter((line) => line.bold).length < lines.length * 0.4;
  const isHeading = (line: MupdfLineJson) => {
    const value = text(line);
    if (value.length > 120 || !/\p{L}/u.test(value) || detectListType(value) === "list") return false;
    return (line.font?.size ?? 12) >= bodySize * headingScale
      || (!!line.bold && boldIsRare && !/[.!?:;,।]$/.test(value));
  };

  const blocks: PdfTextBlock[] = [];
  for (const block of json.blocks ?? []) {
    if (block.type !== "text" || !block.bbox) continue;
    // A heading and its paragraph can share one block.
    const parts: Array<{ heading: boolean; lines: MupdfLineJson[] }> = [];
    for (const line of (block.lines ?? []).filter(text)) {
      const heading = isHeading(line);
      const last = parts[parts.length - 1];
      if (last?.heading === heading) last.lines.push(line);
      else parts.push({ heading, lines: [line] });
    }
    for (const part of parts) {
      const content = joinBrokenMarks(joinRows(part.lines, part.heading ? " " : "\n"));
      const bbox = lineBbox(part.lines, block.bbox);
      const inMargin = bbox.y < pageHeight * 0.08 || bbox.y + bbox.h > pageHeight * 0.92;
      if (inMargin && /^(?:page\s*)?\d+(?:\s*(?:\/|of)\s*\d+)?$/i.test(content)) continue;
      blocks.push({
        id: "",
        type: part.heading ? "heading" : detectListType(content),
        page: pageIndex,
        bbox,
        content,
        lines: content.split("\n"),
      });
    }
  }
  return blocks;
}
type PageImage = { bbox: PdfBBox; width: number; height: number; dataUrl: () => string };

function pngDataUrl(pixmap: { asPNG(): Uint8Array; destroy(): void }): string {
  try {
    return `data:image/png;base64,${bytesToBase64(pixmap.asPNG())}`;
  } finally {
    pixmap.destroy();
  }
}

/** Draw one area of the page, for a picture that is stored in slices. */
function drawArea(page: Page, bbox: PdfBBox): PageImage {
  const scale = Math.min(3, 2000 / Math.max(bbox.w, bbox.h));
  const width = Math.max(1, Math.round(bbox.w * scale));
  const height = Math.max(1, Math.round(bbox.h * scale));
  return {
    bbox,
    width,
    height,
    dataUrl: () => {
      const pixmap = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, width, height], false);
      pixmap.clear(255);
      const device = new mupdf.DrawDevice([scale, 0, 0, scale, -bbox.x * scale, -bbox.y * scale], pixmap);
      try {
        page.run(device, mupdf.Matrix.identity);
        device.close();
      } finally {
        device.destroy();
      }
      return pngDataUrl(pixmap);
    },
  };
}

const MIN_PICTURE_SIZE = 24;

function imageBlocksFromPage(page: Page, pageIndex: number, headings: PdfBlock[]): PdfImageBlock[] {
  const images: PageImage[] = [];
  const stext = page.toStructuredText("preserve-images");
  try {
    stext.walk({
      onImageBlock(bbox: Rect, _transform, image: Image) {
        images.push({
          bbox: rectToBbox(bbox),
          width: image.getWidth(),
          height: image.getHeight(),
          dataUrl: () => pngDataUrl(image.toPixmap()),
        });
      },
    });

    // Slices of one picture touch each other and have the same left and right edges.
    images.sort((one, two) => Math.round(one.bbox.x - two.bbox.x) || one.bbox.y - two.bbox.y);
    const whole: PageImage[] = [];
    for (const image of images) {
      const last = whole[whole.length - 1]?.bbox;
      const { bbox } = image;
      if (last && Math.abs(last.x - bbox.x) < 2 && Math.abs(last.w - bbox.w) < 2 && Math.abs(last.y + last.h - bbox.y) < 2) {
        whole[whole.length - 1] = drawArea(page, { ...last, h: bbox.y + bbox.h - last.y });
      } else whole.push(image);
    }

    // Lines, bullets and the coloured box behind a title are not pictures to learn from.
    return whole
      .filter(({ bbox }) => bbox.w >= MIN_PICTURE_SIZE && bbox.h >= MIN_PICTURE_SIZE
        && !headings.some((heading) => isInside(heading.bbox, bbox)))
      .map((image, index): PdfImageBlock => ({
        id: "",
        type: "image",
        page: pageIndex,
        bbox: image.bbox,
        content: `Image ${index + 1}`,
        width: image.width,
        height: image.height,
        dataUrl: image.dataUrl(),
      }));
  } finally {
    stext.destroy();
  }
}

function isInside(inner: PdfBBox, outer: PdfBBox): boolean {
  const x = inner.x + inner.w / 2;
  const y = inner.y + inner.h / 2;
  return x >= outer.x && x <= outer.x + outer.w && y >= outer.y && y <= outer.y + outer.h;
}

function extractPageBlocks(
  page: Page,
  pageIndex: number,
  options: Required<ExtractPdfBlocksOptions>,
): PdfBlock[] {
  const bounds = page.getBounds();
  const tables = detectTables(pageToWords(page));
  const blocks: PdfBlock[] = tables.map(({ rows, bbox }): PdfTableBlock => ({
    id: "",
    type: "table",
    page: pageIndex,
    bbox,
    rows,
    content: tableRowsToMarkdown(rows),
  }));

  const stext = page.toStructuredText("preserve-whitespace");
  try {
    const json = JSON.parse(stext.asJSON()) as MupdfStextJson;
    markBoldLines(stext, json);
    // Text already in a table is not repeated as paragraphs.
    for (const block of json.blocks ?? []) {
      if (!page.isPDF() && block.lines) block.lines = joinCutLines(block.lines);
      block.lines = block.lines?.filter((line) => !line.bbox || !tables.some((table) => isInside(line.bbox!, table.bbox)));
    }
    blocks.push(...textBlocksFromStructuredJson(json, pageIndex, options.headingScale, bounds[3] - bounds[1]));
  } finally {
    stext.destroy();
  }

  blocks.push(...imageBlocksFromPage(page, pageIndex, blocks.filter((block) => block.type === "heading")));

  const sorted = options.sort ? sortBlocksByPosition(blocks) : blocks;
  return sorted.map((block, index) => ({
    ...block,
    id: `p${pageIndex}-b${index}`,
    page: pageIndex,
  }));
}
export function extractPageBlocksFromPage(
  page: Page,
  pageIndex: number,
  options?: ExtractPdfBlocksOptions,
): { width: number; height: number; blocks: PdfBlock[] } {
  const resolved: Required<ExtractPdfBlocksOptions> = {
    sort: options?.sort ?? true,
    headingScale: options?.headingScale ?? 1.15,
  };
  const bounds = page.getBounds();
  const blocks = extractPageBlocks(page, pageIndex, resolved);
  return {
    width: bounds[2] - bounds[0],
    height: bounds[3] - bounds[1],
    blocks,
  };
}

export function buildPdfDocumentBlocks(
  pageResults: Array<{ width: number; height: number; blocks: PdfBlock[] }>,
  meta?: { title?: string | null },
): PdfDocumentBlocks {
  const pages: Record<string, PdfPageBlocks> = {};

  pageResults.forEach((result, pageIndex) => {
    const blocksMap: Record<string, PdfBlock> = {};
    const order: string[] = [];
    for (const block of result.blocks) {
      blocksMap[block.id] = block;
      order.push(block.id);
    }
    pages[String(pageIndex)] = {
      width: result.width,
      height: result.height,
      blocks: blocksMap,
      order,
    };
  });

  return {
    version: 1,
    title: meta?.title ?? null,
    pageCount: pageResults.length,
    pages,
  };
}

/** Get a single block by id (`p0-b2`) from a document model. */
export function getPdfBlock(doc: PdfDocumentBlocks, blockId: string): PdfBlock | undefined {
  const pageKey = blockId.match(/^p(\d+)-/)?.[1];
  if (!pageKey) return undefined;
  return doc.pages[pageKey]?.blocks[blockId];
}

/** Replace a block in the document model (for editors). */
export function setPdfBlock(doc: PdfDocumentBlocks, block: PdfBlock): PdfDocumentBlocks {
  const pageKey = String(block.page);
  const page = doc.pages[pageKey];
  if (!page) return doc;

  return {
    ...doc,
    pages: {
      ...doc.pages,
      [pageKey]: {
        ...page,
        blocks: {
          ...page.blocks,
          [block.id]: block,
        },
      },
    },
  };
}
