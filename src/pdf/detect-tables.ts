import type { PdfBBox } from "./pdf-block-types.js";
import { wordsToBbox } from "./pdf-block-types.js";
import type { PdfPageLike, PdfWord } from "./pdf-word-types.js";

export interface DetectedTable {
  rows: string[][];
  bbox: PdfBBox;
}

interface Cell {
  x0: number;
  x1: number;
  words: PdfWord[];
}

interface Line {
  cells: Cell[];
  top: number;
  bottom: number;
}

const COLUMN_TOLERANCE = 10;
/** Two columns of running text look like a two-column table with long cells. */
const MAX_AVERAGE_CELL_CHARS = 32;

const cellText = (cell: Cell) => cell.words.map((word) => word.text).join(" ");

/** Words on one line, split into cells wherever the space is much wider than a normal word space. */
function toLines(words: PdfWord[]): Line[] {
  const lines: PdfWord[][] = [];
  for (const word of [...words].sort((a, b) => a.top + a.bottom - (b.top + b.bottom))) {
    const middle = (word.top + word.bottom) / 2;
    const line = lines[lines.length - 1];
    const same = line && middle < line[0]!.bottom && middle > line[0]!.top
      && Math.abs(middle - (line[0]!.top + line[0]!.bottom) / 2) < (line[0]!.bottom - line[0]!.top) * 0.4;
    if (same) line.push(word);
    else lines.push([word]);
  }
  return lines.map((line) => {
    line.sort((a, b) => a.x0 - b.x0);
    const height = Math.max(...line.map((word) => word.bottom - word.top));
    const gap = Math.max(9, height * 0.75);
    const cells: Cell[] = [];
    for (const word of line) {
      const cell = cells[cells.length - 1];
      if (cell && word.x0 - cell.x1 < gap) {
        cell.words.push(word);
        cell.x1 = Math.max(cell.x1, word.x1);
      } else cells.push({ x0: word.x0, x1: word.x1, words: [word] });
    }
    return { cells, top: Math.min(...line.map((w) => w.top)), bottom: Math.max(...line.map((w) => w.bottom)) };
  });
}

/** Same column when the left edges, right edges or middles line up. */
function sameColumn(a: Cell, b: Cell): boolean {
  return Math.abs(a.x0 - b.x0) <= COLUMN_TOLERANCE
    || Math.abs(a.x1 - b.x1) <= COLUMN_TOLERANCE
    || Math.abs((a.x0 + a.x1) / 2 - (b.x0 + b.x1) / 2) <= COLUMN_TOLERANCE;
}

/** Tables on a page, found from words that line up in columns over at least two rows. */
export function detectTables(page: PdfPageLike): DetectedTable[] {
  const lines = toLines(page.words);
  const tables: DetectedTable[] = [];

  let i = 0;
  while (i < lines.length) {
    const first = lines[i]!;
    if (first.cells.length < 2) {
      i++;
      continue;
    }
    // The widest cell seen in each column, used to place the cells of later rows.
    const columns = first.cells.map((cell) => ({ ...cell }));
    const rows: Cell[][][] = [first.cells.map((cell) => [cell])];
    const used: PdfWord[] = first.cells.flatMap((cell) => cell.words);
    let full = 1;
    let last = first;
    let next = i + 1;
    for (; next < lines.length; next++) {
      const line = lines[next]!;
      const height = line.bottom - line.top;
      const space = line.top - last.bottom;
      if (space > height * 2.5) break;
      const places = line.cells.map((cell) => columns.findIndex((column) => sameColumn(column, cell)));
      if (places.includes(-1) || new Set(places).size !== places.length) break;
      const wrapped = space < height * 0.6 && line.cells.length < columns.length
        && (places[0] !== 0 || (line.cells.length === 1 && line.cells[0]!.x1 < columns[1]!.x0));
      if (line.cells.length < 2 && !wrapped) break;
      const row: Cell[][] = wrapped ? rows[rows.length - 1]! : columns.map(() => []);
      line.cells.forEach((cell, index) => {
        const place = places[index]!;
        row[place]!.push(cell);
        columns[place]!.x0 = Math.min(columns[place]!.x0, cell.x0);
        columns[place]!.x1 = Math.max(columns[place]!.x1, cell.x1);
      });
      if (!wrapped) {
        rows.push(row);
        full++;
      }
      used.push(...line.cells.flatMap((cell) => cell.words));
      last = line;
    }

    const text = rows.map((row) => row.map((cells) => cells.map(cellText).join(" ")));
    const filled = text.flat().filter(Boolean);
    const average = filled.reduce((sum, cell) => sum + cell.length, 0) / filled.length;
    if (full >= 2 && average <= MAX_AVERAGE_CELL_CHARS) {
      tables.push({ rows: text, bbox: wordsToBbox(used) });
      i = next;
    } else i++;
  }
  return tables;
}
