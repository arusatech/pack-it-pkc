import { describe, expect, it } from "vitest";
import { maskAadhaar, maskGenericId, maskKeepLast, maskKycFields, maskPan } from "../src/kyc/mask.js";

describe("kyc mask", () => {
  it("keeps only the last N characters visible", () => {
    expect(maskKeepLast("ABCDEFGH", 4)).toBe("XXXXEFGH");
    expect(maskKeepLast("AB", 4)).toBe("AB");
  });

  it("masks PAN keeping the last 4 characters", () => {
    expect(maskPan("ABCDE1234F")).toBe("XXXXXX234F");
  });

  it("masks Aadhaar per the UIDAI convention (first 8 hidden, last 4 shown)", () => {
    expect(maskAadhaar("2345 6789 0123")).toBe("XXXX XXXX 0123");
    expect(maskAadhaar("234567890123")).toBe("XXXX XXXX 0123");
  });

  it("falls back to keep-last-4 for a malformed Aadhaar", () => {
    expect(maskAadhaar("12345")).toBe(maskKeepLast("12345", 4));
  });

  it("masks a generic id keeping the last 4 characters", () => {
    expect(maskGenericId("XY-9988771")).toBe("XXXXXX8771");
  });

  it("builds masked QR-ready fields from parsed fields", () => {
    const masked = maskKycFields(
      [
        { key: "firstName", value: "Jane", confidence: 1, source: "ocr" },
        { key: "lastName", value: "Doe", confidence: 1, source: "ocr" },
        { key: "dob", value: "1990-01-01", confidence: 1, source: "ocr" },
        { key: "idNumber", value: "ABCDE1234F", confidence: 1, source: "ocr" },
      ],
      "pan",
    );
    expect(masked).toEqual({
      firstName: "Jane",
      lastName: "Doe",
      dob: "1990-01-01",
      idNumberMasked: "XXXXXX234F",
    });
  });
});
