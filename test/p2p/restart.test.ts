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
  type P2pSignalMessage,
  type P2pTransport,
} from "../../src/p2p/index.js";
import { parseHostState } from "../../src/p2p/messages.js";
import { createCardsRules } from "../../src/p2p/rules-cards.js";
import { createChessRules } from "../../src/p2p/rules-chess.js";
import { createHostWithRules } from "../../src/p2p/session.js";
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
  const syncs: number[] = [];
  const errors: Error[] = [];
  const moves: string[] = [];
  const tokens: string[] = [];
  const events: P2pSessionEvents = {
    onSync: (s) => syncs.push(s.moves.length),
    onError: (e) => errors.push(e),
    onPeerMove: (san) => moves.push(san),
    onRejoinToken: (t) => tokens.push(t),
  };
  return { syncs, errors, moves, tokens, events };
}

/** The host app is killed and started again with the saved state. */
function resumeHost(
  hub: MemorySignallingHub,
  hubId: string,
  state: P2pHostState,
  events?: P2pSessionEvents,
  over: Partial<Parameters<typeof createHostWithRules>[0]> = {},
): P2pSession {
  return createHostWithRules(
    {
      packId: state.packId,
      game: state.game,
      maxPlayers: state.maxPlayers,
      displayName: "Host",
      signalling: hub.createAdapter(state.peerId),
      peerId: state.peerId,
      transportKind: "memory",
      memoryHubId: hubId,
      resume: state,
      onEvent: events,
      ...over,
    },
    state.game === "chess" ? createChessRules() : createCardsRules(),
  );
}

async function playGame(host: P2pSession, guest: P2pSession, game: string[]) {
  for (let i = 0; i < game.length; i++) {
    (i % 2 === 0 ? host : guest).sendMove(game[i]!);
    await settle(30);
  }
}

const TEN = ["e4", "e5", "Nf3", "Nc6", "Bb5", "a6", "Ba4", "Nf6", "O-O", "Be7"];

async function duelAfter(hubId: string, game: string[] = ["e4", "e5"]) {
  const hub = new MemorySignallingHub();
  const h = hostLog();
  const g = guestLog();
  const host = makeHost(hub, hubId, { events: h.events });
  const invite = host.createInvite();
  const guest = makeGuest(hub, hubId, invite, "g1", g.events);
  await settle(500);
  await playGame(host, guest, game);
  expect(host.getMoves()).toEqual(game);
  return { hub, host, guest, invite, h, g };
}

type HostInternals = {
  seatTable: { seatOf(id: string): number | null };
  links: Map<string, unknown>;
  holdTimers: Map<number, unknown>;
};
const inner = (s: P2pSession) => asTestSession(s) as unknown as HostInternals;

// --- exportHostState ---------------------------------------------------------------------

