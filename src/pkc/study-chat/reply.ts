/**
 * Study RAG reply helpers — extractive + SmolLM2 ChatML prompts.
 */

import {
  collapseHorizontalWhitespace,
  normalizeReplyNewlines,
  polishStudyChatReply,
} from "./polish.js";
import {
  DEFAULT_STUDY_PIPELINE_CONFIG,
  STUDY_RAG_N_PREDICT,
} from "../study-rag-config.js";

export const STUDY_CHAT_RAG_MAX_WORDS = DEFAULT_STUDY_PIPELINE_CONFIG.maxReplyWords;
export const STUDY_CHAT_RAG_MAX_SENTENCES = DEFAULT_STUDY_PIPELINE_CONFIG.maxReplySentences;
export const STUDY_CHAT_RAG_CLAMP = {
  maxWords: STUDY_CHAT_RAG_MAX_WORDS,
  maxSentences: STUDY_CHAT_RAG_MAX_SENTENCES,
} as const;
export const STUDY_CHAT_RAG_N_PREDICT = STUDY_RAG_N_PREDICT;

export const STUDY_CHAT_RAG_SYSTEM_RULES =
  "You are a study assistant. Use ONLY the given passages. " +
  "If the passages do not contain the answer, reply with exactly: " +
  "I couldn't find information about that in the loaded study material. " +
  "Copy the relevant sentence(s) verbatim from the passages — do not paraphrase, invent, or use outside knowledge. " +
  "Preserve line breaks from the passages when they separate paragraphs or labeled lines. " +
  "Include enough surrounding context from the passage to answer the question. " +
  "No lists, bullets, or headings unless they appear in the passage. Do not prefix answers with passage numbers like [1]. " +
  "Never invent labels like Image (p1-b3) or Image(p1-b3). " +
  "Keep normal spaces between English words. Write chemistry cleanly on its own line when present, " +
  "e.g. Zn(s) + Cu2+(aq) -> Zn2+(aq) + Cu(s).";

export const STUDY_CHAT_NO_CONTEXT_RULES =
  "You are a study assistant. No matching passages were found in the loaded study file for this question. " +
  "Reply in one short sentence saying you could not find that topic in the loaded material. " +
  "Do not invent facts or guess. No lists or headings.";

export const STUDY_CHAT_NO_CONTEXT_FALLBACK =
  "I appreciate your question! However, this topic doesn't appear to be covered in the loaded study material. Try asking about something from this PKC, or load a different study pack.";

export const STUDY_CHAT_RAG_STOP: string[] = [
  "<|im_end|>",
  "<|endoftext|>",
  "<|im_start|>",
  "<|startoftext|>",
];

export { polishStudyChatReply } from "./polish.js";
export {
  restoreMissingSpaces,
  joinBrokenIonCharges,
  stripPassagePrefix,
  dedupeAdjacentChemistryBlocks,
  normalizeReplyNewlines,
  collapseHorizontalWhitespace,
} from "./polish.js";

export function trimChatRepetition(text: string): string {
  const sentences = splitSentencesPreservingMath(text);
  const seen = new Set<string>();
  const kept: string[] = [];
  for (const s of sentences) {
    const key = normalizeRepetitionKey(s);
    if (!key) continue;
    if (seen.has(key)) break;
    seen.add(key);
    kept.push(s);
  }
  return joinSentencesPreservingBreaks(text, kept) || text.trim();
}

function normalizeRepetitionKey(sentence: string): string {
  return sentence
    .trim()
    .toLowerCase()
    .replace(/\$/g, "")
    .replace(/\s+/g, " ")
    .slice(0, 120);
}

