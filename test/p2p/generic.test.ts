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
import { RawGuest, RawHost, makeGuest, makeInvite, seatRaw, settle } from "./helpers.js";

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
    expect(historyRequests(raw)).toEqual([{ fromN: 1 }]);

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
