import { defineConfig } from "tsup";

const external = [
  "mupdf",
  "katex",
  "katex/contrib/auto-render",
  "katex/contrib/mhchem",
  "file-type",
  "fflate",
  "mammoth",
  "xlsx",
  "jszip",
  "fast-xml-parser",
  "@kenjiuno/msgreader",
  "youtube-transcript-api-js",
  "music-metadata",
  "llama-cpp-pro",
  "@capacitor/filesystem",
  "@capacitor/local-llm",
  "chardet",
  "cheerio",
  "turndown",
  "flexsearch",
  "usearch",
  "tesseract.js",
  "onnxruntime-web",
  "@zxing/library",
  "chess.js",
];

export default defineConfig({
  entry: {
    index: "src/index.ts",
    runtime: "src/runtime.ts",
    "inference/capacitor-provider": "src/inference/capacitor-provider.ts",
    "inference/local-llm": "src/inference/hybrid-capacitor-provider.ts",
    "inference/system-llm": "src/inference/system-llm.ts",
    "pdf/editor": "src/pdf/editor.ts",
    "assets/manifest": "src/assets/manifest.ts",
    kyc: "src/kyc/index.ts",
    p2p: "src/p2p/index.ts",
  },
  format: ["esm", "cjs"],
  dts: true,
  clean: true,
  external,
  esbuildOptions(options) {
    options.platform = "neutral";
  },
});
