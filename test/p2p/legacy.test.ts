import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MemorySignallingHub,
  P2pError,
  asTestSession,
  resetMemoryTransports,
  type P2pInvite,
  type P2pSession,
  type P2pSessionEvents,
  type P2pSignalMessage,
  type P2pSignalling,
} from "../../src/p2p/index.js";
import { createCardsRules } from "../../src/p2p/rules-cards.js";
import { createHostWithRules, joinWithRules } from "../../src/p2p/session.js";
import { RawGuest, RawHost, ids, makeGuest, makeHost, makeInvite, settle } from "./helpers.js";
import { decodeEnvelope } from "../../src/p2p/messages.js";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  resetMemoryTransports();
});

// --- the v1 harness ----------------------------------------------------------------------------
// An old card guest sends no `v`, no `requestId` and no `attemptId`, and never sees a `requestId`.
// This wrapper takes them out of every body the guest sends, and the guest gets an invite without `v`.
// The host's `attemptId` stays on the offers it receives: a real old guest ignores that field, but
// the memory transport names its pipe after it.

const STRIPPED = ["v", "requestId", "attemptId"];

function strip(m: P2pSignalMessage, keys: string[] = STRIPPED): P2pSignalMessage {
  if (typeof m.body !== "object" || m.body === null) return m;
  const body = { ...(m.body as Record<string, unknown>) };
  for (const k of keys) delete body[k];
  return { ...m, body };
}

function v1Signalling(
  hub: MemorySignallingHub,
  id: string,
  sent: P2pSignalMessage[],
): P2pSignalling {
  const inner = hub.createAdapter(id);
  return {
    sendSignal: (m) => {
      const s = strip(m);
      sent.push(s);
      return inner.sendSignal(s);
    },
    onSignal: (handler) => inner.onSignal((m) => handler(strip(m, ["v", "requestId"]))),
  };
}

function withoutV(invite: P2pInvite): P2pInvite {
  const copy: Partial<P2pInvite> = { ...invite };
  delete copy.v;
  return copy as P2pInvite;
}

function v1Guest(
  hub: MemorySignallingHub,
  hubId: string,
  invite: P2pInvite,
  id: string,
  events?: P2pSessionEvents,
) {
  const sent: P2pSignalMessage[] = [];
  const guest = joinWithRules(
    {
      invite: withoutV(invite),
      displayName: id,
      signalling: v1Signalling(hub, id, sent),
      peerId: id,
      transportKind: "memory",
      memoryHubId: hubId,
      onEvent: events,
    },
    createCardsRules(),
  );
  return { guest, sent };
}

function cardsHost(hub: MemorySignallingHub, hubId: string, events?: P2pSessionEvents) {
  return makeHost(hub, hubId, { game: "cards", maxPlayers: 4, events });
}

type HostInternals = {
  seatTable: { seat(n: number): { state: string; legacy?: boolean; token?: string | null } };
  holdTimers: Map<number, unknown>;
};
const inner = (s: P2pSession) => asTestSession(s) as unknown as HostInternals;

// --- row 4: a v1-style cards guest ---------------------------------------------------------------

