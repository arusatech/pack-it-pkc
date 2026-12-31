import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MemorySignallingHub,
  P2pError,
  asTestSession,
  resetMemoryTransports,
  type P2pChessSyncState,
  type P2pSession,
  type P2pSessionEvents,
  type P2pTransport,
  type P2pTransportState,
} from "../../src/p2p/index.js";
import {
  RAW_HOST_TOKEN,
  RawGuest,
  RawHost,
  ids,
  makeGuest,
  makeHost,
  makeInvite,
  makeRejoinGuest,
  rid,
  seatRaw,
  settle,
  vanish,
} from "./helpers.js";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  resetMemoryTransports();
});

// --- helpers ---------------------------------------------------------------------------

function force(t: P2pTransport, s: P2pTransportState): void {
  (t as unknown as { setState(s: P2pTransportState): void }).setState(s);
}
type HostInternals = {
  links: Map<string, { transport: P2pTransport }>;
  pendingAttempts: Map<number, { requestId: string; transport: P2pTransport }>;
  holdTimers: Map<number, unknown>;
  seatTable: { seatOf(id: string): number | null };
  seqIn: { peek(id: string): number };
};
const inner = (s: P2pSession) => asTestSession(s) as unknown as HostInternals;
const guestLink = (g: P2pSession): P2pTransport | null =>
  (asTestSession(g) as unknown as { guestTransport: P2pTransport | null }).guestTransport;
const kill = (host: P2pSession, peerId: string) =>
  asTestSession(host).killPeerChannelForTests(peerId);

function hostLog() {
  const statuses: string[] = [];
  const hints: boolean[] = [];
  const left: string[] = [];
  const peerLeft: number[] = [];
  const joined: string[] = [];
  const errors: Error[] = [];
  const events: P2pSessionEvents = {
    onStatus: (s) => statuses.push(s),
    onSignallingNeeded: (n) => hints.push(n),
    onPlayerLeft: (id) => left.push(id),
    onPeerLeft: () => peerLeft.push(1),
    onPlayerJoined: (id) => joined.push(id),
    onError: (e) => errors.push(e),
  };
  return { statuses, hints, left, peerLeft, joined, errors, events };
}

function guestLog() {
  const tokens: string[] = [];
  const syncs: P2pChessSyncState[] = [];
  const errors: Error[] = [];
  const statuses: string[] = [];
  const hints: boolean[] = [];
  const peerLeft: number[] = [];
  const log: string[] = [];
  const events: P2pSessionEvents = {
    onRejoinToken: (t) => tokens.push(t),
    onSync: (s) => syncs.push(s),
    onError: (e) => {
      errors.push(e);
      log.push(`error:${(e as P2pError).kind}`);
    },
    onStatus: (s) => {
      statuses.push(s);
      log.push(`status:${s}`);
    },
    onSignallingNeeded: (n) => {
      hints.push(n);
      log.push(`hint:${n}`);
    },
    onPeerLeft: () => peerLeft.push(1),
  };
  return { tokens, syncs, errors, statuses, hints, peerLeft, log, events };
}

async function duelWithMoves(hubId: string) {
  const hub = new MemorySignallingHub();
  const h = hostLog();
  const g = guestLog();
  const host = makeHost(hub, hubId, { events: h.events });
  const invite = host.createInvite();
  const guest = makeGuest(hub, hubId, invite, "g1", g.events);
  await settle(500);
  host.sendMove("e4");
  await settle(50);
  guest.sendMove("e5");
  await settle(50);
  expect(host.getMoves()).toEqual(["e4", "e5"]);
  return { hub, host, guest, invite, h, g };
}

function expectSame(host: P2pSession, guest: P2pSession, moves: string[]) {
  expect(host.getMoves()).toEqual(moves);
  expect(guest.getMoves()).toEqual(moves);
  expect(guest.getFen()).toBe(host.getFen());
}

// --- R4.1: the token -----------------------------------------------------------------------

describe("R4.1: a seated guest gets a rejoin token", () => {
  it("the welcome carries 32 hex characters, and onRejoinToken fires once", async () => {
    const { guest, g, host } = await duelWithMoves("t1");
    expect(g.tokens).toHaveLength(1);
    expect(g.tokens[0]).toMatch(/^[0-9a-f]{32}$/);
    asTestSession(guest).killPeerChannelForTests();
    await settle(5_000);
    expect(guest.status).toBe("connected");
    expect(g.tokens).toHaveLength(1); // the same token: not announced again
    host.close();
    guest.close();
  });

  it("each seat has its own token", async () => {
    const hub = new MemorySignallingHub();
    const host = makeHost(hub, "t2", { game: "cards", maxPlayers: 3 });
    const invite = host.createInvite();
    const a = await seatRaw(hub, "t2", invite, "a", 1);
    const b = await seatRaw(hub, "t2", invite, "b", 2);
    const ta = a.welcome()!.payload.rejoinToken;
    const tb = b.welcome()!.payload.rejoinToken;
    expect(ta).toMatch(/^[0-9a-f]{32}$/);
    expect(tb).toMatch(/^[0-9a-f]{32}$/);
    expect(ta).not.toBe(tb);
    host.close();
  });
});

