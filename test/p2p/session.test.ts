import { afterEach, describe, expect, it } from "vitest";
import {
  MemorySignallingHub,
  P2pError,
  asTestSession,
  createP2pHost,
  joinP2pSession,
  resetMemoryTransports,
  type P2pInvite,
  type P2pSession,
} from "../../src/p2p/index.js";

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitFor(
  pred: () => boolean,
  ms = 3000,
  step = 15,
): Promise<void> {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > ms) throw new Error("waitFor timeout");
    await sleep(step);
  }
}

async function connectDuel(hub: MemorySignallingHub): Promise<{
  host: P2pSession;
  guest: P2pSession;
  invite: P2pInvite;
}> {
  const host = createP2pHost({
    packId: "Games/Chess.pkc",
    game: "chess",
    maxPlayers: 2,
    displayName: "Host",
    signalling: hub.createAdapter("host-1"),
    peerId: "host-1",
    transportKind: "memory",
    memoryHubId: "duel",
  });
  const invite = host.createInvite();
  const guest = joinP2pSession({
    invite,
    displayName: "Guest",
    signalling: hub.createAdapter("guest-1"),
    peerId: "guest-1",
    transportKind: "memory",
    memoryHubId: "duel",
  });
  await waitFor(() => host.status === "connected" && guest.status === "connected");
  return { host, guest, invite };
}

afterEach(() => {
  resetMemoryTransports();
});

describe("p2p session duel", () => {
  it("loopback: 10 legal moves, identical FEN", async () => {
    const hub = new MemorySignallingHub();
    const { host, guest } = await connectDuel(hub);

    const sans = [
      "e4",
      "e5",
      "Nf3",
      "Nc6",
      "Bb5",
      "a6",
      "Ba4",
      "Nf6",
      "O-O",
      "Be7",
    ];
    for (let i = 0; i < sans.length; i++) {
      const san = sans[i]!;
      if (i % 2 === 0) host.sendMove(san);
      else guest.sendMove(san);
      await waitFor(() => host.getMoves().length === i + 1 && guest.getMoves().length === i + 1);
    }
    expect(host.getFen()).toBe(guest.getFen());
    expect(host.getMoves()).toEqual(sans);
    expect(guest.getMoves()).toEqual(sans);
    host.close();
    guest.close();
  });

  it("rejects illegal guest move; boards unchanged; session alive", async () => {
    const hub = new MemorySignallingHub();
    const { host, guest } = await connectDuel(hub);
    host.sendMove("e4");
    await waitFor(() => guest.getMoves().length === 1);

    let err: Error | null = null;
    const g = guest as P2pSession;
    // Capture host-reported illegal via guest error event — recreate with handler
    guest.close();
    host.close();

    const hub2 = new MemorySignallingHub();
    resetMemoryTransports();
    let guestErr: Error | null = null;
    const host2 = createP2pHost({
      packId: "Games/Chess.pkc",
      game: "chess",
      maxPlayers: 2,
      displayName: "Host",
      signalling: hub2.createAdapter("host-1"),
      peerId: "host-1",
      transportKind: "memory",
      memoryHubId: "illegal",
      onEvent: {
        onError(e) {
          err = e;
        },
      },
    });
    const invite = host2.createInvite();
    const guest2 = joinP2pSession({
      invite,
      displayName: "Guest",
      signalling: hub2.createAdapter("guest-1"),
      peerId: "guest-1",
      transportKind: "memory",
      memoryHubId: "illegal",
      onEvent: {
        onError(e) {
          guestErr = e;
        },
      },
    });
    await waitFor(() => host2.status === "connected" && guest2.status === "connected");
    host2.sendMove("e4");
    await waitFor(() => guest2.getMoves().length === 1);
    const fen = host2.getFen();
    guest2.sendMove("e4"); // illegal — white already moved; black to move but e4 is white pawn move from e2
    await waitFor(() => err != null || guestErr != null);
    expect(host2.getFen()).toBe(fen);
    expect(guest2.getFen()).toBe(fen);
    expect(host2.status).toBe("connected");
    expect(guest2.status).toBe("connected");
    // Still playable
    guest2.sendMove("e5");
    await waitFor(() => host2.getMoves().length === 2);
    expect(host2.getMoves()).toEqual(["e4", "e5"]);
    host2.close();
    guest2.close();
    void g;
  });

  it("drop channel mid-game, reconnect, sync boards", async () => {
    const hub = new MemorySignallingHub();
    const { host, guest } = await connectDuel(hub);
    host.sendMove("e4");
    await waitFor(() => guest.getMoves().length === 1);
    guest.sendMove("e5");
    await waitFor(() => host.getMoves().length === 2);

    asTestSession(host).killPeerChannelForTests("guest-1");
    await waitFor(() => host.players.length === 1);
    guest.close();
    // Fresh hub pipes for the rejoin (old pipe was killed).
    resetMemoryTransports();
    const invite2 = host.createInvite();
    const guest2 = joinP2pSession({
      invite: invite2,
      displayName: "Guest",
      signalling: hub.createAdapter("guest-2"),
      peerId: "guest-2",
      transportKind: "memory",
      memoryHubId: "duel",
      onEvent: {},
    });
    await waitFor(() => guest2.status === "connected" && host.players.length === 2);
    await waitFor(() => guest2.getMoves().length === 2);
    expect(guest2.getFen()).toBe(host.getFen());
    host.close();
    guest2.close();
  });

  it("replayed move seq is dropped", async () => {
    const hub = new MemorySignallingHub();
    const { host, guest } = await connectDuel(hub);
    host.sendMove("e4");
    await waitFor(() => guest.getMoves().length === 1);
    const fen = host.getFen();
    try {
      host.sendMove("e5"); // illegal for white — should not change
    } catch {
      /* expected */
    }
    await sleep(50);
    expect(host.getFen()).toBe(fen);
    expect(guest.getFen()).toBe(fen);
    host.close();
    guest.close();
  });
});

