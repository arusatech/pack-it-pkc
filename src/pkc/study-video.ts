/**
 * Attach tutorial videos to the topics of a Study PKC.
 *
 * Every function returns a new document and leaves the one passed in alone.
 * Transcript text becomes search chunks (`videoId` set), so chat finds it like any other text.
 */
import { hashBytesHex } from "./study-assets.js";
import { STUDY_CHUNK_SIZE_TOKENS, estimateTokenCount, tokensToCharBudget } from "./study-rag-config.js";
import type {
  PkcStudyDocument,
  PkcStudyTranscriptSegment,
  PkcStudyVideo,
  PkcStudyVideoCue,
  PkcStudyVideoTranscript,
  RagChunk,
  StudyBlock,
} from "./study-types.js";
import {
  formatVideoTime,
  normalizeVideoTranscript,
  parseVideoTime,
  parseVideoTranscript,
} from "./video-transcript.js";

const MB = 1024 * 1024;
export const STUDY_VIDEO_MAX_BYTES = 40 * MB;
export const STUDY_VIDEOS_MAX_TOTAL_BYTES = 60 * MB;

export type StudyVideoLimits = {
  /** Largest packed video. Default 40 MB. */
  maxBytes?: number;
  /** Largest size of all packed videos together. Default 60 MB. */
  maxTotalBytes?: number;
};

export type StudyVideoTopicInput = {
  /** A block id, the text of a heading, or an exact target. */
  target: string | PkcStudyVideoCue["target"];
  /** Defaults to the heading, card or question text. */
  label?: string;
  /** Where the topic starts in the video. Default 0. */
  startSec?: number;
  /** Defaults to the start of the next topic, or the end of the video. */
  durationSec?: number;
};

/** WebVTT, SRT, timestamped or plain text, or segments that are already parsed. */
export type StudyVideoTranscriptInput = string | PkcStudyVideoTranscript | PkcStudyTranscriptSegment[];

export type StudyVideoDetails = {
  title?: string;
  topics?: StudyVideoTopicInput[];
  transcript?: StudyVideoTranscriptInput | null;
  durationSec?: number;
};

export type StudyVideoInput = StudyVideoDetails & {
  /** Defaults to an id made from the content. */
  id?: string;
  /** MP4 or WebM bytes, packed into the file. Use this or `url`. */
  data?: Uint8Array;
  /** https link. Use this or `data`. */
  url?: string;
};

/** Trust the bytes, not the file name. Null when it is not an MP4 or WebM video. */
export function detectStudyVideoMimeType(data: Uint8Array): "video/mp4" | "video/webm" | null {
  if (data[0] === 0x1a && data[1] === 0x45 && data[2] === 0xdf && data[3] === 0xa3) return "video/webm";
  const text = String.fromCharCode(...data.subarray(4, 12));
  // Photos and audio files use the same container.
  if (text.startsWith("ftyp") && !/^(?:hei|hev|mif|msf|avi|M4A|M4B)/.test(text.slice(4))) return "video/mp4";
  return null;
}

const sameText = (a: string, b: string) =>
  a.replace(/\s+/g, " ").trim().toLowerCase() === b.replace(/\s+/g, " ").trim().toLowerCase();

function resolveTarget(doc: PkcStudyDocument, target: StudyVideoTopicInput["target"]): PkcStudyVideoCue["target"] {
  if (typeof target === "string") {
    const block = doc.blocks.find((item) => item.id === target)
      ?? doc.blocks.find((item) => item.kind === "heading" && sameText(item.content || item.title || "", target));
    if (!block) throw new Error(`The topic "${target}" is not in this document.`);
    return { kind: "block", id: block.id };
  }
  const items: Array<{ id: string }> =
    target.kind === "flash" ? doc.flashCards : target.kind === "mcq" ? doc.mcqs : doc.blocks;
  if (!items.some((item) => item.id === target.id)) {
    throw new Error(`The topic "${target.id}" is not in this document.`);
  }
  return { kind: target.kind, id: target.id };
}

function targetText(doc: PkcStudyDocument, target: PkcStudyVideoCue["target"]): string {
  const block = doc.blocks.find((item) => item.id === target.id);
  const text = target.kind === "flash"
    ? doc.flashCards.find((item) => item.id === target.id)?.info
    : target.kind === "mcq"
      ? doc.mcqs.find((item) => item.id === target.id)?.question
      : block?.kind === "heading" ? block.content : block?.title || block?.content;
  return (text ?? "").replace(/\s+/g, " ").trim().slice(0, 80);
}