describe("a v1-style cards guest (no v, no IDs)", () => {
  it("connects, says hello, and sends actions both ways", async () => {
    const hub = new MemorySignallingHub();
    const hostGot: string[] = [];
    const host = cardsHost(hub, "lg1", { onPeerAction: (a) => hostGot.push(String(a)) });
    const invite = host.createInvite();
    const guestGot: string[] = [];
    const tokens: string[] = [];
    const { guest, sent } = v1Guest(hub, "lg1", invite, "old", {
      onPeerAction: (a) => guestGot.push(String(a)),
      onRejoinToken: (t) => tokens.push(t),
    });
    await settle(1_000);
    expect(guest.status).toBe("connected");
    expect(host.status).toBe("connected");
    expect(ids(host)).toEqual(["host-1", "old"]);

    host.sendAction("from-host");
    await settle(50);
    guest.sendAction("from-guest");
    await settle(50);
    expect(guestGot).toEqual(["from-host", "from-guest"]); // the host echoes every action, the sender's too
    expect(hostGot).toEqual(["from-guest"]);

    // The host really saw a guest without IDs, and handed it no token.
    expect(sent.length).toBeGreaterThan(0);
    for (const m of sent) {
      for (const k of STRIPPED) expect(m.body as object).not.toHaveProperty(k);
    }
    expect(inner(host).seatTable.seat(1)).toMatchObject({ state: "taken", legacy: true, token: null });
    expect(tokens).toEqual([]);
    host.close();
    guest.close();
  });

  it("a drop frees the seat at once: no hold, nothing to rejoin", async () => {
    const hub = new MemorySignallingHub();
    const left: string[] = [];
    const host = cardsHost(hub, "lg2", { onPlayerLeft: (id) => left.push(id) });
    const invite = host.createInvite();
    const { guest } = v1Guest(hub, "lg2", invite, "old");
    await settle(1_000);
    expect(ids(host)).toEqual(["host-1", "old"]);

    asTestSession(host).killPeerChannelForTests("old");
    expect(ids(host)).toEqual(["host-1"]);
    expect(left).toEqual(["old"]);
    expect(inner(host).seatTable.seat(1)).toEqual({ state: "open" });
    expect(inner(host).holdTimers.size).toBe(0);
    expect(host.status).toBe("waiting");

    // The seat is free for someone else.
    const next = makeGuest(hub, "lg2", invite, "new");
    await settle(1_000);
    expect(next.status).toBe("connected");
    expect(ids(host)).toEqual(["host-1", "new"]);
    host.close();
    guest.close();
    next.close();
  });

  it("a bye from the old guest frees the seat too", async () => {
    const hub = new MemorySignallingHub();
    const host = cardsHost(hub, "lg3");
    const { guest } = v1Guest(hub, "lg3", host.createInvite(), "old");
    await settle(1_000);
    guest.close();
    await settle(100);
    expect(ids(host)).toEqual(["host-1"]);
    host.close();
  });

  it("is not saved with the host state (it has no token)", async () => {
    const hub = new MemorySignallingHub();
    const host = cardsHost(hub, "lg4");
    const { guest } = v1Guest(hub, "lg4", host.createInvite(), "old");
    await settle(1_000);
    expect(host.exportHostState()!.seats).toEqual([]);
    host.close();
    guest.close();
  });
});

describe("the ID exemption is for old card guests only", () => {
  it("a chess guest without IDs is refused", async () => {
    const hub = new MemorySignallingHub();
    const host = makeHost(hub, "lg5");
    const invite = host.createInvite();
    const raw = new RawGuest(hub, "old");
    await raw.join(invite, { v: undefined });
    await settle(300);
    expect(raw.of("join-reject")[0]!.body).toMatchObject({ reason: "version-mismatch" });
    expect(ids(host)).toEqual(["host-1"]);
    expect(host.status).toBe("waiting");
    host.close();
  });

  it("a v2 cards guest that omits attemptId is ignored", async () => {
    const hub = new MemorySignallingHub();
    const host = cardsHost(hub, "lg6");
    const invite = host.createInvite();
    const raw = new RawGuest(hub, "liar");
    raw.arm(invite, "lg6", "req-liar-0001", true); // answers without attemptId
    await raw.join(invite, { requestId: "req-liar-0001" }); // but says v: 2
    await settle(300);
    expect(() => raw.hello(invite)).toThrow(); // the channel never opened
    await settle(20_000);
    expect(ids(host)).toEqual(["host-1"]);
    expect(raw.welcome()).toBeUndefined();
    expect(host.status).toBe("waiting");
    host.close();
  });

  it("a v1 cards guest that is slow or silent does not keep its seat", async () => {
    const hub = new MemorySignallingHub();
    const host = cardsHost(hub, "lg7");
    const invite = host.createInvite();
    const raw = new RawGuest(hub, "old");
    raw.arm(invite, "lg7", undefined, true);
    await raw.join(invite, { v: undefined, requestId: undefined });
    await settle(30_000); // never says hello
    expect(ids(host)).toEqual(["host-1"]);
    expect(host.status).toBe("waiting");
    host.close();
  });
});