// --- AC-a, bug 2, L4 ---------------------------------------------------------------------------

describe("AC-a and bug 2: the same guest returns with its token", () => {
  it("returns during the hold: same seat, same position, play continues", async () => {
    const { host, guest, g, h } = await duelWithMoves("a1");
    const timersBefore = vi.getTimerCount();
    kill(host, "g1"); // the host notices: the seat is held
    asTestSession(guest).killPeerChannelForTests(); // the guest notices too
    expect(guest.status).toBe("reconnecting");
    await settle(5_000);

    expect(host.status).toBe("connected");
    expect(guest.status).toBe("connected");
    expect(ids(host)).toEqual(["host-1", "g1"]);
    expectSame(host, guest, ["e4", "e5"]);
    expect(h.left).toEqual([]);
    expect(h.peerLeft).toEqual([]);
    expect(h.joined).toEqual(["g1"]); // no second join event
    expect(g.errors).toEqual([]);
    expect(g.peerLeft).toEqual([]);

    host.sendMove("Nf3");
    await settle(50);
    guest.sendMove("Nc6");
    await settle(50);
    expectSame(host, guest, ["e4", "e5", "Nf3", "Nc6"]);

    // The hold timer is gone: the seat is not released later.
    await settle(300_000);
    expect(host.status).toBe("connected");
    expect(ids(host)).toEqual(["host-1", "g1"]);
    expect(h.left).toEqual([]);
    expect(vi.getTimerCount()).toBe(timersBefore); // one ping timer each, nothing left over
    host.close();
    guest.close();
  });

  it("a guest that was refused the ticket (session-full) is let back in with the token", async () => {
    const { hub, host, guest, invite } = await duelWithMoves("a1b");
    kill(host, "g1");
    asTestSession(guest).killPeerChannelForTests();
    // The old way: a join with the ticket is refused because the seat is held.
    const errors: string[] = [];
    makeGuest(hub, "a1b", invite, "stranger", { onError: (e) => errors.push((e as P2pError).kind) });
    await settle(5_000);
    expect(errors).toEqual(["session-full"]);
    // The token works.
    expect(guest.status).toBe("connected");
    expect(ids(host)).toEqual(["host-1", "g1"]);
    host.close();
    guest.close();
  });

  it("L4: 5 moves, the guest's link drops before the host notices, and it returns", async () => {
    const hub = new MemorySignallingHub();
    const h = hostLog();
    const g = guestLog();
    const host = makeHost(hub, "l4", { events: h.events });
    const guest = makeGuest(hub, "l4", host.createInvite(), "g1", g.events);
    await settle(500);
    const game = ["e4", "e5", "Nf3", "Nc6", "Bb5"];
    for (let i = 0; i < game.length; i++) {
      (i % 2 === 0 ? host : guest).sendMove(game[i]!);
      await settle(50);
    }
    expectSame(host, guest, game);
    const oldHostTransport = inner(host).links.get("g1")!.transport;
    asTestSession(guest).killPeerChannelForTests(); // only the guest knows
    await settle(5_000);
    expect(guest.status).toBe("connected");
    expect(host.status).toBe("connected");
    expect(ids(host)).toEqual(["host-1", "g1"]);
    expect(oldHostTransport.state).toBe("closed"); // the old link was replaced
    expect(h.left).toEqual([]);
    expectSame(host, guest, game);
    guest.sendMove("a6");
    await settle(50);
    expectSame(host, guest, [...game, "a6"]);
    host.close();
    guest.close();
  });
});

describe("E2: onSync after a reconnect", () => {
  it("fires once with the full state and its squares", async () => {
    const { host, guest, g } = await duelWithMoves("e2");
    const before = g.syncs.length;
    kill(host, "g1");
    asTestSession(guest).killPeerChannelForTests();
    await settle(5_000);
    expect(g.syncs.length).toBe(before + 1);
    expect(g.syncs.at(-1)!.moves).toEqual(["e4", "e5"]);
    expect(g.syncs.at(-1)!.squares).toEqual([
      { from: "e2", to: "e4" },
      { from: "e7", to: "e5" },
    ]);
    host.close();
    guest.close();
  });
});