function buildCues(
  doc: PkcStudyDocument,
  videoId: string,
  topics: StudyVideoTopicInput[],
  videoSec: number | undefined,
): PkcStudyVideoCue[] {
  const rows = topics.map((topic) => {
    const target = resolveTarget(doc, topic.target);
    const label = topic.label?.trim() || targetText(doc, target) || "Topic";
    const start = Math.floor(topic.startSec ?? 0);
    if (!Number.isFinite(start) || start < 0) throw new Error(`"${label}" has a start time that is not valid.`);
    if (videoSec && start >= videoSec) throw new Error(`"${label}" starts after the video ends.`);
    return { target, label, start, durationSec: topic.durationSec };
  });
  rows.sort((a, b) => a.start - b.start);
  return rows.map(({ target, label, start, durationSec }, i) => {
    const end = rows.find((row) => row.start > start)?.start ?? videoSec ?? start;
    return {
      id: `${videoId}-cue-${i + 1}`,
      label,
      target,
      start: formatVideoTime(start),
      offsetSec: Math.max(0, Math.round(durationSec ?? end - start)),
    };
  });
}

function readTranscript(input: StudyVideoTranscriptInput): PkcStudyVideoTranscript | undefined {
  return typeof input === "string" ? parseVideoTranscript(input) : normalizeVideoTranscript(input);
}

const videoSeconds = (value: number | undefined) =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;

function withVideos(
  doc: PkcStudyDocument,
  videos: PkcStudyVideo[],
  assets: PkcStudyDocument["assets"] = doc.assets,
): PkcStudyDocument {
  const next: PkcStudyDocument = { ...doc, videos, assets };
  next.chunks = withVideoTranscriptChunks(next);
  next.stats = { ...doc.stats, chunkCount: next.chunks.length, assetCount: assets.length };
  return next;
}

/** Attach a video to one or more topics. */
export function addStudyVideo(
  doc: PkcStudyDocument,
  input: StudyVideoInput,
  limits: StudyVideoLimits = {},
): { document: PkcStudyDocument; video: PkcStudyVideo } {
  const { data } = input;
  const url = input.url?.trim();
  if (!data === !url) throw new Error("Give the video as a file or as a link, not both.");
  const videos = doc.videos ?? [];

  let mimeType: string | null = null;
  if (data) {
    mimeType = detectStudyVideoMimeType(data);
    if (!mimeType) throw new Error("Choose an MP4 or WebM video.");
    const max = limits.maxBytes ?? STUDY_VIDEO_MAX_BYTES;
    if (data.byteLength > max) throw new Error(`This video is over ${Math.floor(max / MB)} MB. Use a shorter one or a link.`);
    const used = new Set(videos.flatMap((video) => video.assetId ?? []));
    const total = doc.assets.reduce((sum, asset) => sum + (used.has(asset.id) ? asset.data.byteLength : 0), data.byteLength);
    const maxTotal = limits.maxTotalBytes ?? STUDY_VIDEOS_MAX_TOTAL_BYTES;
    if (total > maxTotal) throw new Error(`The videos are over ${Math.floor(maxTotal / MB)} MB together. Remove one or use a link.`);
  } else {
    let link: URL | null = null;
    try { link = new URL(url!); } catch { /* reported below */ }
    if (link?.protocol !== "https:") throw new Error("The video link must start with https://");
  }

  const ids = new Set([...videos.map((video) => video.id), ...doc.assets.map((asset) => asset.id)]);
  if (input.id && ids.has(input.id)) throw new Error(`A video with the id "${input.id}" is already in this document.`);
  const base = `video-${hashBytesHex(data ?? new TextEncoder().encode(url!))}`;
  let id = input.id ?? base;
  for (let n = 2; ids.has(id); n += 1) id = `${base}-${n}`;

  const durationSec = videoSeconds(input.durationSec);
  const cues = buildCues(doc, id, input.topics ?? [], durationSec);
  const transcript = input.transcript ? readTranscript(input.transcript) : undefined;
  const assetId = data ? `${id}-file` : undefined;
  const video: PkcStudyVideo = {
    id,
    title: input.title?.trim() || cues[0]?.label || "Video",
    ...(assetId ? { assetId } : { url }),
    ...(durationSec ? { durationSec } : {}),
    ...(transcript ? { transcript } : {}),
    cues,
  };
  const assets = data && assetId ? [...doc.assets, { id: assetId, mimeType: mimeType!, data }] : doc.assets;
  return { document: withVideos(doc, [...videos, video], assets), video };
}

