/**
 * Optional LLM assist: noisy OCR math → KaTeX LaTeX.
 * Uses GgufInferenceProvider (not LlamaService).
 */

import type { GgufInferenceProvider } from "../inference/types.js";
import { getActiveModelId } from "../inference/model-session.js";
import { asFallbackProvider } from "../inference/fallback-provider.js";
import {
  extractLatexFromLlmResponse,
  isLowConfidenceMathNormalization,
  plainMathToLatex,
} from "./math-normalize.js";

const MATH_SYSTEM = [
  "You convert OCR mathematics to KaTeX LaTeX.",
  "Reply with ONLY one math expression wrapped in $...$ or $$...$$ for display math.",
  "Use \\frac{a}{b}, ^{2}, _{n}, \\sqrt{x}, \\int, \\sum, \\pi, \\alpha, etc.",
  "Example: $x^{2} + y^{2} = r^{2}$",
].join(" ");

export interface MathLlmAssistOptions {
  loadModelIfNeeded?: boolean;
  modelId?: string;
  onProgress?: (message: string) => void;
  onDownloadProgress?: (p: { loaded: number; total: number; percentage: number }) => void;
}

export async function llmPlainToLatex(
  plain: string,
  provider: GgufInferenceProvider | null | undefined,
  opts: MathLlmAssistOptions = {},
): Promise<string | null> {
  const trimmed = plain.trim();
  if (!trimmed) return null;
  if (!provider) return null;

  try {
    // OS model first; GGUF is only loaded (when loadModelIfNeeded) if that returns nothing.
    const llm = asFallbackProvider(provider, {
      chatModelId: opts.modelId ?? getActiveModelId(),
      loadGguf: !!opts.loadModelIfNeeded,
      onStatus: opts.onProgress,
      onProgress: opts.onDownloadProgress,
      loadingMessage: "Loading model for math assist…",
    });

    opts.onProgress?.("Running AI math assist…");
    const userPrompt = `OCR: ${trimmed.slice(0, 480)}`;
    const text = await llm.complete(
      [
        { role: "system", content: MATH_SYSTEM },
        { role: "user", content: userPrompt },
      ],
      { maxTokens: 200, temperature: 0.05, instructions: MATH_SYSTEM, userPrompt },
    );
    return extractLatexFromLlmResponse(text.trim());
  } catch (e) {
    console.warn("[mathLlmAssist] failed", e);
    opts.onProgress?.(e instanceof Error ? e.message : String(e));
    return null;
  }
}

export async function normalizeMathWithAssist(
  plain: string,
  provider?: GgufInferenceProvider | null,
  opts: MathLlmAssistOptions = {},
): Promise<string> {
  const display = plain.includes("\n") || plain.length > 60;
  const ruled = plainMathToLatex(plain, display);
  if (!opts.loadModelIfNeeded && !isLowConfidenceMathNormalization(plain, ruled)) {
    return ruled;
  }
  if (!provider) return ruled;

  const llm = await llmPlainToLatex(plain, provider, opts);
  return llm ?? ruled;
}
