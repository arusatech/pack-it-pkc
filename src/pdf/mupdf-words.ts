import type { Page, Quad } from "mupdf";
import { continuesWord } from "./page-document.js";
import type { PdfPageLike, PdfWord } from "./pdf-word-types.js";

function quadBounds(quad: Quad): { x0: number; x1: number; top: number; bottom: number } {
  const xs = [quad[0], quad[2], quad[4], quad[6]];
  const ys = [quad[1], quad[3], quad[5], quad[7]];
  return {
    x0: Math.min(...xs),
    x1: Math.max(...xs),
    top: Math.min(...ys),
    bottom: Math.max(...ys),
  };
}

/** Map a MuPDF page to positioned words for form/table heuristics. */
export function pageToWords(page: Page): PdfPageLike {
  const bounds = page.getBounds();
  const pageWidth = bounds[2] - bounds[0];

  const words: PdfWord[] = [];
  let current = "";
  let x0 = 0;
  let x1 = 0;
  let top = 0;
  let bottom = 0;
  const fromHtml = !page.isPDF();
  let lineEnded = false;

  const flush = () => {
    const text = current.trim();
    const last = words[words.length - 1];
    if (text && last && /^\p{M}/u.test(text)) {
      // A vowel sign that MuPDF cut from its word (see `joinBrokenMarks`).
      last.text += text;
      last.x0 = Math.min(last.x0, x0);
      last.x1 = Math.max(last.x1, x1);
      last.bottom = Math.max(last.bottom, bottom);
    } else if (text) words.push({ text, x0, x1, top, bottom });
    current = "";
  };

  const stext = page.toStructuredText("preserve-whitespace");
  try {
    stext.walk({
      onChar(c: string, _origin, _font, _size, quad) {
        if (/\s/.test(c)) {
          flush();
          return;
        }
        const b = quadBounds(quad);
        if (lineEnded && current && !/\p{M}/u.test(c) && !continuesWord({ x0, x1, top, bottom }, b)) flush();
        lineEnded = false;
        if (!current) {
          x0 = b.x0;
          x1 = b.x1;
          top = b.top;
          bottom = b.bottom;
        }
        x0 = Math.min(x0, b.x0);
        x1 = Math.max(x1, b.x1);
        bottom = Math.max(bottom, b.bottom);
        current += c;
      },
      endLine() {
        if (fromHtml) lineEnded = true;
        else flush();
      },
    });
  } finally {
    stext.destroy();
  }
  flush();

  return { width: pageWidth, words };
}
