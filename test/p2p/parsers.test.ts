import { describe, expect, it } from "vitest";
import {
  decodeEnvelope,
  parseHelloPayload,
  parseHostState,
  parseIceBody,
  parseJoinRequestBody,
  parseMovePayload,
  parseMoveEcho,
  parseMoveReject,
  parseReconnectBody,
  parseSdpBody,
  parseSyncState,
  parseWelcomePayload,
} from "../../src/p2p/messages.js";
import { P2P_DEFAULTS } from "../../src/p2p/defaults.js";

const RID = "0123456789abcdef";
const TOKEN = "0123456789abcdef0123456789abcdef";

describe("defaults", () => {
  it("holds the limits from the design", () => {
    expect(P2P_DEFAULTS).toMatchObject({
      reservationMs: 20_000,
      guestWaitMs: 45_000,
      guestQueuedWaitMs: 60_000,
      holdMs: 120_000,
      disconnectGraceMs: 30_000,
      reconnectRetryMs: 3_000,
      reconnectAttemptMs: 15_000,
      guestReconnectLimitMs: 120_000,
      welcomeWaitMs: 5_000,
      joinWelcomeMs: 30_000,
      checkReplyMs: 5_000,
      pingMs: 15_000,
      missLimit: 3,
      offerResendMs: 3_000,
      connectTimeoutMs: 30_000,
      queueMax: 5,
      maxGroupPlayers: 6,
      inviteTtlMs: 120_000,
    });
  });
});

describe("envelope checks", () => {
  const base = { type: "ping", sessionId: "s", gameId: "g", fromPeerId: "p" };
  const decode = (o: object) => decodeEnvelope(JSON.stringify(o));
  it("accepts integer seq >= 1 and move-reject type", () => {
    expect(decode({ ...base, seq: 1 }).seq).toBe(1);
    expect(decode({ ...base, type: "move-reject", seq: 2 }).type).toBe("move-reject");
  });
  it.each([0, -1, 1.5, 2 ** 60])("rejects seq %s", (seq) => {
    expect(() => decode({ ...base, seq })).toThrow();
  });
  it("rejects over-long ids", () => {
    expect(() => decode({ ...base, seq: 1, fromPeerId: "x".repeat(300) })).toThrow();
  });
});

describe("parseJoinRequestBody", () => {
  it("accepts a full body and trims the name", () => {
    expect(
      parseJoinRequestBody({
        ticket: "tkt_1",
        displayName: "  Ann  ",
        fingerprint: "ab12",
        v: 2,
        requestId: RID,
      }),
    ).toEqual({
      ticket: "tkt_1",
      displayName: "Ann",
      fingerprint: "ab12",
      v: 2,
      requestId: RID,
    });
  });
  it("accepts an old body without v and requestId", () => {
    const r = parseJoinRequestBody({ ticket: "t", displayName: "A", fingerprint: "f" });
    expect(r).not.toBeNull();
    expect(r!.v).toBeUndefined();
    expect(r!.requestId).toBeUndefined();
  });
  it("recognises a ready probe", () => {
    expect(parseJoinRequestBody({ ready: true })).toEqual({ ready: true });
  });
  it("cuts a long display name to 64", () => {
    expect(parseJoinRequestBody({ ticket: "t", displayName: "n".repeat(200) })!.displayName).toHaveLength(64);
  });
  it.each([
    ["not an object", "x"],
    ["null", null],
    ["no ticket", { displayName: "A" }],
    ["ticket not a string", { ticket: 5 }],
    ["ticket too long", { ticket: "t".repeat(129) }],
    ["v not an integer", { ticket: "t", v: "2" }],
    ["v fractional", { ticket: "t", v: 1.5 }],
    ["requestId not hex", { ticket: "t", requestId: "zzzzzzzzzzzzzzzz" }],
    ["requestId too short", { ticket: "t", requestId: "abc" }],
    ["fingerprint too long", { ticket: "t", fingerprint: "f".repeat(200) }],
  ])("returns null for %s", (_n, body) => {
    expect(parseJoinRequestBody(body)).toBeNull();
  });
});

describe("parseReconnectBody", () => {
  it("accepts token and requestId", () => {
    expect(parseReconnectBody({ token: TOKEN, requestId: RID })).toEqual({
      token: TOKEN,
      requestId: RID,
    });
  });
  it.each([
    ["short token", { token: "abc", requestId: RID }],
    ["non-hex token", { token: "z".repeat(32), requestId: RID }],
    ["no requestId", { token: TOKEN }],
    ["array", []],
  ])("returns null for %s", (_n, body) => {
    expect(parseReconnectBody(body)).toBeNull();
  });
});

describe("parseHelloPayload", () => {
  it("accepts a name", () => {
    expect(parseHelloPayload({ displayName: " Bo " })).toEqual({ displayName: "Bo" });
  });
  it.each([[null], [{}], [{ displayName: 4 }]])("returns null for %j", (p) => {
    expect(parseHelloPayload(p)).toBeNull();
  });
});

