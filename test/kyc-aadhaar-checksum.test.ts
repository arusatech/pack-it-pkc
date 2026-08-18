import { describe, expect, it } from "vitest";
import { isValidAadhaarFormat, verhoeffValidate } from "../src/kyc/parse/aadhaar.js";

// Computed with the same D/P/inv Verhoeff tables against base "23456789012" — a genuine
// valid check-digit sequence, not a guessed one.
const VALID_VERHOEFF_NUMBER = "234567890124";
const CORRUPTED_CHECK_DIGIT = "234567890125";

describe("Verhoeff checksum", () => {
  it("validates a known-correct check-digit sequence", () => {
    expect(verhoeffValidate(VALID_VERHOEFF_NUMBER)).toBe(true);
  });

  it("rejects a sequence with a corrupted check digit", () => {
    expect(verhoeffValidate(CORRUPTED_CHECK_DIGIT)).toBe(false);
  });

  it("rejects non-digit input", () => {
    expect(verhoeffValidate("23a")).toBe(false);
  });
});

describe("isValidAadhaarFormat", () => {
  it("accepts a genuinely Verhoeff-valid 12-digit Aadhaar number", () => {
    expect(isValidAadhaarFormat(VALID_VERHOEFF_NUMBER)).toBe(true);
  });

  it("rejects a 12-digit number that fails the Verhoeff checksum", () => {
    expect(isValidAadhaarFormat(CORRUPTED_CHECK_DIGIT)).toBe(false);
  });

  it("rejects non-12-digit input", () => {
    expect(isValidAadhaarFormat("12345")).toBe(false);
  });

  it("rejects a leading 0 or 1 (never issued by UIDAI)", () => {
    expect(isValidAadhaarFormat("023456789012")).toBe(false);
    expect(isValidAadhaarFormat("123456789012")).toBe(false);
  });
});
