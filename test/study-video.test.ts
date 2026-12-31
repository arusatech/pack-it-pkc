import { describe, expect, it } from "vitest";
import {
  addStudyVideo,
  answerStudyQuestion,
  blocksToStudyDocumentParts,
  chunkStudyBlocks,
  collectStudySearchChunks,
  detectStudyVideoMimeType,
  followStudyVideos,
  formatVideoTime,
  markdownToStudyBlocks,
  mergeStudyDocuments,
  packStudyPkc,
  parseVideoTime,
  parseVideoTranscript,
  removeStudyVideo,
  unpackStudyPkc,
  updateStudyVideo,
  videoTranscriptToText,
  videoTranscriptToVtt,
  videosForTopic,
  PKC_STUDY_VERSION,
  type PkcStudyDocument,
} from "../src/pkc/index.js";

const NOTES = [
  "# Term life", "Term life insurance pays a fixed amount to your family within a chosen period.",
  "# Beneficiary", "A beneficiary is the person who receives the death benefit.",
  "# Grace period", "A grace period is the extra time you get to pay a late premium.",
].join("\n\n");

function study(notes = NOTES): PkcStudyDocument {
  const { blocks } = blocksToStudyDocumentParts(markdownToStudyBlocks(notes));
  const chunks = chunkStudyBlocks(blocks);
  return {
    version: PKC_STUDY_VERSION, title: "Guide", source: "guide.pdf", createdAt: "2026-12-29T00:00:00.000Z",
    markdown: notes, blocks, chunks, flashCards: [], mcqs: [], assets: [], games: [], models: { chat: null },
    stats: { blockCount: blocks.length, chunkCount: chunks.length, assetCount: 0, flashCardCount: 0, mcqCount: 0, gameCount: 0 },
  };
}
const webm = (last = 1) => new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 5, 6, 7, last]);
const heading = (doc: PkcStudyDocument, id: string) => doc.blocks.find((block) => block.id === id)?.content;

const VTT = `WEBVTT

NOTE made by hand

1
00:00:00.000 --> 00:00:04.000
<v Asha>Term cover is like renting a house.</v>

2
00:01:05.500 --> 00:01:09.000
Choose a beneficiary &amp; tell them
where the locker key is kept.
`;

describe("video transcript", () => {
  it("reads WebVTT and SRT", () => {
    const expected = {
      segments: [
        { startSec: 0, endSec: 4, text: "Term cover is like renting a house." },
        { startSec: 65.5, endSec: 69, text: "Choose a beneficiary & tell them where the locker key is kept." },
      ],
    };
    expect(parseVideoTranscript(VTT)).toEqual(expected);
    expect(parseVideoTranscript(VTT.replace(/WEBVTT[\s\S]*?hand\n\n/, "").replace(/(\d)\.(\d{3})/g, "$1,$2").replace(/\n/g, "\r\n")))
      .toEqual(expected);
  });

  it("drops the repeated lines of automatic captions", () => {
    const rolling = "WEBVTT\n\n00:00.000 --> 00:02.000\nhello there\n\n00:02.000 --> 00:04.000\nhello there\nhow are you\n";
    expect(parseVideoTranscript(rolling)?.segments.map((segment) => segment.text)).toEqual(["hello there", "how are you"]);
  });

  it("reads pasted text with times, and plain text without", () => {
    expect(parseVideoTranscript("0:00\nHello.\n1:20 The claim form\ngoes to the insurer.")?.segments).toEqual([
      { startSec: 0, endSec: 80, text: "Hello." },
      { startSec: 80, text: "The claim form goes to the insurer." },
    ]);
    expect(parseVideoTranscript("First part.\n\nSecond part.")?.segments).toEqual([{ text: "First part." }, { text: "Second part." }]);
    expect(parseVideoTranscript(" \n ")).toBeUndefined();
    expect(parseVideoTranscript("WEBVTT\n")).toBeUndefined();
  });

  it("writes captions and editable text that read back the same", () => {
    const transcript = parseVideoTranscript(VTT)!;
    expect(parseVideoTranscript(videoTranscriptToVtt(transcript)!)).toEqual(transcript);
    expect(videoTranscriptToText(transcript).split("\n")[1]).toMatch(/^01:05 Choose a beneficiary & tell/);
    expect(videoTranscriptToVtt({ segments: [{ text: "No times." }] })).toBeNull();
    expect(videoTranscriptToVtt({ segments: [{ startSec: 1, text: "a --> b" }] })).toContain("a --&gt; b");
  });

  it("converts times", () => {
    expect([parseVideoTime("01:05"), parseVideoTime("1:00:00"), parseVideoTime("soon")]).toEqual([65, 3600, null]);
    expect([formatVideoTime(65.9), formatVideoTime(3725)]).toEqual(["01:05", "01:02:05"]);
  });
});