// --- RV-A5: the old guest's hello -----------------------------------------------------------------

describe("RV-A5: an old guest's hello is accepted", () => {
  it("{ displayName } alone, no IDs: the seat is taken after it", async () => {
    const hub = new MemorySignallingHub();
    const host = cardsHost(hub, "a5");
    const invite = host.createInvite();
    const raw = new RawGuest(hub, "old");
    raw.arm(invite, "a5", undefined, true);
    await raw.join(invite, { v: undefined, requestId: undefined });
    await settle(300);
    expect(ids(host)).toEqual(["host-1"]); // not yet: the hello comes first
    raw.hello(invite);
    await settle(300);
    expect(ids(host)).toEqual(["host-1", "old"]);
    expect(raw.welcome()!.payload).not.toHaveProperty("rejoinToken");
    expect(inner(host).seatTable.seat(1)).toMatchObject({ state: "taken", legacy: true });
    host.close();
  });
});

// --- a new cards guest toward an invite without v ------------------------------------------------------

describe("a new cards guest toward an invite without v", () => {
  it("connects to a current host", async () => {
    const hub = new MemorySignallingHub();
    const host = cardsHost(hub, "ng1");
    const guest = makeGuest(hub, "ng1", withoutV(host.createInvite()), "new");
    await settle(1_000);
    expect(guest.status).toBe("connected");
    expect(ids(host)).toEqual(["host-1", "new"]);
    host.close();
    guest.close();
  });

  it("accepts an old host's replies, which carry no requestId, but only from the host", async () => {
    const hub = new MemorySignallingHub();
    const inv = withoutV(makeInvite({ game: "cards", maxPlayers: 4, mode: "group", packId: "Games/Cards.pkc" }));
    const raw = new RawHost(hub, inv, "ng2");
    const errors: string[] = [];
    const guest = makeGuest(hub, "ng2", inv, "g1", { onError: (e) => errors.push((e as P2pError).kind) });
    await settle(10);
    expect(raw.joins()).toHaveLength(1);

    // Somebody else's reply, without a request id: ignored.
    await raw.reply("join-reject", { reason: "session-full" }, null, { fromPeerId: "intruder" });
    await settle(10);
    expect(guest.status).toBe("connecting");
    expect(errors).toEqual([]);

    // The host's own, without a request id: counts.
    await raw.reply("join-reject", { reason: "session-full" }, null);
    await settle(10);
    expect(errors).toEqual(["session-full"]);
    void guest;
  });

  it("against a current host (invite has v), a reply without requestId is still ignored", async () => {
    const hub = new MemorySignallingHub();
    const inv = makeInvite({ game: "cards", maxPlayers: 4, mode: "group", packId: "Games/Cards.pkc" });
    const raw = new RawHost(hub, inv, "ng3");
    const errors: string[] = [];
    const guest = makeGuest(hub, "ng3", inv, "g1", { onError: (e) => errors.push((e as P2pError).kind) });
    await settle(10);
    await raw.reply("join-reject", { reason: "session-full" }, null);
    await settle(10);
    expect(guest.status).toBe("connecting");
    expect(errors).toEqual([]);
    guest.close();
  });

  it("a chess guest toward an invite without v still fails with version-mismatch", async () => {
    const hub = new MemorySignallingHub();
    const host = makeHost(hub, "ng4");
    const errors: string[] = [];
    const guest = makeGuest(hub, "ng4", withoutV(host.createInvite()), "g1", {
      onError: (e) => errors.push((e as P2pError).kind),
    });
    await settle(100);
    expect(errors).toEqual(["version-mismatch"]);
    expect(guest.status).toBe("error");
    host.close();
  });
});

