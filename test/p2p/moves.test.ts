import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MemorySignallingHub,
  P2pError,
  asTestSession,
  resetMemoryTransports,
  type P2pChessSyncState,
  type P2pEnvelope,
  type P2pMoveDetail,
  type P2pSession,
  type P2pTransport,
} from "../../src/p2p/index.js";
import { ChessSyncEngine } from "../../src/p2p/chess-sync.js";
import { parseMoveReject } from "../../src/p2p/messages.js";
import {
  RawHost,
  ids,
  makeGuest,
  makeHost,
  makeInvite,
  seatRaw,
  settle,
} from "./helpers.js";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  resetMemoryTransports();
});

// --- helpers --------------------------------------------------------------------------

function recorder() {
  const moves: { san: string; from: string; detail?: P2pMoveDetail }[] = [];
  const rejected: { reason: string; state: P2pChessSyncState }[] = [];
  const errors: Error[] = [];
  const syncs: P2pChessSyncState[] = [];
  return {
    moves,
    rejected,
    errors,
    syncs,
    events: {
      onPeerMove: (san: string, from: string, detail?: P2pMoveDetail) =>
        moves.push({ san, from, detail }),
      onMoveRejected: (reason: string, state: P2pChessSyncState) =>
        rejected.push({ reason, state }),
      onError: (e: Error) => errors.push(e),
      onSync: (s: P2pChessSyncState) => syncs.push(s),
    },
  };
}

async function duel(hubId: string) {
  const hub = new MemorySignallingHub();
  const h = recorder();
  const g = recorder();
  const host = makeHost(hub, hubId, { events: h.events });
  const guest = makeGuest(hub, hubId, host.createInvite(), "g1", g.events);
  await settle(500);
  expect(host.status).toBe("connected");
  expect(guest.status).toBe("connected");
  return { hub, host, guest, h, g };
}

type Sq = [string, string, string?];
const sq = ([from, to, promotion]: Sq) => (promotion ? { from, to, promotion } : { from, to });

/** White is the host, black the guest. Each move goes through sendMove as squares. */
async function play(host: P2pSession, guest: P2pSession, moves: Sq[]): Promise<void> {
  for (let i = 0; i < moves.length; i++) {
    (i % 2 === 0 ? host : guest).sendMove(sq(moves[i]!));
    await settle(50);
    expect(host.getMoves()).toHaveLength(i + 1);
    expect(guest.getMoves()).toHaveLength(i + 1);
    expect(guest.getFen()).toBe(host.getFen());
  }
}

const PROMO_LEAD: Sq[] = [
  ["h2", "h4"],
  ["g7", "g5"],
  ["h4", "g5"],
  ["a7", "a6"],
  ["g5", "g6"],
  ["a6", "a5"],
  ["g6", "h7"],
  ["a5", "a4"],
];

// --- L3 ----------------------------------------------------------------------------------

