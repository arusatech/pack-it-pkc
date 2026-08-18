/**
 * India Aadhaar card parser. Unlike PAN, Aadhaar's 12th digit is a real, publicly documented,
 * offline-computable check digit (UIDAI uses the Verhoeff algorithm) — implemented below, not
 * just a regex.
 */

import type { DocumentTypeParser, KycFieldValidation, KycOcrWord, KycParsedField } from "../types.js";
import { dominantSource, findLabeledValue, fullTextFromLines, lineConfidence, reconstructLines } from "./document-types.js";

const AADHAAR_REGEX = /\b(\d{4})\s?(\d{4})\s?(\d{4})\b/;
const DOB_REGEX = /\b(\d{2})[/.-](\d{2})[/.-](\d{4})\b/;

// ── Verhoeff checksum (standard multiplication/permutation/inverse tables) ─────────────────

const D_TABLE = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
  [1, 2, 3, 4, 0, 6, 7, 8, 9, 5],
  [2, 3, 4, 0, 1, 7, 8, 9, 5, 6],
  [3, 4, 0, 1, 2, 8, 9, 5, 6, 7],
  [4, 0, 1, 2, 3, 9, 5, 6, 7, 8],
  [5, 9, 8, 7, 6, 0, 4, 3, 2, 1],
  [6, 5, 9, 8, 7, 1, 0, 4, 3, 2],
  [7, 6, 5, 9, 8, 2, 1, 0, 4, 3],
  [8, 7, 6, 5, 9, 3, 2, 1, 0, 4],
  [9, 8, 7, 6, 5, 4, 3, 2, 1, 0],
];
const P_TABLE = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
  [1, 5, 7, 6, 2, 8, 3, 0, 9, 4],
  [5, 8, 0, 3, 7, 9, 6, 1, 4, 2],
  [8, 9, 1, 6, 0, 4, 3, 5, 2, 7],
  [9, 4, 5, 3, 1, 2, 6, 8, 7, 0],
  [4, 2, 8, 6, 5, 7, 3, 9, 0, 1],
  [2, 7, 9, 3, 8, 0, 6, 4, 1, 5],
  [7, 0, 4, 6, 9, 1, 3, 2, 5, 8],
];

/** True when `digits` (as a string, including its own check digit) satisfies the Verhoeff checksum. */
export function verhoeffValidate(digits: string): boolean {
  if (!/^\d+$/.test(digits)) return false;
  let c = 0;
  const reversed = digits.split("").reverse().map(Number);
  for (let i = 0; i < reversed.length; i++) {
    c = D_TABLE[c]![P_TABLE[i % 8]![reversed[i]!]!]!;
  }
  return c === 0;
}

function isPlausibleDob(day: number, month: number, year: number): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return false;
  const now = new Date();
  if (date.getTime() >= now.getTime()) return false;
  const age = now.getUTCFullYear() - year;
  return age >= 0 && age <= 120;
}

export function isValidAadhaarFormat(aadhaar: string): boolean {
  const digits = aadhaar.replace(/\s/g, "");
  if (!/^\d{12}$/.test(digits)) return false;
  if (digits[0] === "0" || digits[0] === "1") return false; // UIDAI never issues a leading 0/1
  return verhoeffValidate(digits);
}

function extractAadhaar(fullText: string): string | null {
  const match = fullText.match(AADHAAR_REGEX);
  if (!match) return null;
  return `${match[1]} ${match[2]} ${match[3]}`;
}

export const aadhaarParser: DocumentTypeParser = {
  id: "aadhaar",
  expectedFieldKeys: ["idNumber", "firstName", "lastName", "dob", "gender"],

  detect(words: KycOcrWord[], fullText: string): number {
    const text = fullText.toUpperCase();
    let score = 0;
    const raw = extractAadhaar(text);
    if (raw && isValidAadhaarFormat(raw)) score += 0.65;
    else if (raw) score += 0.3;
    if (/UNIQUE IDENTIFICATION AUTHORITY|GOVERNMENT OF INDIA|AADHAAR/.test(text)) score += 0.35;
    return Math.min(1, score);
  },

  parseFields(words: KycOcrWord[], fullText: string): KycParsedField[] {
    const lines = reconstructLines(words);
    const text = fullTextFromLines(lines);
    const fields: KycParsedField[] = [];

    const aadhaar = extractAadhaar(text) ?? extractAadhaar(fullText);
    if (aadhaar) {
      const digits = aadhaar.replace(/\s/g, "");
      const line = lines.find((l) => l.text.replace(/\s/g, "").includes(digits));
      fields.push({
        key: "idNumber",
        value: aadhaar,
        confidence: line ? lineConfidence(line) : 0.5,
        source: line ? dominantSource(line) : "ocr",
      });
    }

    const dobMatch = text.match(DOB_REGEX);
    if (dobMatch) {
      const line = lines.find((l) => l.text.includes(dobMatch[0]));
      fields.push({
        key: "dob",
        value: `${dobMatch[3]}-${dobMatch[2]}-${dobMatch[1]}`,
        confidence: line ? lineConfidence(line) : 0.5,
        source: line ? dominantSource(line) : "ocr",
      });
    }

    const genderMatch = text.match(/\b(MALE|FEMALE|TRANSGENDER)\b/i);
    if (genderMatch) {
      const line = lines.find((l) => new RegExp(genderMatch[0], "i").test(l.text));
      fields.push({
        key: "gender",
        value: genderMatch[0].toUpperCase(),
        confidence: line ? lineConfidence(line) : 0.5,
        source: line ? dominantSource(line) : "ocr",
      });
    }

    // Name is typically the line immediately above DOB/gender on Aadhaar cards; fall back to a
    // "Name" label if present (less common on the physical card, more common on e-Aadhaar PDFs).
    const nameMatch = findLabeledValue(lines, /\bname\b/i);
    let nameLine = nameMatch ? lines[nameMatch.index] : undefined;
    if (!nameLine) {
      const anchorIdx = lines.findIndex((l) => DOB_REGEX.test(l.text) || /MALE|FEMALE/i.test(l.text));
      if (anchorIdx > 0) nameLine = lines[anchorIdx - 1];
    }
    if (nameLine?.text.trim()) {
      const parts = nameLine.text.trim().split(/\s+/);
      fields.push({
        key: "firstName",
        value: parts[0] ?? "",
        confidence: lineConfidence(nameLine),
        source: dominantSource(nameLine),
      });
      fields.push({
        key: "lastName",
        value: parts.slice(1).join(" "),
        confidence: lineConfidence(nameLine),
        source: dominantSource(nameLine),
      });
    }

    return fields;
  },

  validateFields(fields: KycParsedField[]): KycFieldValidation[] {
    const validations: KycFieldValidation[] = [];
    const idField = fields.find((f) => f.key === "idNumber");
    if (idField) {
      const valid = isValidAadhaarFormat(idField.value);
      validations.push({
        key: "idNumber",
        valid,
        reason: valid ? undefined : "Aadhaar number fails the 12-digit Verhoeff checksum",
      });
    }
    const dobField = fields.find((f) => f.key === "dob");
    if (dobField) {
      const [y, m, d] = dobField.value.split("-").map(Number);
      const valid = !!y && !!m && !!d && isPlausibleDob(d, m, y);
      validations.push({ key: "dob", valid, reason: valid ? undefined : "Date of birth is not a plausible past date" });
    }
    return validations;
  },
};
