import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MemorySignallingHub,
  createTransport,
  decodeEnvelope,
  encodeEnvelope,
  resetMemoryTransports,
  type P2pInvite,
  type P2pSession,
  type P2pSessionEvents,
  type P2pSignalKind,
  type P2pSignalMessage,
  type P2pTransport,
} from "../../src/p2p/index.js";
import type { P2pLimits } from "../../src/p2p/defaults.js";
import { createCardsRules } from "../../src/p2p/rules-cards.js";
import { createChessRules } from "../../src/p2p/rules-chess.js";
import { createHostWithRules, joinWithRules } from "../../src/p2p/session.js";

const settle = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const rid = (n: number) => n.toString(16).padStart(16, "0");

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  resetMemoryTransports();
});

// --- helpers ---------------------------------------------------------------------

type HostOver = {
  game?: "chess" | "cards";
  maxPlayers?: number;
  limits?: Partial<P2pLimits>;
  events?: P2pSessionEvents;
  inviteTtlMs?: number;
};

function makeHost(hub: MemorySignallingHub, hubId: string, over: HostOver = {}): P2pSession {
  const game = over.game ?? "chess";
  return createHostWithRules(
    {
      packId: game === "chess" ? "Games/Chess.pkc" : "Games/Cards.pkc",
      game,
      maxPlayers: over.maxPlayers ?? 2,
      displayName: "Host",
      signalling: hub.createAdapter("host-1"),
      peerId: "host-1",
      transportKind: "memory",
      memoryHubId: hubId,
      onEvent: over.events,
      inviteTtlMs: over.inviteTtlMs,
    },
    game === "chess" ? createChessRules() : createCardsRules(),
    over.limits,
  );
}

function makeGuest(
  hub: MemorySignallingHub,
  hubId: string,
  invite: P2pInvite,
  id: string,
  events?: P2pSessionEvents,
  wrap?: (m: P2pSignalMessage) => void,
): P2pSession {
  const inner = hub.createAdapter(id);
  return joinWithRules(
    {
      invite,
      displayName: id,
      signalling: {
        sendSignal: (m) => {
          wrap?.(m);
          return inner.sendSignal(m);
        },
        onSignal: inner.onSignal.bind(inner),
      },
      peerId: id,
      transportKind: "memory",
      memoryHubId: hubId,
      onEvent: events,
    },
    invite.game === "chess" ? createChessRules() : createCardsRules(),
  );
}

/** A guest that speaks signals by hand, and optionally owns a bare transport. */
class RawGuest {
  adapter;
  received: P2pSignalMessage[] = [];
  messages: string[] = [];
  t: P2pTransport | null = null;
  constructor(
    hub: MemorySignallingHub,
    readonly id: string,
  ) {
    this.adapter = hub.createAdapter(id);
    this.adapter.onSignal((m) => this.received.push(m));
  }
  of(kind: P2pSignalKind): P2pSignalMessage[] {
    return this.received.filter((m) => m.kind === kind);
  }
  join(invite: P2pInvite, over: Record<string, unknown> = {}): void | Promise<void> {
    return this.adapter.sendSignal({
      kind: "join-request",
      sessionId: invite.sessionId,
      fromPeerId: this.id,
      toPeerId: invite.hostPeerId,
      body: {
        ticket: invite.ticket,
        displayName: this.id,
        fingerprint: invite.fingerprint,
        v: 2,
        ...over,
      },
    });
  }
  sendRaw(invite: P2pInvite, body: unknown, fromPeerId = this.id): void | Promise<void> {
    return this.adapter.sendSignal({
      kind: "join-request",
      sessionId: invite.sessionId,
      fromPeerId,
      toPeerId: invite.hostPeerId,
      body,
    });
  }
  arm(invite: P2pInvite, hubId: string, requestId?: string, legacy = false): void {
    this.t = createTransport({
      localPeerId: this.id,
      sessionId: invite.sessionId,
      signalling: this.adapter,
      kind: "memory",
      memoryHubId: hubId,
      legacyIds: legacy,
    });
    this.t.onMessage((m) => this.messages.push(m));
    this.t.armGuest(invite.hostPeerId, { requestId });
  }
  hello(invite: P2pInvite, seq = 1): void {
    this.t!.send(
      encodeEnvelope({
        type: "hello",
        sessionId: invite.sessionId,
        seq,
        gameId: invite.packId,
        fromPeerId: this.id,
        payload: { displayName: this.id },
      }),
    );
  }
  welcome(): { payload: Record<string, unknown> } | undefined {
    for (const m of this.messages) {
      const env = decodeEnvelope(m);
      if (env.type === "welcome") return { payload: env.payload as Record<string, unknown> };
    }
    return undefined;
  }
}

