import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MemorySignallingHub,
  P2pError,
  asTestSession,
  resetMemoryTransports,
  type P2pSession,
  type P2pSessionEvents,
  type P2pTransport,
  type P2pTransportState,
} from "../../src/p2p/index.js";
import {
  RawHost,
  RawGuest,
  ids,
  makeGuest,
  makeHost,
  makeInvite,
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

// --- helpers ----------------------------------------------------------------------------

/** Push a state into a transport, as WebRTC would. Test-only: setState is protected. */
function force(t: P2pTransport, s: P2pTransportState): void {
  (t as unknown as { setState(s: P2pTransportState): void }).setState(s);
}
const hostLink = (host: P2pSession, peerId: string): P2pTransport =>
  (asTestSession(host) as unknown as { links: Map<string, { transport: P2pTransport }> }).links.get(
    peerId,
  )!.transport;
const guestLink = (g: P2pSession): P2pTransport | null =>
  (asTestSession(g) as unknown as { guestTransport: P2pTransport | null }).guestTransport;
const kill = (host: P2pSession, peerId: string) =>
  asTestSession(host).killPeerChannelForTests(peerId);

/** What the host app sees. */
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

async function duelWithMoves(hubId: string) {
  const hub = new MemorySignallingHub();
  const log = hostLog();
  const host = makeHost(hub, hubId, { events: log.events });
  const invite = host.createInvite();
  const guest = makeGuest(hub, hubId, invite, "g1");
  await settle(500);
  host.sendMove("e4");
  await settle(50);
  guest.sendMove("e5");
  await settle(50);
  expect(host.getMoves()).toEqual(["e4", "e5"]);
  expect(guest.getMoves()).toEqual(["e4", "e5"]);
  return { hub, host, guest, invite, log };
}

// --- 1b: disconnected, recovery and drop, on the host -------------------------------------------

describe("1b host: disconnected is temporary, closed and failed start the hold", () => {
  it("disconnected gives reconnecting at once, recovery gives connected, and no hold starts", async () => {
    const { host, guest, log } = await duelWithMoves("d1");
    const t = hostLink(host, "g1");
    force(t, "disconnected");
    expect(host.status).toBe("reconnecting");
    expect(ids(host)).toEqual(["host-1", "g1"]);
    expect(log.left).toEqual([]);
    force(t, "connected");
    expect(host.status).toBe("connected");
    await settle(300_000); // far past the hold time: nothing may release the seat
    expect(host.status).toBe("connected");
    expect(ids(host)).toEqual(["host-1", "g1"]);
    expect(log.left).toEqual([]);
    expect(log.peerLeft).toEqual([]);
    expect(log.statuses).toEqual(["waiting", "connecting", "connected", "reconnecting", "connected"]);
    host.close();
    guest.close();
  });

  it("closed after disconnected starts the 120 s hold", async () => {
    const { host, guest, log } = await duelWithMoves("d2");
    vanish(guest); // the guest never comes back
    const t = hostLink(host, "g1");
    force(t, "disconnected");
    force(t, "closed");
    expect(host.status).toBe("reconnecting");
    await settle(119_900);
    expect(ids(host)).toEqual(["host-1", "g1"]);
    expect(log.left).toEqual([]);
    await settle(200);
    expect(ids(host)).toEqual(["host-1"]);
    expect(log.left).toEqual(["g1"]);
    expect(log.peerLeft).toHaveLength(1);
    expect(host.status).toBe("paused");
    host.close();
    guest.close();
  });

  it("failed is a drop at once", async () => {
    const { host, guest, log } = await duelWithMoves("d3");
    vanish(guest);
    force(hostLink(host, "g1"), "failed");
    expect(host.status).toBe("reconnecting");
    expect(log.left).toEqual([]);
    await settle(120_100);
    expect(log.left).toEqual(["g1"]);
    expect(host.status).toBe("paused");
    host.close();
    guest.close();
  });

  it("the hold follows the holdMs setting", async () => {
    const hub = new MemorySignallingHub();
    const log = hostLog();
    const host = makeHost(hub, "d4", { events: log.events, limits: { holdMs: 5_000 } });
    const g = makeGuest(hub, "d4", host.createInvite(), "g1");
    await settle(500);
    vanish(g); // a closed channel is now reported to the guest, which would come back: it never does
    force(hostLink(host, "g1"), "closed");
    await settle(4_900);
    expect(log.left).toEqual([]);
    await settle(200);
    expect(log.left).toEqual(["g1"]);
    host.close();
    g.close();
  });

  it("repeated closed events start only one hold", async () => {
    const { host, guest, log } = await duelWithMoves("d5");
    vanish(guest);
    const t = hostLink(host, "g1");
    force(t, "closed");
    await settle(60_000);
    force(t, "failed");
    force(t, "closed");
    await settle(60_100);
    expect(log.left).toEqual(["g1"]); // the first timer decides, once
    expect(log.peerLeft).toHaveLength(1);
    host.close();
    guest.close();
  });
});

// --- AC-b and AC-c ---------------------------------------------------------------------------------

describe("AC-b: while the seat is held, nobody else gets it", () => {
  it("a different guest is refused with session-full, and createInvite() throws session-full", async () => {
    const { hub, host, guest, invite } = await duelWithMoves("b1");
    kill(host, "g1");
    await settle(1_000);
    expect(host.status).toBe("reconnecting");

    const errors: string[] = [];
    const stranger = makeGuest(hub, "b1", invite, "stranger", {
      onError: (e) => errors.push((e as P2pError).kind),
    });
    await settle(1_000);
    expect(errors).toEqual(["session-full"]);
    expect(stranger.status).toBe("error");

    let thrown: unknown;
    try {
      host.createInvite();
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(P2pError);
    expect((thrown as P2pError).kind).toBe("session-full");

    // Late in the hold it is the same.
    await settle(100_000);
    const late = makeGuest(hub, "b1", invite, "late", {
      onError: (e) => errors.push((e as P2pError).kind),
    });
    await settle(1_000);
    expect(errors).toEqual(["session-full", "session-full"]);
    expect(ids(host)).toEqual(["host-1", "g1"]); // the held guest still owns the seat
    expect(late.status).toBe("error");
    host.close();
    guest.close();
  });
});

describe("AC-c: after the hold, the seat is free and a new guest gets the position", () => {
  it("fires onPeerLeft once, goes paused, then a different guest joins and gets the current position", async () => {
    const { hub, host, guest, log } = await duelWithMoves("c1");
    vanish(guest); // the first guest never comes back
    kill(host, "g1");
    await settle(120_100);
    expect(log.left).toEqual(["g1"]);
    expect(log.peerLeft).toHaveLength(1);
    expect(host.status).toBe("paused");
    expect(ids(host)).toEqual(["host-1"]);

    const invite2 = host.createInvite(); // works again
    const syncs: { moves: string[]; fen: string }[] = [];
    const other = makeGuest(hub, "c1", invite2, "g2", { onSync: (s) => syncs.push(s) });
    await settle(500);
    expect(other.status).toBe("connected");
    expect(host.status).toBe("connected");
    expect(ids(host)).toEqual(["host-1", "g2"]);
    expect(other.getMoves()).toEqual(["e4", "e5"]);
    expect(other.getFen()).toBe(host.getFen());
    expect(syncs[0]!.moves).toEqual(["e4", "e5"]);
    expect(log.peerLeft).toHaveLength(1); // still once
    host.close();
    guest.close();
    other.close();
  });
});

describe("L4: a bye ends the match at once", () => {
  it("no hold: the seat is free and onPeerLeft fires once", async () => {
    const { hub, host, guest, log } = await duelWithMoves("by1");
    guest.close(); // sends bye
    await settle(50);
    expect(host.status).toBe("paused");
    expect(log.left).toEqual(["g1"]);
    expect(log.peerLeft).toHaveLength(1);
    expect(ids(host)).toEqual(["host-1"]);
    const g2 = makeGuest(hub, "by1", host.createInvite(), "g2");
    await settle(500);
    expect(host.status).toBe("connected");
    expect(g2.getMoves()).toEqual(["e4", "e5"]);
    await settle(300_000);
    expect(log.peerLeft).toHaveLength(1);
    host.close();
    g2.close();
  });
});

// --- host close during a hold ------------------------------------------------------------------------

describe("closing the host during a hold", () => {
  it("clears the hold timer: no event fires later", async () => {
    const { host, guest, log } = await duelWithMoves("cl1");
    kill(host, "g1");
    await settle(10_000);
    host.close();
    const events = log.left.length + log.peerLeft.length + log.statuses.length;
    await settle(300_000);
    expect(log.left).toEqual([]);
    expect(log.statuses.at(-1)).toBe("closed");
    expect(log.left.length + log.peerLeft.length + log.statuses.length).toBe(events);
    guest.close();
  });
});

// --- ping misses -----------------------------------------------------------------------------------------

describe("ping misses are a drop on both sides", () => {
  it("host: a guest that never answers is held, then released", async () => {
    const hub = new MemorySignallingHub();
    const log = hostLog();
    const host = makeHost(hub, "pm1", { events: log.events });
    const invite = host.createInvite();
    await seatRaw(hub, "pm1", invite, "ghost", 1); // never answers pings
    await settle(60_100); // 4th ping: more than 3 misses
    expect(host.status).toBe("reconnecting");
    expect(ids(host)).toEqual(["host-1", "ghost"]);
    expect(log.left).toEqual([]);
    await settle(120_100);
    expect(log.left).toEqual(["ghost"]);
    expect(host.status).toBe("paused");
    host.close();
  });

  it("host: a held link is not pinged again", async () => {
    const { host, guest } = await duelWithMoves("pm2");
    vanish(guest);
    const sent: string[] = [];
    const impl = asTestSession(host) as unknown as { sendRaw: (t: P2pTransport, e: { type: string }) => void };
    const original = impl.sendRaw.bind(impl);
    kill(host, "g1");
    impl.sendRaw = (t, e) => {
      sent.push(e.type);
      return original(t, e);
    };
    await settle(100_000);
    expect(sent.filter((t) => t === "ping")).toEqual([]);
    host.close();
    guest.close();
  });

  async function guestOnRawHost(hubId: string) {
    const hub = new MemorySignallingHub();
    const inv = makeInvite();
    const raw = new RawHost(hub, inv, hubId);
    const log = guestLog();
    const guest = makeGuest(hub, hubId, inv, "g1", log.events);
    await settle(10);
    raw.reply("join-ok", { hostPeerId: "host-1" });
    raw.connect();
    await settle(300);
    raw.welcome();
    await settle(50);
    expect(guest.status).toBe("connected");
    return { hub, inv, raw, guest, log };
  }

  it("guest: a host that never answers pings means reconnecting after the limit", async () => {
    const { guest, log } = await guestOnRawHost("pm3");
    await settle(45_100); // 3 pings, 3 misses: not yet
    expect(guest.status).toBe("connected");
    await settle(15_000); // the 4th
    expect(guest.status).toBe("reconnecting");
    expect(log.hints).toEqual([true, false, true]);
    expect(log.errors).toEqual([]);
    expect(log.peerLeft).toEqual([]);
    expect(() => guest.sendMove("e5")).toThrow(P2pError);
  });

  it("guest: answers, and any message from the host, keep it connected", async () => {
    const { raw, guest } = await guestOnRawHost("pm4");
    for (let i = 0; i < 12; i++) {
      await settle(15_000);
      raw.send(i % 2 === 0 ? "pong" : "sync-state", i % 2 === 0 ? undefined : { fen: "", moves: [] });
    }
    expect(guest.status).toBe("connected");
  });

  it("guest: a link whose sends always throw is a drop too", async () => {
    const { guest } = await guestOnRawHost("pm5");
    const impl = asTestSession(guest) as unknown as { sendRaw: () => void };
    impl.sendRaw = () => {
      throw new P2pError("not-connected", "Data channel not open");
    };
    await settle(60_100);
    expect(guest.status).toBe("reconnecting");
  });
});

// --- the guest's own link --------------------------------------------------------------------------------

function guestLog() {
  const statuses: string[] = [];
  const hints: boolean[] = [];
  const errors: Error[] = [];
  const peerLeft: number[] = [];
  const events: P2pSessionEvents = {
    onStatus: (s) => statuses.push(s),
    onSignallingNeeded: (n) => hints.push(n),
    onError: (e) => errors.push(e),
    onPeerLeft: () => peerLeft.push(1),
  };
  return { statuses, hints, errors, peerLeft, events };
}

describe("RV-D2 and 1b guest: the guest's link", () => {
  async function connected(hubId: string) {
    const hub = new MemorySignallingHub();
    const host = makeHost(hub, hubId);
    const log = guestLog();
    const guest = makeGuest(hub, hubId, host.createInvite(), "g1", log.events);
    await settle(500);
    expect(guest.status).toBe("connected");
    return { hub, host, guest, log };
  }

  it("disconnected gives reconnecting, recovery gives connected", async () => {
    const { host, guest, log } = await connected("g1");
    const t = guestLink(guest)!;
    force(t, "disconnected");
    expect(guest.status).toBe("reconnecting");
    expect(log.hints).toEqual([true, false, true]);
    force(t, "connected");
    expect(guest.status).toBe("connected");
    expect(log.hints).toEqual([true, false, true, false]);
    expect(log.statuses).toEqual(["connecting", "connected", "reconnecting", "connected"]);
    expect(log.errors).toEqual([]);
    host.close();
    guest.close();
  });

  it("a dropped channel gives reconnecting, not paused, and no peer-left or error", async () => {
    const { host, guest, log } = await connected("g2");
    asTestSession(guest).killPeerChannelForTests();
    expect(guest.status).toBe("reconnecting");
    expect(log.hints.at(-1)).toBe(true);
    await settle(1_000);
    expect(log.peerLeft).toEqual([]);
    expect(log.errors).toEqual([]);
    expect(log.statuses).not.toContain("paused");
    host.close();
    guest.close();
  });

  it("failed is a drop at once", async () => {
    const { host, guest, log } = await connected("g3");
    force(guestLink(guest)!, "failed");
    expect(guest.status).toBe("reconnecting");
    expect(log.errors).toEqual([]);
    host.close();
    guest.close();
  });

  it("closing a reconnecting guest ends the hint and fires nothing else", async () => {
    const { host, guest, log } = await connected("g4");
    force(guestLink(guest)!, "failed");
    guest.close();
    expect(guest.status).toBe("closed");
    expect(log.hints.at(-1)).toBe(false);
    expect(log.peerLeft).toEqual([]);
    host.close();
  });
});

// --- row 5 and RV-D1: group games ------------------------------------------------------------------------------

describe("row 5: a group guest that drops does not change the host", () => {
  async function group(hubId: string, guests = 3) {
    const hub = new MemorySignallingHub();
    const log = hostLog();
    const host = makeHost(hub, hubId, {
      game: "cards",
      maxPlayers: guests + 1,
      events: log.events,
    });
    const invite = host.createInvite();
    const got: Record<string, unknown[]> = {};
    const gs: P2pSession[] = [];
    for (let i = 1; i <= guests; i++) {
      const id = `g${i}`;
      got[id] = [];
      gs.push(makeGuest(hub, hubId, invite, id, { onPeerAction: (a) => got[id]!.push(a) }));
    }
    await settle(1_000);
    expect(host.status).toBe("connected");
    expect(ids(host)).toHaveLength(guests + 1);
    return { hub, host, gs, got, log };
  }

  it("a dropped link: status stays connected, actions reach the others, onPeerLeft never fires", async () => {
    const { host, gs, got, log } = await group("r5a");
    vanish(gs[1]!); // g2 never comes back
    const before = log.statuses.length;
    kill(host, "g2");
    await settle(1_000);
    expect(host.status).toBe("connected");
    expect(log.statuses.length).toBe(before); // no status change at all
    host.sendAction("deal");
    await settle(100);
    expect(got.g1).toContain("deal");
    expect(got.g3).toContain("deal");
    expect(log.left).toEqual([]); // held, not left yet

    await settle(120_100);
    expect(log.left).toEqual(["g2"]);
    expect(log.peerLeft).toEqual([]);
    expect(host.status).toBe("connected");
    expect(ids(host)).toEqual(["host-1", "g1", "g3"]);
    host.sendAction("deal2");
    await settle(100);
    expect(got.g1).toContain("deal2");
    expect(got.g3).toContain("deal2");
    host.close();
    gs.forEach((g) => g.close());
  });

  it("a bye: the guest leaves at once, the status stays connected", async () => {
    const { host, gs, got, log } = await group("r5b");
    gs[1]!.close(); // g2 says bye
    await settle(100);
    expect(log.left).toEqual(["g2"]);
    expect(log.peerLeft).toEqual([]);
    expect(host.status).toBe("connected");
    host.sendAction("go");
    await settle(100);
    expect(got.g1).toContain("go");
    expect(got.g3).toContain("go");
    host.close();
    gs.forEach((g) => g.close());
  });

  it("when the last guest is lost, the status follows the seat table", async () => {
    const { host, gs, log } = await group("r5c", 2);
    kill(host, "g1");
    await settle(100);
    expect(host.status).toBe("connected"); // g2 is still up
    kill(host, "g2");
    await settle(100);
    expect(host.status).toBe("reconnecting"); // nobody up, both held
    vanish(gs[0]!); // neither guest ever comes back
    vanish(gs[1]!);
    await settle(120_100);
    expect(log.left.sort()).toEqual(["g1", "g2"]);
    expect(log.peerLeft).toEqual([]);
    expect(host.status).toBe("waiting"); // a group never goes to paused
    host.close();
    gs.forEach((g) => g.close());
  });

  it("an old card guest cannot rejoin, so it is released at once", async () => {
    const hub = new MemorySignallingHub();
    const log = hostLog();
    const host = makeHost(hub, "r5d", { game: "cards", maxPlayers: 2, events: log.events });
    const invite = host.createInvite();
    const old = new RawGuest(hub, "old");
    old.arm(invite, "r5d", undefined, true);
    await old.sendRaw(invite, { ticket: invite.ticket, displayName: "Old", fingerprint: invite.fingerprint });
    await settle(300);
    old.hello(invite);
    await settle(300);
    expect(ids(host)).toEqual(["host-1", "old"]);
    kill(host, "old");
    await settle(10);
    expect(log.left).toEqual(["old"]);
    expect(ids(host)).toEqual(["host-1"]);
    expect(host.status).toBe("paused");
    host.close();
  });
});

describe("RV-D1: the signalling hint on the host", () => {
  it("is true at the start, false when full, true while a seat is held or open, never repeated", async () => {
    const hub = new MemorySignallingHub();
    const log = hostLog();
    const host = makeHost(hub, "hint1", { game: "cards", maxPlayers: 3, events: log.events });
    expect(log.hints).toEqual([true]); // once, at the start
    const invite = host.createInvite();
    const g1 = makeGuest(hub, "hint1", invite, "g1");
    await settle(500);
    expect(log.hints).toEqual([true]); // a seat is still open
    const g2 = makeGuest(hub, "hint1", invite, "g2");
    await settle(500);
    expect(log.hints).toEqual([true, false]); // every seat is taken and up
    vanish(g1); // it will not return
    expect(host.status).toBe("connected");

    kill(host, "g1");
    await settle(100);
    expect(host.status).toBe("connected"); // the status does not tell the app
    expect(log.hints).toEqual([true, false, true]); // the hint does

    await settle(120_100); // the hold ends: the seat is open
    expect(log.hints).toEqual([true, false, true]); // still true, no repeat
    expect(host.status).toBe("connected");

    host.close();
    expect(log.hints).toEqual([true, false, true, false]);
    g1.close();
    g2.close();
  });

  it("duel: true, false when seated, true while held, true after release, false after close", async () => {
    const { host, guest, log } = await duelWithMoves("hint2");
    vanish(guest);
    expect(log.hints).toEqual([true, false]);
    force(hostLink(host, "g1"), "disconnected");
    expect(log.hints).toEqual([true, false, true]);
    force(hostLink(host, "g1"), "connected");
    expect(log.hints).toEqual([true, false, true, false]);
    kill(host, "g1");
    await settle(120_100);
    expect(log.hints).toEqual([true, false, true, false, true]);
    host.close();
    expect(log.hints.at(-1)).toBe(false);
    guest.close();
  });

  it("a reservation keeps the hint true", async () => {
    const hub = new MemorySignallingHub();
    const log = hostLog();
    const host = makeHost(hub, "hint3", { events: log.events });
    const invite = host.createInvite();
    const ghost = new RawGuest(hub, "ghost");
    await ghost.join(invite, { requestId: rid(1) });
    await settle(30_000);
    expect(log.hints).toEqual([true]);
    host.close();
  });
});

describe("the old drop-and-rejoin coverage, part by part", () => {
  it("the position is kept while the seat is held and given to the next guest afterwards", async () => {
    // AC-b and AC-c above; AC-a (the same guest returning) is added with the reconnect.
    const { host, guest } = await duelWithMoves("old1");
    const fen = host.getFen();
    kill(host, "g1");
    await settle(60_000);
    expect(host.getFen()).toBe(fen);
    expect(host.getMoves()).toEqual(["e4", "e5"]);
    host.close();
    guest.close();
  });
});
