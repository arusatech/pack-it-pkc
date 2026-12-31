import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import * as XLSX from "xlsx";
import { documentToPages } from "../src/convert/document-pages.js";
import { createEmptyPdfDocumentBlocks, extractPdfPageBlocks } from "../src/pdf/pdf-extractor.js";
import { extractTextInBboxFromPdf } from "../src/pdf/pdf-block-region-processor.js";
import { detectTables } from "../src/pdf/detect-tables.js";
import { openPageDocument } from "../src/pdf/page-document.js";
import type { PdfTableBlock } from "../src/pdf/pdf-block-types.js";

const encode = (text: string) => new TextEncoder().encode(text);
const PNG = Uint8Array.from(atob(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
), (char) => char.charCodeAt(0));

const NOTES = `# Growing wheat

Wheat is sown in November after the first ploughing. The seed goes about five centimetres deep, in rows that are twenty centimetres apart, so that weeds can be pulled between them.

The first watering comes three weeks after sowing. Later waterings follow when the stem grows and when the grain fills.

## Fertilizer

| Stage | Urea | Potash |
| --- | --- | --- |
| Sowing | 50 kg | 20 kg |
| First watering | 60 kg | 0 kg |
| Flowering | 0 kg | 10 kg |

- Test the soil first
- Keep records
`;

describe("documentToPages", () => {
  it("lays text out as pages with real paragraphs, headings and tables", async () => {
    const { bytes } = await documentToPages(encode(NOTES), { fileName: "wheat.md" });
    const { blocks } = await extractPdfPageBlocks(bytes, 0);
    expect(blocks.map((block) => block.type)).toEqual(["heading", "text", "text", "heading", "table", "list"]);
    expect(blocks[1]!.content.replace(/\n/g, " ")).toContain("so that weeds can be pulled between them.");
    expect((blocks[4] as PdfTableBlock).rows).toEqual([
      ["Stage", "Urea", "Potash"],
      ["Sowing", "50 kg", "20 kg"],
      ["First watering", "60 kg", "0 kg"],
      ["Flowering", "0 kg", "10 kg"],
    ]);
  });

  it("splits a long file over several pages", async () => {
    const { bytes } = await documentToPages(encode(NOTES.repeat(8)), { fileName: "long.txt" });
    expect((await createEmptyPdfDocumentBlocks(bytes)).pageCount).toBeGreaterThan(2);
  });

  it("reads Hindi without breaking words, and says when the font is missing", async () => {
    const text = "गेहूँ की पत्तियाँ पीली हो जाती हैं और किसानों को समय पर सिंचाई करनी चाहिए।";
    const { bytes, missingFonts } = await documentToPages(encode(text), { fileName: "hindi.txt", loadFont: async () => null });
    expect(missingFonts).toEqual(["Devanagari"]);
    const read = extractTextInBboxFromPdf(bytes, 0, { x: 0, y: 0, w: 595, h: 842 });
    expect(read.replace(/\n/g, " ")).toBe(text);
  });

  it.each([
    ["Devanagari", "hi", "गेहूँ की पत्तियाँ"], ["Bengali", "bn", "গমের পাতা"], ["Gurmukhi", "pa", "ਕਣਕ ਦੇ ਪੱਤੇ"],
    ["Gujarati", "gu", "ઘઉંના પાંદડા"], ["Oriya", "or", "ଗହମ ପତ୍ର"], ["Tamil", "ta", "கோதுமை இலை"], ["Telugu", "te", "గోధుమ ఆకులు"],
    ["Kannada", "kn", "ಗೋಧಿ ಎಲೆಗಳು"], ["Malayalam", "ml", "ഗോതമ്പ് ഇലകൾ"], ["Arabic", "ar", "أوراق القمح"],
  ])("shows and reads %s with its font", async (script, id, text) => {
    const asked: string[] = [];
    const pages = await documentToPages(encode(text), {
      fileName: "page.txt",
      loadFont: async (name) => { asked.push(name); return new Uint8Array(readFileSync(`assets/fonts/${id}.ttf`)); },
    });
    expect(asked).toEqual([script]);
    expect(pages.missingFonts).toEqual([]);
    const doc = openPageDocument(pages.bytes);
    const used = new Set<string>();
    doc.loadPage(0).toStructuredText().walk({ onChar: (_c, _o, font) => { used.add(font.getName()); } });
    expect([...used]).toContain(`Pages ${script}`);
    const read = extractTextInBboxFromPdf(pages.bytes, 0, { x: 0, y: 0, w: 595, h: 842 });
    expect(read.replace(/\n/g, " ")).toBe(text);
    expect((await extractPdfPageBlocks(pages.bytes, 0)).blocks.map((block) => block.content)).toEqual([text]);
  });

  it("shows an image as a page", async () => {
    const { bytes } = await documentToPages(PNG, { fileName: "photo.png" });
    const { blocks } = await extractPdfPageBlocks(bytes, 0);
    expect(blocks.map((block) => block.type)).toEqual(["image"]);
  });

  it("opens a page it made before, and loads its fonts again", async () => {
    const first = await documentToPages(encode("ข้าวสาลี"), { fileName: "a.txt" });
    const again = await documentToPages(first.bytes, { fileName: "a.txt", loadFont: async () => null });
    expect(again.bytes).toBe(first.bytes);
    expect(again.missingFonts).toEqual(["Thai"]);
  });

  it("does not take two columns of running text for a table", () => {
    const words = (text: string, x: number, top: number) => text.split(" ").map((word, i) => ({
      text: word, x0: x + i * 30, x1: x + i * 30 + 27, top, bottom: top + 11,
    }));
    const page = { width: 595, words: [0, 14, 28, 42].flatMap((y) => [
      ...words("wheat grows best when sown early here", 40, y), ...words("water the field after three weeks pass", 300, y),
    ]) };
    expect(detectTables(page)).toEqual([]);
  });

  it("opens a spreadsheet as a table", async () => {
    const book = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([["Crop", "Price"], ["Wheat", "2275"], ["Rice", "2300"]]), "Prices");
    const bytes = new Uint8Array(XLSX.write(book, { type: "array", bookType: "xlsx" }));
    const pages = await documentToPages(bytes, { fileName: "prices.xlsx" });
    const { blocks } = await extractPdfPageBlocks(pages.bytes, 0);
    expect(blocks.some((block) => block.type === "table" && block.content.includes("2275"))).toBe(true);
  });

  it("leaves a PDF as it is and refuses an empty file", async () => {
    const pdf = encode("%PDF-1.4 rest");
    expect((await documentToPages(pdf, { fileName: "a.pdf" })).bytes).toBe(pdf);
    await expect(documentToPages(encode("  "), { fileName: "empty.txt" })).rejects.toThrow("Nothing was found");
  });
});
