/**
 * Field masking — applied ONLY when building the QR-facing payload (qr/payload.ts), never
 * before packing the archival record. The local PKC record keeps full unmasked values.
 */

import type { KycDocumentType, KycParsedField } from "./types.js";

/** Keep the last `keepLast` characters, replace the rest with `X`. */
export function maskKeepLast(value: string, keepLast = 4): string {
  const trimmed = value.trim();
  if (trimmed.length <= keepLast) return trimmed;
  const masked = "X".repeat(trimmed.length - keepLast);
  return masked + trimmed.slice(-keepLast);
}

/** PAN: keep last 4 characters visible (e.g. `ABCDE1234F` -> `XXXXXX234F`). */
export function maskPan(pan: string): string {
  return maskKeepLast(pan.toUpperCase().replace(/\s/g, ""), 4);
}

/** Aadhaar: UIDAI "masked Aadhaar" convention — first 8 digits hidden, last 4 shown, grouped. */
export function maskAadhaar(aadhaar: string): string {
  const digits = aadhaar.replace(/\D/g, "");
  if (digits.length !== 12) return maskKeepLast(digits, 4);
  return `XXXX XXXX ${digits.slice(-4)}`;
}

export function maskGenericId(id: string): string {
  return maskKeepLast(id.toUpperCase().replace(/\s/g, ""), 4);
}

export function maskIdNumber(documentType: KycDocumentType, idNumber: string): string {
  if (!idNumber) return "";
  switch (documentType) {
    case "pan":
      return maskPan(idNumber);
    case "aadhaar":
      return maskAadhaar(idNumber);
    default:
      return maskGenericId(idNumber);
  }
}

export interface MaskedKycFields {
  firstName: string;
  lastName: string;
  dob: string;
  idNumberMasked: string;
}

export function maskKycFields(fields: KycParsedField[], documentType: KycDocumentType): MaskedKycFields {
  const get = (key: string) => fields.find((f) => f.key === key)?.value ?? "";
  return {
    firstName: get("firstName"),
    lastName: get("lastName"),
    dob: get("dob"),
    idNumberMasked: maskIdNumber(documentType, get("idNumber")),
  };
}