describe("RV-A3: a reloaded guest numbers its messages from 1 and can still play", () => {
  it("a new session with the token, an old tracker entry on the host", async () => {
    const { hub, host, guest, invite, g } = await duelWithMoves("a3");
    const token = g.tokens[0]!;
    expect(inner(host).seqIn.peek("g1")).toBeGreaterThan(0);
    vanish(guest); // the app is killed: no bye
    const g2 = guestLog();
    const guest2 = makeRejoinGuest(hub, "a3", invite, "g1", token, g2.events);
    await settle(5_000);
    expect(guest2.status).toBe("connected");
    expect(ids(host)).toEqual(["host-1", "g1"]);
    expect(guest2.getMoves()).toEqual(["e4", "e5"]);
    expect(g2.tokens).toEqual([]); // it already had the token
    expect(g2.syncs).toHaveLength(1);

    host.sendMove("Nf3");
    await settle(50);
    guest2.sendMove("Nc6"); // its seq numbering started at 1
    await settle(50);
    guest2.sendMove("a6"); // illegal: white to move. Rejected, but it was heard.
    await settle(50);
    expectSame(host, guest2, ["e4", "e5", "Nf3", "Nc6"]);
    expect(inner(host).seqIn.peek("g1")).toBeLessThan(10);
    host.close();
    guest2.close();
  });

  it("a hello with seq 1 is accepted and the next messages count from there", async () => {
    const hub = new MemorySignallingHub();
    const host = makeHost(hub, "a3b");
    const invite = host.createInvite();
    const first = await seatRaw(hub, "a3b", invite, "g", 1);
    const token = first.welcome()!.payload.rejoinToken as string;
    first.sendEnv(invite, "ping");
    first.sendEnv(invite, "sync-request");
    first.sendEnv(invite, "sync-request");
    await settle(100);
    expect(inner(host).seqIn.peek("g")).toBeGreaterThanOrEqual(4);

    const again = new RawGuest(hub, "g2");
    again.arm(invite, "a3b", rid(5));
    await again.reconnect(invite, token, rid(5));
    await settle(300);
    again.hello(invite, 1); // restarts at 1
    await settle(300);
    expect(again.welcome()).toBeDefined();
    again.sendEnv(invite, "sync-request"); // seq 2
    await settle(100);
    expect(again.types()).toContain("sync-state");
    host.close();
  });
});

// --- 1a: a valid token works with a live link -----------------------------------------------------

describe("1a: a valid token is never refused, even with a live link", () => {
  it("the old link keeps working until the new one is confirmed, then it is replaced", async () => {
    const hub = new MemorySignallingHub();
    const host = makeHost(hub, "n1");
    const invite = host.createInvite();
    const old = await seatRaw(hub, "n1", invite, "g", 1);
    const token = old.welcome()!.payload.rejoinToken as string;
    const oldTransport = inner(host).links.get("g")!.transport;

    const fresh = new RawGuest(hub, "g-new");
    fresh.arm(invite, "n1", rid(2));
    await fresh.reconnect(invite, token, rid(2));
    await settle(300);
    expect(fresh.of("join-reject")).toEqual([]); // never refused
    expect(fresh.of("offer").length).toBeGreaterThanOrEqual(1);
    expect(oldTransport.state).toBe("connected");
    expect(inner(host).links.get("g")!.transport).toBe(oldTransport);

    // The old link still carries moves while the new one is not yet confirmed.
    host.sendMove("e4");
    await settle(50);
    old.sendEnv(invite, "move", { san: "e5" });
    await settle(50);
    expect(host.getMoves()).toEqual(["e4", "e5"]);

    fresh.hello(invite);
    await settle(300);
    expect(oldTransport.state).toBe("closed");
    expect(inner(host).links.has("g")).toBe(false);
    expect(inner(host).links.has("g-new")).toBe(true);
    expect(ids(host)).toEqual(["host-1", "g-new"]);
    const welcome = fresh.welcome()!;
    expect(welcome.payload.state).toMatchObject({ moves: ["e4", "e5"] });
    expect(host.status).toBe("connected");
    host.close();
  });
});

// --- wrong token, replays, retries ---------------------------------------------------------------------