/** A raw guest with a transport that completes the join, including hello. */
async function seatRaw(
  hub: MemorySignallingHub,
  hubId: string,
  invite: P2pInvite,
  id: string,
  n: number,
  over: Record<string, unknown> = {},
): Promise<RawGuest> {
  const g = new RawGuest(hub, id);
  const requestId = rid(n);
  g.arm(invite, hubId, requestId);
  await g.join(invite, { requestId, ...over });
  await settle(300);
  g.hello(invite);
  await settle(300);
  return g;
}

const ids = (s: P2pSession) => s.players.map((p) => p.peerId);

// --- tests -----------------------------------------------------------------------------

describe("bug 3: a failed connection does not burn the seat", () => {
  it("frees the seat after 20 s, goes back to waiting, and the next guest connects", async () => {
    const hub = new MemorySignallingHub();
    const statuses: string[] = [];
    const errors: Error[] = [];
    const host = makeHost(hub, "b3", {
      events: { onStatus: (s) => statuses.push(s), onError: (e) => errors.push(e) },
    });
    const invite = host.createInvite();
    const ghost = new RawGuest(hub, "ghost");
    await ghost.join(invite, { requestId: rid(1) });
    await settle(10);
    expect(ghost.of("join-ok")).toHaveLength(1);
    expect(host.status).toBe("connecting");

    await settle(19_900);
    expect(host.status).toBe("connecting");
    await settle(200);
    expect(host.status).toBe("waiting");
    expect(ghost.of("join-reject").at(-1)!.body).toMatchObject({
      reason: "direct-connect-failed",
      requestId: rid(1),
    });
    expect(errors).toEqual([]);
    expect(statuses).not.toContain("error");

    // The ticket is still valid and the seat is free.
    const guest = makeGuest(hub, "b3", invite, "g1");
    await settle(500);
    expect(host.status).toBe("connected");
    expect(guest.status).toBe("connected");
    expect(ids(host)).toEqual(["host-1", "g1"]);
    expect(statuses).toEqual(["waiting", "connecting", "waiting", "connecting", "connected"]);
    host.close();
    guest.close();
  });
});

describe("RV-A1: the seat is taken only after the guest's hello", () => {
  it("channel open but no hello: seat not taken, next queued guest gets it", async () => {
    const hub = new MemorySignallingHub();
    const host = makeHost(hub, "a1");
    const invite = host.createInvite();
    const a = new RawGuest(hub, "a");
    a.arm(invite, "a1", rid(1));
    await a.join(invite, { requestId: rid(1) });
    const b = makeGuest(hub, "a1", invite, "b");
    await settle(500);

    expect(a.t!.state).toBe("connected"); // the host side opened both ends
    expect(ids(host)).toEqual(["host-1"]);
    expect(host.status).toBe("connecting");
    expect(a.messages).toEqual([]); // no welcome

    await settle(20_000);
    expect(a.of("join-reject").at(-1)!.body).toMatchObject({ reason: "direct-connect-failed" });
    await settle(500);
    expect(ids(host)).toEqual(["host-1", "b"]);
    expect(host.status).toBe("connected");
    expect(b.status).toBe("connected");
    host.close();
    b.close();
  });

  it("a hello from the guest seats it and sends the welcome", async () => {
    const hub = new MemorySignallingHub();
    const host = makeHost(hub, "a1b");
    const invite = host.createInvite();
    const g = await seatRaw(hub, "a1b", invite, "g", 1);
    expect(ids(host)).toEqual(["host-1", "g"]);
    expect(host.status).toBe("connected");
    const w = g.welcome()!;
    expect(w.payload).toMatchObject({ seat: 1, v: 2, gameStarted: false });
    expect(w.payload.rejoinToken).toMatch(/^[0-9a-f]{32}$/);
    host.close();
  });

  it("messages that follow the hello at once are not lost", async () => {
    const hub = new MemorySignallingHub();
    const syncs: unknown[] = [];
    const host = makeHost(hub, "a1c");
    const invite = host.createInvite();
    const guest = makeGuest(hub, "a1c", invite, "g", { onSync: (s) => syncs.push(s) });
    await settle(500);
    // The real guest sends hello and then a sync-request straight away.
    expect(guest.status).toBe("connected");
    expect(syncs.length).toBeGreaterThanOrEqual(2); // welcome and sync-state
    host.close();
    guest.close();
  });
});