describe("L3: SAN and squares, ply, own moves", () => {
  it("accepts SAN and squares from both sides; ply counts from 1 on both sides", async () => {
    const { host, guest, h, g } = await duel("m1");
    host.sendMove("e4");
    await settle(50);
    guest.sendMove({ from: "e7", to: "e5" });
    await settle(50);
    host.sendMove({ from: "g1", to: "f3" });
    await settle(50);

    expect(g.moves).toEqual([
      { san: "e4", from: "host-1", detail: { from: "e2", to: "e4", ply: 1 } },
      { san: "Nf3", from: "host-1", detail: { from: "g1", to: "f3", ply: 3 } },
    ]);
    expect(h.moves).toEqual([
      { san: "e5", from: "g1", detail: { from: "e7", to: "e5", ply: 2 } },
    ]);
    expect(host.getMoves()).toEqual(["e4", "e5", "Nf3"]);
    expect(guest.getMoves()).toEqual(["e4", "e5", "Nf3"]);
    expect(guest.getFen()).toBe(host.getFen());
  });

  it("a player's own move is not passed to onPeerMove, but it is in the history", async () => {
    const { host, guest, h, g } = await duel("m2");
    host.sendMove("e4");
    await settle(50);
    guest.sendMove("e5");
    await settle(50);
    expect(g.moves.map((m) => m.san)).toEqual(["e4"]); // not its own e5
    expect(h.moves.map((m) => m.san)).toEqual(["e5"]); // not its own e4
    expect(guest.getMoves()).toEqual(["e4", "e5"]);
    expect(host.getMoves()).toEqual(["e4", "e5"]);
  });

  it("the guest applies its own move only when the host echoes it", async () => {
    const { host, guest } = await duel("m3");
    host.sendMove("e4");
    await settle(50);
    guest.sendMove("e5");
    expect(guest.getMoves()).toEqual(["e4"]); // not yet
    await settle(50);
    expect(guest.getMoves()).toEqual(["e4", "e5"]);
    expect(host.getMoves()).toEqual(["e4", "e5"]);
  });

  it("an illegal guest move: onMoveRejected on the guest with the host's state, nothing changes", async () => {
    const { host, guest, h, g } = await duel("m4");
    host.sendMove("e4");
    await settle(50);
    const fen = host.getFen();
    guest.sendMove("e4"); // illegal: black has no such pawn move
    await settle(50);
    expect(g.rejected).toHaveLength(1);
    expect(g.rejected[0]!.state.fen).toBe(fen);
    expect(g.rejected[0]!.state.moves).toEqual(["e4"]);
    expect(g.rejected[0]!.state.squares).toEqual([{ from: "e2", to: "e4" }]);
    expect(g.rejected[0]!.reason.length).toBeGreaterThan(0);
    expect(host.getFen()).toBe(fen);
    expect(guest.getFen()).toBe(fen);
    expect(h.errors).toEqual([]); // the host does not report a guest's bad move
    expect(g.errors).toEqual([]);
    expect(h.rejected).toEqual([]);
    expect(host.status).toBe("connected");
    expect(guest.status).toBe("connected");
    guest.sendMove("e5"); // play goes on
    await settle(50);
    expect(host.getMoves()).toEqual(["e4", "e5"]);
  });

  it("a guest move out of turn is rejected", async () => {
    const { host, guest, g } = await duel("m5");
    guest.sendMove("e5"); // white is to move
    await settle(50);
    expect(g.rejected).toHaveLength(1);
    expect(g.rejected[0]!.reason).toMatch(/turn/i);
    expect(host.getMoves()).toEqual([]);
    expect(guest.getMoves()).toEqual([]);
    host.sendMove("e4");
    await settle(50);
    guest.sendMove("e5");
    await settle(50);
    expect(host.getMoves()).toEqual(["e4", "e5"]);
  });

  it("the host's own illegal move calls onMoveRejected and throws", async () => {
    const { host, h } = await duel("m6");
    const fen = host.getFen();
    let thrown: unknown;
    try {
      host.sendMove("e5");
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(P2pError);
    expect((thrown as P2pError).kind).toBe("illegal-move");
    expect(h.rejected).toHaveLength(1);
    expect(h.rejected[0]!.state.fen).toBe(fen);
    expect(host.getFen()).toBe(fen);
    expect(host.getMoves()).toEqual([]);
  });

  it("the host moving out of turn is rejected and throws", async () => {
    const { host, guest, h } = await duel("m7");
    host.sendMove("e4");
    await settle(50);
    expect(() => host.sendMove("d4")).toThrow(P2pError);
    expect(h.rejected).toHaveLength(1);
    expect(h.rejected[0]!.reason).toMatch(/turn/i);
    expect(host.getMoves()).toEqual(["e4"]);
    expect(guest.getMoves()).toEqual(["e4"]);
  });

  it("bad squares from the host are rejected the same way", async () => {
    const { host, h } = await duel("m8");
    expect(() => host.sendMove({ from: "e9", to: "e4" })).toThrow(P2pError);
    expect(h.rejected).toHaveLength(1);
    expect(host.getMoves()).toEqual([]);
  });

  it("a bad promotion letter from the guest is refused before it is sent", async () => {
    const { host, guest, g } = await duel("m9");
    const before = host.getFen();
    let thrown: unknown;
    try {
      guest.sendMove({ from: "a7", to: "a8", promotion: "k" });
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(P2pError);
    expect((thrown as P2pError).kind).toBe("illegal-move");
    await settle(100);
    expect(host.getFen()).toBe(before);
    expect(g.rejected).toEqual([]); // nothing went to the host
  });

  it("sendMove refuses to run when not connected", async () => {
    const hub = new MemorySignallingHub();
    const host = makeHost(hub, "m10");
    expect(() => host.sendMove("e4")).toThrow(P2pError);
    host.close();
  });
});

describe("L3: special moves by squares through two sessions", () => {
  it("castles", async () => {
    const { host, guest, g } = await duel("s1");
    await play(host, guest, [
      ["e2", "e4"],
      ["e7", "e5"],
      ["g1", "f3"],
      ["b8", "c6"],
      ["f1", "c4"],
      ["f8", "c5"],
      ["e1", "g1"],
    ]);
    expect(host.getMoves().at(-1)).toBe("O-O");
    expect(guest.getMoves().at(-1)).toBe("O-O");
    expect(g.moves.at(-1)).toMatchObject({
      san: "O-O",
      detail: { from: "e1", to: "g1", ply: 7 },
    });
    guest.requestSync();
    await settle(50);
    expect(g.syncs.at(-1)!.squares!.at(-1)).toEqual({ from: "e1", to: "g1" });
    expect(g.syncs.at(-1)!.squares).toHaveLength(7);
  });

  it("captures en passant", async () => {
    const { host, guest, g } = await duel("s2");
    await play(host, guest, [
      ["e2", "e4"],
      ["a7", "a6"],
      ["e4", "e5"],
      ["d7", "d5"],
      ["e5", "d6"],
    ]);
    expect(host.getMoves().at(-1)).toBe("exd6");
    expect(g.moves.at(-1)).toMatchObject({ san: "exd6", detail: { from: "e5", to: "d6", ply: 5 } });
    expect(host.getFen()).not.toContain("d5");
  });

  it("promotes to a queen", async () => {
    const { host, guest, g } = await duel("s3");
    await play(host, guest, [...PROMO_LEAD, ["h7", "g8", "q"]]);
    expect(host.getMoves().at(-1)).toBe("hxg8=Q");
    expect(g.moves.at(-1)).toMatchObject({
      san: "hxg8=Q",
      detail: { from: "h7", to: "g8", promotion: "q", ply: 9 },
    });
    guest.requestSync();
    await settle(50);
    expect(g.syncs.at(-1)!.squares!.at(-1)).toEqual({ from: "h7", to: "g8", promotion: "q" });
  });

  it("under-promotes to a knight", async () => {
    const { host, guest } = await duel("s4");
    await play(host, guest, [...PROMO_LEAD, ["h7", "g8", "n"]]);
    expect(host.getMoves().at(-1)).toBe("hxg8=N");
    expect(guest.getMoves().at(-1)).toBe("hxg8=N");
  });

  it("the guest promotes too (black to the last rank)", async () => {
    const { host, guest, g } = await duel("s5");
    // Black pawn runs down the a-file after white's h-pawn trades off.
    await play(host, guest, [
      ["b2", "b4"],
      ["a7", "a5"],
      ["b4", "a5"],
      ["h7", "h6"],
      ["a5", "a6"],
      ["h6", "h5"],
      ["a6", "b7"],
      ["h5", "h4"],
      ["a2", "a3"],
      ["h4", "h3"],
      ["a3", "a4"],
      ["h3", "g2"],
      ["a4", "a5"],
      ["g2", "h1", "q"],
    ]);
    expect(guest.getMoves().at(-1)).toBe("gxh1=Q");
    expect(host.getMoves().at(-1)).toBe("gxh1=Q");
    // the guest's own promotion is not passed to its own onPeerMove
    expect(g.moves.map((m) => m.san)).not.toContain("gxh1=Q");
  });

  it("a promotion without a piece is rejected, then works with one", async () => {
    const hub = new MemorySignallingHub();
    const h = recorder();
    const host = makeHost(hub, "s6", { events: h.events });
    const invite = host.createInvite();
    const raw = await seatRaw(hub, "s6", invite, "raw", 1);
    // The host plays white by squares; the raw guest plays black by SAN.
    const white: Sq[] = [
      ["h2", "h4"],
      ["h4", "g5"],
      ["g5", "g6"],
      ["g6", "h7"],
    ];
    const black = ["g5", "a6", "a5", "a4"];
    for (let i = 0; i < 4; i++) {
      host.sendMove(sq(white[i]!));
      await settle(50);
      raw.sendEnv(invite, "move", { san: black[i] });
      await settle(50);
    }
    expect(host.getMoves()).toHaveLength(8);
    const fen = host.getFen();
    expect(() => host.sendMove({ from: "h7", to: "g8" })).toThrow(P2pError);
    expect(h.rejected).toHaveLength(1);
    expect(host.getFen()).toBe(fen);
    expect(host.getMoves()).toHaveLength(8);
    host.sendMove({ from: "h7", to: "g8", promotion: "q" });
    await settle(50);
    expect(host.getMoves().at(-1)).toBe("hxg8=Q");
  });
});
describe("L3: bad move payloads from a guest get a move-reject", () => {
  async function seatedRaw(hubId: string) {
    const hub = new MemorySignallingHub();
    const h = recorder();
    const host = makeHost(hub, hubId, { events: h.events });
    const invite = host.createInvite();
    const raw = await seatRaw(hub, hubId, invite, "raw", 1);
    return { hub, host, invite, raw, h };
  }

  it("each wrong-shape move payload is refused, and nothing changes", async () => {
    const { host, invite, raw, h } = await seatedRaw("p1");
    const start = host.getFen();
    const bad: unknown[] = [
      { san: 5 },
      { san: "" },
      { san: "x".repeat(40) },
      { san: "e4", from: "e2", to: "e4" },
      { from: "e2" },
      { from: "e9", to: "e4" },
      { from: "a7", to: "a8", promotion: "k" },
      { from: "a7", to: "a8", promotion: "queen" },
      [],
      "e4",
      null,
      {},
    ];
    for (const payload of bad) raw.sendEnv(invite, "move", payload);
    raw.sendEnv(invite, "move"); // no payload at all
    await settle(100);
    const rejects = raw.messages
      .map((m) => JSON.parse(m) as P2pEnvelope)
      .filter((e) => e.type === "move-reject");
    expect(rejects).toHaveLength(bad.length + 1);
    for (const r of rejects) {
      const parsed = parseMoveReject(r.payload);
      expect(parsed).not.toBeNull();
      expect(parsed!.state.fen).toBe(start);
    }
    expect(host.getFen()).toBe(start);
    expect(host.getMoves()).toEqual([]);
    expect(h.errors).toEqual([]);
    expect(host.status).toBe("connected");
  });

  it("an illegal or out-of-turn guest move gets a move-reject with the host state", async () => {
    const { host, invite, raw } = await seatedRaw("p2");
    raw.sendEnv(invite, "move", { san: "e5" }); // white is to move
    await settle(50);
    host.sendMove("e4");
    await settle(50);
    raw.sendEnv(invite, "move", { san: "e4" }); // illegal for black
    await settle(50);
    const rejects = raw.messages
      .map((m) => JSON.parse(m) as P2pEnvelope)
      .filter((e) => e.type === "move-reject");
    expect(rejects).toHaveLength(2);
    expect(parseMoveReject(rejects[1]!.payload)!.state.moves).toEqual(["e4"]);
    expect(host.getMoves()).toEqual(["e4"]);
  });

  it("a valid raw move is applied and echoed to the sender with ply and squares", async () => {
    const { host, invite, raw } = await seatedRaw("p3");
    host.sendMove("e4");
    await settle(50);
    raw.sendEnv(invite, "move", { from: "e7", to: "e5" });
    await settle(50);
    const echoes = raw.messages
      .map((m) => JSON.parse(m) as P2pEnvelope)
      .filter((e) => e.type === "move");
    expect(echoes.map((e) => e.payload)).toEqual([
      { san: "e4", from: "e2", to: "e4", ply: 1 },
      { san: "e5", from: "e7", to: "e5", ply: 2 },
    ]);
    expect(echoes[1]!.fromPeerId).toBe("raw");
  });
});

describe("L3: welcome and sync carry the squares", () => {
  it("welcome and sync-state have squares that match the moves", async () => {
    const hub = new MemorySignallingHub();
    const g = recorder();
    const host = makeHost(hub, "q1");
    const invite = host.createInvite();
    const guest = makeGuest(hub, "q1", invite, "g1", g.events);
    await settle(500);
    host.sendMove("e4");
    await settle(50);
    guest.sendMove({ from: "e7", to: "e5" });
    await settle(50);
    guest.requestSync();
    await settle(50);
    const last = g.syncs.at(-1)!;
    expect(last.moves).toEqual(["e4", "e5"]);
    expect(last.squares).toEqual([
      { from: "e2", to: "e4" },
      { from: "e7", to: "e5" },
    ]);
    expect(g.syncs[0]).toMatchObject({ moves: [], squares: [] }); // the welcome
  });
});

// --- guest side: echoes, gaps and bad messages from the host ------------------------------------------

async function guestOnRawHost(hubId: string) {
  const hub = new MemorySignallingHub();
  const inv = makeInvite();
  const host = new RawHost(hub, inv, hubId);
  const g = recorder();
  const guest = makeGuest(hub, hubId, inv, "g1", g.events);
  await settle(10);
  host.reply("join-ok", { hostPeerId: "host-1" });
  host.connect();
  await settle(300);
  host.welcome();
  await settle(50);
  expect(guest.status).toBe("connected");
  return { hub, inv, host, guest, g };
}

describe("L3 guest: echo ply rules", () => {
  it("an echo that skips ahead makes the guest ask for a sync, which loads the state", async () => {
    const { host, guest, g } = await guestOnRawHost("e1");
    host.send("move", { san: "Nf3", from: "g1", to: "f3", ply: 3 });
    await settle(50);
    expect(host.types()).toContain("sync-request");
    expect(guest.getMoves()).toEqual([]);
    expect(g.moves).toEqual([]);

    const engine = new ChessSyncEngine();
    for (const m of ["e4", "e5", "Nf3"]) engine.applySan(m);
    host.send("sync-state", engine.snapshot());
    await settle(50);
    expect(guest.getMoves()).toEqual(["e4", "e5", "Nf3"]);
    expect(guest.getFen()).toBe(engine.getFen());
  });

  it("an echo that is already applied is ignored, with no sync request", async () => {
    const { host, guest, g } = await guestOnRawHost("e2");
    host.send("move", { san: "e4", from: "e2", to: "e4", ply: 1 });
    await settle(50);
    host.send("move", { san: "e4", from: "e2", to: "e4", ply: 1 });
    host.send("move", { san: "e4", from: "e2", to: "e4", ply: 1 });
    await settle(50);
    expect(guest.getMoves()).toEqual(["e4"]);
    expect(g.moves).toHaveLength(1);
    expect(host.types()).not.toContain("sync-request");
  });

  it("the guest's own echoed move is applied but not passed to onPeerMove", async () => {
    const { host, guest, g } = await guestOnRawHost("e3");
    host.send("move", { san: "e4", from: "e2", to: "e4", ply: 1 });
    host.send(
      "move",
      { san: "e5", from: "e7", to: "e5", ply: 2 },
      { fromPeerId: "g1" },
    );
    await settle(50);
    expect(guest.getMoves()).toEqual(["e4", "e5"]);
    expect(g.moves.map((m) => m.san)).toEqual(["e4"]);
  });

  it("a legal echo with squares that do not match is applied by its SAN, and the event shows the real squares", async () => {
    const { host, guest, g } = await guestOnRawHost("e4");
    host.send("move", { san: "e4", from: "a2", to: "a4", ply: 1 });
    await settle(50);
    expect(guest.getMoves()).toEqual(["e4"]);
    expect(g.moves[0]!.detail).toEqual({ from: "e2", to: "e4", ply: 1 });
  });

  it("an echo with an illegal SAN is reported and changes nothing", async () => {
    const { host, guest, g } = await guestOnRawHost("e5");
    const fen = guest.getFen();
    host.send("move", { san: "e5", from: "e7", to: "e5", ply: 1 }); // black's move first
    await settle(50);
    expect(guest.getFen()).toBe(fen);
    expect(guest.getMoves()).toEqual([]);
    expect(g.errors).toHaveLength(1);
    expect(g.errors[0]).toBeInstanceOf(P2pError);
  });

  it("a move-reject from the host reloads the state and calls onMoveRejected", async () => {
    const { host, guest, g } = await guestOnRawHost("e6");
    const engine = new ChessSyncEngine();
    engine.applySan("e4");
    host.send("move-reject", { reason: "Move out of turn", state: engine.snapshot() });
    await settle(50);
    expect(g.rejected).toHaveLength(1);
    expect(g.rejected[0]!.reason).toBe("Move out of turn");
    expect(guest.getMoves()).toEqual(["e4"]);
    expect(guest.getFen()).toBe(engine.getFen());
  });
});

// --- L6: garbage on the channel ----------------------------------------------------------------------------

describe("L6 channel, guest side: bad messages from the host change nothing", () => {
  it("wrong-shape welcome, sync-state, move, move-reject and error payloads", async () => {
    const { host, guest, g } = await guestOnRawHost("l6g");
    const fen = guest.getFen();
    const bad: [string, unknown][] = [
      ["welcome", null],
      ["welcome", "x"],
      ["welcome", { players: "no", seat: 1, state: { fen: "", moves: [] } }],
      ["welcome", { players: [], seat: -1, state: { fen: "", moves: [] } }],
      ["welcome", { players: Array.from({ length: 7 }, (_, i) => ({ peerId: `p${i}`, displayName: "x" })), seat: 1, state: { fen: "", moves: [] } }],
      ["welcome", { players: [], seat: 1, state: { fen: 5, moves: [] } }],
      ["welcome", { players: [], seat: 1, state: { fen: "", moves: ["e5"], squares: [] } }],
      ["welcome", { players: [], seat: 1, state: { fen: "", moves: [] }, rejoinToken: "short" }],
      ["sync-state", null],
      ["sync-state", { fen: "", moves: "e4" }],
      ["sync-state", { fen: "", moves: [1, 2] }],
      ["sync-state", { fen: "x".repeat(300), moves: [] }],
      ["sync-state", { fen: "", moves: ["e4"], squares: [{ from: "zz", to: "e4" }] }],
      ["sync-state", { fen: "", moves: Array.from({ length: 1500 }, () => "e4") }],
      ["move", null],
      ["move", { san: 5 }],
      ["move", {}],
      ["move", { san: "e4" }],
      ["move", { san: "e4", from: "zz", to: "e4", ply: 1 }],
      ["move", { san: "e4", from: "e2", to: "e4", ply: 0 }],
      ["move", { san: "e4", from: "e2", to: "e4", ply: 1.5 }],
      ["move-reject", null],
      ["move-reject", { reason: "x" }],
      ["move-reject", { reason: "x".repeat(500), state: { fen: "", moves: [] } }],
      ["error", null],
      ["error", "text"],
      ["error", { kind: 5, message: {} }],
    ];
    for (const [type, payload] of bad) host.send(type, payload);
    await settle(100);
    expect(guest.getFen()).toBe(fen);
    expect(guest.getMoves()).toEqual([]);
    expect(guest.status).toBe("connected");
    expect(g.rejected).toEqual([]);
    expect(g.moves).toEqual([]);
    // The session still works.
    host.send("move", { san: "e4", from: "e2", to: "e4", ply: 1 });
    await settle(50);
    expect(guest.getMoves()).toEqual(["e4"]);
  });

  it("garbage text, unknown types, oversized messages, other sessions and other games", async () => {
    const { host, guest, g } = await guestOnRawHost("l6g2");
    const fen = guest.getFen();
    host.sendText("not json");
    host.sendText("[]");
    host.sendText(JSON.stringify({ type: "nope", sessionId: "sess-1", seq: 9, gameId: "Games/Chess.pkc", fromPeerId: "host-1" }));
    host.sendText(JSON.stringify({ type: "move", sessionId: "sess-1", seq: 0, gameId: "Games/Chess.pkc", fromPeerId: "host-1" }));
    host.sendText("x".repeat(70_000));
    host.send("move", { san: "e4", from: "e2", to: "e4", ply: 1 }, { sessionId: "other" });
    host.send("move", { san: "e4", from: "e2", to: "e4", ply: 1 }, { gameId: "Games/Other.pkc" });
    await settle(100);
    expect(guest.getFen()).toBe(fen);
    expect(guest.getMoves()).toEqual([]);
    expect(guest.status).toBe("connected");
    expect(g.errors.every((e) => e instanceof Error)).toBe(true);
    expect(g.errors.some((e) => (e as P2pError).kind === "oversized-message")).toBe(true);
    host.send("move", { san: "e4", from: "e2", to: "e4", ply: 1 });
    await settle(50);
    expect(guest.getMoves()).toEqual(["e4"]);
  });

  it("a ping that cannot be answered is not an unhandled error", async () => {
    const { host, guest, g } = await guestOnRawHost("l6g3");
    const impl = asTestSession(guest) as unknown as {
      sendRaw: (t: P2pTransport, e: P2pEnvelope) => void;
    };
    impl.sendRaw = () => {
      throw new P2pError("not-connected", "Data channel not open");
    };
    host.send("ping");
    await settle(50);
    expect(guest.status).toBe("connected");
    expect(g.errors).toEqual([]);
  });
});

describe("L6 channel, host side: bad messages from a guest change nothing", () => {
  it("garbage envelopes, other sessions and games, impersonation, repeated hello", async () => {
    const hub = new MemorySignallingHub();
    const h = recorder();
    const host = makeHost(hub, "l6h", { events: h.events });
    const invite = host.createInvite();
    const raw = await seatRaw(hub, "l6h", invite, "raw", 1);
    const fen = host.getFen();

    raw.sendText("not json");
    raw.sendText("{}");
    raw.sendText(JSON.stringify({ type: "nope", sessionId: invite.sessionId, seq: 5, gameId: invite.packId, fromPeerId: "raw" }));
    raw.sendText("y".repeat(70_000));
    raw.sendEnv(invite, "move", { san: "e5" }, { sessionId: "other" });
    raw.sendEnv(invite, "move", { san: "e5" }, { gameId: "Games/Other.pkc" });
    raw.sendEnv(invite, "move", { san: "e5" }, { fromPeerId: "host-1" }); // impersonation
    raw.sendEnv(invite, "move", { san: "e5" }, { fromPeerId: "someone-else" });
    raw.sendEnv(invite, "hello", { displayName: "again" });
    raw.sendEnv(invite, "welcome", { players: [], seat: 1, state: { fen: "", moves: [] } });
    raw.sendEnv(invite, "sync-state", { fen: "", moves: [] });
    raw.sendEnv(invite, "bogus-type");
    await settle(100);

    expect(host.getFen()).toBe(fen);
    expect(host.getMoves()).toEqual([]);
    expect(host.status).toBe("connected");
    expect(ids(host)).toEqual(["host-1", "raw"]);
    expect(h.errors.some((e) => (e as P2pError).kind === "oversized-message")).toBe(true);
    // Still works: the host moves, the raw guest answers.
    host.sendMove("e4");
    await settle(50);
    raw.sendEnv(invite, "move", { san: "e5" });
    await settle(50);
    expect(host.getMoves()).toEqual(["e4", "e5"]);
  });

  it("a ping that cannot be answered is not an unhandled error", async () => {
    const hub = new MemorySignallingHub();
    const h = recorder();
    const host = makeHost(hub, "l6h2", { events: h.events });
    const invite = host.createInvite();
    const raw = await seatRaw(hub, "l6h2", invite, "raw", 1);
    const impl = asTestSession(host) as unknown as {
      sendRaw: (t: P2pTransport, e: P2pEnvelope) => void;
    };
    impl.sendRaw = () => {
      throw new P2pError("not-connected", "Data channel not open");
    };
    raw.sendEnv(invite, "ping");
    raw.sendEnv(invite, "sync-request");
    await settle(50);
    expect(host.status).toBe("connected");
    expect(h.errors).toEqual([]);
  });

  it("draw and resign messages are relayed clean, and bad payloads are dropped", async () => {
    const hub = new MemorySignallingHub();
    const host = makeHost(hub, "l6h3", { game: "cards", maxPlayers: 3 });
    const invite = host.createInvite();
    const a = await seatRaw(hub, "l6h3", invite, "a", 1);
    const b = await seatRaw(hub, "l6h3", invite, "b", 2);
    const seen = () =>
      b.messages.map((m) => JSON.parse(m) as P2pEnvelope).filter((e) => e.type.startsWith("draw") || e.type === "resign");

    a.sendEnv(invite, "draw-reply", { accept: "yes" });
    a.sendEnv(invite, "draw-reply", null);
    a.sendEnv(invite, "draw-reply", { accept: true, extra: "x".repeat(2000) });
    a.sendEnv(invite, "draw-offer", { junk: "x".repeat(2000) });
    a.sendEnv(invite, "resign", { junk: 1 });
    await settle(100);

    const relayed = seen();
    expect(relayed.map((e) => e.type)).toEqual(["draw-reply", "draw-offer", "resign"]);
    expect(relayed[0]!.payload).toEqual({ accept: true });
    expect(relayed[1]!.payload).toBeUndefined();
    expect(relayed[2]!.payload).toBeUndefined();
    expect(relayed.every((e) => e.fromPeerId === "a")).toBe(true);
  });
});

describe("the host and guest agree after a mixed game", () => {
  it("20 plies, SAN from the host and squares from the guest, same position and squares on both sides", async () => {
    const { host, guest, g } = await duel("long");
    const game = [
      "e4", "e5", "Nf3", "Nc6", "Bb5", "a6", "Ba4", "Nf6", "O-O", "Be7",
      "Re1", "b5", "Bb3", "d6", "c3", "O-O", "h3", "Nb8", "d4", "Nbd7",
    ];
    const scratch = new ChessSyncEngine();
    for (let i = 0; i < game.length; i++) {
      const mover = i % 2 === 0 ? host : guest;
      const r = scratch.applyMove(game[i]!);
      // The guest sends squares, the host sends SAN.
      mover.sendMove(
        i % 2 === 0
          ? game[i]!
          : { from: r.from, to: r.to, ...(r.promotion ? { promotion: r.promotion } : {}) },
      );
      await settle(30);
    }    expect(host.getMoves()).toEqual(game);
    expect(guest.getMoves()).toEqual(game);
    expect(guest.getFen()).toBe(host.getFen());
    guest.requestSync();
    await settle(50);
    expect(g.syncs.at(-1)!.squares).toHaveLength(20);
  });
});
