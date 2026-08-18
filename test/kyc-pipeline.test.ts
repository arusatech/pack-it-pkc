import { describe, expect, it } from "vitest";
import { runKycVerification } from "../src/kyc/pipeline.js";
import { MockFaceMatchProvider, NoopBackgroundRemovalProvider } from "../src/kyc/face/mock-providers.js";
import { encodeRgbToPng } from "../src/kyc/face/preprocess.js";
import type { KycOcrWord, OcrProvider, OcrResult } from "../src/kyc/types.js";

function tinyPng(size = 48, fill = 128): Uint8Array {
  const data = new Uint8Array(size * size * 3).fill(fill);
  return encodeRgbToPng({ width: size, height: size, data });
}

function word(text: string, x: number, y: number, w = 0.15): KycOcrWord {
  return { text, bbox: { x, y, w, h: 0.05 }, confidence: 0.9, source: "ocr" };
}

// A structurally valid PAN (4th char "P" = Individual holder-type code) laid out as a
// synthetic OCR word stream — same shape a real Tesseract/MuPDF word list would produce.
const PAN_WORDS: KycOcrWord[] = [
  word("INCOME", 0.05, 0.05),
  word("TAX", 0.25, 0.05),
  word("DEPARTMENT", 0.4, 0.05, 0.3),
  word("Name", 0.05, 0.15),
  word("JOHN", 0.05, 0.2),
  word("DOE", 0.25, 0.2),
  word("AAAPL1234C", 0.05, 0.3, 0.25),
  word("01/01/1990", 0.05, 0.4, 0.25),
];

class StubOcrProvider implements OcrProvider {
  async recognize(): Promise<OcrResult> {
    return { text: PAN_WORDS.map((w) => w.text).join(" "), confidence: 0.9, words: PAN_WORDS };
  }
}

describe("runKycVerification", () => {
  it("runs the full offline pipeline end to end with mock face/background providers", async () => {
    const result = await runKycVerification(
      { documentBytes: tinyPng(), documentMimeType: "image/png", filename: "id.png", selfieBytes: tinyPng(48, 130) },
      {
        ocrProvider: new StubOcrProvider(),
        faceMatchProvider: new MockFaceMatchProvider(),
        backgroundRemovalProvider: new NoopBackgroundRemovalProvider(),
      },
    );

    expect(result.record.documentType).toBe("pan");
    expect(result.record.fields.find((f) => f.key === "idNumber")?.value).toBe("AAAPL1234C");
    expect(result.record.fields.find((f) => f.key === "firstName")?.value).toBe("JOHN");
    expect(result.record.validations.find((v) => v.key === "idNumber")?.valid).toBe(true);
    expect(result.record.match).not.toBeNull();
    expect(result.record.confidence.overall).toBeGreaterThan(0);
    expect(result.pkc.byteLength).toBeGreaterThan(0);
    expect(result.qrPayload).toBeDefined();
    expect(result.qrPayload?.idNumberMasked).toBe("XXXXXX234C");
    expect(result.qrCodeImage?.dataUrl).toMatch(/^data:image\/png;base64,/);
  }, 15_000);

  it("skips face match when no selfie is provided", async () => {
    const result = await runKycVerification(
      { documentBytes: tinyPng(), documentMimeType: "image/png", filename: "id.png" },
      { ocrProvider: new StubOcrProvider(), faceMatchProvider: new MockFaceMatchProvider() },
    );
    expect(result.record.match).toBeNull();
    expect(result.record.confidence.faceMatchScore).toBeNull();
    // The plain-image ingest path treats the whole document as its own doc-photo candidate,
    // so the QR payload can still carry a thumbnail even without a selfie — that's intended.
    expect(result.record.assets.find((a) => a.id === "selfie")).toBeUndefined();
  });

  it("can skip QR generation entirely", async () => {
    const result = await runKycVerification(
      { documentBytes: tinyPng(), documentMimeType: "image/png", filename: "id.png" },
      { ocrProvider: new StubOcrProvider(), includeQr: false },
    );
    expect(result.qrPayload).toBeUndefined();
    expect(result.qrCodeImage).toBeUndefined();
  });
});