describe("exportHostState", () => {
  it("has everything needed to rebuild the host", async () => {
    const { host, guest, invite, g } = await duelAfter("x1");
    const state = host.exportHostState()!;
    expect(state).toMatchObject({
      v: 1,
      sessionId: host.sessionId,
      peerId: "host-1",
      packId: "Games/Chess.pkc",
      game: "chess",
      maxPlayers: 2,
      gameStarted: true,
      moves: ["e4", "e5"],
    });
    expect(state.invite).toEqual(invite);
    expect(state.seats).toEqual([
      { seat: 1, peerId: "g1", displayName: "g1", rejoinToken: expect.stringMatching(/^[0-9a-f]{32}$/) },
    ]);
    expect(state.seats[0]!.rejoinToken).toBe(g.tokens[0]);
    host.close();
    guest.close();
  });

  it("is JSON-safe and passes the same check that resume applies", async () => {
    const { host, guest } = await duelAfter("x2");
    const state = host.exportHostState()!;
    expect(JSON.parse(JSON.stringify(state))).toEqual(state);
    expect(parseHostState(JSON.parse(JSON.stringify(state)))).toEqual(state);
    host.close();
    guest.close();
  });

  it("returns a copy: changing it does not change the host", async () => {
    const { host, guest } = await duelAfter("x3");
    const state = host.exportHostState()!;
    state.moves.push("Nf3");
    state.seats[0]!.rejoinToken = "0".repeat(32);
    state.seats.length = 0;
    const again = host.exportHostState()!;
    expect(again.moves).toEqual(["e4", "e5"]);
    expect(again.seats).toHaveLength(1);
    expect(again.seats[0]!.rejoinToken).not.toBe("0".repeat(32));
    host.close();
    guest.close();
  });

  it("a guest has nothing to export", async () => {
    const { host, guest } = await duelAfter("x4");
    expect(guest.exportHostState()).toBeNull();
    host.close();
    guest.close();
  });

  it("before any invite or guest: no invite, no seats, nothing started", () => {
    const hub = new MemorySignallingHub();
    const host = makeHost(hub, "x5");
    expect(host.exportHostState()).toMatchObject({ invite: null, seats: [], moves: [], gameStarted: false });
    host.createInvite();
    expect(host.exportHostState()!.invite).not.toBeNull();
    host.close();
  });

  it("only seated guests are saved: a reservation is not", async () => {
    const hub = new MemorySignallingHub();
    const host = makeHost(hub, "x6");
    const invite = host.createInvite();
    const ghost = new RawGuest(hub, "ghost");
    await ghost.join(invite, { requestId: rid(1) }); // reserved, never connects
    await settle(10);
    expect(host.exportHostState()!.seats).toEqual([]);
    host.close();
  });

  it("a held seat is saved too, and a released one is not", async () => {
    const { host, guest } = await duelAfter("x7");
    asTestSession(host).killPeerChannelForTests("g1");
    expect(host.exportHostState()!.seats).toHaveLength(1);
    vanish(guest);
    await settle(120_100);
    expect(host.exportHostState()!.seats).toEqual([]);
    host.close();
  });
});

// --- the sessionId option ---------------------------------------------------------------------

describe("the sessionId option", () => {
  it("uses the ID the server issued, in the host and in its invites", () => {
    const hub = new MemorySignallingHub();
    const host = createP2pHost({
      packId: "Games/Chess.pkc",
      game: "chess",
      maxPlayers: 2,
      displayName: "Host",
      signalling: hub.createAdapter("host-1"),
      peerId: "host-1",
      transportKind: "memory",
      memoryHubId: "sid1",
      sessionId: "srv_0123456789",
    });
    expect(host.sessionId).toBe("srv_0123456789");
    expect(host.createInvite().sessionId).toBe("srv_0123456789");
    expect(host.exportHostState()!.sessionId).toBe("srv_0123456789");
    host.close();
  });

  it("without it the random ID stays", () => {
    const hub = new MemorySignallingHub();
    const host = makeHost(hub, "sid2");
    expect(host.sessionId).toMatch(/^sess_[0-9a-f]+$/);
    host.close();
  });
});

// --- resume: validation ---------------------------------------------------------------------------

