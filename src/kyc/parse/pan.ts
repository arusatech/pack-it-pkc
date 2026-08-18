/**
 * India PAN (Permanent Account Number) card parser.
 *
 * Validation is structural only (regex + 4th-character holder-type check) — PAN has no
 * public, offline-computable checksum digit like Aadhaar's Verhoeff check. Confirming a PAN
 * is actually issued requires an online Income Tax Department lookup, which is explicitly out
 * of scope for this offline-first pipeline.
 */

import type { DocumentTypeParser, KycFieldValidation, KycOcrWord, KycParsedField } from "../types.js";
import { dominantSource, findLabeledValue, fullTextFromLines, lineConfidence, reconstructLines } from "./document-types.js";

const PAN_REGEX = /\b[A-Z]{5}[0-9]{4}[A-Z]\b/;
/** 4th character = holder-type code (P=Individual, C=Company, H=HUF, F=Firm, A=AOP, T=Trust, B=BOI, L=Local Authority, J=Artificial Juridical Person, G=Government). */
const PAN_HOLDER_TYPE_CODES = new Set(["A", "B", "C", "F", "G", "H", "J", "L", "P", "T"]);
const DOB_REGEX = /\b(\d{2})[/.-](\d{2})[/.-](\d{4})\b/;

function isPlausibleDob(day: number, month: number, year: number): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return false;
  const now = new Date();
  if (date.getTime() >= now.getTime()) return false;
  const age = now.getUTCFullYear() - year;
  return age >= 0 && age <= 120;
}

export function isValidPanFormat(pan: string): boolean {
  if (!PAN_REGEX.test(pan)) return false;
  return PAN_HOLDER_TYPE_CODES.has(pan[3]!.toUpperCase());
}

function extractPan(fullText: string): string | null {
  const match = fullText.match(new RegExp(PAN_REGEX.source, "g"));
  return match?.[0] ?? null;
}

export const panParser: DocumentTypeParser = {
  id: "pan",
  expectedFieldKeys: ["idNumber", "firstName", "lastName", "dob"],

  detect(words: KycOcrWord[], fullText: string): number {
    const text = fullText.toUpperCase();
    let score = 0;
    if (extractPan(text)) score += 0.6;
    if (/INCOME TAX DEPARTMENT|PERMANENT ACCOUNT NUMBER|GOVT\.? OF INDIA/.test(text)) score += 0.4;
    return Math.min(1, score);
  },

  parseFields(words: KycOcrWord[], fullText: string): KycParsedField[] {
    const lines = reconstructLines(words);
    const text = fullTextFromLines(lines);
    const fields: KycParsedField[] = [];

    const pan = extractPan(text.toUpperCase()) ?? extractPan(fullText.toUpperCase());
    if (pan) {
      const line = lines.find((l) => l.text.toUpperCase().includes(pan));
      fields.push({
        key: "idNumber",
        value: pan,
        confidence: line ? lineConfidence(line) : 0.5,
        source: line ? dominantSource(line) : "ocr",
      });
    }

    const nameMatch = findLabeledValue(lines, /\bname\b/i);
    if (nameMatch) {
      const parts = nameMatch.value.trim().split(/\s+/);
      const line = lines[nameMatch.index]!;
      fields.push({
        key: "firstName",
        value: parts[0] ?? "",
        confidence: lineConfidence(line),
        source: dominantSource(line),
      });
      fields.push({
        key: "lastName",
        value: parts.slice(1).join(" "),
        confidence: lineConfidence(line),
        source: dominantSource(line),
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

    return fields;
  },

  validateFields(fields: KycParsedField[]): KycFieldValidation[] {
    const validations: KycFieldValidation[] = [];
    const idField = fields.find((f) => f.key === "idNumber");
    if (idField) {
      const valid = isValidPanFormat(idField.value.toUpperCase());
      validations.push({
        key: "idNumber",
        valid,
        reason: valid ? undefined : "PAN does not match the AAAAA9999A structural format",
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