/** Rejoin sentences using original newline separators when present. */
function joinSentencesPreservingBreaks(original: string, sentences: string[]): string {
  if (sentences.length === 0) return "";
  if (sentences.length === 1) return sentences[0]!.trim();

  let out = sentences[0]!;
  let searchFrom = 0;
  for (let i = 1; i < sentences.length; i++) {
    const prev = sentences[i - 1]!;
    const next = sentences[i]!;
    const prevIdx = original.indexOf(prev, searchFrom);
    const nextIdx =
      prevIdx >= 0 ? original.indexOf(next, prevIdx + prev.length) : -1;
    if (prevIdx >= 0 && nextIdx > prevIdx) {
      const between = original.slice(prevIdx + prev.length, nextIdx);
      if (/\n/.test(between)) {
        out += between.replace(/[ \t]*\n[ \t]*/g, "\n").replace(/\n{3,}/g, "\n\n");
      } else {
        out += " ";
      }
      out += next;
      searchFrom = nextIdx;
    } else {
      out += ` ${next}`;
    }
  }
  return collapseHorizontalWhitespace(out);
}

/** Sentence split that does not break on '.' inside $…$ / $$…$$. */
function splitSentencesPreservingMath(text: string): string[] {
  const chunks = text.split(/(\$\$[\s\S]+?\$\$|\$[^$\n]+\$)/g);
  const sentences: string[] = [];
  let buf = "";

  const flush = () => {
    const t = buf.trim();
    if (t) sentences.push(t);
    buf = "";
  };

  for (const chunk of chunks) {
    if (!chunk) continue;
    if (
      (chunk.startsWith("$$") && chunk.endsWith("$$")) ||
      (chunk.startsWith("$") && chunk.endsWith("$") && chunk.length >= 2)
    ) {
      buf += chunk;
      continue;
    }
    let i = 0;
    while (i < chunk.length) {
      const rest = chunk.slice(i);
      const m = rest.match(/^[\s\S]*?[.!?](?=\s|$)/);
      if (m && m[0]) {
        buf += m[0];
        flush();
        i += m[0].length;
        while (chunk[i] === " " || chunk[i] === "\t") i++;
      } else {
        buf += rest;
        break;
      }
    }
  }
  flush();
  return sentences;
}

/**
 * Split into tokens for word-count clamping, keeping $…$ / $$…$$ spans atomic
 * and retaining newline tokens so paragraph breaks survive.
 */
function tokenizePreservingMath(text: string): string[] {
  const parts = text.split(/(\$\$[\s\S]+?\$\$|\$[^$\n]+\$)/g).filter((p) => p.length > 0);
  const tokens: string[] = [];
  for (const part of parts) {
    if (
      (part.startsWith("$$") && part.endsWith("$$")) ||
      (part.startsWith("$") && part.endsWith("$") && part.length >= 2)
    ) {
      tokens.push(part);
      continue;
    }
    const bits = part.split(/([ \t]+|\n+)/);
    for (const bit of bits) {
      if (!bit || /^[ \t]+$/.test(bit)) continue;
      if (/^\n+$/.test(bit)) {
        tokens.push(bit.length >= 2 ? "\n\n" : "\n");
        continue;
      }
      tokens.push(bit);
    }
  }
  return tokens;
}

function joinTokensPreservingNewlines(tokens: string[]): string {
  let out = "";
  for (const t of tokens) {
    if (t === "\n" || t === "\n\n") {
      out = out.replace(/[ \t]+$/g, "") + t;
      continue;
    }
    if (!out || out.endsWith("\n")) out += t;
    else out += ` ${t}`;
  }
  return collapseHorizontalWhitespace(out);
}