describe("parseSdpBody (offer and answer)", () => {
  it("accepts ids, sdp and type", () => {
    expect(
      parseSdpBody({ attemptId: 1700000000000, requestId: RID, type: "offer", sdp: "v=0" }),
    ).toEqual({ attemptId: 1700000000000, requestId: RID, type: "offer", sdp: "v=0" });
  });
  it("accepts a body without ids (legacy peers decide later)", () => {
    const r = parseSdpBody({ sdp: "v=0" });
    expect(r).not.toBeNull();
    expect(r!.attemptId).toBeUndefined();
  });
  it.each([
    ["attemptId zero", { attemptId: 0, sdp: "x" }],
    ["attemptId float", { attemptId: 1.5, sdp: "x" }],
    ["attemptId unsafe", { attemptId: 2 ** 60, sdp: "x" }],
    ["no sdp", { attemptId: 1 }],
    ["sdp too big", { attemptId: 1, sdp: "x".repeat(32 * 1024 + 1) }],
    ["bad requestId", { attemptId: 1, sdp: "x", requestId: "no" }],
  ])("returns null for %s", (_n, body) => {
    expect(parseSdpBody(body)).toBeNull();
  });
});

describe("parseIceBody", () => {
  it("accepts a candidate object", () => {
    expect(parseIceBody({ attemptId: 5, candidate: { candidate: "a" } })).toEqual({
      attemptId: 5,
      candidate: { candidate: "a" },
    });
  });
  it.each([
    ["no candidate", { attemptId: 5 }],
    ["candidate not an object", { attemptId: 5, candidate: "x" }],
    ["candidate too big", { attemptId: 5, candidate: { c: "x".repeat(5000) } }],
    ["bad attemptId", { attemptId: -1, candidate: {} }],
  ])("returns null for %s", (_n, body) => {
    expect(parseIceBody(body)).toBeNull();
  });
});

describe("parseMovePayload", () => {
  it("accepts SAN", () => {
    expect(parseMovePayload({ san: "Nf3" })).toEqual({ san: "Nf3" });
  });
  it("accepts squares with promotion", () => {
    expect(parseMovePayload({ from: "e7", to: "e8", promotion: "q" })).toEqual({
      from: "e7",
      to: "e8",
      promotion: "q",
    });
  });
  it.each([
    ["both forms", { san: "e4", from: "e2", to: "e4" }],
    ["neither", {}],
    ["san too long", { san: "x".repeat(17) }],
    ["empty san", { san: "" }],
    ["bad square", { from: "e9", to: "e4" }],
    ["bad promotion", { from: "e7", to: "e8", promotion: "k" }],
    ["missing to", { from: "e2" }],
    ["not an object", 7],
  ])("returns null for %s", (_n, p) => {
    expect(parseMovePayload(p)).toBeNull();
  });
});

describe("parseMoveEcho", () => {
  it("accepts san, squares and ply", () => {
    expect(parseMoveEcho({ san: "e4", from: "e2", to: "e4", ply: 1 })).toEqual({
      san: "e4",
      from: "e2",
      to: "e4",
      ply: 1,
    });
  });
  it.each([
    ["ply zero", { san: "e4", from: "e2", to: "e4", ply: 0 }],
    ["ply float", { san: "e4", from: "e2", to: "e4", ply: 1.2 }],
    ["no san", { from: "e2", to: "e4", ply: 1 }],
    ["bad square", { san: "e4", from: "z2", to: "e4", ply: 1 }],
  ])("returns null for %s", (_n, p) => {
    expect(parseMoveEcho(p)).toBeNull();
  });
});

describe("parseSyncState", () => {
  it("accepts fen, moves and optional squares", () => {
    const s = parseSyncState({
      fen: "start",
      moves: ["e4", "e5"],
      squares: [
        { from: "e2", to: "e4" },
        { from: "e7", to: "e5" },
      ],
    });
    expect(s!.moves).toEqual(["e4", "e5"]);
    expect(s!.squares).toHaveLength(2);
  });
  it("accepts an empty cards state", () => {
    expect(parseSyncState({ fen: "", moves: [] })).toEqual({ fen: "", moves: [] });
  });
  it.each([
    ["not an object", null],
    ["fen too long", { fen: "f".repeat(101), moves: [] }],
    ["moves not an array", { fen: "", moves: "e4" }],
    ["too many moves", { fen: "", moves: Array.from({ length: 1001 }, () => "e4") }],
    ["move not a string", { fen: "", moves: [4] }],
    ["move too long", { fen: "", moves: ["x".repeat(17)] }],
    [
      "squares length differs from moves",
      { fen: "", moves: ["e4"], squares: [] },
    ],
    ["bad square entry", { fen: "", moves: ["e4"], squares: [{ from: "q9", to: "e4" }] }],
  ])("returns null for %s", (_n, p) => {
    expect(parseSyncState(p)).toBeNull();
  });
});