describe("a wrong token, bad bodies and replays", () => {
  it("a wrong token is refused and the held seat is not disturbed", async () => {
    const { hub, host, guest, invite, h } = await duelWithMoves("w1");
    kill(host, "g1");
    await settle(1_000);
    const stranger = new RawGuest(hub, "stranger");
    stranger.arm(invite, "w1", rid(7));
    await stranger.reconnect(invite, "f".repeat(32), rid(7));
    await settle(300);
    expect(stranger.of("join-reject")).toHaveLength(1);
    expect(stranger.of("join-reject")[0]!.body).toMatchObject({
      reason: "invite-rejected",
      requestId: rid(7),
    });
    expect(stranger.of("offer")).toEqual([]);
    expect(inner(host).pendingAttempts.size).toBe(0);
    expect(host.status).toBe("reconnecting");
    expect(ids(host)).toEqual(["host-1", "g1"]);
    expect(h.left).toEqual([]);
    // The original hold still runs out on time.
    vanish(guest);
    await settle(119_500);
    expect(h.left).toEqual(["g1"]);
    host.close();
  });

  it("a bad body gets no reply and starts nothing", async () => {
    const { hub, host, invite, guest } = await duelWithMoves("w2");
    const s = new RawGuest(hub, "s");
    const bad: unknown[] = [null, "x", 5, [], {}, { token: 5, requestId: rid(1) }, { token: "ab", requestId: rid(1) }, { token: "f".repeat(32) }, { token: "f".repeat(32), requestId: "zz" }];
    for (const body of bad) {
      await s.adapter.sendSignal({ kind: "reconnect", sessionId: invite.sessionId, fromPeerId: "s", toPeerId: "host-1", body });
    }
    await settle(100);
    expect(s.received).toEqual([]);
    expect(inner(host).pendingAttempts.size).toBe(0);
    expect(guest.status).toBe("connected");
    host.close();
    guest.close();
  });

  it("a replayed reconnect whose requestId already produced a link is ignored", async () => {
    const hub = new MemorySignallingHub();
    const host = makeHost(hub, "w3");
    const invite = host.createInvite();
    const first = await seatRaw(hub, "w3", invite, "g", 1);
    const token = first.welcome()!.payload.rejoinToken as string;
    const a = new RawGuest(hub, "a");
    a.arm(invite, "w3", rid(41));
    await a.reconnect(invite, token, rid(41));
    await settle(300);
    a.hello(invite);
    await settle(300);
    expect(a.welcome()).toBeDefined();
    const seen = a.received.length;
    await a.reconnect(invite, token, rid(41));
    await a.reconnect(invite, token, rid(41));
    await settle(500);
    expect(a.received.length).toBe(seen); // no reply, no new offers
    expect(inner(host).pendingAttempts.size).toBe(0);
    expect(ids(host)).toEqual(["host-1", "a"]);
    host.close();
  });

  it("an old signal from the previous request does not move the seat", async () => {
    const hub = new MemorySignallingHub();
    const host = makeHost(hub, "w4");
    const invite = host.createInvite();
    const first = await seatRaw(hub, "w4", invite, "g", 1);
    const token = first.welcome()!.payload.rejoinToken as string;
    // A join-request with the ticket from the seated guest: session-full, as before.
    await first.join(invite, { requestId: rid(77) });
    await settle(10);
    expect(first.of("join-reject").at(-1)!.body).toMatchObject({ reason: "session-full" });
    expect(token).toMatch(/^[0-9a-f]{32}$/);
    expect(ids(host)).toEqual(["host-1", "g"]);
    host.close();
  });
});

describe("RV-B1 and RV-B2: one attempt per seat", () => {
  async function setup(hubId: string) {
    const hub = new MemorySignallingHub();
    const host = makeHost(hub, hubId);
    const invite = host.createInvite();
    const seated = await seatRaw(hub, hubId, invite, "g", 1);
    const token = seated.welcome()!.payload.rejoinToken as string;
    return { hub, host, invite, seated, token };
  }

  it("RV-B1: a newer request replaces the running attempt; only it can complete", async () => {
    const { hub, host, invite, token } = await setup("b1");
    const a1 = new RawGuest(hub, "a1");
    a1.arm(invite, "b1", rid(11));
    await a1.reconnect(invite, token, rid(11));
    await settle(300);
    const first = inner(host).pendingAttempts.get(1)!;
    expect(first.requestId).toBe(rid(11));
    const firstTransport = first.transport;

    const a2 = new RawGuest(hub, "a2");
    a2.arm(invite, "b1", rid(12));
    await a2.reconnect(invite, token, rid(12));
    await settle(300);
    expect(firstTransport.state).toBe("closed"); // the older attempt was closed
    const second = inner(host).pendingAttempts.get(1)!;
    expect(second.requestId).toBe(rid(12));
    expect(second.transport).not.toBe(firstTransport);

    a2.hello(invite);
    await settle(300);
    expect(a2.welcome()).toBeDefined();
    expect(a1.welcome()).toBeUndefined();
    expect(ids(host)).toEqual(["host-1", "a2"]);
    expect(inner(host).pendingAttempts.size).toBe(0);
    host.close();
  });

  it("RV-B2: a repeat of the running request starts nothing and closes nothing", async () => {
    const { hub, host, invite, token } = await setup("b2");
    const a1 = new RawGuest(hub, "a1");
    a1.arm(invite, "b2", rid(11));
    await a1.reconnect(invite, token, rid(11));
    await settle(300);
    const first = inner(host).pendingAttempts.get(1)!;
    await a1.reconnect(invite, token, rid(11));
    await a1.reconnect(invite, token, rid(11));
    await settle(300);
    expect(inner(host).pendingAttempts.get(1)).toBe(first);
    expect(first.transport.state).not.toBe("closed");
    host.close();
  });
});

