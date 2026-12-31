import mupdf from "mupdf";
import type { PdfBlock, PdfTableBlock } from "../pdf/pdf-block-types.js";
import { PAGES_HTML_PREFIX, isPagesHtml, loadPageFonts, type PageFontLoader, type PageScript } from "../pdf/page-document.js";
import { markdownToStudyBlocks } from "../pkc/markdown-to-study-blocks.js";
import { toBase64 } from "../utils/binary.js";
import { preprocessDocx } from "./docx/pre-process.js";
import { MarkItDown } from "./mark-it-down.js";

export type DocumentPages = {
  /** Pass to `createEmptyPdfDocumentBlocks` and `PdfCanvasEditor` like a PDF. */
  bytes: Uint8Array;
  /** Scripts that will show as blanks because no font was found. */
  missingFonts: PageScript[];
};

const PAGE_CSS = [
  "@page{margin:42pt 48pt}",
  "body{font-family:sans-serif;line-height:1.45}",
  "h1{font-size:1.7em}h2{font-size:1.45em}h3,h4,h5,h6{font-size:1.2em}",
  "table{width:100%;border-collapse:collapse;margin:8pt 0}",
  "td,th{border:1px solid #888;padding:4pt 14pt 4pt 6pt;text-align:left;vertical-align:top}",
  "td p,th p{margin:0}",
].join("");

const PAGE_AREA = { w: 495, h: 730 };

const IMAGE_TYPES: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp",
};

const escapeHtml = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** Pages show words, so Markdown marks are taken off. */
const plain = (text: string) => escapeHtml(text
  .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
  .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
  .replace(/(\*\*|__)(?=\S)([\s\S]*?\S)\1/g, "$2")
  .replace(/`([^`]+)`/g, "$1")
  .replace(/\\([\\`*_{}[\]()#+\-.!|])/g, "$1"));

function blockHtml(block: PdfBlock): string {
  if (block.type === "table") {
    return `<table>${(block as PdfTableBlock).rows.map((row, i) =>
      `<tr>${row.map((cell) => (i === 0 ? `<th>${plain(cell)}</th>` : `<td>${plain(cell)}</td>`)).join("")}</tr>`).join("")}</table>`;
  }
  if (block.type === "heading") return `<h1>${plain(block.content)}</h1>`;
  if (block.type === "list") return `<ul>${block.content.split("\n").map((item) => `<li>${plain(item)}</li>`).join("")}</ul>`;
  return `<p>${plain(block.content).replace(/\n/g, "<br/>")}</p>`;
}

function markdownToHtml(markdown: string): string {
  const page = markdownToStudyBlocks(markdown).pages["0"]!;
  return page.order.map((id) => blockHtml(page.blocks[id]!)).join("\n");
}

async function wordToHtml(bytes: Uint8Array): Promise<string> {
  const loaded = await import("mammoth");
  const mammoth = (("default" in loaded && loaded.default) || loaded) as {
    convertToHtml(input: { buffer: Uint8Array; arrayBuffer: ArrayBuffer }): Promise<{ value: string }>;
  };
  const docx = await preprocessDocx(bytes);
  // Node reads `buffer`, the browser build reads `arrayBuffer`.
  return (await mammoth.convertToHtml({ buffer: docx, arrayBuffer: docx.slice().buffer as ArrayBuffer })).value;
}

/** Markdown loses the grid of a sheet, so the table is taken as it is. */
async function sheetsToHtml(bytes: Uint8Array): Promise<string> {
  const XLSX = await import("xlsx");
  const book = XLSX.read(bytes, { type: "array" });
  return book.SheetNames.map((name) =>
    `<h1>${escapeHtml(name)}</h1>${XLSX.utils.sheet_to_html(book.Sheets[name]!, { header: "", footer: "" } as object)}`).join("");
}

/** The largest size that fits on one page. */
function imageHtml(bytes: Uint8Array, type: string): string {
  const image = new mupdf.Image(bytes);
  const scale = Math.min(PAGE_AREA.w / image.getWidth(), PAGE_AREA.h / image.getHeight());
  const [w, h] = [image.getWidth(), image.getHeight()].map((size) => Math.max(1, Math.floor(size * scale)));
  image.destroy();
  return `<img style="width:${w}pt;height:${h}pt" src="data:${type};base64,${toBase64(bytes)}"/>`;
}

/** MuPDF cannot read WebP. */
async function webpToPng(bytes: Uint8Array): Promise<Uint8Array> {
  if (typeof createImageBitmap !== "function" || typeof document === "undefined") {
    throw new Error("WebP images can only be opened in a browser. Use PNG or JPEG.");
  }
  const image = await createImageBitmap(new Blob([bytes as BlobPart], { type: "image/webp" }));
  const canvas = document.createElement("canvas");
  canvas.width = image.width;
  canvas.height = image.height;
  canvas.getContext("2d")!.drawImage(image, 0, 0);
  image.close();
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
  if (!blob) throw new Error("This image could not be read.");
  return new Uint8Array(await blob.arrayBuffer());
}

/**
 * Open any supported file as pages, so regions can be drawn and tagged on it like on a PDF.
 * A PDF is returned as it is, and so are bytes this function made before (their fonts are loaded again). Word, slides, sheets, books, text and images are laid out on A4 pages.
 */
export async function documentToPages(
  bytes: Uint8Array,
  options: { fileName: string; mimeType?: string; loadFont?: PageFontLoader },
): Promise<DocumentPages> {
  if (isPagesHtml(bytes)) {
    const html = new TextDecoder().decode(bytes);
    return { bytes, missingFonts: options.loadFont ? await loadPageFonts(html, options.loadFont) : [] };
  }
  const extension = options.fileName.split(".").pop()?.toLowerCase() ?? "";
  if (String.fromCharCode(...bytes.subarray(0, 5)) === "%PDF-" || extension === "pdf") return { bytes, missingFonts: [] };
  if (extension === "doc") throw new Error("Old .doc files cannot be read. Save it as DOCX or PDF and add it again.");

  let body: string;
  const imageType = IMAGE_TYPES[extension];
  if (imageType) {
    const image = extension === "webp" ? await webpToPng(bytes) : bytes;
    body = imageHtml(image, extension === "webp" ? "image/png" : imageType);
  } else if (extension === "docx") {
    body = await wordToHtml(bytes);
  } else if (extension === "xlsx" || extension === "xls") {
    body = await sheetsToHtml(bytes);
  } else {
    const { markdown } = await new MarkItDown().convertBytes(bytes, {
      filename: options.fileName, extension: `.${extension}`, mimetype: options.mimeType || undefined,
    });
    body = markdownToHtml(markdown ?? "");
  }
  if (!imageType && !/<img\b/i.test(body) && !body.replace(/<[^>]*>|\s/g, "")) {
    throw new Error("Nothing was found in this file.");
  }
  const missingFonts = options.loadFont && !imageType ? await loadPageFonts(body, options.loadFont) : [];
  return {
    bytes: new TextEncoder().encode(`${PAGES_HTML_PREFIX}<html><head><style>${PAGE_CSS}</style></head><body>${body}</body></html>`),
    missingFonts,
  };
}