describe("study videos", () => {
  const tagged = () => addStudyVideo(study(), {
    title: "Whiteboard", data: webm(), durationSec: 120, transcript: VTT,
    topics: [{ target: "beneficiary", startSec: 60 }, { target: "Term life" }],
  });

  it("attaches one video to several topics and survives packing", () => {
    const before = study();
    const { document, video } = tagged();
    expect(video.cues.map(({ label, start, offsetSec }) => [label, start, offsetSec])).toEqual([
      ["Term life", "00:00", 60], ["Beneficiary", "01:00", 60],
    ]);
    const reopened = unpackStudyPkc(packStudyPkc(document));
    expect(reopened.videos).toEqual([video]);
    expect(reopened.assets).toEqual([{ id: video.assetId, mimeType: "video/webm", data: webm() }]);
    expect(reopened.chunks).toEqual(document.chunks);
    expect(before).toEqual(study());
  });

  it("makes the transcript searchable under the topic being explained", async () => {
    const { document, video } = tagged();
    const spoken = document.chunks.filter((chunk) => chunk.videoId === video.id);
    expect(spoken.map((chunk) => [heading(document, chunk.blockId), chunk.startSec])).toEqual([["Term life", 0], ["Beneficiary", 65.5]]);
    const answer = await answerStudyQuestion({ doc: document, query: "Where is the locker key kept?", provider: null, useVectors: false });
    expect(answer.text).toContain("locker key");
  });

  it("splits a long transcript, keeps all of it, and restores it when chunks are rebuilt", () => {
    const text = Array.from({ length: 400 }, (_, i) => `word${i}`).join(" ");
    const { document } = addStudyVideo(study(), { url: "https://example.com/a.mp4", transcript: text });
    const spoken = document.chunks.filter((chunk) => chunk.videoId);
    expect(spoken.length).toBeGreaterThan(1);
    for (let i = 0; i < 400; i += 1) expect(spoken.some((chunk) => chunk.text.split(" ").includes(`word${i}`))).toBe(true);
    const rebuilt = unpackStudyPkc(packStudyPkc({ ...document, chunks: chunkStudyBlocks(document.blocks) }));
    expect(rebuilt.chunks).toEqual(document.chunks);
  });

  it("still searches the notes of a pack that only has markdown", () => {
    const { document } = addStudyVideo({ ...study(), chunks: [] }, { url: "https://example.com/a.mp4", transcript: "Spoken words." });
    const texts = collectStudySearchChunks(document).map((chunk) => chunk.text);
    expect(texts).toContain("Spoken words.");
    expect(texts.some((text) => text.includes("late premium"))).toBe(true);
  });

  it("finds the videos of a topic from its heading or any block under it", () => {
    const { document } = tagged();
    const paragraph = document.blocks.find((block) => block.content.startsWith("A beneficiary"))!;
    for (const topic of ["Beneficiary", paragraph.id]) {
      expect(videosForTopic(document, topic).map((hit) => hit.startSec)).toEqual([60]);
    }
    expect(videosForTopic(document, "Grace period")).toEqual([]);
    expect(videosForTopic(document, "Nothing like this")).toEqual([]);
  });

  it("updates and removes a video with its transcript and file", () => {
    const { document, video } = tagged();
    const retagged = updateStudyVideo(document, video.id, { topics: [{ target: "Grace period" }] });
    expect(retagged.videos![0]).toMatchObject({ title: "Whiteboard", durationSec: 120, transcript: video.transcript });
    expect(new Set(retagged.chunks.filter((c) => c.videoId).map((c) => heading(retagged, c.blockId)))).toEqual(new Set(["Grace period"]));
    expect(updateStudyVideo(document, video.id, { transcript: null }).chunks).toEqual(study().chunks);
    const removed = removeStudyVideo(document, video.id);
    expect([removed.videos, removed.assets, removed.chunks]).toEqual([[], [], study().chunks]);
  });

  it("explains what is wrong with a video", () => {
    const doc = study();
    const add = (input: Parameters<typeof addStudyVideo>[1], limits?: Parameters<typeof addStudyVideo>[2]) => () => addStudyVideo(doc, input, limits);
    expect(add({})).toThrow(/file or as a link/);
    expect(add({ data: webm(), url: "https://example.com/a.mp4" })).toThrow(/not both/);
    expect(add({ data: new Uint8Array(12) })).toThrow(/MP4 or WebM/);
    expect(add({ url: "http://example.com/a.mp4" })).toThrow(/https/);
    expect(add({ url: "javascript:alert(1)" })).toThrow(/https/);
    expect(add({ data: webm(), topics: [{ target: "Not here" }] })).toThrow(/"Not here" is not in this document/);
    expect(add({ data: webm(), durationSec: 10, topics: [{ target: "Beneficiary", startSec: 10 }] })).toThrow(/after the video ends/);
    expect(add({ data: webm() }, { maxBytes: 4 })).toThrow(/over 0 MB/);
    const { document } = addStudyVideo(doc, { data: webm() });
    expect(() => addStudyVideo(document, { data: webm(2) }, { maxTotalBytes: 12 })).toThrow(/together/);
    expect(addStudyVideo(document, { data: webm() }).document.videos!.map((video) => video.id)).toHaveLength(2);
    const ftyp = (brand: string) => new Uint8Array([0, 0, 0, 24, ...new TextEncoder().encode(`ftyp${brand}`)]);
    expect([detectStudyVideoMimeType(ftyp("isom")), detectStudyVideoMimeType(ftyp("heic"))]).toEqual(["video/mp4", null]);
  });

  it("follows topics when the document is edited, and reports the ones that are gone", () => {
    const { document } = tagged();
    const edited = study(`# New first\n\nSomething new to read here.\n\n${NOTES.replace("# Term life\n\n", "")}`);
    const { videos, lost } = followStudyVideos(document, edited);
    expect(videos[0]!.cues.map((cue) => heading(edited, cue.target.id))).toEqual(["Beneficiary"]);
    expect(lost.map(({ cue }) => cue.label)).toEqual(["Term life"]);
  });

  it("falls back to the section when the tagged paragraph was rewritten, and tells repeated headings apart", () => {
    const notes = "# Example\n\nFirst example text goes here.\n\n# Example\n\nSecond example text goes here.";
    const doc = study(notes);
    const target = doc.blocks[doc.blocks.length - 1]!.id;
    const { document } = addStudyVideo(doc, { data: webm(), topics: [{ target }] });
    const edited = study(`# Intro\n\nA new opening paragraph.\n\n${notes.replace("Second example", "Rewritten example")}`);
    const cue = followStudyVideos(document, edited).videos[0]!.cues[0]!;
    expect(cue.target.id).toBe(edited.blocks.filter((block) => block.content === "Example")[1]!.id);
  });

  it("keeps videos, topics and transcripts when packs are merged", () => {
    const other = addStudyVideo(study(), { data: webm(2), topics: [{ target: "Grace period" }], transcript: "Pay before the grace days end." }).document;
    const merged = unpackStudyPkc(packStudyPkc(mergeStudyDocuments([
      { label: "a", document: tagged().document }, { label: "b", document: other },
    ])));
    expect(merged.videos!.map((video) => video.cues.map((cue) => heading(merged, cue.target.id)))).toEqual([
      ["Term life", "Beneficiary"], ["Grace period"],
    ]);
    for (const video of merged.videos!) expect(merged.assets.some((asset) => asset.id === video.assetId)).toBe(true);
    expect(merged.chunks.filter((chunk) => chunk.videoId)).toHaveLength(3);
    expect(new Set(merged.chunks.map((chunk) => chunk.chunkId)).size).toBe(merged.chunks.length);
    expect(videosForTopic(merged, merged.videos![1]!.cues[0]!.target.id)).toHaveLength(1);
  });
});