describe("RV-A2: an attempt without a hello changes nothing", () => {
  it("the seat stays held, the attempt ends at 15 s, and a later retry succeeds", async () => {
    const hub = new MemorySignallingHub();
    const h = hostLog();
    const host = makeHost(hub, "a2", { events: h.events });
    const invite = host.createInvite();
    const seated = await seatRaw(hub, "a2", invite, "g", 1);
    const token = seated.welcome()!.payload.rejoinToken as string;
    kill(host, "g"); // held
    const a = new RawGuest(hub, "a");
    a.arm(invite, "a2", rid(21));
    await a.reconnect(invite, token, rid(21));
    await settle(300); // the host side opens; the guest never says hello
    expect(inner(host).pendingAttempts.size).toBe(1);
    expect(host.status).toBe("reconnecting");
    expect(ids(host)).toEqual(["host-1", "g"]);
    expect(a.welcome()).toBeUndefined();

    await settle(15_000);
    expect(inner(host).pendingAttempts.size).toBe(0);
    expect(host.status).toBe("reconnecting"); // still held
    expect(ids(host)).toEqual(["host-1", "g"]);
    expect(h.left).toEqual([]);

    // A later retry of the same request, on a fresh connection, works.
    a.t!.close();
    a.arm(invite, "a2", rid(21));
    await a.reconnect(invite, token, rid(21));
    await settle(300);
    a.hello(invite);
    await settle(300);
    expect(a.welcome()).toBeDefined();
    expect(host.status).toBe("connected");
    expect(ids(host)).toEqual(["host-1", "a"]);
    expect(inner(host).holdTimers.size).toBe(0); // the hold timer was cleared
    await settle(30_000);
    expect(ids(host)).toEqual(["host-1", "a"]);
    host.close();
  });
});

describe("RV-I1: hold expiry and bye cancel a pending attempt", () => {
  it("the hold expires while an attempt waits for hello: the seat stays open", async () => {
    const hub = new MemorySignallingHub();
    const h = hostLog();
    const host = makeHost(hub, "i1", { events: h.events });
    const invite = host.createInvite();
    const seated = await seatRaw(hub, "i1", invite, "g", 1);
    const token = seated.welcome()!.payload.rejoinToken as string;
    kill(host, "g");
    await settle(110_000);
    const a = new RawGuest(hub, "a");
    a.arm(invite, "i1", rid(31));
    await a.reconnect(invite, token, rid(31));
    await settle(300);
    const attempt = inner(host).pendingAttempts.get(1)!;
    expect(attempt).toBeDefined();

    await settle(10_000); // the hold ends at 120 s
    expect(h.left).toEqual(["g"]);
    expect(inner(host).pendingAttempts.size).toBe(0);
    expect(attempt.transport.state).toBe("closed");
    // The hello arrives late.
    try {
      a.hello(invite);
    } catch {
      /* the connection is closed */
    }
    await settle(300);
    expect(a.welcome()).toBeUndefined();
    expect(ids(host)).toEqual(["host-1"]);
    expect(host.status).toBe("paused");
    host.close();
  });

  it("a bye on the old link cancels the attempt; a later hello changes nothing", async () => {
    const hub = new MemorySignallingHub();
    const host = makeHost(hub, "i2");
    const invite = host.createInvite();
    const seated = await seatRaw(hub, "i2", invite, "g", 1);
    const token = seated.welcome()!.payload.rejoinToken as string;
    const a = new RawGuest(hub, "a");
    a.arm(invite, "i2", rid(32));
    await a.reconnect(invite, token, rid(32));
    await settle(300);
    const attempt = inner(host).pendingAttempts.get(1)!;
    seated.sendEnv(invite, "bye");
    await settle(100);
    expect(inner(host).pendingAttempts.size).toBe(0);
    expect(attempt.transport.state).toBe("closed");
    try {
      a.hello(invite);
    } catch {
      /* closed */
    }
    await settle(300);
    expect(a.welcome()).toBeUndefined();
    expect(ids(host)).toEqual(["host-1"]);
    expect(host.status).toBe("paused");
    host.close();
  });
});

