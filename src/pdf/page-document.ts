import mupdf, { type Document, type Font } from "mupdf";

/**
 * Pages come from two kinds of bytes: a real PDF, or HTML made by `documentToPages`
 * from any other file. Everything that reads a page opens it through this module.
 */
export const PAGES_HTML_PREFIX = "<!doctype html><!--pack-it-pages-->";

const PAGE_WIDTH = 595;
const PAGE_HEIGHT = 842;
const PAGE_FONT_SIZE = 11;

const prefixBytes = new TextEncoder().encode(PAGES_HTML_PREFIX);

export function isPagesHtml(bytes: Uint8Array): boolean {
  return bytes.length > prefixBytes.length && prefixBytes.every((byte, i) => bytes[i] === byte);
}

/** HTML has to be laid out before it has pages, so the last one stays open. */
let openHtml: { bytes: Uint8Array; doc: Document } | null = null;

export function openPageDocument(bytes: Uint8Array): Document {
  if (!isPagesHtml(bytes)) return mupdf.Document.openDocument(bytes, "application/pdf");
  if (openHtml?.bytes === bytes) return openHtml.doc;
  openHtml?.doc.destroy();
  openHtml = null;
  const doc = mupdf.Document.openDocument(bytes, "text/html");
  doc.layout(PAGE_WIDTH, PAGE_HEIGHT, PAGE_FONT_SIZE);
  openHtml = { bytes, doc };
  return doc;
}

/** Use instead of `doc.destroy()` for a document from `openPageDocument`. */
export function closePageDocument(doc: Document): void {
  if (doc !== openHtml?.doc) doc.destroy();
}

/** Writing systems MuPDF has no letters for. Names are the ones MuPDF asks for. */
const SCRIPTS = [
  "Devanagari", "Bengali", "Gurmukhi", "Gujarati", "Oriya", "Tamil", "Telugu", "Kannada", "Malayalam",
  "Sinhala", "Arabic", "Hebrew", "Thai",
] as const;
export type PageScript = (typeof SCRIPTS)[number];
/** Returns a TTF or OTF font for the script, or null when there is none. */
export type PageFontLoader = (script: PageScript) => Promise<Uint8Array | null>;

const fonts = new Map<string, Font>();

/** Load fonts for the scripts used in `text`. Without one the letters are blank, but the text can still be read. */
export async function loadPageFonts(text: string, load: PageFontLoader): Promise<PageScript[]> {
  const missing: PageScript[] = [];
  for (const script of SCRIPTS) {
    if (fonts.has(script) || !new RegExp(`\\p{Script=${script}}`, "u").test(text)) continue;
    const bytes = await load(script).catch(() => null);
    if (bytes) fonts.set(script, new mupdf.Font(`Pages ${script}`, bytes));
    else missing.push(script);
  }
  if (fonts.size > 0) mupdf.installLoadFontFunction((_name, script) => fonts.get(script) ?? null);
  return missing;
}

/**
 * Vowel signs drawn before their letter make MuPDF start a new line inside the word.
 * A sign can never start a word, so this is safe for every document.
 */
export function joinBrokenMarks(text: string): string {
  return text.replace(/\s+(?=\p{M})/gu, "");
}

type Box = { x0: number; x1: number; top: number; bottom: number };

/**
 * True when `next` goes on right after `last` on the same row. Pages made from HTML keep every real
 * space, so a new line that MuPDF starts here without one is a break inside a word.
 */
export function continuesWord(last: Box, next: Box): boolean {
  const height = last.bottom - last.top;
  return Math.abs(next.top - last.top) < height * 0.4 && Math.abs(next.x0 - last.x1) < height * 1.1;
}
