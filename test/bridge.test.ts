import { describe, expect, it } from "vitest";
import {
  PKC_GAME_BRIDGE_SOURCE,
  STUDY_MULTIPLAYER_BRIDGE_PERMISSIONS,
  buildChessFenPayload,
  buildChessMovePayload,
  isPkcGameBridgeMessage,
  parseChessSessionPayload,
} from "../src/pkc/bridge.js";
import { createCustomStudyDocument } from "../src/pkc/create-custom-pkc.js";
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

    const fen = buildChessFenPayload(
      "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1",
      "w",
    );
    expect(parseChessSessionPayload(fen)?.kind).toBe("fen");

    expect(parseChessSessionPayload({ v: 1, kind: "move" })).toBeNull();
    expect(parseChessSessionPayload({ v: 2, kind: "fen", fen: "x" })).toBeNull();
    expect(parseChessSessionPayload({ v: 1, kind: "fen" })).toBeNull();
  });

  it("custom packs can declare multiplayer bridge permissions", () => {
    const doc = createCustomStudyDocument({
      title: "MP cartridge",
      html: "<main>board</main>",
      bridge: { permissions: [...STUDY_MULTIPLAYER_BRIDGE_PERMISSIONS] },
      config: { mode: "multiplayer" },
    });
    expect(doc.games[0]?.bridge?.permissions).toEqual(STUDY_MULTIPLAYER_BRIDGE_PERMISSIONS);
  });

  it("round-trips optional videos on Study PKC", () => {
    const doc = createCustomStudyDocument({
      title: "With video",
      html: "<main>hi</main>",
    });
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
      },
    ];
    const loaded = unpackStudyPkc(packStudyPkc(doc));
    expect(loaded.videos?.[0]?.url).toBe("https://example.com/a.mp4");
    expect(loaded.mcqs[0]?.question).toBe("Q?");
  });
});