describe("E1: the seat changes owner only when the new link is confirmed", () => {
  it("a guest with a new peer id: nothing changes before hello, everything after", async () => {
    const hub = new MemorySignallingHub();
    const host = makeHost(hub, "e1");
    const invite = host.createInvite();
    const seated = await seatRaw(hub, "e1", invite, "g", 1);
    const token = seated.welcome()!.payload.rejoinToken as string;
    const fresh = new RawGuest(hub, "newid");
    fresh.arm(invite, "e1", rid(51));
    await fresh.reconnect(invite, token, rid(51));
    await settle(300);
    expect(ids(host)).toEqual(["host-1", "g"]);
    expect(inner(host).seatTable.seatOf("g")).toBe(1);
    expect(inner(host).seatTable.seatOf("newid")).toBeNull();

    fresh.hello(invite);
    await settle(300);
    expect(ids(host)).toEqual(["host-1", "newid"]);
    expect(inner(host).seatTable.seatOf("newid")).toBe(1);
    expect(inner(host).seatTable.seatOf("g")).toBeNull();
    const players = (fresh.welcome()!.payload.players as { peerId: string }[]).map((p) => p.peerId);
    expect(players).toEqual(["host-1", "newid"]);
    host.close();
  });

  it("if the attempt fails, nothing changed", async () => {
    const hub = new MemorySignallingHub();
    const host = makeHost(hub, "e1b");
    const invite = host.createInvite();
    const seated = await seatRaw(hub, "e1b", invite, "g", 1);
    const token = seated.welcome()!.payload.rejoinToken as string;
    const fresh = new RawGuest(hub, "newid");
    fresh.arm(invite, "e1b", rid(52));
    await fresh.reconnect(invite, token, rid(52));
    await settle(16_000); // no hello: the attempt times out
    expect(ids(host)).toEqual(["host-1", "g"]);
    expect(inner(host).seatTable.seatOf("g")).toBe(1);
    expect(host.status).toBe("connected");
    host.close();
  });
});

// --- the guest's side of the reconnect -----------------------------------------------------------------

async function rejoiningOnRawHost(hubId: string, limits?: Parameters<typeof makeRejoinGuest>[6 | 7] extends never ? never : object) {
  void limits;
  const hub = new MemorySignallingHub();
  const inv = makeInvite();
  const raw = new RawHost(hub, inv, hubId);
  const log = guestLog();
  const guest = makeRejoinGuest(hub, hubId, inv, "g1", RAW_HOST_TOKEN, log.events);
  await settle(10);
  return { hub, inv, raw, guest, log };
}

describe("RV-A4 and 2b: the guest's retries and hello", () => {
  it("sends reconnect at once and every 3 s with one requestId, and stays reconnecting", async () => {
    const { raw, guest, log } = await rejoiningOnRawHost("g1");
    expect(guest.status).toBe("reconnecting");
    expect(log.hints).toEqual([true]);
    expect(raw.reconnects()).toHaveLength(1);
    await settle(3_000);
    await settle(3_000);
    expect(raw.reconnects()).toHaveLength(3);
    const bodies = raw.reconnects().map((m) => m.body as { token: string; requestId: string });
    expect(new Set(bodies.map((b) => b.requestId)).size).toBe(1);
    expect(bodies[0]!.requestId).toMatch(/^[0-9a-f]{16}$/);
    expect(bodies.every((b) => b.token === RAW_HOST_TOKEN)).toBe(true);
    expect(guest.status).toBe("reconnecting");
  });

  it("an opened channel sends hello first; retries and the 120 s limit go on until the welcome", async () => {
    const { raw, guest } = await rejoiningOnRawHost("g2");
    await settle(2_000);
    raw.connect();
    await settle(300);
    expect(raw.types()).toEqual(["hello"]);
    const count = raw.reconnects().length;
    await settle(3_000); // inside the 5 s welcome window
    expect(raw.reconnects().length).toBeGreaterThan(count); // retries continue
    expect(guest.status).toBe("reconnecting");
  });

  it("a welcome in time connects it, fires onSync once, and stops the retries", async () => {
    const { raw, guest, log } = await rejoiningOnRawHost("g3");
    raw.connect();
    await settle(300);
    raw.welcome();
    await settle(50);
    expect(guest.status).toBe("connected");
    expect(log.syncs).toHaveLength(1);
    expect(log.hints).toEqual([true, false]);
    const count = raw.reconnects().length;
    await settle(40_000); // the raw host never answers pings: stay under the ping limit
    expect(raw.reconnects().length).toBe(count);
    expect(log.errors).toEqual([]);
    guest.close();
  });

  it("a stale offer (another request, or none) is ignored", async () => {
    const { raw, guest } = await rejoiningOnRawHost("g4");
    raw.reply("offer", { attemptId: 5, type: "offer", sdp: "x" }, rid(99));
    raw.reply("offer", { attemptId: 6, type: "offer", sdp: "x" }, null);
    await settle(100);
    expect(raw.received.filter((m) => m.kind === "answer")).toEqual([]);
    expect(guestLink(guest)!.state).toBe("connecting");
  });

  it("one ping timer after a reconnect: one ping per 15 s", async () => {
    const { raw, guest } = await rejoiningOnRawHost("g5");
    raw.connect();
    await settle(300);
    raw.welcome();
    await settle(50);
    raw.messages.length = 0;
    await settle(30_100);
    expect(raw.types().filter((t) => t === "ping")).toHaveLength(2);
    guest.close();
  });

  it("a second drop makes a new requestId", async () => {
    const { raw, guest } = await rejoiningOnRawHost("g6");
    raw.connect();
    await settle(300);
    raw.welcome();
    await settle(50);
    const first = (raw.reconnects().at(-1)!.body as { requestId: string }).requestId;
    const count = raw.reconnects().length;
    force(guestLink(guest)!, "closed"); // the link drops
    expect(guest.status).toBe("reconnecting");
    await settle(10);
    expect(raw.reconnects().length).toBe(count + 1);
    const second = (raw.reconnects().at(-1)!.body as { requestId: string }).requestId;
    expect(second).not.toBe(first);
    guest.close();
  });

  it("no token means no reconnect: an old host's guest is told the other player left", async () => {
    const hub = new MemorySignallingHub();
    const inv = makeInvite();
    const raw = new RawHost(hub, inv, "g7");
    const log = guestLog();
    const guest = makeGuest(hub, "g7", inv, "g1", log.events);
    await settle(10);
    raw.reply("join-ok", { hostPeerId: "host-1" });
    raw.connect();
    await settle(300);
    raw.welcome(null); // a welcome with no token
    await settle(50);
    expect(guest.status).toBe("connected");
    expect(log.tokens).toEqual([]);
    force(guestLink(guest)!, "closed");
    expect(guest.status).toBe("paused");
    expect(log.peerLeft).toHaveLength(1);
    await settle(10_000);
    expect(raw.reconnects()).toEqual([]);
  });
});

