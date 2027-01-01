import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MemorySignallingHub,
  P2pError,
  asTestSession,
  createP2pHost,
  resetMemoryTransports,
  type P2pHostState,
  type P2pSession,
  type P2pSessionEvents,
} from "../../src/p2p/index.js";
import { makeGuest, makeRejoinGuest, settle, vanish } from "./helpers.js";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  resetMemoryTransports();
});

/** A generic host (no `game`). */
function genericHost(hub: MemorySignallingHub, hubId: string, maxPlayers: number, events?: P2pSessionEvents) {
  return createP2pHost({
    packId: "Games/Generic.pkc",
    maxPlayers,
    displayName: "Host",
    signalling: hub.createAdapter("host-1"),
    peerId: "host-1",
    transportKind: "memory",
    memoryHubId: hubId,
    onEvent: events,
  });
}

/** The host app starts again with the saved state. */
function resumeGeneric(hub: MemorySignallingHub, hubId: string, state: P2pHostState, events?: P2pSessionEvents): P2pSession {
  return createP2pHost({
    packId: state.packId,
    maxPlayers: state.maxPlayers,
    displayName: "Host",
    signalling: hub.createAdapter(state.peerId),
    peerId: state.peerId,
    transportKind: "memory",
    memoryHubId: hubId,
    resume: state,
    onEvent: events,
  });
}

/** The session's internal link to one guest, for tests that break it on purpose. */
function linkOf(session: P2pSession, peerId: string) {
  return (asTestSession(session) as unknown as {
    links: Map<string, { transport: { send(raw: string): void } }>;
  }).links.get(peerId)!;
}

/** The guest's internal outbox. */
const outboxOf = (s: P2pSession) => (asTestSession(s) as unknown as { outbox: unknown[] }).outbox;

/** Expect `fn` to throw a protocol error. */
function expectProtocol(fn: () => unknown): void {
  let thrown: unknown;
  try {
    fn();
  } catch (e) {
    thrown = e;
  }
  expect(thrown).toBeInstanceOf(P2pError);
  expect((thrown as P2pError).kind).toBe("protocol");
}

const ids = (list: { n: number }[]) => list.map((e) => e.n);

describe("task 16: a reloaded guest gets the list", () => {
  it("a reloaded guest gets the whole list through onActionHistory, and no onPeerAction for it", async () => {
    const hub = new MemorySignallingHub();
    const host = genericHost(hub, "t16a", 2);
    const invite = host.createInvite();
    const tokens: string[] = [];
    const g1 = makeGuest(hub, "t16a", invite, "g1", { onRejoinToken: (t) => tokens.push(t) });
    await settle(1_000);
    host.sendAction({ a: 1 });
    host.sendAction({ a: 2 });
    g1.sendAction({ b: 3 });
    await settle(100);
    vanish(g1); // the page reloads

    const histories: unknown[] = [];
    const peerActions: unknown[] = [];
    const reloaded = makeRejoinGuest(hub, "t16a", invite, "g1", tokens[0]!, {
      onActionHistory: (h) => histories.push(h),
      onPeerAction: (a) => peerActions.push(a),
    });
    await settle(5_000);
    expect(reloaded.status).toBe("connected");
    expect(histories).toEqual([{ actions: host.getActions(), complete: true }]);
    expect(peerActions).toEqual([]);
    expect(reloaded.getActions()).toEqual(host.getActions());
    host.close();
    reloaded.close();
  });

  it("on a first join with an empty list, onActionHistory does not fire", async () => {
    const hub = new MemorySignallingHub();
    const host = genericHost(hub, "t16b", 2);
    const invite = host.createInvite();
    const histories: unknown[] = [];
    const g1 = makeGuest(hub, "t16b", invite, "g1", { onActionHistory: (h) => histories.push(h) });
    await settle(1_000);
    expect(g1.status).toBe("connected");
    expect(histories).toEqual([]);
    host.close();
    g1.close();
  });
});

