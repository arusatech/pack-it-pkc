import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import {
  MemorySignallingHub,
  P2pError,
  asTestSession,
  createP2pHost,
  joinP2pSession,
  resetMemoryTransports,
  type P2pSession,
} from "../../src/p2p/index.js";
import { createCardsRules } from "../../src/p2p/rules-cards.js";
import { createChessRules } from "../../src/p2p/rules-chess.js";
import type { P2pRules } from "../../src/p2p/rules.js";
import { createHostWithRules, joinWithRules } from "../../src/p2p/session.js";
import { vanish } from "./helpers.js";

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

/** Test-only plug-in: a shared counter. No chess anywhere. */
function counterRules(): P2pRules {
  let value = 0;
  let hist: string[] = [];
  const label = (n: number) => (n > 0 ? `+${n}` : `${n}`);
  return {
    kind: "counter",
    wireType: "action",
    parse(payload) {
      return typeof payload === "object" && payload !== null
        ? { action: payload }
        : null;
    },
    toWire: (action) => action,
    apply(action) {
      const add = (action as { add?: unknown }).add;
      if (typeof add !== "number" || !Number.isInteger(add) || add === 0 || Math.abs(add) > 100) {
        return { ok: false, kind: "illegal-action", reason: "Bad add" };
      }
      value += add;
      hist.push(label(add));
      return {
        ok: true,
        echo: { add, value },
        event: { type: "action", action: { add } },
      };
    },
    applyEcho(echo) {
      const e = echo as { add?: number; value?: number };
      if (typeof e?.add !== "number" || typeof e.value !== "number") {
        return { kind: "ignored" };
      }
      if (e.value === value + e.add) {
        value = e.value;
        hist.push(label(e.add));
        return { kind: "applied", event: { type: "action", action: { add: e.add } } };
      }
      return e.value <= value ? { kind: "ignored" } : { kind: "gap" };
    },
    snapshot: () => ({ fen: String(value), moves: [...hist] }),
    load(state) {
      hist = [...state.moves];
      // A saved host state has no value, only the history: work it out from that.
      value = state.fen === "" ? hist.reduce((sum, h) => sum + Number(h), 0) : Number(state.fen) || 0;
    },
    position: () => String(value),
    history: () => [...hist],
  };
}

function counterPair(
  hub: MemorySignallingHub,
  hubId: string,
  extra: { limits?: object; maxPlayers?: number } = {},
) {
  const peerActions: { host: unknown[]; guest: unknown[] } = { host: [], guest: [] };
  const errors: Error[] = [];
  const host = createHostWithRules(
    {
      packId: "Games/Counter.pkc",
      game: "cards",
      maxPlayers: extra.maxPlayers ?? 2,
      displayName: "Host",
      signalling: hub.createAdapter("h"),
      peerId: "h",
      transportKind: "memory",
      memoryHubId: hubId,
      onEvent: {
        onPeerAction: (a) => peerActions.host.push(a),
        onError: (e) => errors.push(e),
      },
    },
    counterRules(),
    extra.limits,
  );
  const join = (
    invite: ReturnType<P2pSession["createInvite"]>,
    id = "g",
    limits?: Parameters<typeof joinWithRules>[2],
  ) =>
    joinWithRules(
      {
        invite,
        displayName: "Guest",
        signalling: hub.createAdapter(id),
        peerId: id,
        transportKind: "memory",
        memoryHubId: hubId,
        onEvent: { onPeerAction: (a) => peerActions.guest.push(a) },
      },
      counterRules(),
      limits,
    );
  return { host, join, peerActions, errors };
}