describe("RV-H1: a welcome that is lost does not strand the guest", () => {
  it("after 5 s it closes that connection, makes a new requestId and gets back in", async () => {
    const { raw, guest, log } = await rejoiningOnRawHost("h1");
    const firstId = (raw.reconnects().at(-1)!.body as { requestId: string }).requestId;
    raw.connect();
    await settle(300);
    expect(raw.types()).toEqual(["hello"]);
    const firstTransport = guestLink(guest)!;
    await settle(4_800); // 5 s after the channel opened: the welcome never came
    const secondId = (raw.reconnects().at(-1)!.body as { requestId: string }).requestId;
    expect(secondId).not.toBe(firstId);
    expect(firstTransport.state).toBe("closed");
    expect(guestLink(guest)).not.toBe(firstTransport);
    expect(guest.status).toBe("reconnecting");

    raw.messages.length = 0;
    raw.connect(); // a new connection, for the new request
    await settle(300);
    expect(raw.types()).toEqual(["hello"]);
    raw.welcome();
    await settle(50);
    expect(guest.status).toBe("connected");
    expect(log.errors).toEqual([]);
    guest.close();
  });

  it("a channel that closes before the welcome does the same, at once", async () => {
    const { raw, guest } = await rejoiningOnRawHost("h1b");
    const firstId = (raw.reconnects().at(-1)!.body as { requestId: string }).requestId;
    raw.connect();
    await settle(300);
    force(guestLink(guest)!, "closed");
    await settle(10);
    const secondId = (raw.reconnects().at(-1)!.body as { requestId: string }).requestId;
    expect(secondId).not.toBe(firstId);
    expect(guest.status).toBe("reconnecting");
  });

  it("the 120 s limit is not restarted by a lost welcome", async () => {
    const { raw, guest, log } = await rejoiningOnRawHost("h1c");
    await settle(1_000);
    raw.connect();
    await settle(300);
    await settle(5_000); // the welcome is lost: new requestId at about 6 s
    await settle(100_000);
    expect(log.errors).toEqual([]);
    await settle(13_000); // 119 s in total
    expect(log.errors).toEqual([]);
    expect(guest.status).toBe("reconnecting");
    await settle(2_000); // 121 s
    expect(log.log.at(-1)).toBe("error:host-unavailable");
    expect(guest.status).toBe("error");
    const ids = new Set(raw.reconnects().map((m) => (m.body as { requestId: string }).requestId));
    expect(ids.size).toBe(2);
  });
});

