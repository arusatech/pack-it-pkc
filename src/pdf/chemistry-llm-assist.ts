/**
 * Optional LLM assist: noisy OCR chemistry → mhchem \\ce{…}.
 * Uses GgufInferenceProvider (not LlamaService).
 */

import type { GgufInferenceProvider } from "../inference/types.js";
import { getActiveModelId } from "../inference/model-session.js";
import { asFallbackProvider } from "../inference/fallback-provider.js";
import {
  extractCeFromLlmResponse,
  isLowConfidenceNormalization,
  isMostlyProse,
  isRealChemistryFormula,
  normalizeChemistryInText,
  plainChemistryToMhchem,
} from "./chemistry-normalize.js";

const CHEM_SYSTEM = [
  "You convert OCR chemistry equations to mhchem LaTeX.",
  "Reply with ONLY one line: \\ce{...}",
  "Inside \\ce use Cu^2+ (not Cu^{2+}), (aq)/(s)/(g)/(l) for states, -> for reaction arrows.",
  "Example: Zn(s) + Cu^2+(aq) -> Zn^2+(aq) + Cu(s)",
].join(" ");

export interface ChemistryLlmAssistOptions {
  /** When true, download/load the active chat model if needed (manual AI fix). */
  loadModelIfNeeded?: boolean;
  modelId?: string;
  onProgress?: (message: string) => void;
  onDownloadProgress?: (p: { loaded: number; total: number; percentage: number }) => void;
}

export async function llmPlainToMhchem(
  plain: string,
  provider: GgufInferenceProvider | null | undefined,
  opts: ChemistryLlmAssistOptions = {},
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
      loadingMessage: "Loading model for formula assist…",
    });

    opts.onProgress?.("Running AI formula assist…");
    const userPrompt = `OCR: ${trimmed.slice(0, 480)}`;
    const text = await llm.complete(
      [
        { role: "system", content: CHEM_SYSTEM },
        { role: "user", content: userPrompt },
      ],
      { maxTokens: 160, temperature: 0.05, instructions: CHEM_SYSTEM, userPrompt },
    );
    return extractCeFromLlmResponse(text.trim());
  } catch (e) {
    console.warn("[chemistryLlmAssist] failed", e);
    opts.onProgress?.(e instanceof Error ? e.message : String(e));
    return null;
  }
}

/** Rules first; optional LLM when confidence is low or loadModelIfNeeded is set. */
export async function normalizeChemistryWithAssist(
  plain: string,
  provider?: GgufInferenceProvider | null,
  opts: ChemistryLlmAssistOptions = {},
): Promise<string> {
  const trimmed = plain.trim();
  // Prose paragraphs must never become a single \\ce{…} blob.
  if (trimmed && isMostlyProse(trimmed) && !isRealChemistryFormula(trimmed)) {
    return normalizeChemistryInText(trimmed);
  }

  const ruled = plainChemistryToMhchem(trimmed);
  if (!opts.loadModelIfNeeded && !isLowConfidenceNormalization(trimmed, ruled)) {
    return ruled;
  }
  if (!provider) return ruled;

  const llm = await llmPlainToMhchem(trimmed, provider, opts);
  if (llm) {
    // Guard LLM: if it wraps prose, keep rule-based mixed output.
    const inner = llm.startsWith("\\ce{") && llm.endsWith("}") ? llm.slice(4, -1) : llm;
    if (isMostlyProse(inner) || !isRealChemistryFormula(inner)) {
      return ruled.startsWith("\\ce{") ? normalizeChemistryInText(trimmed) : ruled;
    }
    return llm;
  }
  return ruled;
}