/** Drop truncated math left by model/clamp (e.g. "$\\ce{Zn(s) +" with no closing). */
export function dropIncompleteMath(text: string): string {
  let s = text.trim();
  if (!s) return s;

  // Odd number of $ → cut from the last opener
  if (((s.match(/\$/g) || []).length & 1) === 1) {
    s = s.slice(0, s.lastIndexOf("$")).trimEnd();
  }

  // Broken \\ce{ / \\pu{ without closing brace (with or without $)
  s = s.replace(/\$?\\(?:ce|pu)\{(?:[^{}]|\{[^}]*\})*$/g, "").trimEnd();

  // Orphan opener left at end: "$\\ce{Zn(s) +"
  s = s.replace(/\$\\(?:ce|pu)\{[^$]*$/g, "").trimEnd();

  // Trailing dangling reaction ops outside math
  s = s.replace(/\s*(?:\+|<-|->|<->)\s*$/g, "").trimEnd();

  return collapseHorizontalWhitespace(s);
}

export function clampStudyChatReply(
  text: string,
  opts?: { maxSentences?: number; maxWords?: number },
): string {
  const maxSentences = opts?.maxSentences ?? STUDY_CHAT_RAG_MAX_SENTENCES;
  const maxWords = opts?.maxWords ?? STUDY_CHAT_RAG_MAX_WORDS;

  let t = polishStudyChatReply(text);
  // Cut model dumps that start new lists/sections — do not cut on blank
  // paragraph breaks (those are intentional and must be preserved).
  for (const re of [
    /\n\s*(?:\d+[.)]|[-*•])\s/,
    /\n(?:Common|Symptoms|Treatment|Causes)\b/i,
  ]) {
    const idx = t.search(re);
    if (idx > 12) {
      t = t.slice(0, idx).trimEnd();
      break;
    }
  }

  t = trimChatRepetition(t);
  const sentences = splitSentencesPreservingMath(t).slice(0, maxSentences);
  let out = joinSentencesPreservingBreaks(t, sentences);

  const tokens = tokenizePreservingMath(out);
  const wordTokens = tokens.filter((tok) => tok !== "\n" && tok !== "\n\n");
  if (wordTokens.length > maxWords) {
    let count = 0;
    const kept: string[] = [];
    for (const tok of tokens) {
      if (tok === "\n" || tok === "\n\n") {
        kept.push(tok);
        continue;
      }
      if (count >= maxWords) break;
      kept.push(tok);
      count += 1;
    }
    out = joinTokensPreservingNewlines(kept);
    out = dropIncompleteMath(out);
    if (!/[.!?…]$/.test(out) && !/\$$/.test(out) && !/\n$/.test(out)) {
      const lastEnd = Math.max(out.lastIndexOf("."), out.lastIndexOf("!"), out.lastIndexOf("?"));
      out = lastEnd > 12 ? out.slice(0, lastEnd + 1) : `${out}…`;
    }
  } else if (out && !/[.!?…]$/.test(out) && !/\$$/.test(out) && !/\n$/.test(out)) {
    const lastEnd = Math.max(out.lastIndexOf("."), out.lastIndexOf("!"), out.lastIndexOf("?"));
    out = lastEnd > 12 ? out.slice(0, lastEnd + 1) : `${out}…`;
  }

  return dropIncompleteMath(out);
}

function normalizeForMatch(text: string): string {
  return text.toLowerCase().replace(/\s+/g, " ");
}

function queryTerms(userQuery: string): string[] {
  return userQuery
    .toLowerCase()
    .split(/\W+/)
    .filter((t) => t.length > 2);
}

/** Prefer verbatim cartridge text when retrieved passages contain query terms. */
export function extractStudyReplyFromContext(
  userQuery: string,
  snippets: string[],
  clampOpts?: { maxSentences?: number; maxWords?: number },
): string | null {
  const terms = queryTerms(userQuery);
  if (terms.length === 0 || snippets.length === 0) return null;
  const clamp = {
    maxWords: clampOpts?.maxWords ?? STUDY_CHAT_RAG_MAX_WORDS,
    maxSentences: clampOpts?.maxSentences ?? STUDY_CHAT_RAG_MAX_SENTENCES,
  };
  // Pull a wide enough excerpt before clamping so host word/sentence caps can apply.
  const sentenceWindow = Math.max(4, clamp.maxSentences);
  const charWindow = Math.max(320, clamp.maxWords * 6);

  for (const snippet of snippets) {
    // Keep paragraph breaks from the pack; only normalize CR → LF.
    const text = collapseHorizontalWhitespace(normalizeReplyNewlines(snippet));
    if (!text) continue;

    const normalized = normalizeForMatch(text);
    const matchedTerms = terms.filter((t) => normalized.includes(t));
    if (matchedTerms.length === 0) continue;

    const sentences = splitSentencesPreservingMath(text);
    const firstMatchIdx = sentences.findIndex((s) =>
      terms.some((t) => normalizeForMatch(s).includes(t)),
    );

    if (firstMatchIdx >= 0) {
      const excerpt = joinSentencesPreservingBreaks(
        text,
        sentences.slice(firstMatchIdx, firstMatchIdx + sentenceWindow),
      );
      if (excerpt.length > 20) {
        return clampStudyChatReply(excerpt, clamp);
      }
    }

    const anchor = matchedTerms[0]!;
    const lower = text.toLowerCase();
    const rawIdx = lower.indexOf(anchor);
    if (rawIdx >= 0) {
      const start = Math.max(0, text.lastIndexOf(" ", Math.max(0, rawIdx - 60)));
      const excerpt = text.slice(start, Math.min(text.length, rawIdx + charWindow)).trim();
      if (excerpt.length > 20) {
        return clampStudyChatReply(excerpt, clamp);
      }
    }
  }

  return null;
}