describe("L1: seats, queue and rejections", () => {
  it("two guests together: one seated, the other rejected with session-full", async () => {
    const hub = new MemorySignallingHub();
    const host = makeHost(hub, "l1");
    const invite = host.createInvite();
    const errors1: Error[] = [];
    const errors2: Error[] = [];
    const g1 = makeGuest(hub, "l1", invite, "g1", { onError: (e) => errors1.push(e) });
    const g2 = makeGuest(hub, "l1", invite, "g2", { onError: (e) => errors2.push(e) });
    await settle(800);
    expect(ids(host)).toEqual(["host-1", "g1"]);
    expect(g1.status).toBe("connected");
    expect(errors1).toEqual([]);
    expect((errors2.at(-1) as { kind?: string }).kind).toBe("session-full");
    expect(host.status).toBe("connected");
    host.close();
    g1.close();
    g2.close();
  });

  it("after the seat is taken, the same ticket gets session-full, not invite-rejected", async () => {
    const hub = new MemorySignallingHub();
    const host = makeHost(hub, "l1t");
    const invite = host.createInvite();
    await seatRaw(hub, "l1t", invite, "g", 1);
    const late = new RawGuest(hub, "late");
    await late.join(invite, { requestId: rid(9) });
    expect(late.of("join-reject")).toHaveLength(1);
    expect(late.of("join-reject")[0]!.body).toMatchObject({
      reason: "session-full",
      requestId: rid(9),
    });
    host.close();
  });

  it("a wrong ticket is invite-rejected and an old invite is invite-expired", async () => {
    const hub = new MemorySignallingHub();
    const host = makeHost(hub, "l1w", { inviteTtlMs: 1000 });
    const invite = host.createInvite();
    const wrong = new RawGuest(hub, "wrong");
    await wrong.join(invite, { ticket: "nope" });
    expect(wrong.of("join-reject")[0]!.body).toMatchObject({ reason: "invite-rejected" });
    await settle(1500);
    const late = new RawGuest(hub, "late");
    await late.join(invite);
    expect(late.of("join-reject")[0]!.body).toMatchObject({ reason: "invite-expired" });
    expect(host.status).toBe("waiting");
    host.close();
  });

  it("queues 5, rejects the sixth, replies join-queued once, keeps arrival order", async () => {
    const hub = new MemorySignallingHub();
    const host = makeHost(hub, "l1q");
    const invite = host.createInvite();
    const first = new RawGuest(hub, "first");
    await first.join(invite, { requestId: rid(0) });
    const queued: RawGuest[] = [];
    for (let i = 1; i <= 5; i++) {
      const q = new RawGuest(hub, `q${i}`);
      await q.join(invite, { requestId: rid(i) });
      queued.push(q);
    }
    const sixth = new RawGuest(hub, "q6");
    await sixth.join(invite, { requestId: rid(6) });
    await settle(10);

    expect(first.of("join-ok")).toHaveLength(1);
    for (const q of queued) {
      expect(q.of("join-queued")).toHaveLength(1);
      expect(q.of("join-ok")).toHaveLength(0);
    }
    expect(sixth.of("join-queued")).toHaveLength(0);
    expect(sixth.of("join-reject")[0]!.body).toMatchObject({
      reason: "session-full",
      requestId: rid(6),
    });

    // Repeats from a reserved or queued guest are ignored.
    const before = first.received.length + queued[0]!.received.length;
    await first.join(invite, { requestId: rid(100) });
    await queued[0]!.join(invite, { requestId: rid(101) });
    await first.join(invite, { requestId: rid(0) });
    await settle(10);
    expect(first.received.length + queued[0]!.received.length).toBe(before);

    // The reserved guest never answers: the first queued guest is next.
    await settle(20_100);
    expect(queued[0]!.of("join-ok")).toHaveLength(1);
    expect(queued[1]!.of("join-ok")).toHaveLength(0);
    host.close();
  });

  it("ready probes never queue or reserve", async () => {
    const hub = new MemorySignallingHub();
    const host = makeHost(hub, "l1p");
    const invite = host.createInvite();
    const stranger = new RawGuest(hub, "probe");
    for (let i = 0; i < 8; i++) await stranger.sendRaw(invite, { ready: true });
    await settle(10);
    expect(stranger.received).toEqual([]);
    expect(host.status).toBe("waiting");
    const g = await seatRaw(hub, "l1p", invite, "g", 1);
    expect(ids(host)).toEqual(["host-1", g.id]);
    host.close();
  });

  it("group: seats are reserved independently, the third guest is queued", async () => {
    const hub = new MemorySignallingHub();
    const host = makeHost(hub, "l1g", { game: "cards", maxPlayers: 3 });
    const invite = host.createInvite();
    const a = new RawGuest(hub, "a");
    const b = new RawGuest(hub, "b");
    const c = new RawGuest(hub, "c");
    await a.join(invite, { requestId: rid(1) });
    await b.join(invite, { requestId: rid(2) });
    await c.join(invite, { requestId: rid(3) });
    await settle(10);
    expect(a.of("join-ok")).toHaveLength(1);
    expect(b.of("join-ok")).toHaveLength(1);
    expect(c.of("join-queued")).toHaveLength(1);
    host.close();
  });
});

