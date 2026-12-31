import { afterEach, describe, expect, it } from "vitest";
import {
  MemorySignallingHub,
  P2pError,
  createP2pHost,
  joinP2pSession,
  resetMemoryTransports,
  type CreateP2pHostOptions,
  type P2pSignalMessage,
} from "../../src/p2p/index.js";

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
async function waitFor(pred: () => boolean, ms = 3000, step = 15): Promise<void> {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > ms) throw new Error("waitFor timeout");
    await sleep(step);
  }
}

afterEach(() => {
  resetMemoryTransports();
});

function hostOpts(over: Partial<CreateP2pHostOptions> = {}): CreateP2pHostOptions {
  const hub = new MemorySignallingHub();
  return {
    packId: "Games/Chess.pkc",
    game: "chess",
    maxPlayers: 2,
    displayName: "Host",
    signalling: hub.createAdapter("host-1"),
    peerId: "host-1",
    transportKind: "memory",
    memoryHubId: "input",
    ...over,
  };
}

describe("4b-1: the player's own display name is cleaned", () => {
  it("host: trims and cuts to 64 characters", () => {
    const long = "  " + "h".repeat(100) + "  ";
    const host = createP2pHost(hostOpts({ displayName: long }));
    expect(host.players[0]!.displayName).toBe("h".repeat(64));
    host.close();
  });

  it("host: a short name is only trimmed", () => {
    const host = createP2pHost(hostOpts({ displayName: "  Ann  " }));
    expect(host.players[0]!.displayName).toBe("Ann");
    host.close();
  });

  it("guest: trims and cuts, and the join-request carries the cleaned name", async () => {
    const hub = new MemorySignallingHub();
    const host = createP2pHost(
      hostOpts({ signalling: hub.createAdapter("host-1"), memoryHubId: "input-g" }),
    );
    const inner = hub.createAdapter("guest-1");
    const sent: P2pSignalMessage[] = [];
    const guest = joinP2pSession({
      invite: host.createInvite(),
      displayName: "   " + "g".repeat(90),
      signalling: {
        sendSignal: (m) => {
          sent.push(m);
          return inner.sendSignal(m);
        },
        onSignal: inner.onSignal.bind(inner),
      },
      peerId: "guest-1",
      transportKind: "memory",
      memoryHubId: "input-g",
    });
    expect(guest.players[0]!.displayName).toBe("g".repeat(64));
    await waitFor(() => host.status === "connected" && guest.status === "connected");
    const req = sent.find(
      (m) => m.kind === "join-request" && (m.body as { ticket?: string }).ticket,
    );
    expect((req!.body as { displayName: string }).displayName).toHaveLength(64);
    // The host's player list holds the same cleaned name.
    expect(host.players.find((p) => p.peerId === "guest-1")!.displayName).toHaveLength(64);
    host.close();
    guest.close();
  });
});

describe("4b-2: createP2pHost refuses empty or over-long ids", () => {
  function kindOf(fn: () => unknown): P2pError {
    try {
      fn();
    } catch (e) {
      expect(e).toBeInstanceOf(P2pError);
      return e as P2pError;
    }
    throw new Error("expected createP2pHost to throw");
  }

  it.each([
    ["packId", { packId: "" }, /packId/],
    ["packId", { packId: "p".repeat(257) }, /packId/],
    ["peerId", { peerId: "" }, /peerId/],
    ["peerId", { peerId: "p".repeat(257) }, /peerId/],
    ["sessionId", { sessionId: "" }, /sessionId/],
    ["sessionId", { sessionId: "s".repeat(129) }, /sessionId/],
  ])("throws protocol for a bad %s", (_name, over, message) => {
    const err = kindOf(() => createP2pHost(hostOpts(over as Partial<CreateP2pHostOptions>)));
    expect(err.kind).toBe("protocol");
    expect(err.message).toMatch(message);
  });

  it("a bad id leaves no listener behind", () => {
    const hub = new MemorySignallingHub();
    let subscribed = 0;
    const inner = hub.createAdapter("host-1");
    const signalling = {
      sendSignal: inner.sendSignal.bind(inner),
      onSignal: (h: Parameters<typeof inner.onSignal>[0]) => {
        subscribed++;
        return inner.onSignal(h);
      },
    };
    kindOf(() => createP2pHost(hostOpts({ signalling, packId: "" })));
    expect(subscribed).toBe(0);
  });

  it("accepts ids at the limits", () => {
    const host = createP2pHost(
      hostOpts({
        packId: "p".repeat(256),
        peerId: "h".repeat(256),
        sessionId: "s".repeat(128),
      }),
    );
    expect(host.sessionId.length).toBeGreaterThan(0);
    host.close();
  });

  it("a host with a maximum-length packId can still seat a guest", async () => {
    const hub = new MemorySignallingHub();
    const packId = "p".repeat(256);
    const host = createP2pHost(
      hostOpts({ packId, signalling: hub.createAdapter("host-1"), memoryHubId: "input-max" }),
    );
    const guest = joinP2pSession({
      invite: host.createInvite(),
      displayName: "Guest",
      signalling: hub.createAdapter("guest-1"),
      peerId: "guest-1",
      transportKind: "memory",
      memoryHubId: "input-max",
    });
    await waitFor(() => host.status === "connected" && guest.status === "connected");
    host.close();
    guest.close();
  });
});