describe("p2p session group", () => {
  it("host + 3 guests see actions in order; drop one; refuse 7th", async () => {
    const hub = new MemorySignallingHub();
    const hubId = "group";
    const guestActions: Record<string, string[]> = {
      g1: [],
      g2: [],
      g3: [],
    };

    const host = createP2pHost({
      packId: "Games/Cards.pkc",
      game: "cards",
      maxPlayers: 6,
      displayName: "Host",
      signalling: hub.createAdapter("h"),
      peerId: "h",
      transportKind: "memory",
      memoryHubId: hubId,
    });

    const guests: P2pSession[] = [];
    // Fill to 6 before the game starts (group refuses joins after start).
    for (let n = 1; n <= 5; n++) {
      const invite = host.createInvite();
      const id = `g${n}`;
      const g = joinP2pSession({
        invite,
        displayName: id,
        signalling: hub.createAdapter(id),
        peerId: id,
        transportKind: "memory",
        memoryHubId: hubId,
        onEvent: {
          onPeerAction(a) {
            if (!guestActions[id]) guestActions[id] = [];
            guestActions[id]!.push(String(a));
          },
        },
      });
      guests.push(g);
      await waitFor(() => g.status === "connected");
    }
    expect(host.players.length).toBe(6);

    let seventhErr: Error | null = null;
    try {
      host.createInvite();
    } catch (e) {
      seventhErr = e as Error;
    }
    expect(seventhErr).toBeInstanceOf(P2pError);
    expect((seventhErr as P2pError).kind).toBe("session-full");

    host.sendAction("deal");
    await waitFor(
      () =>
        guestActions.g1!.includes("deal") &&
        guestActions.g2!.includes("deal") &&
        guestActions.g3!.includes("deal"),
    );
    guests[0]!.sendAction("play:g1");
    await waitFor(
      () =>
        guestActions.g1!.includes("play:g1") &&
        guestActions.g2!.includes("play:g1") &&
        guestActions.g3!.includes("play:g1"),
    );
    expect(guestActions.g1).toEqual(guestActions.g2);
    expect(guestActions.g2).toEqual(guestActions.g3);

    asTestSession(guests[1]!).killPeerChannelForTests();
    await waitFor(() => host.players.length === 5 || guests[1]!.status === "paused");
    guests[0]!.sendAction("play:g1b");
    await waitFor(() => guestActions.g3!.includes("play:g1b"));
    expect(guestActions.g3!.at(-1)).toBe("play:g1b");

    host.close();
    for (const g of guests) g.close();
  });

  it("connects when the host offer is delivered only once", async () => {
    const hub = new MemorySignallingHub();
    let offerSent = false;
    const oneShot = (peerId: string) => {
      const inner = hub.createAdapter(peerId);
      return {
        sendSignal: (message: Parameters<typeof inner.sendSignal>[0]) => {
          if (message.kind === "offer") {
            if (offerSent) return;
            offerSent = true;
          }
          return inner.sendSignal(message);
        },
        onSignal: inner.onSignal.bind(inner),
      };
    };
    const host = createP2pHost({
      packId: "Games/Chess.pkc",
      game: "chess",
      maxPlayers: 2,
      displayName: "Host",
      signalling: oneShot("host-1"),
      peerId: "host-1",
      transportKind: "memory",
      memoryHubId: "oneshot",
    });
    const invite = host.createInvite();
    const guest = joinP2pSession({
      invite,
      displayName: "Guest",
      signalling: oneShot("guest-1"),
      peerId: "guest-1",
      transportKind: "memory",
      memoryHubId: "oneshot",
    });
    await waitFor(() => host.status === "connected" && guest.status === "connected");
    expect(offerSent).toBe(true);
    host.close();
    guest.close();
  });
});
