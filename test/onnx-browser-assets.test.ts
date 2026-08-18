import { describe, expect, it } from "vitest";
import {
  KYC_BG_SEGMENT_MODEL_ID,
  KYC_FACE_DETECT_MODEL_ID,
  KYC_FACE_EMBED_MODEL_ID,
  resolveOnnxModelUrl,
  sameOriginOnnxUrl,
} from "../src/inference/model-catalog.js";
import { BROWSER_ORT_WASM_PATHS, configureBrowserOrtWasm } from "../src/kyc/face/onnx-runtime.js";

describe("same-origin ONNX / ORT WASM (browser hosts)", () => {
  it("maps catalog ids to /models/<id>.onnx", () => {
    expect(sameOriginOnnxUrl("u2netp")).toBe("/models/u2netp.onnx");
    expect(sameOriginOnnxUrl(KYC_BG_SEGMENT_MODEL_ID)).toBe("/models/u2netp.onnx");
    expect(sameOriginOnnxUrl(KYC_FACE_DETECT_MODEL_ID)).toBe("/models/scrfd_500m_bnkps.onnx");
    expect(sameOriginOnnxUrl(KYC_FACE_EMBED_MODEL_ID)).toBe("/models/w600k_mbf.onnx");
  });

  it("uses HuggingFace catalog URLs in Node (no window/document)", () => {
    expect(resolveOnnxModelUrl(KYC_BG_SEGMENT_MODEL_ID)).toMatch(/^https:\/\/huggingface\.co\//);
  });

  it("does not overwrite wasmPaths when the host already set them", () => {
    const existing = { "ort-wasm-simd-threaded.wasm": "/custom/ort.wasm" };
    const ort = { env: { wasm: { wasmPaths: existing } } };
    configureBrowserOrtWasm(ort);
    expect(ort.env.wasm.wasmPaths).toBe(existing);
  });

  it("lists the three SIMD WASM binaries hosts copy to public/ort-wasm/", () => {
    expect(BROWSER_ORT_WASM_PATHS["ort-wasm-simd-threaded.wasm"]).toBe(
      "/ort-wasm/ort-wasm-simd-threaded.wasm",
    );
    expect(Object.keys(BROWSER_ORT_WASM_PATHS)).toHaveLength(3);
  });
});