describe("parseWelcomePayload", () => {
  const ok = {
    players: [{ peerId: "h", displayName: "Host" }],
    seat: 1,
    state: { fen: "", moves: [] },
    rejoinToken: TOKEN,
    v: 2,
    gameStarted: false,
  };
  it("accepts a full welcome", () => {
    expect(parseWelcomePayload(ok)).toEqual(ok);
  });
  it("accepts an old welcome without token", () => {
    const { rejoinToken: _t, v: _v, gameStarted: _g, ...old } = ok;
    const r = parseWelcomePayload(old);
    expect(r).not.toBeNull();
    expect(r!.rejoinToken).toBeUndefined();
  });
  it.each([
    ["seven players", { ...ok, players: Array.from({ length: 7 }, (_, i) => ({ peerId: `p${i}`, displayName: "x" })) }],
    ["player without id", { ...ok, players: [{ displayName: "x" }] }],
    ["bad seat", { ...ok, seat: -1 }],
    ["bad state", { ...ok, state: { fen: 1, moves: [] } }],
    ["bad token", { ...ok, rejoinToken: "short" }],
  ])("returns null for %s", (_n, p) => {
    expect(parseWelcomePayload(p)).toBeNull();
  });
});

describe("parseMoveReject", () => {
  it("accepts reason and state", () => {
    expect(parseMoveReject({ reason: "Move out of turn", state: { fen: "f", moves: [] } })).toEqual({
      reason: "Move out of turn",
      state: { fen: "f", moves: [] },
    });
  });
  it.each([
    ["reason too long", { reason: "r".repeat(201), state: { fen: "", moves: [] } }],
    ["no state", { reason: "x" }],
  ])("returns null for %s", (_n, p) => {
    expect(parseMoveReject(p)).toBeNull();
  });
});

describe("parseHostState", () => {
  const ok = {
    v: 1,
    sessionId: "sess_1",
    peerId: "host_1",
    packId: "Games/Chess.pkc",
    game: "chess",
    maxPlayers: 2,
    gameStarted: true,
    invite: null,
    moves: ["e4"],
    seats: [{ seat: 1, peerId: "g1", displayName: "G", rejoinToken: TOKEN }],
  };
  it("accepts a valid state", () => {
    expect(parseHostState(ok)).toEqual(ok);
  });
  it("survives a JSON round trip", () => {
    expect(parseHostState(JSON.parse(JSON.stringify(ok)))).toEqual(ok);
  });
  it.each([
    ["wrong version", { ...ok, v: 2 }],
    ["no sessionId", { ...ok, sessionId: "" }],
    ["bad game", { ...ok, game: "go" }],
    ["maxPlayers 9", { ...ok, maxPlayers: 9 }],
    ["moves not strings", { ...ok, moves: [1] }],
    ["seat without token", { ...ok, seats: [{ seat: 1, peerId: "g", displayName: "G" }] }],
    ["bad token", { ...ok, seats: [{ seat: 1, peerId: "g", displayName: "G", rejoinToken: "x" }] }],
    ["seven seats", { ...ok, seats: Array.from({ length: 7 }, (_, i) => ({ seat: i, peerId: `g${i}`, displayName: "G", rejoinToken: TOKEN })) }],
    ["gameStarted not boolean", { ...ok, gameStarted: "yes" }],
    ["not an object", 3],
  ])("returns null for %s", (_n, s) => {
    expect(parseHostState(s)).toBeNull();
  });
  it("rejects two seats with the same seat number, peerId or rejoinToken", () => {
    const TOKEN2 = "fedcba9876543210fedcba9876543210";
    const seat = (n: number, peerId: string, rejoinToken: string) => ({
      seat: n,
      peerId,
      displayName: "G",
      rejoinToken,
    });
    const group = { ...ok, game: "cards", maxPlayers: 4 };
    expect(
      parseHostState({ ...group, seats: [seat(1, "g1", TOKEN), seat(2, "g2", TOKEN2)] }),
    ).not.toBeNull();
    expect(
      parseHostState({ ...group, seats: [seat(1, "g1", TOKEN), seat(1, "g2", TOKEN2)] }),
    ).toBeNull();
    expect(
      parseHostState({ ...group, seats: [seat(1, "g1", TOKEN), seat(2, "g1", TOKEN2)] }),
    ).toBeNull();
    expect(
      parseHostState({ ...group, seats: [seat(1, "g1", TOKEN), seat(2, "g2", TOKEN)] }),
    ).toBeNull();
  });
  it("accepts an invite with the right shape and rejects a broken one", () => {
    const invite = {
      packId: "p",
      game: "chess",
      mode: "duel",
      maxPlayers: 2,
      hostPeerId: "h",
      sessionId: "s",
      ticket: "t",
      fingerprint: "f",
      expiresAt: 1,
      v: 2,
    };
    expect(parseHostState({ ...ok, invite })).not.toBeNull();
    expect(parseHostState({ ...ok, invite: { ...invite, ticket: 5 } })).toBeNull();
  });
});