describe("row 6: queued guests stay queued while a seat is still open or reserved", () => {
  it("one seat taken, another reserved: the queued guest keeps waiting, then gets the freed seat", async () => {
    const hub = new MemorySignallingHub();
    const statuses: string[] = [];
    const host = makeHost(hub, "r6", {
      game: "cards",
      maxPlayers: 3,
      events: { onStatus: (s) => statuses.push(s) },
    });
    const invite = host.createInvite();
    const a = makeGuest(hub, "r6", invite, "a");
    const b = new RawGuest(hub, "b"); // reserves seat 2 and never answers
    const c = new RawGuest(hub, "c"); // queued
    await b.join(invite, { requestId: rid(2) });
    await c.join(invite, { requestId: rid(3) });
    await settle(500);
    expect(a.status).toBe("connected");
    expect(host.status).toBe("connected");
    expect(c.of("join-queued")).toHaveLength(1);
    expect(c.of("join-reject")).toHaveLength(0); // not drained: seat 2 is still reserved
    expect(c.of("join-ok")).toHaveLength(0);

    await settle(20_000); // b's reservation ends
    expect(b.of("join-reject")[0]!.body).toMatchObject({ reason: "direct-connect-failed" });
    expect(c.of("join-ok")).toHaveLength(1);
    expect(host.status).toBe("connected"); // never dropped while a guest was up
    expect(statuses.slice(1)).not.toContain("waiting");
    host.close();
    a.close();
  });
});