describe("createP2pHost with resume: bad or mismatching state", () => {
  async function savedState(hubId: string) {
    const { host, guest, hub } = await duelAfter(hubId);
    const state = host.exportHostState()!;
    host.close();
    guest.close();
    resetMemoryTransports();
    return { state, hub };
  }

  function protocolError(fn: () => unknown): P2pError {
    try {
      fn();
    } catch (e) {
      expect(e).toBeInstanceOf(P2pError);
      expect((e as P2pError).kind).toBe("protocol");
      return e as P2pError;
    }
    throw new Error("expected a protocol error");
  }

  it.each([
    ["packId", (s: P2pHostState) => ({ over: { packId: "Games/Other.pkc" }, state: s })],
    ["game", (s: P2pHostState) => ({ over: { game: "cards" as const, packId: s.packId }, state: s })],
    ["sessionId", (s: P2pHostState) => ({ over: { sessionId: "another-session" }, state: s })],
    ["peerId", (s: P2pHostState) => ({ over: { peerId: "another-host" }, state: s })],
  ])("a different %s throws protocol", async (_name, build) => {
    const { state, hub } = await savedState(`rv-${_name}`);
    const { over, state: st } = build(state);
    const err = protocolError(() => resumeHost(hub, "rv", st, undefined, over));
    expect(err.message).not.toContain(state.seats[0]!.rejoinToken);
    expect(err.message).not.toContain(state.invite!.ticket);
  });

  it("a different maxPlayers throws protocol (group game)", () => {
    const hub = new MemorySignallingHub();
    const host = makeHost(hub, "rvm", { game: "cards", maxPlayers: 4 });
    host.createInvite();
    const state = host.exportHostState()!;
    host.close();
    protocolError(() => resumeHost(hub, "rvm", state, undefined, { maxPlayers: 3 }));
  });

  it("chess is always 2 players, so other maxPlayers options still match", async () => {
    const { state, hub } = await savedState("rvc");
    const host = resumeHost(hub, "rvc", state, undefined, { maxPlayers: 6 });
    expect(host.status).toBe("reconnecting");
    host.close();
  });

  it.each([
    ["null", null],
    ["a string", "state"],
    ["an empty object", {}],
    ["another version", { v: 2 }],
  ])("%s is not a state", async (_n, bad) => {
    const hub = new MemorySignallingHub();
    protocolError(() =>
      createHostWithRules(
        {
          packId: "Games/Chess.pkc",
          game: "chess",
          maxPlayers: 2,
          displayName: "Host",
          signalling: hub.createAdapter("host-1"),
          transportKind: "memory",
          memoryHubId: "rvb",
          resume: bad as unknown as P2pHostState,
        },
        createChessRules(),
      ),
    );
  });

  it("moves that cannot be played, a seat number out of range, or a mismatched invite throw protocol", async () => {
    const { state, hub } = await savedState("rvx");
    protocolError(() => resumeHost(hub, "rvx", { ...state, moves: ["e5"] }));
    protocolError(() =>
      resumeHost(hub, "rvx", { ...state, seats: [{ ...state.seats[0]!, seat: 5 }] }),
    );
    protocolError(() =>
      resumeHost(hub, "rvx", { ...state, invite: { ...state.invite!, sessionId: "other" } }),
    );
  });

  it("a failed resume leaves nothing behind", async () => {
    const { state, hub } = await savedState("rvn");
    let subscribed = 0;
    const inner2 = hub.createAdapter("host-1");
    const signalling = {
      sendSignal: inner2.sendSignal.bind(inner2),
      onSignal: (h: Parameters<typeof inner2.onSignal>[0]) => {
        subscribed++;
        return inner2.onSignal(h);
      },
    };
    protocolError(() =>
      resumeHost(hub, "rvn", { ...state, moves: ["e5"] }, undefined, { signalling }),
    );
    expect(subscribed).toBe(0);
    await settle(300_000);
    expect(vi.getTimerCount()).toBe(0);
  });
});

// --- item 3: restart, reconnect, play on -------------------------------------------------------------

