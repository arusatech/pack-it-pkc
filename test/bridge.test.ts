import { describe, expect, it } from "vitest";
import {
  PKC_GAME_BRIDGE_SOURCE,
  STUDY_MULTIPLAYER_BRIDGE_PERMISSIONS,
  buildChessFenPayload,
  buildChessMovePayload,
  isPkcGameBridgeMessage,
  parseChessSessionPayload,
} from "../src/pkc/bridge.js";
import { createChessStudyDocument } from "../src/pkc/create-chess-pkc.js";
import { packStudyPkc, unpackStudyPkc } from "../src/pkc/pack-study.js";

describe("game bridge contract", () => {
  it("exposes multiplayer permissions including invite and session-sync", () => {
    expect(STUDY_MULTIPLAYER_BRIDGE_PERMISSIONS).toEqual([
      "close",
      "presence",
      "invite",
      "session-sync",
    ]);
  });

  it("detects pkc-game envelopes", () => {
    expect(isPkcGameBridgeMessage({ source: PKC_GAME_BRIDGE_SOURCE, type: "invite" })).toBe(
      true,
    );
    expect(isPkcGameBridgeMessage({ source: "other", type: "invite" })).toBe(false);
    expect(isPkcGameBridgeMessage(null)).toBe(false);
  });

  it("parses chess move / fen payloads and rejects junk", () => {
    const move = buildChessMovePayload({
      from: "e2",
      to: "e4",
      fen: "fake-fen",
      fromColor: "w",
    });
    expect(parseChessSessionPayload(move)).toEqual(move);

    const fen = buildChessFenPayload("rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1", "w");
    expect(parseChessSessionPayload(fen)?.kind).toBe("fen");

    expect(parseChessSessionPayload({ v: 1, kind: "move" })).toBeNull();
    expect(parseChessSessionPayload({ v: 2, kind: "fen", fen: "x" })).toBeNull();
    expect(parseChessSessionPayload({ v: 1, kind: "fen" })).toBeNull();
  });

  it("chess packs declare multiplayer bridge permissions and embed session UI", () => {
    const doc = createChessStudyDocument({ title: "MP Chess" });
    expect(doc.games[0]?.bridge?.permissions).toEqual(STUDY_MULTIPLAYER_BRIDGE_PERMISSIONS);
    const html = doc.games[0]?.module?.documentHtml ?? "";
    expect(html).toContain("session-send");
    expect(html).toContain("invite");
    expect(html).toContain("id=\"session-bar\"");
  });

  it("round-trips optional videos on Study PKC", () => {
    const doc = createChessStudyDocument({ title: "With video" });
    doc.videos = [
      {
        id: "v1",
        title: "Intro",
        url: "https://example.com/a.mp4",
        cues: [
          {
            id: "c1",
            label: "Opening",
            target: { kind: "flash", id: "f1" },
            start: "00:05",
            offsetSec: 30,
          },
        ],
      },
    ];
    doc.mcqs = [
      {
        id: "m1",
        blockId: "b1",
        page: 1,
        question: "Q?",
        options: ["a", "b", "c", "d"],
        answerIndex: 0,
        imageIds: ["img-1"],
      },
    ];
    const loaded = unpackStudyPkc(packStudyPkc(doc));
    expect(loaded.videos?.[0]?.url).toBe("https://example.com/a.mp4");
    expect(loaded.videos?.[0]?.cues[0]?.label).toBe("Opening");
    expect(loaded.mcqs[0]?.imageIds).toEqual(["img-1"]);
  });
});