/** Per-passage character limits for the OS built-in model (~4k-token context). */
export const STUDY_CHAT_SYSTEM_LLM_PASSAGE_LIMITS = [900, 600, 500, 400, 300] as const;
const STUDY_CHAT_SYSTEM_LLM_MAX_PROMPT_CHARS = 4000;

/**
 * Plain-text request for Apple Intelligence / Gemini Nano: rules go in
 * `instructions`, passages + question go in `prompt` (≤ ~4000 chars).
 */
export function buildStudyRagPlainPrompt(
  userQuery: string,
  contextSnippets: string[],
): { instructions: string; prompt: string } {
  const snippets = contextSnippets.filter(Boolean);
  const query = userQuery.trim().slice(0, 300);

  if (snippets.length === 0) {
    return { instructions: STUDY_CHAT_NO_CONTEXT_RULES, prompt: query };
  }

  const lead =
    "Use the following passages to answer the question. " +
    "Copy relevant sentence(s) verbatim when possible. " +
    "Preserve line breaks from the passages.\n\n";
  const tail = `\n\nQuestion: ${query}`;
  let budget = STUDY_CHAT_SYSTEM_LLM_MAX_PROMPT_CHARS - lead.length - tail.length;

  const passages: string[] = [];
  const limits = STUDY_CHAT_SYSTEM_LLM_PASSAGE_LIMITS;
  for (let i = 0; i < snippets.length && i < limits.length; i++) {
    const normalized = collapseHorizontalWhitespace(normalizeReplyNewlines(snippets[i]!));
    const entry = `[${i + 1}] ${normalized.slice(0, limits[i])}`;
    const cost = entry.length + (passages.length ? 1 : 0);
    if (cost > budget) break;
    passages.push(entry);
    budget -= cost;
  }

  return {
    instructions: STUDY_CHAT_RAG_SYSTEM_RULES,
    prompt: `${lead}${passages.join("\n")}${tail}`,
  };
}

/** SmolLM2-Instruct ChatML prompt (Hugging Face chat_template). */
export function buildStudyRagChatPrompt(userQuery: string, contextSnippets: string[]): string {
  const snippets = contextSnippets.filter(Boolean);
  const query = userQuery.slice(0, 200);
  // Fewer, fuller passages — fuse Top_K is 3; leave room for Smol n_ctx.
  const passageLimits = [900, 700, 500];
  const contextBlock = snippets
    .map((s, i) => {
      const normalized = collapseHorizontalWhitespace(normalizeReplyNewlines(s));
      return `[${i + 1}] ${normalized.slice(0, passageLimits[i] ?? 400)}`;
    })
    .join("\n");

  if (snippets.length === 0) {
    return (
      `<|im_start|>system\n${STUDY_CHAT_NO_CONTEXT_RULES}<|im_end|>\n` +
      `<|im_start|>user\n${query}<|im_end|>\n` +
      `<|im_start|>assistant\n`
    );
  }

  const userBlock =
    "Use the following passages to answer the question. " +
    "Copy relevant sentence(s) verbatim when possible. " +
    "Preserve line breaks from the passages. " +
    "Do not invent Image (block-id) labels.\n\n" +
    `${contextBlock}\n\n` +
    `Question: ${query}`;

  return (
    `<|im_start|>system\n${STUDY_CHAT_RAG_SYSTEM_RULES}<|im_end|>\n` +
    `<|im_start|>user\n${userBlock}<|im_end|>\n` +
    `<|im_start|>assistant\n`
  );
}