// --- RV-E1: export with one old and one new card guest ---------------------------------------------------------

describe("RV-E1: saved state leaves old guests out, and resume accepts it", () => {
  it("only the new guest is in seats", async () => {
    const hub = new MemorySignallingHub();
    const host = cardsHost(hub, "e1");
    const invite = host.createInvite();
    const { guest: old } = v1Guest(hub, "e1", invite, "old");
    await settle(1_000);
    const fresh = makeGuest(hub, "e1", invite, "new");
    await settle(1_000);
    expect(ids(host)).toEqual(["host-1", "old", "new"]);

    const state = host.exportHostState()!;
    expect(state.seats.map((s) => s.peerId)).toEqual(["new"]);
    expect(JSON.parse(JSON.stringify(state))).toEqual(state);
    host.close();
    old.close();
    fresh.close();
    resetMemoryTransports();

    const host2 = createHostWithRules(
      {
        packId: state.packId,
        game: state.game,
        maxPlayers: state.maxPlayers,
        displayName: "Host",
        signalling: hub.createAdapter(state.peerId),
        peerId: state.peerId,
        transportKind: "memory",
        memoryHubId: "e1",
        resume: state,
      },
      createCardsRules(),
    );
    expect(host2.status).toBe("reconnecting");
    expect(ids(host2)).toEqual(["host-1", "new"]);
    host2.close();
  });
});

// --- Task 18: generic sessions with old peers -----------------------------------------

describe("task 18: a new guest on an old host", () => {
  it("plays, sends no IDs and no history request, and its list is incomplete", async () => {
    const hub = new MemorySignallingHub();
    // An old host: its invite has no features, and its echoes carry no numbers.
    const inv = makeInvite({ game: "cards", mode: "group", maxPlayers: 4, packId: "Games/Cards.pkc" });
    const raw = new RawHost(hub, inv, "t18a");
    const got: unknown[] = [];
    const guest = makeGuest(hub, "t18a", inv, "g1", { onPeerAction: (a) => got.push(a) });
    await settle(10);
    raw.reply("join-ok", { hostPeerId: "host-1" });
    raw.connect();
    await settle(300);
    raw.welcome();
    await settle(50);
    raw.messages.length = 0;

    raw.send("action", { action: { o: 1 } }); // an old echo: no number
    await settle(10);
    expect(got).toEqual([{ o: 1 }]);

    guest.sendAction({ x: 1 });
    await settle(10);
    const sent = raw.messages.map((m) => decodeEnvelope(m));
    expect(sent.filter((e) => e.type === "action").map((e) => e.payload)).toEqual([
      { action: { x: 1 } },
    ]);
    expect(sent.some((e) => e.type === "history-request")).toBe(false);
    expect((asTestSession(guest) as unknown as { histComplete: boolean }).histComplete).toBe(false);
    guest.close();
  });
});

describe("task 18: an old guest on a new generic host", () => {
  it("plays, its heartbeat is stored with no ID, and the list stays incomplete for good", async () => {
    const hub = new MemorySignallingHub();
    const host = cardsHost(hub, "t18b");
    const invite = host.createInvite();
    // The old guest: the same stripped harness as above, with no features either.
    const { guest: old } = v1Guest(hub, "t18b", { ...invite, features: undefined }, "old");
    await settle(1_000);
    expect(old.status).toBe("connected");

    old.sendAction({ beat: 1 }); // an old guest cannot mark it transient
    await settle(50);
    expect(host.getActions()).toEqual([{ n: 1, fromPeerId: "old", action: { beat: 1 } }]);
    expect(host.exportHostState()!.actions!.map((a) => a.aid)).toEqual([null]);
    expect(host.exportHostState()!.actionsComplete).toBe(false);

    old.close(); // its seat is freed at once
    await settle(100);
    expect(ids(host)).toEqual(["host-1"]);
    expect(host.exportHostState()!.actionsComplete).toBe(false); // still incomplete
    host.close();
  });
});