describe("version check", () => {
  it("a chess join-request without v is refused and reserves nothing", async () => {
    const hub = new MemorySignallingHub();
    const host = makeHost(hub, "v1");
    const invite = host.createInvite();
    const old = new RawGuest(hub, "old");
    await old.sendRaw(invite, {
      ticket: invite.ticket,
      displayName: "Old",
      fingerprint: invite.fingerprint,
      requestId: rid(1),
    });
    await settle(10);
    expect(old.of("join-reject")).toHaveLength(1);
    expect(old.of("join-reject")[0]!.body).toMatchObject({
      reason: "version-mismatch",
      requestId: rid(1),
    });
    expect(old.of("join-ok")).toHaveLength(0);
    expect(host.status).toBe("waiting");
    // The seat is still free.
    const g = makeGuest(hub, "v1", invite, "g");
    await settle(500);
    expect(g.status).toBe("connected");
    host.close();
    g.close();
  });

  it("a refused old guest does not join the queue", async () => {
    const hub = new MemorySignallingHub();
    // Queue of one. If the old guest took that place, the real guest below would be refused.
    const host = makeHost(hub, "v2", { limits: { queueMax: 1 } });
    const invite = host.createInvite();
    const first = new RawGuest(hub, "first");
    await first.join(invite, { requestId: rid(1) }); // reserves, never answers
    const old = new RawGuest(hub, "old");
    await old.sendRaw(invite, { ticket: invite.ticket, displayName: "Old" });
    expect(old.of("join-reject")[0]!.body).toMatchObject({ reason: "version-mismatch" });
    expect(old.of("join-queued")).toHaveLength(0);
    const queued = new RawGuest(hub, "queued");
    await queued.join(invite, { requestId: rid(2) });
    expect(queued.of("join-queued")).toHaveLength(1);
    await settle(20_100);
    expect(queued.of("join-ok")).toHaveLength(1);
    expect(old.of("join-ok")).toHaveLength(0);
    host.close();
  });

  it("v: 1 is refused for chess too", async () => {
    const hub = new MemorySignallingHub();
    const host = makeHost(hub, "v3");
    const invite = host.createInvite();
    const old = new RawGuest(hub, "old");
    await old.join(invite, { v: 1 });
    expect(old.of("join-reject")[0]!.body).toMatchObject({ reason: "version-mismatch" });
    host.close();
  });

  it("a cards join-request without v is accepted and gets no rejoin token", async () => {
    const hub = new MemorySignallingHub();
    const host = makeHost(hub, "v4", { game: "cards" });
    const invite = host.createInvite();
    const g = new RawGuest(hub, "old-cards");
    g.arm(invite, "v4", undefined, true);
    await g.sendRaw(invite, {
      ticket: invite.ticket,
      displayName: "OldCards",
      fingerprint: invite.fingerprint,
    });
    await settle(300);
    g.hello(invite);
    await settle(300);
    expect(ids(host)).toEqual(["host-1", "old-cards"]);
    expect(host.status).toBe("connected");
    const w = g.welcome()!;
    expect(w.payload).not.toHaveProperty("rejoinToken");
    expect(g.of("join-ok")[0]!.body).not.toHaveProperty("requestId");
    host.close();
  });
});

describe("2a and 2b: request IDs", () => {
  it("join-ok, join-queued and join-reject echo the guest's requestId", async () => {
    const hub = new MemorySignallingHub();
    const host = makeHost(hub, "r2a");
    const invite = host.createInvite();
    const a = new RawGuest(hub, "a");
    const b = new RawGuest(hub, "b");
    const c = new RawGuest(hub, "c");
    await a.join(invite, { requestId: rid(1) });
    await b.join(invite, { requestId: rid(2) });
    await c.join(invite, { ticket: "bad", requestId: rid(3) });
    await settle(10);
    expect(a.of("join-ok")[0]!.body).toMatchObject({ requestId: rid(1), hostPeerId: "host-1" });
    expect(b.of("join-queued")[0]!.body).toMatchObject({ requestId: rid(2) });
    expect(c.of("join-reject")[0]!.body).toMatchObject({
      reason: "invite-rejected",
      requestId: rid(3),
    });
    host.close();
  });

  it("a replayed join-request with a requestId that produced a link gets no reply", async () => {
    const hub = new MemorySignallingHub();
    const host = makeHost(hub, "r2b");
    const invite = host.createInvite();
    const g = await seatRaw(hub, "r2b", invite, "g", 7);
    const seen = g.received.length;
    await g.join(invite, { requestId: rid(7) });
    await g.join(invite, { requestId: rid(7) });
    await settle(50);
    expect(g.received.length).toBe(seen);
    expect(ids(host)).toEqual(["host-1", "g"]);
    host.close();
  });

  it("a replay from another peer id with the same requestId is ignored too", async () => {
    const hub = new MemorySignallingHub();
    const host = makeHost(hub, "r2b2");
    const invite = host.createInvite();
    await seatRaw(hub, "r2b2", invite, "g", 7);
    const other = new RawGuest(hub, "other");
    await other.join(invite, { requestId: rid(7) });
    await settle(50);
    expect(other.received).toEqual([]);
    host.close();
  });

  it("a request in progress is not started twice", async () => {
    const hub = new MemorySignallingHub();
    const host = makeHost(hub, "r2b3");
    const invite = host.createInvite();
    const a = new RawGuest(hub, "a");
    await a.join(invite, { requestId: rid(1) });
    await a.join(invite, { requestId: rid(1) });
    await settle(50);
    expect(a.of("join-ok")).toHaveLength(1);
    host.close();
  });
});