describe("restart: export, resume, the guest reconnects", () => {
  it("10 moves, restart, 4 more: moves and FEN match, the guest's own moves are not dropped", async () => {
    const { hub, host, guest, invite, h, g } = await duelAfter("r1", TEN);
    const state = host.exportHostState()!;
    const fenBefore = host.getFen();
    const syncsBefore = g.syncs.length;
    vanish(host); // the host app is killed

    const h2 = hostLog();
    const host2 = resumeHost(hub, "r1", state, h2.events);
    expect(host2.sessionId).toBe(host.sessionId);
    expect(host2.getFen()).toBe(fenBefore);
    expect(host2.getMoves()).toEqual(TEN);
    expect(host2.status).toBe("reconnecting");
    expect(ids(host2)).toEqual(["host-1", "g1"]);
    expect(h2.hints).toEqual([true]);
    await settle(5_000);

    expect(host2.status).toBe("connected");
    expect(guest.status).toBe("connected");
    expect(h2.hints).toEqual([true, false]);
    expect(guest.getMoves()).toEqual(TEN);
    expect(g.syncs.length).toBe(syncsBefore + 1);
    expect(h2.joined).toEqual([]); // not a new join

    // Four more moves: the guest plays two of them; its own echoes must count.
    for (const [mover, san] of [
      [host2, "Re1"],
      [guest, "b5"],
      [host2, "Bb3"],
      [guest, "d6"],
    ] as const) {
      mover.sendMove(san);
      await settle(50);
    }
    const all = [...TEN, "Re1", "b5", "Bb3", "d6"];
    expect(host2.getMoves()).toEqual(all);
    expect(guest.getMoves()).toEqual(all);
    expect(guest.getFen()).toBe(host2.getFen());
    expect(g.errors).toEqual([]);
    expect(invite.sessionId).toBe(host2.sessionId);
    void h;
    host2.close();
    guest.close();
  });

  it("a stranger cannot take the held seat after a restart, and the old ticket still works for others", async () => {
    const { hub, host, guest, invite } = await duelAfter("r2");
    const state = host.exportHostState()!;
    vanish(host);
    vanish(guest); // nobody comes back for now
    const host2 = resumeHost(hub, "r2", state);
    const errors: string[] = [];
    makeGuest(hub, "r2", invite, "stranger", { onError: (e) => errors.push((e as P2pError).kind) });
    await settle(1_000);
    expect(errors).toEqual(["session-full"]);
    expect(() => host2.createInvite()).toThrow(P2pError);
    host2.close();
  });

  it("a wrong token is refused after a restart", async () => {
    const { hub, host, guest, invite } = await duelAfter("r3");
    const state = host.exportHostState()!;
    vanish(host);
    vanish(guest);
    const host2 = resumeHost(hub, "r3", state);
    const s = new RawGuest(hub, "s");
    await s.reconnect(invite, "e".repeat(32), rid(1));
    await settle(100);
    expect(s.of("join-reject")[0]!.body).toMatchObject({ reason: "invite-rejected" });
    expect(host2.status).toBe("reconnecting");
    host2.close();
  });

  it("if the guest never returns, the hold runs out as usual", async () => {
    const { hub, host, guest } = await duelAfter("r4");
    const state = host.exportHostState()!;
    vanish(host);
    vanish(guest);
    const h2 = hostLog();
    const host2 = resumeHost(hub, "r4", state, h2.events);
    await settle(119_900);
    expect(h2.left).toEqual([]);
    await settle(200);
    expect(h2.left).toEqual(["g1"]);
    expect(h2.peerLeft).toHaveLength(1);
    expect(host2.status).toBe("paused");
    expect(ids(host2)).toEqual(["host-1"]);
    host2.close();
  });

  it("with no saved seat the host waits, and the saved invite still works", async () => {
    const hub = new MemorySignallingHub();
    const host = makeHost(hub, "r5");
    const invite = host.createInvite();
    const state = host.exportHostState()!;
    expect(state.seats).toEqual([]);
    vanish(host);
    const h2 = hostLog();
    const host2 = resumeHost(hub, "r5", state, h2.events);
    expect(host2.status).toBe("waiting");
    expect(h2.hints).toEqual([true]);
    const guest = makeGuest(hub, "r5", invite, "late");
    await settle(500);
    expect(guest.status).toBe("connected");
    expect(ids(host2)).toEqual(["host-1", "late"]);
    host2.close();
    guest.close();
  });

  it("the saved ticket keeps its expiry", async () => {
    const hub = new MemorySignallingHub();
    const host = makeHost(hub, "r6", { inviteTtlMs: 1_000 });
    const invite = host.createInvite();
    const state = host.exportHostState()!;
    vanish(host);
    await settle(2_000);
    const host2 = resumeHost(hub, "r6", state);
    const errors: string[] = [];
    makeGuest(hub, "r6", { ...invite, expiresAt: Date.now() + 60_000 }, "late", {
      onError: (e) => errors.push((e as P2pError).kind),
    });
    await settle(500);
    expect(errors).toEqual(["invite-expired"]); // the host still knows the old expiry
    host2.close();
  });

  it("the same guest, reloaded as well, comes back with its token", async () => {
    const { hub, host, guest, invite, g } = await duelAfter("r7", TEN);
    const state = host.exportHostState()!;
    vanish(host);
    vanish(guest);
    const host2 = resumeHost(hub, "r7", state);
    const g2 = guestLog();
    const guest2 = makeRejoinGuest(hub, "r7", invite, "g1", g.tokens[0]!, g2.events);
    await settle(5_000);
    expect(guest2.status).toBe("connected");
    expect(guest2.getMoves()).toEqual(TEN);
    expect(g2.syncs).toEqual([10]);
    host2.sendMove("Re1");
    await settle(50);
    guest2.sendMove("b5");
    await settle(50);
    expect(host2.getMoves()).toEqual([...TEN, "Re1", "b5"]);
    expect(guest2.getFen()).toBe(host2.getFen());
    host2.close();
    guest2.close();
  });
});

