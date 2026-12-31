/**
 * Video transcripts: read WebVTT, SRT, timestamped or plain text, and write WebVTT captions.
 * Text only. Nothing here listens to the audio.
 */
import type { PkcStudyTranscriptSegment, PkcStudyVideoTranscript } from "./study-types.js";

const CLOCK = String.raw`(?:\d{1,3}:)?\d{1,3}:\d{2}(?:[.,]\d{1,3})?`;
const TIMING = new RegExp(String.raw`^\s*(${CLOCK})\s*-->\s*(${CLOCK})`);
const STAMPED = new RegExp(String.raw`^\s*[[(]?(${CLOCK})[\])]?(?:\s*[-–—:]\s*|\s+|$)(.*)$`);

/** `mm:ss`, `hh:mm:ss`, optionally with `.mmm` or `,mmm`. Null when it is not a time. */
export function parseVideoTime(value: string): number | null {
  if (!new RegExp(`^${CLOCK}$`).test(value.trim())) return null;
  return value.trim().replace(",", ".").split(":").reduce((total, part) => total * 60 + Number(part), 0);
}

/** Whole seconds as `mm:ss`, or `hh:mm:ss` from one hour. */
export function formatVideoTime(seconds: number): string {
  const total = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0));
  const parts = [Math.floor(total / 60) % 60, total % 60];
  if (total >= 3600) parts.unshift(Math.floor(total / 3600));
  return parts.map((part) => String(part).padStart(2, "0")).join(":");
}

function cleanCaption(line: string): string {
  return line
    .replace(/<[^>]*>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
}

function parseCaptions(lines: string[]): PkcStudyTranscriptSegment[] {
  const segments: PkcStudyTranscriptSegment[] = [];
  let current: PkcStudyTranscriptSegment | null = null;
  let lastLine = "";
  for (const line of lines) {
    const timing = TIMING.exec(line);
    if (timing) {
      current = { startSec: parseVideoTime(timing[1]!) ?? 0, endSec: parseVideoTime(timing[2]!) ?? 0, text: "" };
      segments.push(current);
      continue;
    }
    if (!line.trim()) {
      current = null;
      continue;
    }
    // Headers, notes and cue numbers sit outside a cue.
    if (!current) continue;
    const text = cleanCaption(line);
    // Automatic captions repeat the previous line while the next one appears.
    if (!text || text === lastLine) continue;
    current.text = `${current.text} ${text}`.trim();
    lastLine = text;
  }
  return segments;
}

function parseStamped(lines: string[]): PkcStudyTranscriptSegment[] {
  const segments: PkcStudyTranscriptSegment[] = [];
  for (const line of lines) {
    const stamped = STAMPED.exec(line);
    if (stamped) {
      segments.push({ startSec: parseVideoTime(stamped[1]!) ?? 0, text: stamped[2]!.trim() });
    } else if (line.trim()) {
      const last = segments[segments.length - 1];
      if (last) last.text = `${last.text} ${line.trim()}`.trim();
      else segments.push({ text: line.trim() });
    }
  }
  return segments;
}

/** Drop empty segments, put timed ones in order, and fill missing end times from the next start. */
export function normalizeVideoTranscript(
  input: PkcStudyVideoTranscript | PkcStudyTranscriptSegment[],
): PkcStudyVideoTranscript | undefined {
  const { segments: raw, language } = Array.isArray(input) ? { segments: input, language: undefined } : input;
  const time = (value: number | undefined) =>
    typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
  const segments = (Array.isArray(raw) ? raw : []).flatMap((segment) => {
    const text = String(segment?.text ?? "").replace(/\s+/g, " ").trim();
    return text ? [{ text, startSec: time(segment.startSec), endSec: time(segment.endSec) }] : [];
  });
  if (segments.length === 0) return undefined;
  if (segments.every((segment) => segment.startSec !== undefined)) {
    segments.sort((a, b) => a.startSec! - b.startSec!);
  }
  return {
    ...(language?.trim() ? { language: language.trim() } : {}),
    segments: segments.map(({ text, startSec, endSec }, i) => {
      if (startSec === undefined) return { text };
      const end = endSec !== undefined && endSec > startSec ? endSec : segments[i + 1]?.startSec;
      return { startSec, ...(end !== undefined && end > startSec ? { endSec: end } : {}), text };
    }),
  };
}

/** Read WebVTT, SRT, lines like `1:20 text`, or plain paragraphs. Undefined when there is no text. */
export function parseVideoTranscript(text: string, language?: string): PkcStudyVideoTranscript | undefined {
  const lines = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").split("\n");
  const firstLine = lines.find((line) => line.trim()) ?? "";
  const segments = lines.some((line) => TIMING.test(line))
    ? parseCaptions(lines)
    : STAMPED.test(firstLine) || lines.filter((line) => STAMPED.test(line)).length > 1
      ? parseStamped(lines)
      : /^WEBVTT\b/.test(firstLine) ? [] : lines.join("\n").split(/\n{2,}/).map((part) => ({ text: part }));
  return normalizeVideoTranscript({ segments, language });
}

/** The transcript as editable text: `mm:ss text` lines, or paragraphs when it has no times. */
export function videoTranscriptToText(transcript: PkcStudyVideoTranscript): string {
  const timed = transcript.segments.some((segment) => segment.startSec !== undefined);
  return transcript.segments
    .map((segment) => (segment.startSec === undefined ? segment.text : `${formatVideoTime(segment.startSec)} ${segment.text}`))
    .join(timed ? "\n" : "\n\n");
}

/** WebVTT for a `<track>`. Null when the transcript has no times. */
export function videoTranscriptToVtt(transcript: PkcStudyVideoTranscript): string | null {
  const clock = (seconds: number) => {
    const ms = Math.round(seconds * 1000);
    const pad = (value: number, size = 2) => String(value).padStart(size, "0");
    return `${pad(Math.floor(ms / 3600000))}:${pad(Math.floor(ms / 60000) % 60)}:${pad(Math.floor(ms / 1000) % 60)}.${pad(ms % 1000, 3)}`;
  };
  const cues = transcript.segments.flatMap(({ startSec, endSec, text }) => {
    if (startSec === undefined) return [];
    const safe = text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    return [`${clock(startSec)} --> ${clock(endSec ?? startSec + 5)}\n${safe}`];
  });
  return cues.length > 0 ? `WEBVTT\n\n${cues.join("\n\n")}\n` : null;
}