describe("task 16: a resumed host restores the list", () => {
  it("restores the list and lastActionNo, numbers on from there, and fires onActionHistory once", async () => {
    const hub = new MemorySignallingHub();
    const host = genericHost(hub, "t16c", 2);
    const invite = host.createInvite();
    const g1 = makeGuest(hub, "t16c", invite, "g1");
    await settle(1_000);
    host.sendAction({ a: 1 });
    host.sendAction({ a: 2 });
    await settle(50);
    const state = host.exportHostState()!;
    expect(state.lastActionNo).toBe(2);
    expect(ids(state.actions!)).toEqual([1, 2]);
    expect(state.actionsComplete).toBe(true);
    vanish(host);

    const histories: unknown[] = [];
    const host2 = resumeGeneric(hub, "t16c", state, { onActionHistory: (h) => histories.push(h) });
    expect(histories).toEqual([
      {
        actions: [
          { n: 1, fromPeerId: "host-1", action: { a: 1 } },
          { n: 2, fromPeerId: "host-1", action: { a: 2 } },
        ],
        complete: true,
      },
    ]);
    expect(host2.getActions().map((a) => a.n)).toEqual([1, 2]);

    await settle(5_000); // the guest returns to the resumed host
    expect(g1.status).toBe("connected");
    host2.sendAction({ a: 3 });
    await settle(50);
    expect(ids(host2.getActions())).toEqual([1, 2, 3]);
    expect(ids(g1.getActions())).toEqual([1, 2, 3]);
    expect(histories).toHaveLength(1);
    host2.close();
    g1.close();
  });

  it("guest reload and host restart together restore the full list", async () => {
    const hub = new MemorySignallingHub();
    const host = genericHost(hub, "t16d", 2);
    const invite = host.createInvite();
    const tokens: string[] = [];
    const g1 = makeGuest(hub, "t16d", invite, "g1", { onRejoinToken: (t) => tokens.push(t) });
    await settle(1_000);
    host.sendAction({ a: 1 });
    g1.sendAction({ b: 2 });
    await settle(50);
    const state = host.exportHostState()!;
    vanish(host);
    vanish(g1);

    const histories: unknown[] = [];
    const host2 = resumeGeneric(hub, "t16d", state);
    const g1b = makeRejoinGuest(hub, "t16d", invite, "g1", tokens[0]!, {
      onActionHistory: (h) => histories.push(h),
    });
    await settle(5_000);
    expect(g1b.status).toBe("connected");
    expect(histories).toEqual([{ actions: host2.getActions(), complete: true }]);
    expect(ids(g1b.getActions())).toEqual([1, 2]);
    expect(host2.getActions().map((a) => a.action)).toEqual([{ a: 1 }, { b: 2 }]);
    host2.close();
    g1b.close();
  });

  it("a restart between an applied action and the guest's resend applies the action once", async () => {
    const hub = new MemorySignallingHub();
    const host = genericHost(hub, "t16e", 2);
    const invite = host.createInvite();
    const g1 = makeGuest(hub, "t16e", invite, "g1");
    await settle(1_000);

    // The host applies the guest's action, but the echo is lost.
    const link = linkOf(host, "g1");
    const realSend = link.transport.send.bind(link.transport);
    link.transport.send = () => {
      throw new Error("the echo is lost");
    };
    g1.sendAction({ x: 1 });
    await settle(20);
    link.transport.send = realSend;
    expect(outboxOf(g1)).toHaveLength(1);
    const state = host.exportHostState()!;
    expect(state.actions).toEqual([
      expect.objectContaining({ n: 1, seat: 1, aid: expect.stringMatching(/^[0-9a-f]{16}$/) }),
    ]);
    vanish(host);

    const host2 = resumeGeneric(hub, "t16e", state);
    await settle(5_000); // the guest returns and resends its action
    expect(host2.getActions().map((a) => a.action)).toEqual([{ x: 1 }]);
    expect(g1.getActions().map((a) => a.action)).toEqual([{ x: 1 }]);
    expect(outboxOf(g1)).toHaveLength(0);
    host2.close();
    g1.close();
  });

  it("a host resumed from a save one action older than the guest's list resets the guest, and both end with the same list", async () => {
    const hub = new MemorySignallingHub();
    const host = genericHost(hub, "t16f", 2);
    const invite = host.createInvite();
    const histories: unknown[] = [];
    const g1 = makeGuest(hub, "t16f", invite, "g1", { onActionHistory: (h) => histories.push(h) });
    await settle(1_000);
    host.sendAction({ a: 1 });
    await settle(20);
    const older = host.exportHostState()!; // last number 1
    host.sendAction({ a: 2 }); // the guest hears this, the save does not
    await settle(20);
    expect(g1.getActions()).toHaveLength(2);
    vanish(host);
    await settle(100); // the guest notices the host is gone

    g1.sendAction({ b: 1 }); // queued while the host is away
    const host2 = resumeGeneric(hub, "t16f", older);
    await settle(5_000);
    expect(g1.status).toBe("connected");
    expect(host2.getActions().map((a) => a.action)).toEqual([{ a: 1 }, { b: 1 }]);
    expect(g1.getActions().map((a) => a.action)).toEqual([{ a: 1 }, { b: 1 }]);
    // The reset replaced the list with the host's: a1 only. b1 came later as a live echo.
    expect(histories.at(-1)).toEqual({
      actions: [{ n: 1, fromPeerId: "host-1", action: { a: 1 } }],
      complete: true,
    });

    host2.sendAction({ c: 1 });
    await settle(50);
    expect(ids(host2.getActions())).toEqual([1, 2, 3]);
    expect(g1.getActions().map((a) => a.action)).toEqual([{ a: 1 }, { b: 1 }, { c: 1 }]);
    host2.close();
    g1.close();
  });
});

