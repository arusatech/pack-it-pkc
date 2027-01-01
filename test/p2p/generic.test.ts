import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MemorySignallingHub,
  P2pError,
  asTestSession,
  createP2pHost,
  resetMemoryTransports,
  type P2pSession,
} from "../../src/p2p/index.js";
import { decodeEnvelope } from "../../src/p2p/messages.js";
import {
  RawGuest,
  RawHost,
  makeGuest,
  makeInvite,
  makeRejoinGuest,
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

describe("R23.1: nothing runs until asked", () => {
  it("importing the module creates no timer and no signalling", async () => {
    vi.resetModules(); // load the module again, under fake timers
    expect(vi.getTimerCount()).toBe(0);
    await import("../../src/p2p/index.js");
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("R23.2: a generic session is the default", () => {
  it("a host with no game makes a generic session, and the invite says cards", () => {
    const hub = new MemorySignallingHub();
    const host = createP2pHost({
      packId: "Games/Generic.pkc",
      maxPlayers: 4,
      displayName: "Host",
      signalling: hub.createAdapter("host-1"),
      peerId: "host-1",
      transportKind: "memory",
      memoryHubId: "gen-1",
    });
    const invite = host.createInvite();
    expect(invite.game).toBe("cards");
    expect(invite.mode).toBe("group");
    host.close();
  });

  it("a generic group plays: guests join and actions reach every device", async () => {
    const hub = new MemorySignallingHub();
    const host = createP2pHost({
      packId: "Games/Generic.pkc",
      maxPlayers: 3,
      displayName: "Host",
      signalling: hub.createAdapter("host-1"),
      peerId: "host-1",
      transportKind: "memory",
      memoryHubId: "gen-2",
    });
    const invite = host.createInvite();
    const got: unknown[] = [];
    const g1 = makeGuest(hub, "gen-2", invite, "g1", {
      onPeerAction: (a) => got.push(a),
    });
    const g2 = makeGuest(hub, "gen-2", invite, "g2");
    await settle(1_000);
    expect(g1.status).toBe("connected");
    expect(g2.status).toBe("connected");
    host.sendAction({ tick: 1 });
    await settle(50);
    expect(got).toEqual([{ tick: 1 }]);
    host.close();
    g1.close();
    g2.close();
  });
});

// --- Task 14: host numbering, echo, transient and in-flight dedupe ---------------------

const AID1 = "aaaaaaaaaaaaaaaa";
const AID2 = "bbbbbbbbbbbbbbbb";
const AID3 = "cccccccccccccccc";

type Echo = { action: unknown; n?: number; aid?: string | null; transient?: boolean };

/** The action echoes a raw guest received, in arrival order. */
function echoes(raw: RawGuest): Echo[] {
  return raw.messages
    .map((m) => decodeEnvelope(m))
    .filter((e) => e.type === "action")
    .map((e) => e.payload as Echo);
}

/** The host's stored entries, with seat and aid (internal view). */
function stored(host: P2pSession): { n: number; seat: number; aid: string | null }[] {
  const log = (asTestSession(host) as unknown as {
    actionLog: { all(): { n: number; seat: number; aid: string | null }[] };
  }).actionLog;
  return log.all().map((e) => ({ n: e.n, seat: e.seat, aid: e.aid }));
}

/** A generic host (no `game`), with an invite ready. */
function genericHost(hub: MemorySignallingHub, hubId: string, maxPlayers: number, onPeerAction?: (a: unknown, from: string) => void) {
  const host = createP2pHost({
    packId: "Games/Generic.pkc",
    maxPlayers,
    displayName: "Host",
    signalling: hub.createAdapter("host-1"),
    peerId: "host-1",
    transportKind: "memory",
    memoryHubId: hubId,
    onEvent: { onPeerAction: onPeerAction ? (a, from) => onPeerAction(a, from) : undefined },
  });
  return { host, invite: host.createInvite() };
}

describe("task 14: host numbering and echo", () => {
  it("duel: actions are numbered, echoes carry n and aid, host entries have seat 0 and aid null", async () => {
    const hub = new MemorySignallingHub();
    const { host, invite } = genericHost(hub, "t14a", 2);
    const g1 = await seatRaw(hub, "t14a", invite, "g1", 1);
    host.sendAction({ a: 1 });
    await settle(50);
    g1.sendEnv(invite, "action", { action: { b: 2 }, aid: AID1 });
    await settle(50);

    expect(echoes(g1)).toEqual([
      { action: { a: 1 }, n: 1, aid: null },
      { action: { b: 2 }, n: 2, aid: AID1 }, // its own echo comes back too
    ]);
    expect(host.getActions()).toEqual([
      { n: 1, fromPeerId: "host-1", action: { a: 1 } },
      { n: 2, fromPeerId: "g1", action: { b: 2 } },
    ]);
    expect(stored(host)).toEqual([
      { n: 1, seat: 0, aid: null },
      { n: 2, seat: 1, aid: AID1 },
    ]);
    host.close();
  });

  it("group of 4: every device receives the same numbered sequence in the same order", async () => {
    const hub = new MemorySignallingHub();
    const { host, invite } = genericHost(hub, "t14b", 4);
    const g1 = await seatRaw(hub, "t14b", invite, "g1", 1);
    const g2 = await seatRaw(hub, "t14b", invite, "g2", 2);
    const g3 = await seatRaw(hub, "t14b", invite, "g3", 3);
    host.sendAction({ h: 1 });
    await settle(20);
    g1.sendEnv(invite, "action", { action: { x: 1 }, aid: AID1 });
    await settle(20);
    g2.sendEnv(invite, "action", { action: { y: 1 }, aid: AID2 });
    await settle(20);
    g3.sendEnv(invite, "action", { action: { z: 1 }, aid: AID3 });
    await settle(50);

    const expected = [
      { n: 1, action: { h: 1 } },
      { n: 2, action: { x: 1 } },
      { n: 3, action: { y: 1 } },
      { n: 4, action: { z: 1 } },
    ];
    for (const raw of [g1, g2, g3]) {
      expect(echoes(raw).map((e) => ({ n: e.n, action: e.action }))).toEqual(expected);
      expect(echoes(raw).every((e) => "aid" in e)).toBe(true);
    }
    expect(host.getActions().map((a) => a.n)).toEqual([1, 2, 3, 4]);
    host.close();
  });

  it("a transient action is relayed, not numbered, and not in getActions()", async () => {
    const hub = new MemorySignallingHub();
    const { host, invite } = genericHost(hub, "t14c", 2);
    const g1 = await seatRaw(hub, "t14c", invite, "g1", 1);
    host.sendAction({ buzz: 1 }, { transient: true });
    await settle(20);
    g1.sendEnv(invite, "action", { action: { heart: 1 }, transient: true });
    await settle(50);

    expect(echoes(g1)).toEqual([
      { action: { buzz: 1 }, transient: true },
      { action: { heart: 1 }, transient: true },
    ]);
    expect(echoes(g1).some((e) => e.n !== undefined)).toBe(false);
    expect(host.getActions()).toEqual([]);
    expect(stored(host)).toEqual([]);
    host.close();
  });

  it("a repeated aid from the same seat is applied once; the sender gets the original echo back and nobody else", async () => {
    const hub = new MemorySignallingHub();
    const applied: unknown[] = [];
    const { host, invite } = genericHost(hub, "t14d", 3, (a) => applied.push(a));
    const g1 = await seatRaw(hub, "t14d", invite, "g1", 1);
    const g2 = await seatRaw(hub, "t14d", invite, "g2", 2);
    g1.sendEnv(invite, "action", { action: { x: 1 }, aid: AID1 });
    await settle(50);
    g1.sendEnv(invite, "action", { action: { x: 1 }, aid: AID1 }); // the resend
    await settle(50);

    expect(host.getActions()).toHaveLength(1);
    expect(applied).toEqual([{ x: 1 }]);
    // g1 saw the original echo and the repeat, both numbered 1.
    expect(echoes(g1).filter((e) => e.aid === AID1).map((e) => e.n)).toEqual([1, 1]);
    // g2 saw the original only.
    expect(echoes(g2).filter((e) => e.aid === AID1).map((e) => e.n)).toEqual([1]);
    host.close();
  });

  it("the same aid from another seat is applied", async () => {
    const hub = new MemorySignallingHub();
    const { host, invite } = genericHost(hub, "t14e", 3);
    const g1 = await seatRaw(hub, "t14e", invite, "g1", 1);
    const g2 = await seatRaw(hub, "t14e", invite, "g2", 2);
    g1.sendEnv(invite, "action", { action: { x: 1 }, aid: AID1 });
    await settle(50);
    g2.sendEnv(invite, "action", { action: { y: 2 }, aid: AID1 });
    await settle(50);
    expect(host.getActions().map((a) => [a.n, a.fromPeerId, a.action])).toEqual([
      [1, "g1", { x: 1 }],
      [2, "g2", { y: 2 }],
    ]);
    host.close();
  });

  it("an old guest (no aid) plays, and its entries are stored with aid null", async () => {
    const hub = new MemorySignallingHub();
    const { host, invite } = genericHost(hub, "t14f", 2);
    const g1 = await seatRaw(hub, "t14f", invite, "g1", 1);
    g1.sendEnv(invite, "action", { action: { old: 1 } });
    await settle(50);
    expect(host.getActions()).toEqual([{ n: 1, fromPeerId: "g1", action: { old: 1 } }]);
    expect(stored(host)).toEqual([{ n: 1, seat: 1, aid: null }]);
    host.close();
  });

  it("the seat comes from the link, never from the message", async () => {
    const hub = new MemorySignallingHub();
    const { host, invite } = genericHost(hub, "t14g", 3);
    await seatRaw(hub, "t14g", invite, "g1", 1);
    const g2 = await seatRaw(hub, "t14g", invite, "g2", 2);
    g2.sendEnv(invite, "action", { action: { s: 1 }, aid: AID1, seat: 1 });
    await settle(50);
    expect(stored(host)).toEqual([{ n: 1, seat: 2, aid: AID1 }]);
    host.close();
  });
});

// --- Task 15: the guest side (gaps, short drop, outbox, actions during a drop) ------------

/** A raw host (fake, signals by hand) with one real guest, seated. */
async function rawHostWithGuest(hubId: string, invOver: Record<string, unknown>) {
  const hub = new MemorySignallingHub();
  const inv = makeInvite({ game: "cards", mode: "group", maxPlayers: 4, packId: "Games/Cards.pkc", ...invOver });
  const raw = new RawHost(hub, inv, hubId);
  const got: [string, unknown][] = [];
  const guest = makeGuest(hub, hubId, inv, "g1", {
    onPeerAction: (a, from) => got.push([from, a]),
  });
  await settle(10);
  raw.reply("join-ok", { hostPeerId: "host-1" });
  raw.connect();
  await settle(300);
  raw.welcome();
  await settle(50);
  raw.messages.length = 0;
  return { hub, inv, raw, guest, got };
}

/** A real generic host with real guests, all seated. */
async function liveGroup(hubId: string, maxPlayers: number, ids: string[]) {
  const hub = new MemorySignallingHub();
  const { host, invite } = genericHost(hub, hubId, maxPlayers);
  const guests = new Map<string, { guest: P2pSession; got: [string, unknown][] }>();
  for (const id of ids) {
    const got: [string, unknown][] = [];
    const guest = makeGuest(hub, hubId, invite, id, {
      onPeerAction: (a, from) => got.push([from, a]),
    });
    guests.set(id, { guest, got });
    await settle(1_000);
  }
  return { hub, host, invite, guests };
}

/** The guest's internal outbox, for checks. */
const outboxOf = (s: P2pSession) => (asTestSession(s) as unknown as { outbox: unknown[] }).outbox;
/** The guest's internal transport, for tests that break a link on purpose. */
const transportOf = (s: P2pSession) =>
  (asTestSession(s) as unknown as { guestTransport: { send(raw: string): void } }).guestTransport;

/** The history-request messages a raw host received, in order. */
function historyRequests(raw: RawHost) {
  return raw.messages
    .map((m) => decodeEnvelope(m))
    .filter((e) => e.type === "history-request")
    .map((e) => e.payload as { fromN: number });
}

describe("task 15: gaps and duplicates", () => {
  it("a gap in numbers asks the host once, and the answer fills it in, in order", async () => {
    const { raw, guest, got } = await rawHostWithGuest("t15a", { features: ["history"] });
    raw.send("action", { action: { a: 1 }, n: 1, aid: null });
    await settle(10);
    raw.send("action", { action: { c: 3 }, n: 3, aid: null }); // n 2 is missing
    await settle(10);
    raw.send("action", { action: { e: 5 }, n: 5, aid: null }); // still waiting: no second request
    await settle(10);
    expect(historyRequests(raw)).toEqual([{ fromN: 1, sum: expect.stringMatching(/^[0-9a-f]{16}$/) }]);

    raw.send("history", {
      actions: [
        { n: 2, fromPeerId: "host-1", seat: 0, aid: null, action: { b: 2 } },
        { n: 3, fromPeerId: "host-1", seat: 0, aid: null, action: { c: 3 } },
      ],
      last: 3,
      complete: true,
      done: true,
    });
    await settle(10);
    expect(got.map(([, a]) => a)).toEqual([{ a: 1 }, { b: 2 }, { c: 3 }]);
    expect(guest.getActions().map((a) => a.n)).toEqual([1, 2, 3]);
  });

  it("a duplicate number is ignored", async () => {
    const { raw, got } = await rawHostWithGuest("t15b", { features: ["history"] });
    raw.send("action", { action: { a: 1 }, n: 1, aid: null });
    await settle(10);
    raw.send("action", { action: { a: 1 }, n: 1, aid: null });
    await settle(10);
    expect(got).toEqual([["host-1", { a: 1 }]]);
  });

  it("an echo clears the guest's outbox entry, and a repeat of it is not reported again", async () => {
    const { raw, guest, got } = await rawHostWithGuest("t15c", { features: ["history"] });
    guest.sendAction({ x: 1 });
    await settle(10);
    const sent = raw.messages.map((m) => decodeEnvelope(m)).filter((e) => e.type === "action");
    const aid = (sent[0]!.payload as { aid: string }).aid;
    expect(outboxOf(guest)).toHaveLength(1);
    raw.send("action", { action: { x: 1 }, n: 1, aid }, { fromPeerId: "g1" }); // the echo arrives
    await settle(10);
    expect(outboxOf(guest)).toHaveLength(0);
    raw.send("action", { action: { x: 1 }, n: 1, aid }, { fromPeerId: "g1" }); // a repeat
    await settle(10);
    expect(got).toEqual([["g1", { x: 1 }]]); // the live echo, once
  });
});

describe("task 15: own echoes", () => {
  it("a live echo of the guest's own action is reported once", async () => {
    const live = await liveGroup("t15own", 2, ["g1"]);
    live.guests.get("g1")!.guest.sendAction({ mine: 1 });
    await settle(50);
    expect(live.guests.get("g1")!.got).toEqual([["g1", { mine: 1 }]]);
    live.host.close();
  });

  it("a guest's own transient action is not reported back to it", async () => {
    const live = await liveGroup("t15t", 2, ["g1"]);
    const g1 = live.guests.get("g1")!;
    g1.guest.sendAction({ heart: 1 }, { transient: true });
    await settle(50);
    expect(g1.got).toEqual([]);
    live.host.close();
  });
});

describe("task 15: short drop and reconnect", () => {
  it("missed entries come through onPeerAction in order, with no duplicates", async () => {
    const live = await liveGroup("t15d", 3, ["g1", "g2"]);
    const g1 = live.guests.get("g1")!;
    const g2 = live.guests.get("g2")!;
    asTestSession(g1.guest).killPeerChannelForTests();
    live.host.sendAction({ h: 1 });
    await settle(20);
    g2.guest.sendAction({ g2: 1 });
    await settle(20);
    live.host.sendAction({ h: 2 });
    await settle(5_000);
    expect(g1.guest.status).toBe("connected");
    expect(g1.got).toEqual([
      ["host-1", { h: 1 }],
      ["g2", { g2: 1 }],
      ["host-1", { h: 2 }],
    ]);
    expect(g1.guest.getActions()).toEqual(live.host.getActions());
    live.host.close();
  });

  it("four seats: one guest drops, the others act, it returns, and every device has the same list", async () => {
    const live = await liveGroup("t15e", 4, ["g1", "g2", "g3"]);
    const [g1, g2, g3] = ["g1", "g2", "g3"].map((id) => live.guests.get(id)!.guest);
    asTestSession(g1).killPeerChannelForTests();
    live.host.sendAction({ h: 1 });
    g2.sendAction({ b: 1 });
    g3.sendAction({ c: 1 });
    live.host.sendAction({ h: 2 });
    await settle(5_000);
    const lists = [live.host, g1, g2, g3].map((s) => JSON.stringify(s.getActions()));
    expect(new Set(lists).size).toBe(1);
    expect(live.host.getActions()).toHaveLength(4);
    live.host.close();
  });

  it("both sides act during a drop: after the return, both lists match", async () => {
    const live = await liveGroup("t15f", 2, ["g1"]);
    const g1 = live.guests.get("g1")!.guest;
    asTestSession(g1).killPeerChannelForTests();
    live.host.sendAction({ h: 1 });
    g1.sendAction({ g: 1 });
    await settle(5_000);
    expect(live.host.getActions().map((a) => a.action)).toEqual([{ h: 1 }, { g: 1 }]);
    expect(g1.getActions()).toEqual(live.host.getActions());
    live.host.close();
  });

  it("a guest action during reconnecting does not throw, is sent after the return, and is applied once", async () => {
    const live = await liveGroup("t15g", 2, ["g1"]);
    const g1 = live.guests.get("g1")!;
    asTestSession(g1.guest).killPeerChannelForTests();
    expect(() => g1.guest.sendAction({ x: 1 })).not.toThrow();
    await settle(5_000);
    expect(live.host.getActions().map((a) => a.action)).toEqual([{ x: 1 }]);
    expect(g1.got).toEqual([["g1", { x: 1 }]]);
    expect(outboxOf(g1.guest)).toHaveLength(0);
    live.host.close();
  });

  it("a transient action during reconnecting is dropped silently", async () => {
    const live = await liveGroup("t15h", 2, ["g1"]);
    const g1 = live.guests.get("g1")!;
    asTestSession(g1.guest).killPeerChannelForTests();
    expect(() => g1.guest.sendAction({ t: 1 }, { transient: true })).not.toThrow();
    await settle(5_000);
    expect(live.host.getActions()).toEqual([]);
    expect(g1.got).toEqual([]);
    live.host.close();
  });

  it("an action applied by the host just before a link drop, whose echo never arrives, is applied once and the outbox empties after the return", async () => {
    const live = await liveGroup("t15i", 2, ["g1"]);
    const g1 = live.guests.get("g1")!;
    const hostLink = (asTestSession(live.host) as unknown as {
      links: Map<string, { transport: { send(raw: string): void } }>;
    }).links.get("g1")!;
    const realSend = hostLink.transport.send.bind(hostLink.transport);
    hostLink.transport.send = () => {
      throw new Error("the echo is lost");
    };
    g1.guest.sendAction({ x: 1 }); // the host applies it; the echo is lost
    await settle(20);
    hostLink.transport.send = realSend;
    expect(outboxOf(g1.guest)).toHaveLength(1);
    expect(live.host.getActions()).toHaveLength(1);

    asTestSession(g1.guest).killPeerChannelForTests();
    await settle(5_000);
    expect(live.host.getActions().map((a) => a.action)).toEqual([{ x: 1 }]);
    expect(g1.guest.getActions().map((a) => a.action)).toEqual([{ x: 1 }]);
    expect(outboxOf(g1.guest)).toHaveLength(0);
    live.host.close();
  });

  it("a guest action whose send throws leaves no outbox entry, and the error reaches the app", async () => {
    const live = await liveGroup("t15j", 2, ["g1"]);
    const g1 = live.guests.get("g1")!.guest;
    const t = transportOf(g1);
    const real = t.send.bind(t);
    t.send = () => {
      throw new Error("channel is closing");
    };
    expect(() => g1.sendAction({ x: 1 })).toThrow();
    t.send = real;
    expect(outboxOf(g1)).toHaveLength(0);
    live.host.close();
  });

  it("the outbox holds at most 100 unechoed actions", async () => {
    const live = await liveGroup("t15k", 2, ["g1"]);
    const g1 = live.guests.get("g1")!.guest;
    asTestSession(g1).killPeerChannelForTests();
    for (let i = 0; i < 100; i++) g1.sendAction({ i });
    expect(outboxOf(g1)).toHaveLength(100);
    let thrown: unknown;
    try {
      g1.sendAction({ i: 100 });
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(P2pError);
    expect((thrown as P2pError).kind).toBe("protocol");
    live.host.close();
  });
});

describe("task 15: an old host", () => {
  it("echoes carry no numbers: play works, no history is asked for, and sendAction is refused while reconnecting", async () => {
    const { raw, guest, got } = await rawHostWithGuest("t15old", {});
    raw.send("action", { action: { o: 1 } });
    await settle(10);
    expect(got).toEqual([["host-1", { o: 1 }]]);
    guest.sendAction({ x: 1 });
    await settle(10);
    const sent = raw.messages.map((m) => decodeEnvelope(m)).filter((e) => e.type === "action");
    expect(sent[0]!.payload).toEqual({ action: { x: 1 } }); // no aid, no outbox
    expect(historyRequests(raw)).toEqual([]);

    asTestSession(guest).killPeerChannelForTests();
    expect(() => guest.sendAction({ y: 1 })).toThrow(P2pError);
  });
});

// --- Task 15b: review fixes for task 15 ------------------------------------------------

const BIG_70K = "x".repeat(70_000);
const BIG_65K = "x".repeat(65_400);
const BIG_40K = "x".repeat(40_000);

/** Expect a throw from `fn`, and that the error has this kind. */
function expectKind(fn: () => unknown, kind: string): void {
  let thrown: unknown;
  try {
    fn();
  } catch (e) {
    thrown = e;
  }
  expect(thrown).toBeInstanceOf(P2pError);
  expect((thrown as P2pError).kind).toBe(kind);
}

describe("task 15b: sendAction checks before anything else", () => {
  it("a circular action throws illegal-action on host and guest, and nothing is numbered, queued or sent", async () => {
    const live = await liveGroup("t15b1", 2, ["g1"]);
    const g1 = live.guests.get("g1")!.guest;
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expectKind(() => live.host.sendAction(circular), "illegal-action");
    expectKind(() => g1.sendAction(circular), "illegal-action");
    asTestSession(g1).killPeerChannelForTests();
    expectKind(() => g1.sendAction(circular), "illegal-action");
    expect(outboxOf(g1)).toHaveLength(0);
    await settle(5_000);
    expect(live.host.getActions()).toEqual([]);
    expect(live.guests.get("g1")!.got).toEqual([]);
    live.host.close();
  });

  it("an action over the size limit throws oversized-message, queues nothing, and the next action still reaches the host", async () => {
    const live = await liveGroup("t15b2", 2, ["g1"]);
    const g1 = live.guests.get("g1")!.guest;
    asTestSession(g1).killPeerChannelForTests();
    expectKind(() => g1.sendAction({ big: BIG_70K }), "oversized-message");
    expectKind(() => g1.sendAction({ big: BIG_65K }), "oversized-message");
    expect(outboxOf(g1)).toHaveLength(0);
    g1.sendAction({ ok: 1 });
    await settle(5_000);
    expect(live.host.getActions().map((a) => a.action)).toEqual([{ ok: 1 }]);
    expect(g1.getActions().map((a) => a.action)).toEqual([{ ok: 1 }]);
    live.host.close();
  });

  it("the host refuses an oversized action of its own the same way", async () => {
    const live = await liveGroup("t15b3", 2, ["g1"]);
    expectKind(() => live.host.sendAction({ big: BIG_70K }), "oversized-message");
    expect(live.host.getActions()).toEqual([]);
    expect(live.guests.get("g1")!.got).toEqual([]);
    live.host.close();
  });

  it("a guest's oversized action is not applied or echoed by the host", async () => {
    const hub = new MemorySignallingHub();
    const { host, invite } = genericHost(hub, "t15b4", 3);
    const g1 = await seatRaw(hub, "t15b4", invite, "g1", 1);
    const g2 = await seatRaw(hub, "t15b4", invite, "g2", 2);
    g1.sendEnv(invite, "action", { action: BIG_40K, aid: AID1 });
    await settle(50);
    expect(host.getActions()).toEqual([]);
    expect(echoes(g2)).toEqual([]);
    host.close();
  });

  it("an action of the largest allowed size reaches the other guests intact", async () => {
    const live = await liveGroup("t15b5", 3, ["g1", "g2"]);
    const big = "y".repeat(32 * 1024 - 200);
    live.guests.get("g1")!.guest.sendAction({ big });
    await settle(100);
    expect(live.guests.get("g2")!.got).toEqual([["g1", { big }]]);
    live.host.close();
  });

  it("the action is copied at the call: changing the object afterwards changes nothing sent", async () => {
    const live = await liveGroup("t15b6", 2, ["g1"]);
    const g1 = live.guests.get("g1")!.guest;
    const a = { tags: ["a"] };
    live.host.sendAction(a);
    a.tags.push("changed");
    const b = { tags: ["b"] };
    asTestSession(g1).killPeerChannelForTests();
    g1.sendAction(b);
    b.tags.push("changed");
    await settle(5_000);
    expect(live.host.getActions().map((x) => x.action)).toEqual([{ tags: ["a"] }, { tags: ["b"] }]);
    expect(g1.getActions().map((x) => x.action)).toEqual([{ tags: ["a"] }, { tags: ["b"] }]);
    live.host.close();
  });

  it("a 20,000-character action, its echo lost, a reconnect, then an empty outbox", async () => {
    const live = await liveGroup("t15b7", 2, ["g1"]);
    const g1 = live.guests.get("g1")!.guest;
    const hostLink = (asTestSession(live.host) as unknown as {
      links: Map<string, { transport: { send(raw: string): void } }>;
    }).links.get("g1")!;
    const realSend = hostLink.transport.send.bind(hostLink.transport);
    hostLink.transport.send = () => {
      throw new Error("the echo is lost");
    };
    g1.sendAction({ big: "z".repeat(20_000) }); // applied by the host, not stored (over 16 KiB)
    await settle(20);
    hostLink.transport.send = realSend;
    expect(outboxOf(g1)).toHaveLength(1);

    asTestSession(g1).killPeerChannelForTests();
    await settle(5_000);
    expect(g1.status).toBe("connected");
    expect(outboxOf(g1)).toHaveLength(0);
    live.host.close();
  });
});

describe("task 15b: a transient action does not start the game", () => {
  it("4 seats: a heartbeat from the host and from a guest leave the seats open for later joins", async () => {
    const hub = new MemorySignallingHub();
    const host = createP2pHost({
      packId: "Games/Generic.pkc",
      maxPlayers: 4,
      displayName: "Host",
      signalling: hub.createAdapter("host-1"),
      peerId: "host-1",
      transportKind: "memory",
      memoryHubId: "t15c1",
    });
    const invite = host.createInvite();
    const errors: Record<string, string[]> = { g2: [], g3: [], g4: [] };
    const join = (id: string) =>
      makeGuest(hub, "t15c1", invite, id, {
        onError: (e) => errors[id]!.push((e as P2pError).kind),
      });

    const g1 = join("g1");
    await settle(1_000);
    host.sendAction({ beat: 1 }, { transient: true });
    await settle(20);
    g1.sendAction({ beat: 2 }, { transient: true });
    await settle(20);

    const g2 = join("g2");
    const g3 = join("g3");
    await settle(1_000);
    expect(g2.status).toBe("connected");
    expect(g3.status).toBe("connected");
    expect(errors.g2).toEqual([]);
    expect(errors.g3).toEqual([]);

    const g4 = join("g4");
    await settle(1_000);
    expect(errors.g4).toEqual(["session-full"]);
    expect(host.players).toHaveLength(4);
    host.close();
    g1.close();
    g2.close();
    g3.close();
    g4.close();
  });

  it("a normal action still starts the game, so a later join is refused with game-started", async () => {
    const hub = new MemorySignallingHub();
    const host = createP2pHost({
      packId: "Games/Generic.pkc",
      maxPlayers: 4,
      displayName: "Host",
      signalling: hub.createAdapter("host-1"),
      peerId: "host-1",
      transportKind: "memory",
      memoryHubId: "t15c2",
    });
    const invite = host.createInvite();
    makeGuest(hub, "t15c2", invite, "g1");
    await settle(1_000);
    host.sendAction({ move: 1 });
    await settle(20);
    const errors: string[] = [];
    makeGuest(hub, "t15c2", invite, "g2", { onError: (e) => errors.push((e as P2pError).kind) });
    await settle(1_000);
    expect(errors).toEqual(["game-started"]);
    host.close();
  });
});

// --- Task 17: limits and large history -----------------------------------------------

/** The host's internal link to one guest, for tests that lose its echoes on purpose. */
function hostLinkOf(host: P2pSession, peerId: string) {
  return (asTestSession(host) as unknown as {
    links: Map<string, { transport: { send(raw: string): void } }>;
  }).links.get(peerId)!;
}

/** The guest's internal "last number applied". */
const lastNoOf = (s: P2pSession) => (asTestSession(s) as unknown as { lastNo: number }).lastNo;

/** Make the host lose its next echoes to one guest: `fn` runs while the sends fail. */
function losingEchoes(host: P2pSession, peerId: string, fn: () => void): void {
  const link = hostLinkOf(host, peerId);
  const real = link.transport.send.bind(link.transport);
  link.transport.send = () => {
    throw new Error("the echo is lost");
  };
  try {
    fn();
  } finally {
    link.transport.send = real;
  }
}

describe("task 17: limits", () => {
  it("past 2,000 stored entries, play goes on and numbering goes on, and complete is false", async () => {
    const live = await liveGroup("t17a", 2, ["g1"]);
    const g1 = live.guests.get("g1")!;
    for (let i = 0; i < 2001; i++) live.host.sendAction({ i });
    await settle(50);
    expect(live.host.getActions()).toHaveLength(2000);
    expect(live.host.exportHostState()!.actionsComplete).toBe(false);
    expect(live.host.exportHostState()!.lastActionNo).toBe(2001);
    expect(g1.got).toHaveLength(2001); // every action reached the guest
    expect(g1.guest.getActions()).toHaveLength(2000); // the guest keeps what the host keeps
    live.host.close();
  });

  it("after the limit, a guest that misses an echo asks once, gets one answer, and play goes on", async () => {
    const live = await liveGroup("t17b", 2, ["g1"]);
    const g1 = live.guests.get("g1")!;
    for (let i = 0; i < 2000; i++) live.host.sendAction({ i });
    await settle(50);

    const sent: string[] = [];
    const t = transportOf(g1.guest);
    const realSend = t.send.bind(t);
    t.send = (raw: string) => {
      sent.push(decodeEnvelope(raw).type);
      realSend(raw);
    };
    losingEchoes(live.host, "g1", () => {
      live.host.sendAction({ lost: 1 });
      live.host.sendAction({ lost: 2 });
      live.host.sendAction({ lost: 3 });
    });
    live.host.sendAction({ after: 1 }); // the guest sees a gap and asks once
    await settle(50);
    expect(sent.filter((x) => x === "history-request")).toHaveLength(1);
    expect(lastNoOf(g1.guest)).toBe(2004); // the answer moved it on past the unstored numbers

    live.host.sendAction({ after: 2 });
    await settle(50);
    expect(g1.got.at(-1)).toEqual(["host-1", { after: 2 }]);
    expect(sent.filter((x) => x === "history-request")).toHaveLength(1); // no loop
    expect(g1.guest.getActions()).toHaveLength(2000);
    expect(lastNoOf(g1.guest)).toBe(2005);
    live.host.close();
  });

  it("an action over 16 KiB is numbered and echoed, but not stored", async () => {
    const live = await liveGroup("t17c", 2, ["g1"]);
    const g1 = live.guests.get("g1")!;
    live.host.sendAction({ big: "z".repeat(20_000) });
    await settle(20);
    expect(live.host.getActions()).toEqual([]);
    const state = live.host.exportHostState()!;
    expect(state.lastActionNo).toBe(1);
    expect(state.actionsComplete).toBe(false);
    expect(g1.got).toEqual([["host-1", { big: "z".repeat(20_000) }]]); // still reported
    expect(g1.guest.getActions()).toEqual([]);

    live.host.sendAction({ small: 1 });
    await settle(20);
    expect(live.host.getActions().map((a) => a.n)).toEqual([2]);
    live.host.close();
  });

  it("the stored entries stay under 512 KB in total", async () => {
    const live = await liveGroup("t17d", 2, ["g1"]);
    for (let i = 0; i < 60; i++) live.host.sendAction({ i, text: "t".repeat(10_000) });
    await settle(50);
    const list = live.host.getActions();
    const bytes = list.reduce((sum, e) => sum + JSON.stringify(e.action).length, 0); // ASCII
    expect(list.length).toBeLessThan(60);
    expect(bytes).toBeLessThanOrEqual(512 * 1024);
    expect(live.host.exportHostState()!.lastActionNo).toBe(60);
    expect(live.host.exportHostState()!.actionsComplete).toBe(false);
    live.host.close();
  });
});

describe("task 17: large history", () => {
  it("a history over 64 KiB arrives whole, in parts, and onActionHistory fires once", async () => {
    const hub = new MemorySignallingHub();
    const { host, invite } = genericHost(hub, "t17e", 2);
    const tokens: string[] = [];
    const g1 = makeGuest(hub, "t17e", invite, "g1", { onRejoinToken: (t) => tokens.push(t) });
    await settle(1_000);
    for (let i = 0; i < 600; i++) host.sendAction({ i, text: "a".repeat(200) });
    await settle(50);
    vanish(g1); // the page reloads and asks for the whole list

    const histories: { actions: unknown[]; complete: boolean }[] = [];
    const reloaded = makeRejoinGuest(hub, "t17e", invite, "g1", tokens[0]!, {
      onActionHistory: (h) => histories.push(h as { actions: unknown[]; complete: boolean }),
    });
    await settle(5_000);
    expect(histories).toHaveLength(1);
    expect(histories[0]!.actions).toHaveLength(600);
    expect(histories[0]!.complete).toBe(true);
    expect(JSON.stringify(histories[0]!.actions).length).toBeGreaterThan(64 * 1024);
    expect(histories[0]!.actions).toEqual(host.getActions());
    host.close();
    reloaded.close();
  });
});

describe("task 17: a history answer over the limits is refused", () => {
  /** A raw host with one real guest, whose errors are recorded. */
  async function rawWithErrors(hubId: string) {
    const hub = new MemorySignallingHub();
    const inv = makeInvite({ game: "cards", mode: "group", maxPlayers: 4, packId: "Games/Cards.pkc", features: ["history"] });
    const raw = new RawHost(hub, inv, hubId);
    const errors: string[] = [];
    const guest = makeGuest(hub, hubId, inv, "g1", { onError: (e) => errors.push((e as P2pError).kind) });
    await settle(10);
    raw.reply("join-ok", { hostPeerId: "host-1" });
    raw.connect();
    await settle(300);
    raw.welcome();
    await settle(50);
    return { raw, guest, errors };
  }

  // One answer is split into parts. A single message over 64 KiB never arrives, so
  // the limits are tested across parts, the way a real answer comes.

  it("more than 2,000 entries across the parts of one answer is refused with protocol", async () => {
    const { raw, guest, errors } = await rawWithErrors("t17f");
    const part = (from: number, count: number) =>
      Array.from({ length: count }, (_, i) => ({
        n: from + i,
        fromPeerId: "host-1",
        seat: 0,
        aid: null,
        action: 0,
      }));
    for (let p = 0; p < 4; p++) {
      raw.send("history", { actions: part(p * 500 + 1, 500), last: 2501, complete: true, done: false });
    }
    await settle(10);
    expect(errors).toEqual([]);
    raw.send("history", { actions: part(2001, 501), last: 2501, complete: true, done: true });
    await settle(10);
    expect(errors).toEqual(["protocol"]);
    expect(guest.getActions()).toEqual([]);
  });

  it("more than 512 KB across the parts of one answer is refused with protocol", async () => {
    const { raw, guest, errors } = await rawWithErrors("t17g");
    // Two entries of 10 KB per part: about 20 KB of JSON, well under the 64 KiB message limit.
    for (let p = 0; p < 30 && errors.length === 0; p++) {
      const actions = [0, 1].map((i) => ({
        n: p * 2 + i + 1,
        fromPeerId: "host-1",
        seat: 0,
        aid: null,
        action: "x".repeat(10_000),
      }));
      raw.send("history", { actions, last: 60, complete: true, done: p === 29 });
      await settle(5);
    }
    expect(errors).toEqual(["protocol"]);
    expect(guest.getActions()).toEqual([]);
  });
});