describe("E5: the guest gives up after 120 s", () => {
  it("fails with host-unavailable, status and hint first, and stops retrying", async () => {
    const { raw, guest, log } = await rejoiningOnRawHost("e5");
    const transport = guestLink(guest)!;
    await settle(119_900);
    expect(log.errors).toEqual([]);
    await settle(200);
    const i = (s: string) => log.log.indexOf(s);
    expect(log.log.at(-1)).toBe("error:host-unavailable");
    expect(i("status:error")).toBeLessThan(i("hint:false"));
    expect(i("hint:false")).toBeLessThan(i("error:host-unavailable"));
    expect(guest.status).toBe("error");
    expect(transport.state).toBe("closed");
    const count = raw.reconnects().length;
    await settle(60_000);
    expect(raw.reconnects().length).toBe(count);
  });

  it("after a drop on a connected guest the limit counts from the drop", async () => {
    const { raw, guest, log } = await rejoiningOnRawHost("e5b");
    raw.connect();
    await settle(300);
    raw.welcome();
    await settle(10_000);
    force(guestLink(guest)!, "closed");
    await settle(119_900);
    expect(log.errors).toEqual([]);
    await settle(200);
    expect(log.log.at(-1)).toBe("error:host-unavailable");
  });

  it("the limit follows the guestReconnectLimitMs setting", async () => {
    const hub = new MemorySignallingHub();
    const inv = makeInvite();
    new RawHost(hub, inv, "e5c");
    const log = guestLog();
    const g = makeRejoinGuest(hub, "e5c", inv, "g1", RAW_HOST_TOKEN, log.events, {
      guestReconnectLimitMs: 4_000,
      reconnectRetryMs: 1_000,
    });
    await settle(3_900);
    expect(log.errors).toEqual([]);
    await settle(200);
    expect(log.log.at(-1)).toBe("error:host-unavailable");
    expect(g.status).toBe("error");
  });

  it("a host that refuses the token ends it at once with invite-rejected", async () => {
    const { raw, guest, log } = await rejoiningOnRawHost("e5d");
    raw.reply("join-reject", { reason: "invite-rejected" });
    expect(log.log.at(-1)).toBe("error:invite-rejected");
    expect(guest.status).toBe("error");
  });

  it("a refusal for another request is ignored", async () => {
    const { raw, guest, log } = await rejoiningOnRawHost("e5e");
    raw.reply("join-reject", { reason: "invite-rejected" }, rid(99));
    expect(log.errors).toEqual([]);
    expect(guest.status).toBe("reconnecting");
  });
});

describe("a rejoinToken must look like a token", () => {
  it("throws protocol for a malformed token", () => {
    const hub = new MemorySignallingHub();
    for (const bad of ["", "short", "g".repeat(32), "A".repeat(32), "0".repeat(33)]) {
      expect(() => makeRejoinGuest(hub, "bt", makeInvite(), "g1", bad)).toThrow(P2pError);
    }
  });

  it("a chess invite that is too old is refused before anything is sent", async () => {
    const hub = new MemorySignallingHub();
    const inv = makeInvite({ v: undefined });
    const raw = new RawHost(hub, inv, "bt2");
    const log = guestLog();
    makeRejoinGuest(hub, "bt2", inv, "g1", RAW_HOST_TOKEN, log.events);
    await settle(100);
    expect(log.log.at(-1)).toBe("error:version-mismatch");
    expect(raw.reconnects()).toEqual([]);
  });
});

describe("RV-D1: the hint across a group guest's reconnect", () => {
  it("true while the seat is held, false again when the guest returns", async () => {
    const hub = new MemorySignallingHub();
    const h = hostLog();
    const host = makeHost(hub, "d1", { game: "cards", maxPlayers: 3, events: h.events });
    const invite = host.createInvite();
    const g1 = makeGuest(hub, "d1", invite, "g1");
    const g2 = makeGuest(hub, "d1", invite, "g2");
    await settle(1_000);
    expect(h.hints).toEqual([true, false]);
    kill(host, "g1");
    await settle(100);
    expect(host.status).toBe("connected"); // the status does not say
    expect(h.hints).toEqual([true, false, true]);
    asTestSession(g1).killPeerChannelForTests();
    await settle(5_000);
    expect(g1.status).toBe("connected");
    expect(h.hints).toEqual([true, false, true, false]);
    expect(ids(host)).toHaveLength(3);
    expect(h.left).toEqual([]);
    host.close();
    g1.close();
    g2.close();
  });
});

describe("L6: no ticket or token in any reported error", () => {
  it("scans everything the apps were told", async () => {
    const { hub, host, guest, invite, h, g } = await duelWithMoves("l6");
    const token = g.tokens[0]!;
    // Provoke refusals and bad input around a reconnect.
    kill(host, "g1");
    const s = new RawGuest(hub, "s");
    await s.reconnect(invite, "e".repeat(32), rid(1));
    await s.join(invite, { ticket: invite.ticket + "x", requestId: rid(2) });
    await s.sendRaw(invite, { ticket: 5 });
    asTestSession(guest).killPeerChannelForTests();
    await settle(5_000);
    const everything = [...h.errors, ...g.errors].map((e) => e.message).join("\n");
    expect(everything).not.toContain(token);
    expect(everything).not.toContain(invite.ticket);
    for (const m of s.received) {
      const text = JSON.stringify(m.body);
      expect(text).not.toContain(token);
      expect(text).not.toContain(invite.ticket);
    }
    host.close();
    guest.close();
  });
});