describe("RV-F1: a non-chess plug-in works through join and action", () => {
  it("joins, sends actions both ways, and both sides agree", async () => {
    const hub = new MemorySignallingHub();
    const { host, join, peerActions } = counterPair(hub, "ctr1");
    const guest = join(host.createInvite());
    await waitFor(() => host.status === "connected" && guest.status === "connected");

    host.sendAction({ add: 2 });
    await waitFor(() => guest.getFen() === "2");
    guest.sendAction({ add: 3 });
    await waitFor(() => host.getFen() === "5" && guest.getFen() === "5");

    expect(host.getMoves()).toEqual(["+2", "+3"]);
    expect(guest.getMoves()).toEqual(["+2", "+3"]);
    expect(peerActions.host).toEqual([{ add: 3 }]);
    expect(peerActions.guest).toEqual([{ add: 2 }, { add: 3 }]);
    host.close();
    guest.close();
  });

  it("refuses a bad action and keeps the value", async () => {
    const hub = new MemorySignallingHub();
    const { host, join, errors } = counterPair(hub, "ctr2");
    const guest = join(host.createInvite());
    await waitFor(() => host.status === "connected" && guest.status === "connected");

    let thrown: unknown;
    try {
      host.sendAction({ add: "x" });
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(P2pError);
    expect((thrown as P2pError).kind).toBe("illegal-action");
    guest.sendAction({ add: 1000 });
    await waitFor(() => errors.length > 0);
    expect(host.getFen()).toBe("0");
    expect(guest.getFen()).toBe("0");
    host.close();
    guest.close();
  });

  it("welcome and sync carry the plug-in snapshot", async () => {
    const hub = new MemorySignallingHub();
    const { host } = counterPair(hub, "ctr3");
    const syncs: { fen: string; moves: string[] }[] = [];
    const invite = host.createInvite();
    const guest = joinWithRules(
      {
        invite,
        displayName: "Guest",
        signalling: hub.createAdapter("g"),
        peerId: "g",
        transportKind: "memory",
        memoryHubId: "ctr3",
        onEvent: { onSync: (s) => syncs.push(s) },
      },
      counterRules(),
    );
    await waitFor(() => host.status === "connected" && guest.status === "connected");
    expect(syncs[0]).toEqual({ fen: "0", moves: [] }); // from the welcome
    host.sendAction({ add: 2 });
    await waitFor(() => guest.getFen() === "2");
    const before = syncs.length; // the guest also syncs once by itself after joining
    guest.requestSync();
    await waitFor(() => syncs.length > before);
    expect(syncs.at(-1)).toEqual({ fen: "2", moves: ["+2"] });
    host.close();
    guest.close();
  });
  it("a non-chess plug-in reconnects: the value is kept and play goes on", async () => {
    const hub = new MemorySignallingHub();
    const { host, join } = counterPair(hub, "ctr6");
    const guest = join(host.createInvite(), "g", { reconnectRetryMs: 50 });
    await waitFor(() => host.status === "connected" && guest.status === "connected");
    host.sendAction({ add: 2 });
    await waitFor(() => guest.getFen() === "2");
    guest.sendAction({ add: 3 });
    await waitFor(() => host.getFen() === "5" && guest.getFen() === "5");

    asTestSession(guest).killPeerChannelForTests(); // the guest drops and comes back
    expect(guest.status).toBe("reconnecting");
    await waitFor(() => guest.status === "connected");
    expect(guest.getFen()).toBe("5");
    expect(guest.getMoves()).toEqual(["+2", "+3"]);
    expect(host.getFen()).toBe("5");

    guest.sendAction({ add: 1 });
    await waitFor(() => host.getFen() === "6" && guest.getFen() === "6");
    host.sendAction({ add: -2 });
    await waitFor(() => host.getFen() === "4" && guest.getFen() === "4");
    expect(guest.getMoves()).toEqual(["+2", "+3", "+1", "-2"]);
    host.close();
    guest.close();
  });

  it("a non-chess plug-in survives a host restart: export, resume, guest reconnects", async () => {
    const hub = new MemorySignallingHub();
    const { host, join } = counterPair(hub, "ctr7");
    const guest = join(host.createInvite(), "g", { reconnectRetryMs: 50 });
    await waitFor(() => host.status === "connected" && guest.status === "connected");
    host.sendAction({ add: 2 });
    await waitFor(() => guest.getFen() === "2");
    guest.sendAction({ add: 3 });
    await waitFor(() => host.getFen() === "5" && guest.getFen() === "5");

    const state = host.exportHostState()!;
    expect(state.moves).toEqual(["+2", "+3"]);
    vanish(host); // the host app is killed
    const host2 = createHostWithRules(
      {
        packId: state.packId,
        game: state.game,
        maxPlayers: state.maxPlayers,
        displayName: "Host",
        signalling: hub.createAdapter("h"),
        peerId: "h",
        transportKind: "memory",
        memoryHubId: "ctr7",
        resume: state,
      },
      counterRules(),
    );
    expect(host2.getFen()).toBe("5");
    expect(host2.sessionId).toBe(host.sessionId);
    await waitFor(() => host2.status === "connected" && guest.status === "connected");
    expect(guest.getFen()).toBe("5");

    guest.sendAction({ add: 1 });
    await waitFor(() => host2.getFen() === "6" && guest.getFen() === "6");
    host2.sendAction({ add: -2 });
    await waitFor(() => host2.getFen() === "4" && guest.getFen() === "4");
    expect(guest.getMoves()).toEqual(["+2", "+3", "+1", "-2"]);
    host2.close();
    guest.close();
  });
  it("sendMove is refused when the plug-in has no moves", async () => {
    const hub = new MemorySignallingHub();
    const { host } = counterPair(hub, "ctr4");
    expect(() => host.sendMove("e4")).toThrow(P2pError);
    host.close();
  });

  it("the internal factory merges limits over the defaults", () => {
    const hub = new MemorySignallingHub();
    const { host } = counterPair(hub, "ctr5", { limits: { inviteTtlMs: 5000 } });
    const invite = host.createInvite();
    const ttl = invite.expiresAt - Date.now();
    expect(ttl).toBeGreaterThan(4000);
    expect(ttl).toBeLessThanOrEqual(5000);
    host.close();
  });
});

describe("RV-F2: the core has no chess in it", () => {
  it("session-core.ts does not import chess.js, chess-sync or rules-chess", () => {
    const src = readFileSync(
      new URL("../../src/p2p/session-core.ts", import.meta.url),
      "utf8",
    );
    expect(src).not.toMatch(/chess\.js/);
    expect(src).not.toMatch(/chess-sync/);
    expect(src).not.toMatch(/rules-chess/);
    expect(src).not.toMatch(/ChessSyncEngine/);
  });
});

describe("RV-F4: cards keep today's behaviour", () => {
  it("getFen and getMoves on a cards session are empty and do not throw", async () => {
    const hub = new MemorySignallingHub();
    const host = createP2pHost({
      packId: "Games/Cards.pkc",
      game: "cards",
      maxPlayers: 2,
      displayName: "Host",
      signalling: hub.createAdapter("h"),
      peerId: "h",
      transportKind: "memory",
      memoryHubId: "cards1",
    });
    const guest = joinP2pSession({
      invite: host.createInvite(),
      displayName: "Guest",
      signalling: hub.createAdapter("g"),
      peerId: "g",
      transportKind: "memory",
      memoryHubId: "cards1",
    });
    await waitFor(() => host.status === "connected" && guest.status === "connected");
    expect(host.getFen()).toBe("");
    expect(host.getMoves()).toEqual([]);
    expect(guest.getFen()).toBe("");
    expect(guest.getMoves()).toEqual([]);
    host.close();
    guest.close();
  });

  it("an empty action is refused with illegal-action", async () => {
    const hub = new MemorySignallingHub();
    const host = createP2pHost({
      packId: "Games/Cards.pkc",
      game: "cards",
      maxPlayers: 2,
      displayName: "Host",
      signalling: hub.createAdapter("h"),
      peerId: "h",
      transportKind: "memory",
      memoryHubId: "cards2",
    });
    const guest = joinP2pSession({
      invite: host.createInvite(),
      displayName: "Guest",
      signalling: hub.createAdapter("g"),
      peerId: "g",
      transportKind: "memory",
      memoryHubId: "cards2",
    });
    await waitFor(() => guest.status === "connected");
    try {
      host.sendAction(undefined);
      throw new Error("should have thrown");
    } catch (e) {
      expect((e as P2pError).kind).toBe("illegal-action");
    }
    host.close();
    guest.close();
  });
});

describe("chess plug-in", () => {
  it("is a two-player move game", () => {
    const r = createChessRules();
    expect(r.kind).toBe("chess");
    expect(r.wireType).toBe("move");
    expect(r.fixedPlayers).toBe(2);
  });

  it("applies a move for the right seat and reports detail", () => {
    const r = createChessRules();
    const res = r.apply({ san: "e4" }, 0);
    expect(res).toMatchObject({
      ok: true,
      echo: { san: "e4" },
      event: { type: "move", san: "e4", detail: { from: "e2", to: "e4", ply: 1 } },
    });
    expect(r.position()).toContain("4P3");
    expect(r.history()).toEqual(["e4"]);
  });

  it("refuses out of turn, illegal and unknown seats without changing the position", () => {
    const r = createChessRules();
    const start = r.position();
    expect(r.apply({ san: "e4" }, 1)).toEqual({
      ok: false,
      kind: "illegal-move",
      reason: "Move out of turn",
    });
    expect(r.apply({ san: "e5" }, 0).ok).toBe(false);
    expect(r.apply({ san: "e4" }, -1).ok).toBe(false);
    expect(r.position()).toBe(start);
    expect(r.history()).toEqual([]);
  });

  it("parses a wire payload and refuses garbage", () => {
    const r = createChessRules();
    expect(r.parse({ san: "e4" })).toEqual({ action: { san: "e4" } });
    expect(r.parse({ nope: 1 })).toBeNull();
    expect(r.parse(null)).toBeNull();
  });

  it("echoes an accepted move with squares and ply", () => {
    const r = createChessRules();
    expect(r.apply({ san: "e4" }, 0)).toMatchObject({
      ok: true,
      echo: { san: "e4", from: "e2", to: "e4", ply: 1 },
    });
    expect(r.apply({ from: "e7", to: "e5" }, 1)).toMatchObject({
      ok: true,
      echo: { san: "e5", from: "e7", to: "e5", ply: 2 },
      event: { type: "move", san: "e5", detail: { from: "e7", to: "e5", ply: 2 } },
    });
  });

  it("applies an echoed move on a guest and ignores garbage", () => {
    const r = createChessRules();
    expect(r.applyEcho({ san: "e4", from: "e2", to: "e4", ply: 1 })).toEqual({
      kind: "applied",
      event: { type: "move", san: "e4", detail: { from: "e2", to: "e4", ply: 1 } },
    });
    expect(r.history()).toEqual(["e4"]);
    expect(r.applyEcho({ nope: 1 })).toEqual({ kind: "ignored" });
    expect(r.applyEcho({ san: "e5" })).toEqual({ kind: "ignored" }); // old format: no ply
    expect(r.applyEcho(null)).toEqual({ kind: "ignored" });
    expect(() => r.applyEcho({ san: "e4", from: "e2", to: "e4", ply: 2 })).toThrow(P2pError); // black to move
    expect(r.history()).toEqual(["e4"]);
  });

  it("an echo that repeats a move is ignored, one that skips ahead is a gap", () => {
    const r = createChessRules();
    r.applyEcho({ san: "e4", from: "e2", to: "e4", ply: 1 });
    expect(r.applyEcho({ san: "e4", from: "e2", to: "e4", ply: 1 })).toEqual({ kind: "ignored" });
    expect(r.applyEcho({ san: "Nf3", from: "g1", to: "f3", ply: 5 })).toEqual({ kind: "gap" });
    expect(r.history()).toEqual(["e4"]);
    expect(r.applyEcho({ san: "e5", from: "e7", to: "e5", ply: 2 })).toMatchObject({
      kind: "applied",
    });
  });

  it("the event shows the engine's squares, not the echo's", () => {
    const r = createChessRules();
    expect(r.applyEcho({ san: "e4", from: "a2", to: "a4", ply: 1 })).toMatchObject({
      kind: "applied",
      event: { detail: { from: "e2", to: "e4", ply: 1 } },
    });
  });

  it("snapshot and load round trip", () => {
    const a = createChessRules();
    a.apply({ san: "e4" }, 0);
    a.apply({ san: "e5" }, 1);
    const b = createChessRules();
    b.load(a.snapshot());
    expect(b.position()).toBe(a.position());
    expect(b.history()).toEqual(["e4", "e5"]);
  });

  it("turns sendMove input into an action", () => {
    const r = createChessRules();
    expect(r.fromMoveInput?.("Nf3")).toEqual({ san: "Nf3" });
    expect(r.fromMoveInput?.({ from: "g1", to: "f3" })).toEqual({ from: "g1", to: "f3" });
    expect(r.fromMoveInput?.({ from: "a7", to: "a8", promotion: "q" })).toEqual({
      from: "a7",
      to: "a8",
      promotion: "q",
    });
    expect(r.toWire({ san: "Nf3" })).toEqual({ san: "Nf3" });
  });

  it("refuses sendMove input of the wrong shape", () => {
    const r = createChessRules();
    for (const bad of [{ from: "e9", to: "e4" }, { from: "a7", to: "a8", promotion: "k" }, 5, null, {}, []]) {
      expect(() => r.fromMoveInput?.(bad)).toThrow(P2pError);
    }
  });
});

describe("cards plug-in", () => {
  it("is a pass-through action game with an empty snapshot", () => {
    const r = createCardsRules();
    expect(r.kind).toBe("cards");
    expect(r.wireType).toBe("action");
    expect(r.fixedPlayers).toBeUndefined();
    expect(r.snapshot()).toEqual({ fen: "", moves: [] });
    expect(r.position()).toBe("");
    expect(r.history()).toEqual([]);
  });

  it("accepts any defined action and refuses an undefined one", () => {
    const r = createCardsRules();
    expect(r.apply("deal", 0)).toEqual({
      ok: true,
      echo: { action: "deal" },
      event: { type: "action", action: "deal" },
    });
    expect(r.apply(undefined, 0)).toEqual({
      ok: false,
      kind: "illegal-action",
      reason: "Empty action",
    });
  });

  it("wraps and unwraps actions on the wire", () => {
    const r = createCardsRules();
    expect(r.toWire("deal")).toEqual({ action: "deal" });
    expect(r.parse({ action: "deal" })).toEqual({ action: "deal" });
    expect(r.applyEcho({ action: "deal" })).toEqual({
      kind: "applied",
      event: { type: "action", action: "deal" },
    });
  });

  it("loading a snapshot is a no-op", () => {
    const r = createCardsRules();
    r.load({ fen: "start", moves: ["x"] });
    expect(r.snapshot()).toEqual({ fen: "", moves: [] });
  });
});
