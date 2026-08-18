import { describe, expect, it } from "vitest";
import { packKycPkc, unpackKycPkc } from "../src/kyc/pack-kyc.js";
import { PKC_KYC_VERSION, type KycRecord } from "../src/kyc/types.js";
import { packPkcV2 } from "../src/pkc/pack.js";

function sampleRecord(overrides: Partial<KycRecord> = {}): KycRecord {
  return {
    version: PKC_KYC_VERSION,
    documentType: "pan",
    fields: [{ key: "idNumber", value: "ABCDE1234F", confidence: 0.9, source: "ocr" }],
    validations: [{ key: "idNumber", valid: true }],
    match: null,
    confidence: { documentFormatScore: 1, fieldCompletenessScore: 0.5, faceMatchScore: null, overall: 0.75, status: "needs_review" },
    assets: [{ id: "doc-photo", mimeType: "image/png", data: new Uint8Array([1, 2, 3, 4]) }],
    createdAt: new Date(0).toISOString(),
    warnings: ["example warning"],
    ...overrides,
  };
}

describe("packKycPkc / unpackKycPkc", () => {
  it("round-trips a full KYC record including binary assets", () => {
    const record = sampleRecord();
    const pkc = packKycPkc(record);
    const restored = unpackKycPkc(pkc);

    expect(restored.documentType).toBe("pan");
    expect(restored.fields).toEqual(record.fields);
    expect(restored.validations).toEqual(record.validations);
    expect(restored.confidence).toEqual(record.confidence);
    expect(restored.warnings).toEqual(record.warnings);
    expect(restored.assets).toHaveLength(1);
    expect(restored.assets[0]!.mimeType).toBe("image/png");
    expect(Array.from(restored.assets[0]!.data)).toEqual([1, 2, 3, 4]);
  });

  it("rejects packing an unsupported version", () => {
    expect(() => packKycPkc(sampleRecord({ version: 999 }))).toThrow(/Unsupported KYC PKC version/);
  });

  it("rejects unpacking a non-KYC PKC container", () => {
    const bogus = packPkcV2({ version: 999, notKyc: true }, []);
    expect(() => unpackKycPkc(bogus)).toThrow(/Not a KYC PKC v/);
  });

  it("round-trips a record with no assets", () => {
    const record = sampleRecord({ assets: [] });
    const restored = unpackKycPkc(packKycPkc(record));
    expect(restored.assets).toEqual([]);
  });
});
