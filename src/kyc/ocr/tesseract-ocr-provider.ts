/**
 * Offline OCR via tesseract.js (WASM, works in browser WebWorker + Node worker_threads).
 * Used wherever `KycIngestedPage.needsOcr` is true — scanned PDF pages or plain-image uploads.
 */

import { imageDimensions } from "../ingest.js";
import type { KycOcrWord, OcrProvider, OcrRecognizeOptions, OcrResult } from "../types.js";

type TesseractWord = {
  text: string;
  confidence: number;
  bbox: { x0: number; y0: number; x1: number; y1: number };
};

type TesseractWorker = {
  recognize(image: Uint8Array): Promise<{
    data: { text: string; confidence: number; words?: TesseractWord[] };
  }>;
  terminate(): Promise<void>;
};

export interface TesseractOcrProviderOptions {
  /** Tesseract language code(s), e.g. "eng" or "eng+hin". Default "eng". */
  lang?: string;
  /** Override worker creation (tests / custom Tesseract config). */
  createWorkerFn?: (lang: string) => Promise<TesseractWorker>;
}

async function defaultCreateWorker(lang: string): Promise<TesseractWorker> {
  const { createWorker } = await import("tesseract.js");
  return (await createWorker(lang)) as unknown as TesseractWorker;
}

/**
 * Reusable-per-call Tesseract OCR provider. Each `recognize()` spins up and tears down a
 * worker — simplest correct behavior for a KYC flow (one or two documents at a time), and
 * avoids leaking a worker between unrelated verification calls. Hosts doing high-volume OCR
 * can pass `createWorkerFn` to supply a pooled/reused worker instead.
 */
export class TesseractOcrProvider implements OcrProvider {
  private readonly lang: string;
  private readonly createWorkerFn: (lang: string) => Promise<TesseractWorker>;

  constructor(options: TesseractOcrProviderOptions = {}) {
    this.lang = options.lang ?? "eng";
    this.createWorkerFn = options.createWorkerFn ?? defaultCreateWorker;
  }

  async recognize(imageBytes: Uint8Array, options?: OcrRecognizeOptions): Promise<OcrResult> {
    const lang = options?.lang ?? this.lang;
    const worker = await this.createWorkerFn(lang);
    try {
      const { data } = await worker.recognize(imageBytes);
      const dims = imageDimensions(imageBytes, "image/jpeg") ?? imageDimensions(imageBytes, "image/png");
      const width = dims?.width || 1;
      const height = dims?.height || 1;

      const words: KycOcrWord[] = (data.words ?? []).map((w) => ({
        text: w.text,
        bbox: {
          x: w.bbox.x0 / width,
          y: w.bbox.y0 / height,
          w: (w.bbox.x1 - w.bbox.x0) / width,
          h: (w.bbox.y1 - w.bbox.y0) / height,
        },
        confidence: Math.max(0, Math.min(1, w.confidence / 100)),
        source: "ocr" as const,
      }));

      return {
        text: data.text ?? "",
        confidence: Math.max(0, Math.min(1, (data.confidence ?? 0) / 100)),
        words,
      };
    } finally {
      await worker.terminate();
    }
  }
}
