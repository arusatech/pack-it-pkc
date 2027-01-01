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
import { checksumOfList } from "../../src/p2p/action-log.js";
import { decodeEnvelope } from "../../src/p2p/messages.js";
import {
  RawGuest,
  makeGuest,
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

/** A generic host (no `game`). */
function genericHost(hub: MemorySignallingHub, hubId: string, maxPlayers: number, events?: P2pSessionEvents) {
  const host = createP2pHost({
    packId: "Games/Generic.pkc",
    maxPlayers,
    displayName: "Host",
    signalling: hub.createAdapter("host-1"),
    peerId: "host-1",
    transportKind: "memory",
    memoryHubId: hubId,
    onEvent: events,
  });
  return { host, invite: host.createInvite() };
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

/** The history answers a raw guest received, as payloads, in order. */
function answers(raw: RawGuest) {
  return raw.messages
    .map((m) => decodeEnvelope(m))
    .filter((e) => e.type === "history")
    .map((e) => e.payload as { actions: { n: number }[]; reset?: boolean; done: boolean });
}

const ids = (list: { n: number }[]) => list.map((e) => e.n);

describe("task 23: history checksums (R23.13)", () => {
  it("a host restored from an older save, which then plays its own actions, resets the guest, and the lists end the same", async () => {
    const hub = new MemorySignallingHub();
    const { host, invite } = genericHost(hub, "t23a", 2);
    const g1 = makeGuest(hub, "t23a", invite, "g1");
    await settle(1_000);
    for (let i = 1; i <= 8; i++) host.sendAction({ i });
    await settle(20);
    const save = host.exportHostState()!; // saved at action 8
    host.sendAction({ i: 9 }); // the guest hears 9 and 10
    host.sendAction({ i: 10 });
    await settle(20);
    expect(g1.getActions()).toHaveLength(10);
    vanish(host);

    const host2 = resumeGeneric(hub, "t23a", save);
    host2.sendAction({ own: 9 }); // the restored host plays its own 9 and 10
    host2.sendAction({ own: 10 });
    await settle(5_000); // the guest returns

    expect(g1.status).toBe("connected");
    expect(ids(host2.getActions())).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(host2.getActions().slice(8).map((a) => a.action)).toEqual([{ own: 9 }, { own: 10 }]);
    expect(g1.getActions()).toEqual(host2.getActions());
    host2.close();
    g1.close();
  });

  it("a history request with the right checksum gets the missed entries, with no reset", async () => {
    const hub = new MemorySignallingHub();
    const { host, invite } = genericHost(hub, "t23b", 3);
    const raw = await seatRaw(hub, "t23b", invite, "g1", 1);
    for (let i = 1; i <= 3; i++) host.sendAction({ i });
    await settle(20);
    raw.messages.length = 0;

    raw.sendEnv(invite, "history-request", {
      fromN: 2,
      sum: checksumOfList(host.getActions().slice(0, 2)),
    });
    await settle(20);
    const parts = answers(raw);
    expect(parts.length).toBeGreaterThan(0);
    expect(parts.some((p) => p.reset === true)).toBe(false);
    expect(parts.flatMap((p) => p.actions).map((a) => a.n)).toEqual([3]);
    host.close();
  });

  it("a history request with a wrong checksum, or none, gets the whole list marked reset", async () => {
    const hub = new MemorySignallingHub();
    const { host, invite } = genericHost(hub, "t23c", 3);
    const raw = await seatRaw(hub, "t23c", invite, "g1", 1);
    for (let i = 1; i <= 3; i++) host.sendAction({ i });
    await settle(20);

    for (const payload of [
      { fromN: 2, sum: "0000000000000000" },
      { fromN: 2 }, // no checksum at all
    ]) {
      raw.messages.length = 0;
      raw.sendEnv(invite, "history-request", payload);
      await settle(20);
      const parts = answers(raw);
      expect(parts.length).toBeGreaterThan(0);
      expect(parts.every((p) => p.reset === true)).toBe(true);
      expect(parts.flatMap((p) => p.actions).map((a) => a.n)).toEqual([1, 2, 3]);
    }
    host.close();
  });
});

describe("task 23: an interrupted reload asks again for the full list (R23.6)", () => {
  it("when the history parts are lost after the welcome, the next answer is the full list", async () => {
    const hub = new MemorySignallingHub();
    const { host, invite } = genericHost(hub, "t23d", 2);
    const tokens: string[] = [];
    const g1 = makeGuest(hub, "t23d", invite, "g1", { onRejoinToken: (t) => tokens.push(t) });
    await settle(1_000);
    host.sendAction({ a: 1 });
    host.sendAction({ a: 2 });
    host.sendAction({ a: 3 });
    await settle(20);
    vanish(g1); // the page reloads

    const histories: { actions: unknown[]; complete: boolean }[] = [];
    const peerActions: unknown[] = [];
    let reloaded!: P2pSession;
    let dropped = false;
    reloaded = makeRejoinGuest(hub, "t23d", invite, "g1", tokens[0]!, {
      onActionHistory: (h) => histories.push(h as { actions: unknown[]; complete: boolean }),
      onPeerAction: (a) => peerActions.push(a),
      onSync: () => {
        // The welcome has arrived. Lose the history that follows it, then drop the link.
        if (dropped) return;
        dropped = true;
        const s = asTestSession(reloaded) as unknown as {
          onGuestChannelMessage(raw: string): void;
        };
        const original = s.onGuestChannelMessage.bind(s);
        s.onGuestChannelMessage = (raw: string) => {
          if (decodeEnvelope(raw).type === "history") return;
          original(raw);
        };
        setTimeout(() => {
          s.onGuestChannelMessage = original;
          asTestSession(reloaded).killPeerChannelForTests();
        }, 0);
      },
    });
    await settle(8_000);

    expect(dropped).toBe(true);
    expect(reloaded.status).toBe("connected");
    expect(histories).toHaveLength(1);
    expect(histories[0]!.actions).toEqual(host.getActions());
    expect(histories[0]!.complete).toBe(true);
    expect(peerActions).toEqual([]); // nothing arrived as "missed"
    host.close();
    reloaded.close();
  });
});

describe("task 23: match start (R23.18)", () => {
  it("startMatch sets the started state: seated players can return, new players are refused", async () => {
    const hub = new MemorySignallingHub();
    const { host, invite } = genericHost(hub, "t23e", 3);
    const g1 = makeGuest(hub, "t23e", invite, "g1");
    await settle(1_000);
    host.startMatch();
    expect(host.exportHostState()!.gameStarted).toBe(true);

    const errors: string[] = [];
    makeGuest(hub, "t23e", invite, "late", { onError: (e) => errors.push((e as P2pError).kind) });
    await settle(1_000);
    expect(errors).toEqual(["game-started"]);

    asTestSession(g1).killPeerChannelForTests();
    await settle(5_000);
    expect(g1.status).toBe("connected"); // the seated player came back
    host.close();
    g1.close();
  });

  it("a second startMatch does nothing: no second event, and each device fires once", async () => {
    const hub = new MemorySignallingHub();
    const hostEvents: string[] = [];
    const { host, invite } = genericHost(hub, "t23f", 3, { onMatchStarted: () => hostEvents.push("host") });
    const g1Events: string[] = [];
    const g1 = makeGuest(hub, "t23f", invite, "g1", { onMatchStarted: () => g1Events.push("g1") });
    await settle(1_000);
    host.startMatch();
    host.startMatch();
    await settle(50);
    expect(hostEvents).toEqual(["host"]);
    expect(g1Events).toEqual(["g1"]);
    host.close();
    g1.close();
  });

  it("a guest calling startMatch gets a protocol error", async () => {
    const hub = new MemorySignallingHub();
    const { host, invite } = genericHost(hub, "t23g", 2);
    const g1 = makeGuest(hub, "t23g", invite, "g1");
    await settle(1_000);
    let thrown: unknown;
    try {
      g1.startMatch();
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(P2pError);
    expect((thrown as P2pError).kind).toBe("protocol");
    expect(host.exportHostState()!.gameStarted).toBe(false);
    host.close();
    g1.close();
  });

  it("onMatchStarted fires once on every device, from startMatch", async () => {
    const hub = new MemorySignallingHub();
    const hostEvents: string[] = [];
    const { host, invite } = genericHost(hub, "t23h", 4, { onMatchStarted: () => hostEvents.push("host") });
    const seen: Record<string, string[]> = { g1: [], g2: [] };
    const g1 = makeGuest(hub, "t23h", invite, "g1", { onMatchStarted: () => seen.g1!.push("g1") });
    const g2 = makeGuest(hub, "t23h", invite, "g2", { onMatchStarted: () => seen.g2!.push("g2") });
    await settle(1_000);
    host.startMatch();
    await settle(50);
    expect(hostEvents).toEqual(["host"]);
    expect(seen.g1).toEqual(["g1"]);
    expect(seen.g2).toEqual(["g2"]);
    host.close();
    g1.close();
    g2.close();
  });

  it("onMatchStarted fires on the first non-transient action, and a transient action does not fire it", async () => {
    const hub = new MemorySignallingHub();
    const hostEvents: string[] = [];
    const { host, invite } = genericHost(hub, "t23i", 3, { onMatchStarted: () => hostEvents.push("host") });
    const g1Events: string[] = [];
    const g1 = makeGuest(hub, "t23i", invite, "g1", { onMatchStarted: () => g1Events.push("g1") });
    await settle(1_000);
    host.sendAction({ beat: 1 }, { transient: true });
    await settle(20);
    expect(hostEvents).toEqual([]);
    expect(g1Events).toEqual([]);

    g1.sendAction({ move: 1 });
    await settle(20);
    host.sendAction({ move: 2 });
    await settle(20);
    expect(hostEvents).toEqual(["host"]);
    expect(g1Events).toEqual(["g1"]);
    host.close();
    g1.close();
  });

  it("a guest that returns after the start learns it, and fires once", async () => {
    const hub = new MemorySignallingHub();
    const { host, invite } = genericHost(hub, "t23k", 3);
    const events: string[] = [];
    const g1 = makeGuest(hub, "t23k", invite, "g1", { onMatchStarted: () => events.push("g1") });
    await settle(1_000);
    asTestSession(g1).killPeerChannelForTests();
    await settle(100);
    host.startMatch(); // g1 is away: it misses the message
    await settle(5_000);
    expect(g1.status).toBe("connected");
    expect(events).toEqual(["g1"]);
    host.close();
    g1.close();
  });

  it("the started state survives a restart, and the resumed host fires onMatchStarted once", async () => {
    const hub = new MemorySignallingHub();
    const { host } = genericHost(hub, "t23l", 3);
    host.startMatch();
    const state = host.exportHostState()!;
    expect(state.gameStarted).toBe(true);
    host.close();

    const events: string[] = [];
    const host2 = resumeGeneric(hub, "t23l", state, { onMatchStarted: () => events.push("host2") });
    expect(host2.exportHostState()!.gameStarted).toBe(true);
    expect(events).toEqual(["host2"]);
    host2.close();
  });

  it("a legacy guest is never sent match-started", async () => {
    const hub = new MemorySignallingHub();
    const { host, invite } = genericHost(hub, "t23m", 3);
    // An old guest: no v, no request id, and no IDs on its messages.
    const old = new RawGuest(hub, "old");
    old.arm(invite, "t23m", undefined, true);
    await old.join(invite, { v: undefined, requestId: undefined });
    await settle(300);
    old.hello(invite);
    await settle(300);
    expect(old.types()).toContain("welcome");
    old.messages.length = 0;

    host.startMatch();
    await settle(50);
    expect(old.types()).not.toContain("match-started");
    host.close();
  });
});

describe("a latecomer after the start: session-full or game-started", () => {
  it("4 seats, all taken, then startMatch: a latecomer gets session-full", async () => {
    const hub = new MemorySignallingHub();
    const { host, invite } = genericHost(hub, "t24a", 4);
    makeGuest(hub, "t24a", invite, "g1");
    makeGuest(hub, "t24a", invite, "g2");
    makeGuest(hub, "t24a", invite, "g3");
    await settle(1_000);
    expect(host.players).toHaveLength(4);
    host.startMatch();

    const errors: string[] = [];
    makeGuest(hub, "t24a", invite, "g4", { onError: (e) => errors.push((e as P2pError).kind) });
    await settle(1_000);
    expect(errors).toEqual(["session-full"]);
    expect(host.players).toHaveLength(4);
    host.close();
  });

  it("4 seats, all taken, one seated player dropped and its seat held: a latecomer gets session-full", async () => {
    const hub = new MemorySignallingHub();
    const { host, invite } = genericHost(hub, "t24b", 4);
    makeGuest(hub, "t24b", invite, "g1");
    const g2 = makeGuest(hub, "t24b", invite, "g2");
    makeGuest(hub, "t24b", invite, "g3");
    await settle(1_000);
    vanish(g2); // g2 drops for good: its seat is held
    await settle(100);
    host.startMatch();

    const errors: string[] = [];
    makeGuest(hub, "t24b", invite, "g4", { onError: (e) => errors.push((e as P2pError).kind) });
    await settle(1_000);
    expect(errors).toEqual(["session-full"]);
    host.close();
  });

  it("4 seats, 2 taken, then startMatch: a latecomer gets game-started", async () => {
    const hub = new MemorySignallingHub();
    const { host, invite } = genericHost(hub, "t24c", 4);
    makeGuest(hub, "t24c", invite, "g1");
    makeGuest(hub, "t24c", invite, "g2");
    await settle(1_000);
    host.startMatch();

    const errors: string[] = [];
    makeGuest(hub, "t24c", invite, "g3", { onError: (e) => errors.push((e as P2pError).kind) });
    await settle(1_000);
    expect(errors).toEqual(["game-started"]);
    host.close();
  });
});