/** Change the title, topics, length or transcript. Fields left out stay as they are. */
export function updateStudyVideo(doc: PkcStudyDocument, videoId: string, patch: StudyVideoDetails): PkcStudyDocument {
  const old = doc.videos?.find((video) => video.id === videoId);
  if (!old) throw new Error(`The video "${videoId}" is not in this document.`);
  const next: PkcStudyVideo = { ...old, cues: old.cues ?? [] };
  if (patch.durationSec !== undefined) next.durationSec = videoSeconds(patch.durationSec);
  if (patch.topics) next.cues = buildCues(doc, videoId, patch.topics, next.durationSec);
  if (patch.title !== undefined) next.title = patch.title.trim() || next.cues[0]?.label || "Video";
  if (patch.transcript !== undefined) next.transcript = patch.transcript ? readTranscript(patch.transcript) : undefined;
  if (!next.transcript) delete next.transcript;
  if (!next.durationSec) delete next.durationSec;
  return withVideos(doc, doc.videos!.map((video) => (video === old ? next : video)));
}

/** Remove a video, its transcript, and its file when nothing else uses it. */
export function removeStudyVideo(doc: PkcStudyDocument, videoId: string): PkcStudyDocument {
  const old = doc.videos?.find((video) => video.id === videoId);
  if (!old) return doc;
  const videos = doc.videos!.filter((video) => video !== old);
  const stillUsed = videos.some((video) => video.assetId === old.assetId)
    || doc.blocks.some((block) => block.assetId === old.assetId);
  return withVideos(doc, videos, stillUsed ? doc.assets : doc.assets.filter((asset) => asset.id !== old.assetId));
}

function cueBlockId(doc: PkcStudyDocument, cue: PkcStudyVideoCue): string | undefined {
  if (cue.target.kind === "flash") return doc.flashCards.find((item) => item.id === cue.target.id)?.blockId;
  if (cue.target.kind === "mcq") return doc.mcqs.find((item) => item.id === cue.target.id)?.blockId;
  return cue.target.id;
}

/** The heading a block sits under. A heading is its own section. */
function sectionOf(blocks: StudyBlock[], blockId: string | undefined): StudyBlock | undefined {
  for (let i = blocks.findIndex((block) => block.id === blockId); i >= 0; i -= 1) {
    if (blocks[i]!.kind === "heading") return blocks[i];
  }
  return undefined;
}

/** Videos for a block id or heading text, including videos tagged to other parts of the same section. */
export function videosForTopic(
  doc: PkcStudyDocument,
  topic: string,
): Array<{ video: PkcStudyVideo; cue: PkcStudyVideoCue; startSec: number }> {
  let blockId: string;
  try { blockId = resolveTarget(doc, topic).id; } catch { return []; }
  const section = sectionOf(doc.blocks, blockId)?.id;
  return (doc.videos ?? []).flatMap((video) => {
    const cue = (video.cues ?? []).find((item) => {
      const id = cueBlockId(doc, item);
      return id === blockId || (section !== undefined && sectionOf(doc.blocks, id)?.id === section);
    });
    return cue ? [{ video, cue, startSec: parseVideoTime(cue.start) ?? 0 }] : [];
  });
}

/**
 * Keep videos on their topics after a document was edited or parsed again.
 * Block ids are numbered by position, so the same id can become another paragraph:
 * follow the text, then the section heading. Topics that are gone are returned in `lost`.
 */