describe("restart of a group game", () => {
  async function group(hubId: string) {
    const hub = new MemorySignallingHub();
    const host = makeHost(hub, hubId, { game: "cards", maxPlayers: 4 });
    const invite = host.createInvite();
    const guests: P2pSession[] = [];
    for (const id of ["g1", "g2"]) guests.push(makeGuest(hub, hubId, invite, id));
    await settle(1_000);
    return { hub, host, invite, guests };
  }

  it("gameStarted survives: a late guest is refused and createInvite throws game-started", async () => {
    const { hub, host, invite, guests } = await group("gr1");
    host.sendAction("deal");
    await settle(100);
    const state = host.exportHostState()!;
    expect(state.gameStarted).toBe(true);
    vanish(host);
    guests.forEach((g) => vanish(g));
    const host2 = resumeHost(hub, "gr1", state);
    const errors: string[] = [];
    makeGuest(hub, "gr1", invite, "late", { onError: (e) => errors.push((e as P2pError).kind) });
    await settle(500);
    expect(errors).toEqual(["game-started"]);
    let thrown: unknown;
    try {
      host2.createInvite();
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(P2pError);
    expect(["game-started", "session-full"]).toContain((thrown as P2pError).kind);
    host2.close();
  });

  it("every saved seat comes back with its own seat number and token", async () => {
    const { hub, host, invite, guests } = await group("gr2");
    const tokens: Record<string, string> = {};
    for (const s of host.exportHostState()!.seats) tokens[s.peerId] = s.rejoinToken;
    const state = host.exportHostState()!;
    expect(state.seats.map((s) => s.peerId).sort()).toEqual(["g1", "g2"]);
    vanish(host);
    guests.forEach((g) => vanish(g));
    const host2 = resumeHost(hub, "gr2", state);
    const seatOfBefore = { g1: inner(host2).seatTable.seatOf("g1"), g2: inner(host2).seatTable.seatOf("g2") };
    const got: Record<string, string[]> = { g1: [], g2: [] };
    const back = ["g1", "g2"].map((id) =>
      makeRejoinGuest(hub, "gr2", invite, id, tokens[id]!, {
        onPeerAction: (a) => got[id]!.push(String(a)),
      }),
    );
    await settle(5_000);
    expect(back.map((g) => g.status)).toEqual(["connected", "connected"]);
    expect(host2.status).toBe("connected");
    expect(inner(host2).seatTable.seatOf("g1")).toBe(seatOfBefore.g1);
    expect(inner(host2).seatTable.seatOf("g2")).toBe(seatOfBefore.g2);
    host2.sendAction("go");
    await settle(100);
    expect(got.g1).toContain("go");
    expect(got.g2).toContain("go");
    host2.close();
    back.forEach((g) => g.close());
  });

  it("cards restore seats only, not the game: an action history is not kept", async () => {
    const { hub, host } = await group("gr3");
    host.sendAction("deal");
    const state = host.exportHostState()!;
    expect(state.moves).toEqual([]);
    vanish(host);
    const host2 = resumeHost(hub, "gr3", state);
    expect(host2.getMoves()).toEqual([]);
    host2.close();
  });
});

// --- checkConnection ------------------------------------------------------------------------------------

describe("checkConnection", () => {
  describe("on the host", () => {
    it("pings every live link at once, and a guest that answers is left alone", async () => {
      const { host, guest, h } = await duelAfter("cc1");
      const pings: string[] = [];
      const impl = asTestSession(host) as unknown as {
        sendRaw: (t: P2pTransport, e: { type: string }) => void;
      };
      const original = impl.sendRaw.bind(impl);
      impl.sendRaw = (t, e) => {
        pings.push(e.type);
        return original(t, e);
      };
      host.checkConnection();
      expect(pings).toEqual(["ping"]); // straight away
      await settle(30_000);
      expect(host.status).toBe("connected");
      expect(h.left).toEqual([]);
      host.close();
      guest.close();
    });

    it("a guest that does not answer within 5 s is treated as lost: the seat is held", async () => {
      const hub = new MemorySignallingHub();
      const h = hostLog();
      const host = makeHost(hub, "cc2", { events: h.events });
      const invite = host.createInvite();
      await seatRaw(hub, "cc2", invite, "ghost", 1); // never answers
      host.checkConnection();
      await settle(4_900);
      expect(host.status).toBe("connected");
      await settle(200);
      expect(host.status).toBe("reconnecting");
      expect(ids(host)).toEqual(["host-1", "ghost"]); // held, not released
      expect(h.left).toEqual([]);
      host.close();
    });

    it("any message from the guest inside the 5 s cancels the drop", async () => {
      const hub = new MemorySignallingHub();
      const host = makeHost(hub, "cc3");
      const invite = host.createInvite();
      const ghost = await seatRaw(hub, "cc3", invite, "ghost", 1);
      host.checkConnection();
      await settle(2_000);
      ghost.sendEnv(invite, "pong");
      await settle(10_000);
      expect(host.status).toBe("connected");
      host.close();
    });

    it("calling it again does not stack timers or drop twice", async () => {
      const hub = new MemorySignallingHub();
      const h = hostLog();
      const host = makeHost(hub, "cc4", { events: h.events });
      const invite = host.createInvite();
      await seatRaw(hub, "cc4", invite, "ghost", 1);
      host.checkConnection();
      const timers = vi.getTimerCount();
      host.checkConnection();
      host.checkConnection();
      expect(vi.getTimerCount()).toBe(timers);
      await settle(5_100);
      expect(host.status).toBe("reconnecting");
      expect(h.statuses.filter((s) => s === "reconnecting")).toHaveLength(1);
      host.close();
    });

    it("does nothing while every guest is already held, and after close", async () => {
      const { host, guest } = await duelAfter("cc5");
      asTestSession(host).killPeerChannelForTests("g1"); // held
      const timers = vi.getTimerCount();
      host.checkConnection();
      expect(vi.getTimerCount()).toBe(timers);
      host.close();
      expect(() => host.checkConnection()).not.toThrow();
      guest.close();
    });

    it("pings only the live guests of a group", async () => {
      const hub = new MemorySignallingHub();
      const host = makeHost(hub, "cc6", { game: "cards", maxPlayers: 4 });
      const invite = host.createInvite();
      const a = await seatRaw(hub, "cc6", invite, "a", 1);
      const b = await seatRaw(hub, "cc6", invite, "b", 2);
      asTestSession(host).killPeerChannelForTests("b"); // b held
      a.messages.length = 0;
      b.messages.length = 0;
      host.checkConnection();
      await settle(10);
      expect(a.types()).toEqual(["ping"]);
      expect(b.types()).toEqual([]);
      host.close();
    });
  });

  describe("on the guest", () => {
    async function connectedGuest(hubId: string) {
      const hub = new MemorySignallingHub();
      const inv = makeInvite();
      const raw = new RawHost(hub, inv, hubId);
      const sent: P2pSignalMessage[] = [];
      const log = guestLog();
      const statuses: string[] = [];
      const guest = makeGuest(
        hub,
        hubId,
        inv,
        "g1",
        { ...log.events, onStatus: (s) => statuses.push(s) },
        (m) => sent.push(m),
      );
      await settle(10);
      raw.reply("join-ok", { hostPeerId: "host-1" });
      raw.connect();
      await settle(300);
      raw.welcome();
      await settle(50);
      expect(guest.status).toBe("connected");
      raw.messages.length = 0;
      return { hub, inv, raw, guest, sent, statuses, log };
    }

    it("pings the host at once; an answer keeps it connected and quiet", async () => {
      const { raw, guest, statuses } = await connectedGuest("cg1");
      const before = statuses.length;
      guest.checkConnection();
      await settle(10);
      expect(raw.types()).toEqual(["ping"]);
      raw.send("pong");
      await settle(30_000 - 10 > 14_000 ? 14_000 : 14_000);
      expect(guest.status).toBe("connected");
      expect(statuses.length).toBe(before);
    });

    it("no reply within 5 s starts reconnecting", async () => {
      const { raw, guest } = await connectedGuest("cg2");
      guest.checkConnection();
      await settle(4_900);
      expect(guest.status).toBe("connected");
      await settle(200);
      expect(guest.status).toBe("reconnecting");
      expect(raw.reconnects().length).toBeGreaterThanOrEqual(1);
    });

    it("any message from the host in the 5 s cancels it", async () => {
      const { raw, guest } = await connectedGuest("cg3");
      guest.checkConnection();
      await settle(2_000);
      raw.send("sync-state", { fen: "", moves: [] });
      await settle(10_000);
      expect(guest.status).toBe("connected");
    });

    it("does nothing while reconnecting, before it is seated, or after close", async () => {
      const { raw, guest, sent } = await connectedGuest("cg4");
      guest.checkConnection();
      await settle(5_100); // lost: reconnecting
      expect(guest.status).toBe("reconnecting");
      raw.messages.length = 0;
      const timers = vi.getTimerCount();
      guest.checkConnection();
      expect(vi.getTimerCount()).toBe(timers);
      expect(raw.messages).toEqual([]);
      void sent;
      guest.close();
      expect(() => guest.checkConnection()).not.toThrow();

      const hub = new MemorySignallingHub();
      const inv = makeInvite();
      new RawHost(hub, inv, "cg4b");
      const waiting = makeGuest(hub, "cg4b", inv, "g1");
      expect(() => waiting.checkConnection()).not.toThrow();
      await settle(10_000);
      expect(waiting.status).toBe("connecting"); // untouched
      waiting.close();
    });

    it("calling it twice starts one timer", async () => {
      const { guest } = await connectedGuest("cg5");
      guest.checkConnection();
      const timers = vi.getTimerCount();
      guest.checkConnection();
      expect(vi.getTimerCount()).toBe(timers);
    });

    it("after the match ended, it does nothing", async () => {
      const hub = new MemorySignallingHub();
      const host = makeHost(hub, "cg6");
      const guest = makeGuest(hub, "cg6", host.createInvite(), "g1");
      await settle(500);
      host.close();
      await settle(100);
      expect(guest.status).toBe("paused");
      expect(() => guest.checkConnection()).not.toThrow();
      await settle(10_000);
      expect(guest.status).toBe("paused");
    });
  });
});

void RAW_HOST_TOKEN;
