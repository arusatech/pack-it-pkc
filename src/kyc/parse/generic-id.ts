/** Fallback parser for ID documents that don't match a known type (PAN, Aadhaar). */

import type { DocumentTypeParser, KycFieldValidation, KycOcrWord, KycParsedField } from "../types.js";
import { dominantSource, findLabeledValue, fullTextFromLines, lineConfidence, reconstructLines } from "./document-types.js";

/** A plausible ID-number token: 5-20 chars, at least one digit, mostly alphanumeric. */
const ID_TOKEN_REGEX = /\b(?=[A-Z0-9-]*\d)[A-Z0-9-]{5,20}\b/;

export const genericIdParser: DocumentTypeParser = {
  id: "generic_id",
  expectedFieldKeys: ["idNumber", "firstName", "lastName"],

  detect(): number {
    // Always available as the last-resort fallback; document-types.ts only reaches for this
    // when every specific parser scores below the confidence floor.
    return 0.1;
  },

  parseFields(words: KycOcrWord[], fullText: string): KycParsedField[] {
    const lines = reconstructLines(words);
    const text = fullTextFromLines(lines);
    const fields: KycParsedField[] = [];

    const idMatch = text.toUpperCase().match(new RegExp(ID_TOKEN_REGEX.source, "g"));
    if (idMatch?.[0]) {
      const line = lines.find((l) => l.text.toUpperCase().includes(idMatch[0]!));
      fields.push({
        key: "idNumber",
        value: idMatch[0],
        confidence: line ? lineConfidence(line) * 0.6 : 0.3,
        source: line ? dominantSource(line) : "ocr",
      });
    }

    const nameMatch = findLabeledValue(lines, /\bname\b/i);
    if (nameMatch) {
      const parts = nameMatch.value.trim().split(/\s+/);
      const line = lines[nameMatch.index]!;
      fields.push({ key: "firstName", value: parts[0] ?? "", confidence: lineConfidence(line), source: dominantSource(line) });
      fields.push({
        key: "lastName",
        value: parts.slice(1).join(" "),
        confidence: lineConfidence(line),
        source: dominantSource(line),
      });
    }

    return fields;
  },

  validateFields(fields: KycParsedField[]): KycFieldValidation[] {
    const idField = fields.find((f) => f.key === "idNumber");
    if (!idField) return [];
    return [{ key: "idNumber", valid: idField.value.length >= 5, reason: undefined }];
  },
};
