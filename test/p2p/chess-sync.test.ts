import { describe, expect, it } from "vitest";
import { ChessSyncEngine, P2pError } from "../../src/p2p/index.js";

describe("chess-sync", () => {
  it("applies legal moves and snapshots FEN + move list", () => {
    const eng = new ChessSyncEngine();
    eng.applySan("e4");
    eng.applySan("e5");
    const snap = eng.snapshot();
    expect(snap.moves).toEqual(["e4", "e5"]);
    expect(snap.fen).toContain("b");

    const b = new ChessSyncEngine();
    b.loadState(snap);
    expect(b.getFen()).toBe(snap.fen);
    expect(b.getMoves()).toEqual(snap.moves);
  });

  it("rejects illegal moves", () => {
    const eng = new ChessSyncEngine();
    expect(() => eng.applySan("e5")).toThrow(P2pError);
    expect(eng.getMoves()).toEqual([]);
  });
});