describe("RV-C1 and RV-C2: guests that already hold or wait for a seat", () => {
  it("a seated guest that lost its token gets session-full, echoing its requestId", async () => {
    const hub = new MemorySignallingHub();
    const host = makeHost(hub, "c1");
    const invite = host.createInvite();
    const g = await seatRaw(hub, "c1", invite, "g", 1);
    await g.join(invite, { requestId: rid(50) });
    await settle(10);
    const rejects = g.of("join-reject");
    expect(rejects).toHaveLength(1);
    expect(rejects[0]!.body).toMatchObject({ reason: "session-full", requestId: rid(50) });
    expect(host.status).toBe("connected");
    expect(ids(host)).toEqual(["host-1", "g"]);
    host.close();
  });

  it("a seated guest with no requestId gets no reply", async () => {
    const hub = new MemorySignallingHub();
    const host = makeHost(hub, "c2");
    const invite = host.createInvite();
    const g = await seatRaw(hub, "c2", invite, "g", 1);
    const seen = g.received.length;
    await g.sendRaw(invite, {
      ticket: invite.ticket,
      displayName: "g",
      fingerprint: invite.fingerprint,
      v: 2,
    });
    await settle(10);
    expect(g.received.length).toBe(seen);
    host.close();
  });

  it("a reserved or queued guest that asks again gets no reply", async () => {
    const hub = new MemorySignallingHub();
    const host = makeHost(hub, "c2b");
    const invite = host.createInvite();
    const reserved = new RawGuest(hub, "reserved");
    const queued = new RawGuest(hub, "queued");
    await reserved.join(invite, { requestId: rid(1) });
    await queued.join(invite, { requestId: rid(2) });
    await settle(10);
    const r = reserved.received.length;
    const q = queued.received.length;
    await reserved.join(invite, { requestId: rid(3) });
    await queued.join(invite, { requestId: rid(4) });
    await reserved.join(invite, { requestId: undefined });
    await queued.join(invite, { requestId: undefined });
    await settle(10);
    expect(reserved.received.length).toBe(r);
    expect(queued.received.length).toBe(q);
    host.close();
  });
});

describe("RV-F3: limits come from one defaults object", () => {
  it("reservationMs and queueMax can be overridden", async () => {
    const hub = new MemorySignallingHub();
    const host = makeHost(hub, "f3", { limits: { reservationMs: 1000, queueMax: 1 } });
    const invite = host.createInvite();
    const a = new RawGuest(hub, "a");
    const b = new RawGuest(hub, "b");
    const c = new RawGuest(hub, "c");
    await a.join(invite, { requestId: rid(1) });
    await b.join(invite, { requestId: rid(2) });
    await c.join(invite, { requestId: rid(3) });
    await settle(10);
    expect(b.of("join-queued")).toHaveLength(1);
    expect(c.of("join-reject")[0]!.body).toMatchObject({ reason: "session-full" });
    await settle(1100);
    expect(a.of("join-reject")[0]!.body).toMatchObject({ reason: "direct-connect-failed" });
    expect(b.of("join-ok")).toHaveLength(1);
    host.close();
  });
});