export function followStudyVideos(
  before: PkcStudyDocument,
  after: PkcStudyDocument,
  videos: PkcStudyVideo[] = before.videos ?? [],
): { videos: PkcStudyVideo[]; lost: Array<{ video: PkcStudyVideo; cue: PkcStudyVideoCue }> } {
  const twin = (block: StudyBlock | undefined): StudyBlock | undefined => {
    if (!block) return undefined;
    const same = (item: StudyBlock) =>
      item.kind === block.kind && sameText(item.content, block.content) && (!!block.content.trim() || item.id === block.id);
    const matches = after.blocks.filter(same);
    // Repeated headings such as "Example": keep the same one in order.
    return matches[before.blocks.filter(same).findIndex((item) => item.id === block.id)] ?? matches[0];
  };
  const lost: Array<{ video: PkcStudyVideo; cue: PkcStudyVideoCue }> = [];
  const moved = videos.map((video) => ({
    ...video,
    cues: (video.cues ?? []).flatMap((cue): PkcStudyVideoCue[] => {
      if (cue.target.kind !== "block") {
        const items: Array<{ id: string }> = cue.target.kind === "flash" ? after.flashCards : after.mcqs;
        if (items.some((item) => item.id === cue.target.id)) return [cue];
      } else {
        const block = twin(before.blocks.find((item) => item.id === cue.target.id))
          ?? twin(sectionOf(before.blocks, cue.target.id));
        if (block) return [{ ...cue, target: { kind: "block", id: block.id } }];
      }
      lost.push({ video, cue });
      return [];
    }),
  }));
  return { videos: moved, lost };
}

/** Break text that is longer than one chunk at sentence ends, or by length when it has none. */
function splitLongText(text: string): string[] {
  if (estimateTokenCount(text) <= STUDY_CHUNK_SIZE_TOKENS) return [text];
  const max = tokensToCharBudget(STUDY_CHUNK_SIZE_TOKENS);
  return text.split(/(?<=[.!?।])\s+/).flatMap((sentence) => {
    const parts: string[] = [];
    let rest = sentence;
    while (rest.length > max) {
      const space = rest.lastIndexOf(" ", max);
      const cut = space > 0 ? space : max;
      parts.push(rest.slice(0, cut).trim());
      rest = rest.slice(cut).trim();
    }
    return rest ? [...parts, rest] : parts;
  });
}

/** Search chunks for one transcript. A chunk never crosses from one topic into the next. */
function transcriptChunks(doc: PkcStudyDocument, video: PkcStudyVideo): RagChunk[] {
  const cues = (video.cues ?? [])
    .map((cue) => ({ cue, start: parseVideoTime(cue.start) ?? 0 }))
    .sort((a, b) => a.start - b.start);
  const chunks: RagChunk[] = [];
  let open: { cue?: PkcStudyVideoCue; startSec?: number; parts: string[]; tokens: number } | null = null;
  const close = () => {
    if (!open) return;
    const blockId = (open.cue && cueBlockId(doc, open.cue)) ?? doc.blocks[0]?.id ?? "";
    chunks.push({
      chunkId: `${video.id}:t${chunks.length + 1}`,
      blockId,
      page: doc.blocks.find((block) => block.id === blockId)?.page ?? 0,
      kind: "text",
      text: open.parts.join(" "),
      videoId: video.id,
      ...(open.startSec !== undefined ? { startSec: open.startSec } : {}),
    });
    open = null;
  };
  for (const segment of video.transcript?.segments ?? []) {
    const at = segment.startSec;
    const cue = (at === undefined ? undefined : [...cues].reverse().find((item) => item.start <= at)?.cue) ?? cues[0]?.cue;
    for (const text of splitLongText(segment.text)) {
      const tokens = estimateTokenCount(text);
      if (open && (open.cue !== cue || open.tokens + tokens > STUDY_CHUNK_SIZE_TOKENS)) {
        const sameTopic = open.cue === cue;
        const tail: string = open.parts[open.parts.length - 1]!;
        const tailTokens = estimateTokenCount(tail);
        close();
        // Captions break mid-sentence, so repeat a short last line in the next chunk.
        if (sameTopic && tailTokens < STUDY_CHUNK_SIZE_TOKENS / 4) {
          open = { cue, startSec: at, parts: [tail], tokens: tailTokens };
        }
      }
      open ??= { cue, startSec: at, parts: [], tokens: 0 };
      open.parts.push(text);
      open.tokens += tokens;
    }
  }
  close();
  return chunks;
}

/** The document's chunks with the transcript chunks rebuilt from its videos. */
export function withVideoTranscriptChunks(doc: PkcStudyDocument): RagChunk[] {
  const chunks = doc.chunks ?? [];
  const hasTranscript = (doc.videos ?? []).some((video) => video.transcript?.segments?.length);
  if (!hasTranscript && !chunks.some((chunk) => chunk.videoId)) return chunks;
  return [
    ...chunks.filter((chunk) => !chunk.videoId),
    ...(doc.videos ?? []).flatMap((video) => transcriptChunks(doc, video)),
  ];
}
