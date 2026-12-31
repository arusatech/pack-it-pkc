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

describe("chess-sync applyMove (squares)", () => {
  const PROMO_FEN = "8/P6k/8/8/8/8/8/K7 w - - 0 1";

  it("applies a move by squares and reports ply from 1", () => {
    const eng = new ChessSyncEngine();
    expect(eng.applyMove({ from: "e2", to: "e4" })).toEqual({
      san: "e4",
      from: "e2",
      to: "e4",
      ply: 1,
    });
    expect(eng.applyMove("e5")).toMatchObject({ san: "e5", from: "e7", to: "e5", ply: 2 });
    expect(eng.applyMove({ from: "g1", to: "f3" })).toMatchObject({ san: "Nf3", ply: 3 });
  });

  it("keeps squares in move order, in the snapshot too", () => {
    const eng = new ChessSyncEngine();
    eng.applyMove("e4");
    eng.applyMove({ from: "e7", to: "e5" });
    expect(eng.getSquares()).toEqual([
      { from: "e2", to: "e4" },
      { from: "e7", to: "e5" },
    ]);
    const snap = eng.snapshot();
    expect(snap.moves).toEqual(["e4", "e5"]);
    expect(snap.squares).toEqual(eng.getSquares());
  });

  it("applySan also records squares", () => {
    const eng = new ChessSyncEngine();
    eng.applySan("Nf3");
    expect(eng.getSquares()).toEqual([{ from: "g1", to: "f3" }]);
  });

  it("castles by squares", () => {
    const eng = new ChessSyncEngine();
    for (const m of ["e4", "e5", "Nf3", "Nc6", "Bc4", "Bc5"]) eng.applySan(m);
    const r = eng.applyMove({ from: "e1", to: "g1" });
    expect(r.san).toBe("O-O");
    expect(r.ply).toBe(7);
  });

  it("captures en passant by squares", () => {
    const eng = new ChessSyncEngine();
    for (const m of ["e4", "a6", "e5", "d5"]) eng.applySan(m);
    const r = eng.applyMove({ from: "e5", to: "d6" });
    expect(r.san).toBe("exd6");
    expect(eng.getFen()).not.toContain("d5");
  });

  it("promotes by squares, including under-promotion", () => {
    const q = new ChessSyncEngine(PROMO_FEN);
    expect(q.applyMove({ from: "a7", to: "a8", promotion: "q" })).toMatchObject({
      san: "a8=Q",
      promotion: "q",
      ply: 1,
    });
    const n = new ChessSyncEngine(PROMO_FEN);
    expect(n.applyMove({ from: "a7", to: "a8", promotion: "n" }).san).toBe("a8=N");
  });

  it("rejects a promotion move without a piece", () => {
    const eng = new ChessSyncEngine(PROMO_FEN);
    expect(() => eng.applyMove({ from: "a7", to: "a8" })).toThrow(P2pError);
    expect(eng.getMoves()).toEqual([]);
  });

  it("rejects a bad promotion letter and a promotion on a normal move", () => {
    const eng = new ChessSyncEngine(PROMO_FEN);
    expect(() => eng.applyMove({ from: "a7", to: "a8", promotion: "k" })).toThrow(P2pError);
    expect(() => eng.applyMove({ from: "a7", to: "a8", promotion: "x" })).toThrow(P2pError);
    expect(eng.getMoves()).toEqual([]);
    const start = new ChessSyncEngine();
    expect(() => start.applyMove({ from: "e2", to: "e4", promotion: "q" })).toThrow(P2pError);
    expect(start.getMoves()).toEqual([]);
    expect(start.getFen()).toBe(new ChessSyncEngine().getFen());
  });

  it("rejects bad squares and illegal moves without changing state", () => {
    const eng = new ChessSyncEngine();
    expect(() => eng.applyMove({ from: "e9", to: "e4" })).toThrow(P2pError);
    expect(() => eng.applyMove({ from: "e2", to: "e5" })).toThrow(P2pError);
    expect(() => eng.applyMove({ from: "e7", to: "e5" })).toThrow(P2pError); // black's pawn
    expect(eng.getMoves()).toEqual([]);
    expect(eng.getSquares()).toEqual([]);
  });

  it("loadState rebuilds squares from the SAN replay", () => {
    const a = new ChessSyncEngine();
    for (const m of ["e4", "e5", "Nf3"]) a.applySan(m);
    const b = new ChessSyncEngine();
    b.loadState({ fen: "", moves: a.getMoves() });
    expect(b.getSquares()).toEqual(a.getSquares());
    expect(b.getFen()).toBe(a.getFen());
    expect(b.applyMove("Nc6").ply).toBe(4);
  });

  it("loadState ignores squares that disagree with the moves", () => {
    const b = new ChessSyncEngine();
    b.loadState({
      fen: "",
      moves: ["e4"],
      squares: [{ from: "a2", to: "a4" }],
    });
    expect(b.getSquares()).toEqual([{ from: "e2", to: "e4" }]);
  });

  it("loadState throws P2pError for a bad FEN and keeps the current position", () => {
    const eng = new ChessSyncEngine();
    eng.applySan("e4");
    eng.applySan("e5");
    const fen = eng.getFen();
    for (const bad of ["not a fen", "8/8/8/8/8/8/8 w - - 0 1", "x".repeat(50)]) {
      let thrown: unknown;
      try {
        eng.loadState({ fen: bad, moves: [] });
      } catch (e) {
        thrown = e;
      }
      expect(thrown).toBeInstanceOf(P2pError);
    }
    expect(eng.getFen()).toBe(fen);
    expect(eng.getMoves()).toEqual(["e4", "e5"]);
    expect(eng.getSquares()).toHaveLength(2);
  });

  it("loadState with a valid FEN and no moves still works", () => {
    const eng = new ChessSyncEngine();
    eng.applySan("e4");
    eng.loadState({ fen: "8/P6k/8/8/8/8/8/K7 w - - 0 1", moves: [] });
    expect(eng.getMoves()).toEqual([]);
    expect(eng.applyMove({ from: "a7", to: "a8", promotion: "q" }).san).toBe("a8=Q");
  });
  it("loadState reports an unplayable move as a P2pError", () => {
    const b = new ChessSyncEngine();
    expect(() => b.loadState({ fen: "", moves: ["e5"] })).toThrow(P2pError);
  });
});