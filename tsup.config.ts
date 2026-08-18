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
];

export default defineConfig({
  entry: {
    index: "src/index.ts",
    "inference/capacitor-provider": "src/inference/capacitor-provider.ts",
    "inference/hybrid-capacitor-provider": "src/inference/hybrid-capacitor-provider.ts",
    "pdf/editor": "src/pdf/editor.ts",
    "assets/manifest": "src/assets/manifest.ts",
    kyc: "src/kyc/index.ts",
  },
  format: ["esm", "cjs"],
  dts: true,
  clean: true,
  external,
  esbuildOptions(options) {
    options.platform = "neutral";
  },
});