describe("task 16: saved data", () => {
  it("a state saved by the current version, without the new fields, loads with actionsComplete false", async () => {
    const hub = new MemorySignallingHub();
    const host = genericHost(hub, "t16g", 2);
    const invite = host.createInvite();
    const g1 = makeGuest(hub, "t16g", invite, "g1");
    await settle(1_000);
    host.sendAction({ a: 1 });
    const state = host.exportHostState()!;
    const old: Partial<P2pHostState> = { ...state };
    delete old.actions;
    delete old.actionsComplete;
    delete old.lastActionNo;
    vanish(host);

    const host2 = resumeGeneric(hub, "t16g", old as P2pHostState);
    expect(host2.exportHostState()!.actionsComplete).toBe(false);
    expect(host2.getActions()).toEqual([]);
    expect(host2.exportHostState()!.seats).toHaveLength(1); // the seat is still held
    host2.close();
    g1.close();
  });

  it.each([
    ["out of order", (s: P2pHostState) => ({ ...s, actions: [...s.actions!].reverse() })],
    ["a repeated number", (s: P2pHostState) => ({ ...s, actions: [s.actions![0]!, s.actions![0]!] })],
    ["a number above lastActionNo", (s: P2pHostState) => ({ ...s, lastActionNo: 1 })],
    ["an oversized action", (s: P2pHostState) => ({ ...s, actions: [{ ...s.actions![0]!, action: "x".repeat(20_000) }, s.actions![1]!] })],
    ["a seat out of range", (s: P2pHostState) => ({ ...s, actions: [{ ...s.actions![0]!, seat: 5 }, s.actions![1]!] })],
    ["a bad action ID", (s: P2pHostState) => ({ ...s, actions: [{ ...s.actions![0]!, aid: "NOT-HEX" }, s.actions![1]!] })],
    ["too many entries", (s: P2pHostState) => ({ ...s, lastActionNo: 2001, actions: Array.from({ length: 2001 }, (_, i) => ({ n: i + 1, fromPeerId: "g1", seat: 1, aid: null, action: 0 })) })],
    ["a non-boolean actionsComplete", (s: P2pHostState) => ({ ...s, actionsComplete: "yes" as unknown as boolean })],
  ])("a forged saved list (%s) is refused with protocol", async (_name, forge) => {
    const hub = new MemorySignallingHub();
    const host = genericHost(hub, "t16h", 2);
    const invite = host.createInvite();
    const g1 = makeGuest(hub, "t16h", invite, "g1");
    await settle(1_000);
    host.sendAction({ a: 1 });
    host.sendAction({ a: 2 });
    const state = host.exportHostState()!;
    vanish(host);
    g1.close();
    const bad = forge(state);
    expectProtocol(() => resumeGeneric(hub, "t16h-forged", bad));
  });
});

describe("task 16: getActions returns copies without seat and aid", () => {
  it("on both sides, the entries have only n, fromPeerId and action, and changing them changes nothing", async () => {
    const hub = new MemorySignallingHub();
    const host = genericHost(hub, "t16i", 2);
    const invite = host.createInvite();
    const g1 = makeGuest(hub, "t16i", invite, "g1");
    await settle(1_000);
    g1.sendAction({ tags: ["a"] });
    await settle(50);

    const hostList = host.getActions();
    expect(Object.keys(hostList[0]!).sort()).toEqual(["action", "fromPeerId", "n"]);
    hostList[0]!.n = 99;
    (hostList[0]!.action as { tags: string[] }).tags.push("changed");
    expect(host.getActions()).toEqual([{ n: 1, fromPeerId: "g1", action: { tags: ["a"] } }]);

    const guestList = g1.getActions();
    expect(Object.keys(guestList[0]!).sort()).toEqual(["action", "fromPeerId", "n"]);
    (guestList[0]!.action as { tags: string[] }).tags.push("changed");
    expect(g1.getActions()).toEqual([{ n: 1, fromPeerId: "g1", action: { tags: ["a"] } }]);
    host.close();
    g1.close();
  });
});
