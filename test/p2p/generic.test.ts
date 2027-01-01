import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MemorySignallingHub,
  asTestSession,
  createP2pHost,
  resetMemoryTransports,
  type P2pSession,
} from "../../src/p2p/index.js";
import { decodeEnvelope } from "../../src/p2p/messages.js";
import { RawGuest, makeGuest, seatRaw, settle } from "./helpers.js";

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