describe("L6: bad join signals do not crash or change the session", () => {
  it("garbage bodies are rejected without touching the seats", async () => {
    const hub = new MemorySignallingHub();
    const errors: Error[] = [];
    const host = makeHost(hub, "l6", { events: { onError: (e) => errors.push(e) } });
    const invite = host.createInvite();
    const bad = new RawGuest(hub, "bad");
    const garbage: unknown[] = [
      "x",
      null,
      5,
      [],
      {},
      { ticket: 5 },
      { ticket: "t".repeat(500) },
      { ticket: invite.ticket, requestId: "zz" },
      { ticket: invite.ticket, v: "2" },
      { ticket: invite.ticket, displayName: 7 },
      { ticket: invite.ticket, fingerprint: "f".repeat(500) },
    ];
    for (const body of garbage) await bad.sendRaw(invite, body);
    await settle(10);
    expect(bad.of("join-reject")).toHaveLength(garbage.length);
    for (const m of bad.of("join-reject")) {
      expect(m.body).toMatchObject({ reason: "invite-rejected" });
    }
    expect(bad.of("join-ok")).toHaveLength(0);
    expect(host.status).toBe("waiting");
    expect(errors).toEqual([]);
    // The seat is untouched.
    const g = makeGuest(hub, "l6", invite, "g");
    await settle(500);
    expect(g.status).toBe("connected");
    host.close();
    g.close();
  });

  it("an invalid sender id gets no reply", async () => {
    const hub = new MemorySignallingHub();
    const host = makeHost(hub, "l6b");
    const invite = host.createInvite();
    const spy = new RawGuest(hub, "spy");
    await spy.sendRaw(invite, { ticket: "x" }, "x".repeat(300));
    await settle(10);
    expect(spy.received).toEqual([]);
    expect(host.status).toBe("waiting");
    host.close();
  });

  it("other signal kinds and other sessions are ignored", async () => {
    const hub = new MemorySignallingHub();
    const host = makeHost(hub, "l6c");
    const invite = host.createInvite();
    const g = new RawGuest(hub, "g");
    for (const kind of ["offer", "answer", "ice", "reconnect", "join-ok", "invite"] as const) {
      await g.adapter.sendSignal({
        kind,
        sessionId: invite.sessionId,
        fromPeerId: "g",
        toPeerId: "host-1",
        body: { whatever: true },
      });
    }
    await g.adapter.sendSignal({
      kind: "join-request",
      sessionId: "another-session",
      fromPeerId: "g",
      toPeerId: "host-1",
      body: { ticket: invite.ticket },
    });
    await settle(10);
    expect(g.received).toEqual([]);
    expect(host.status).toBe("waiting");
    host.close();
  });
});

describe("RV-J1: invites and join requests carry the version", () => {
  it("createInvite().v is 2 and the guest's join-request has v: 2 and a requestId", async () => {
    const hub = new MemorySignallingHub();
    const host = makeHost(hub, "j1");
    const invite = host.createInvite();
    expect(invite.v).toBe(2);
    const sent: P2pSignalMessage[] = [];
    const g = makeGuest(hub, "j1", invite, "g", undefined, (m) => sent.push(m));
    await settle(500);
    const req = sent.find((m) => m.kind === "join-request" && (m.body as { ticket?: string }).ticket);
    expect(req!.body).toMatchObject({ v: 2 });
    expect((req!.body as { requestId: string }).requestId).toMatch(/^[0-9a-f]{16}$/);
    expect(g.status).toBe("connected");
    host.close();
    g.close();
  });
});

describe("host status goes through one function", () => {
  it("a normal join is waiting, connecting, connected", async () => {
    const hub = new MemorySignallingHub();
    const statuses: string[] = [];
    const host = makeHost(hub, "st", { events: { onStatus: (s) => statuses.push(s) } });
    const g = makeGuest(hub, "st", host.createInvite(), "g");
    await settle(500);
    expect(statuses).toEqual(["waiting", "connecting", "connected"]);
    host.close();
    expect(host.status).toBe("closed");
    g.close();
  });

  it("closing the host during a reservation ends it cleanly", async () => {
    const hub = new MemorySignallingHub();
    const statuses: string[] = [];
    const host = makeHost(hub, "st2", { events: { onStatus: (s) => statuses.push(s) } });
    const invite = host.createInvite();
    const ghost = new RawGuest(hub, "ghost");
    await ghost.join(invite, { requestId: rid(1) });
    await settle(10);
    host.close();
    await settle(60_000);
    expect(statuses.at(-1)).toBe("closed");
    expect(statuses.filter((s) => s === "closed")).toHaveLength(1);
  });

  it("a duel guest that drops leaves the host paused, and a new guest can join", async () => {
    const hub = new MemorySignallingHub();
    const left: number[] = [];
    const host = makeHost(hub, "st3", { events: { onPeerLeft: () => left.push(1) } });
    const invite = host.createInvite();
    const g = makeGuest(hub, "st3", invite, "g");
    await settle(500);
    g.close(); // bye
    await settle(100);
    expect(host.status).toBe("paused");
    expect(left).toHaveLength(1);
    expect(ids(host)).toEqual(["host-1"]);
    const g2 = makeGuest(hub, "st3", host.createInvite(), "g2");
    await settle(500);
    expect(host.status).toBe("connected");
    expect(ids(host)).toEqual(["host-1", "g2"]);
    host.close();
    g2.close();
  });
});
