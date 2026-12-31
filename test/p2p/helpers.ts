import { vi } from "vitest";
import {
  MemorySignallingHub,
  createTransport,
  decodeEnvelope,
  encodeEnvelope,
  type P2pInvite,
  type P2pSession,
  type P2pSessionEvents,
  type P2pSignalKind,
  type P2pSignalMessage,
  type P2pTransport,
} from "../../src/p2p/index.js";
import type { P2pLimits } from "../../src/p2p/defaults.js";
import { createCardsRules } from "../../src/p2p/rules-cards.js";
import { createChessRules } from "../../src/p2p/rules-chess.js";
import { createHostWithRules, joinWithRules } from "../../src/p2p/session.js";

/** Shared helpers for the join tests. Use with fake timers. */
export const settle = (ms: number) => vi.advanceTimersByTimeAsync(ms);
export const rid = (n: number) => n.toString(16).padStart(16, "0");
// --- helpers ---------------------------------------------------------------------

export type HostOver = {
  game?: "chess" | "cards";
  maxPlayers?: number;
  limits?: Partial<P2pLimits>;
  events?: P2pSessionEvents;
  inviteTtlMs?: number;
};

export function makeHost(hub: MemorySignallingHub, hubId: string, over: HostOver = {}): P2pSession {
  const game = over.game ?? "chess";
  return createHostWithRules(
    {
      packId: game === "chess" ? "Games/Chess.pkc" : "Games/Cards.pkc",
      game,
      maxPlayers: over.maxPlayers ?? 2,
      displayName: "Host",
      signalling: hub.createAdapter("host-1"),
      peerId: "host-1",
      transportKind: "memory",
      memoryHubId: hubId,
      onEvent: over.events,
      inviteTtlMs: over.inviteTtlMs,
    },
    game === "chess" ? createChessRules() : createCardsRules(),
    over.limits,
  );
}

export function makeGuest(
  hub: MemorySignallingHub,
  hubId: string,
  invite: P2pInvite,
  id: string,
  events?: P2pSessionEvents,
  wrap?: (m: P2pSignalMessage) => void,
): P2pSession {
  const inner = hub.createAdapter(id);
  return joinWithRules(
    {
      invite,
      displayName: id,
      signalling: {
        sendSignal: (m) => {
          wrap?.(m);
          return inner.sendSignal(m);
        },
        onSignal: inner.onSignal.bind(inner),
      },
      peerId: id,
      transportKind: "memory",
      memoryHubId: hubId,
      onEvent: events,
    },
    invite.game === "chess" ? createChessRules() : createCardsRules(),
  );
}

/** A guest that speaks signals by hand, and optionally owns a bare transport. */
export class RawGuest {
  adapter;
  received: P2pSignalMessage[] = [];
  messages: string[] = [];
  t: P2pTransport | null = null;
  /** Next sequence number for envelopes this guest sends. */
  seq = 1;
  constructor(
    hub: MemorySignallingHub,
    readonly id: string,
  ) {
    this.adapter = hub.createAdapter(id);
    this.adapter.onSignal((m) => this.received.push(m));
  }
  of(kind: P2pSignalKind): P2pSignalMessage[] {
    return this.received.filter((m) => m.kind === kind);
  }
  join(invite: P2pInvite, over: Record<string, unknown> = {}): void | Promise<void> {
    return this.adapter.sendSignal({
      kind: "join-request",
      sessionId: invite.sessionId,
      fromPeerId: this.id,
      toPeerId: invite.hostPeerId,
      body: {
        ticket: invite.ticket,
        displayName: this.id,
        fingerprint: invite.fingerprint,
        v: 2,
        ...over,
      },
    });
  }
  sendRaw(invite: P2pInvite, body: unknown, fromPeerId = this.id): void | Promise<void> {
    return this.adapter.sendSignal({
      kind: "join-request",
      sessionId: invite.sessionId,
      fromPeerId,
      toPeerId: invite.hostPeerId,
      body,
    });
  }
  arm(invite: P2pInvite, hubId: string, requestId?: string, legacy = false): void {
    this.t = createTransport({
      localPeerId: this.id,
      sessionId: invite.sessionId,
      signalling: this.adapter,
      kind: "memory",
      memoryHubId: hubId,
      legacyIds: legacy,
    });
    this.t.onMessage((m) => this.messages.push(m));
    this.t.armGuest(invite.hostPeerId, { requestId });
  }
  hello(invite: P2pInvite, seq = 1): void {
    this.seq = seq + 1;
    this.t!.send(
      encodeEnvelope({
        type: "hello",
        sessionId: invite.sessionId,
        seq,
        gameId: invite.packId,
        fromPeerId: this.id,
        payload: { displayName: this.id },
      }),
    );
  }
  /** Send one envelope to the host. `over` replaces any field, for bad messages. */
  sendEnv(
    invite: P2pInvite,
    type: string,
    payload?: unknown,
    over: { sessionId?: string; gameId?: string; fromPeerId?: string; seq?: number } = {},
  ): void {
    const env = {
      type,
      sessionId: over.sessionId ?? invite.sessionId,
      seq: over.seq ?? this.seq++,
      gameId: over.gameId ?? invite.packId,
      fromPeerId: over.fromPeerId ?? this.id,
      ...(payload === undefined ? {} : { payload }),
    };
    this.t!.send(JSON.stringify(env));
  }

  /** Send text that is not a valid envelope. */
  sendText(raw: string): void {
    this.t!.send(raw);
  }

  types(): string[] {
    return this.messages.map((m) => decodeEnvelope(m).type);
  }

  /** Ask the host to let this guest back in. */
  reconnect(invite: P2pInvite, token: string, requestId: string): void | Promise<void> {
    return this.adapter.sendSignal({
      kind: "reconnect",
      sessionId: invite.sessionId,
      fromPeerId: this.id,
      toPeerId: invite.hostPeerId,
      body: { token, requestId },
    });
  }

  welcome(): { payload: Record<string, unknown> } | undefined {
    for (const m of this.messages) {
      const env = decodeEnvelope(m);
      if (env.type === "welcome") return { payload: env.payload as Record<string, unknown> };
    }
    return undefined;
  }
}

/** A raw guest with a transport that completes the join, including hello. */
export async function seatRaw(
  hub: MemorySignallingHub,
  hubId: string,
  invite: P2pInvite,
  id: string,
  n: number,
  over: Record<string, unknown> = {},
): Promise<RawGuest> {
  const g = new RawGuest(hub, id);
  const requestId = rid(n);
  g.arm(invite, hubId, requestId);
  await g.join(invite, { requestId, ...over });
  await settle(300);
  g.hello(invite);
  await settle(300);
  return g;
}

export const ids = (s: P2pSession) => s.players.map((p) => p.peerId);

/** The rejoin token a RawHost puts in its welcome. */
export const RAW_HOST_TOKEN = "0123456789abcdef0123456789abcdef";

/** A guest whose app reloaded: it has a token instead of a ticket. */
export function makeRejoinGuest(
  hub: MemorySignallingHub,
  hubId: string,
  invite: P2pInvite,
  id: string,
  token: string,
  events?: P2pSessionEvents,
  limits?: Partial<P2pLimits>,
): P2pSession {
  return joinWithRules(
    {
      invite,
      displayName: id,
      signalling: hub.createAdapter(id),
      peerId: id,
      transportKind: "memory",
      memoryHubId: hubId,
      rejoinToken: token,
      onEvent: events,
    },
    invite.game === "chess" ? createChessRules() : createCardsRules(),
    limits,
  );
}

/** The app is killed: timers stop, no bye is sent. */
export function vanish(session: P2pSession): void {
  const s = session as unknown as { closed: boolean; teardown(): void };
  s.closed = true;
  s.teardown();
}

export function makeInvite(over: Partial<P2pInvite> = {}): P2pInvite {
  return {
    packId: "Games/Chess.pkc",
    game: "chess",
    mode: "duel",
    maxPlayers: 2,
    hostPeerId: "host-1",
    sessionId: "sess-1",
    ticket: "tkt-1",
    fingerprint: "fp",
    expiresAt: Date.now() + 10 * 60_000,
    v: 2,
    ...over,
  };
}

/** The host side, by hand. It records what it receives and answers only when told. */
export class RawHost {
  sig;
  received: P2pSignalMessage[] = [];
  messages: string[] = [];
  t: P2pTransport | null = null;
  /** Next sequence number for messages sent on the channel. */
  seq = 1;
  constructor(
    hub: MemorySignallingHub,
    readonly inv: P2pInvite,
    readonly hubId: string,
  ) {
    this.sig = hub.createAdapter(inv.hostPeerId);
    this.sig.onSignal((m) => this.received.push(m));
  }
  joins(): P2pSignalMessage[] {
    // The guest's transport also sends ready probes, which have no ticket.
    return this.received.filter(
      (m) => m.kind === "join-request" && Boolean((m.body as { ticket?: string }).ticket),
    );
  }
  /** The guest's reconnect signals, oldest first. */
  reconnects(): P2pSignalMessage[] {
    return this.received.filter((m) => m.kind === "reconnect");
  }
  /** Join requests and reconnects: whatever the guest last asked for. */
  private requests(): P2pSignalMessage[] {
    return this.received.filter(
      (m) =>
        m.kind === "reconnect" ||
        (m.kind === "join-request" && Boolean((m.body as { ticket?: string }).ticket)),
    );
  }
  get guestId(): string {
    return this.requests().at(-1)!.fromPeerId;
  }
  get requestId(): string {
    return (this.requests().at(-1)!.body as { requestId: string }).requestId;
  }
  /** Reply to the guest. `requestId`: undefined = the guest's own, null = none. */
  reply(
    kind: P2pSignalKind,
    extra: Record<string, unknown> = {},
    requestId?: string | null,
    over: { fromPeerId?: string; sessionId?: string } = {},
  ): void | Promise<void> {
    const id = requestId === undefined ? this.requestId : requestId;
    return this.sig.sendSignal({
      kind,
      sessionId: over.sessionId ?? this.inv.sessionId,
      fromPeerId: over.fromPeerId ?? this.inv.hostPeerId,
      toPeerId: this.guestId,
      body: { ...extra, ...(id ? { requestId: id } : {}) },
    });
  }
  /** Open the data channel, as a real host does after join-ok. */
  connect(): void {
    this.t = createTransport({
      localPeerId: this.inv.hostPeerId,
      sessionId: this.inv.sessionId,
      signalling: this.sig,
      kind: "memory",
      memoryHubId: this.hubId,
    });
    this.t.onMessage((m) => this.messages.push(m));
    void this.t
      .connectAsHost(this.guestId, { attemptId: this.attempt++, requestId: this.requestId })
      .catch(() => undefined);
  }
  /** Attempt id for the next connect(): it only goes up, as a real host's does. */
  attempt = 1;
  /**
   * Confirm the seat. A real v2 host always sends a rejoin token; pass `null` to
   * play an old host that sends none.
   */
  welcome(token: string | null = RAW_HOST_TOKEN): void {
    this.t!.send(
      encodeEnvelope({
        type: "welcome",
        sessionId: this.inv.sessionId,
        seq: this.seq++,
        gameId: this.inv.packId,
        fromPeerId: this.inv.hostPeerId,
        payload: {
          players: [{ peerId: this.inv.hostPeerId, displayName: "Host" }],
          seat: 1,
          state: { fen: "", moves: [] },
          ...(token ? { rejoinToken: token } : {}),
          v: 2,
        },
      }),
    );
  }

  /** Send one envelope on the channel. `over` replaces any field, for bad messages. */
  send(
    type: string,
    payload?: unknown,
    over: { sessionId?: string; gameId?: string; fromPeerId?: string; seq?: number } = {},
  ): void {
    const env = {
      type,
      sessionId: over.sessionId ?? this.inv.sessionId,
      seq: over.seq ?? this.seq++,
      gameId: over.gameId ?? this.inv.packId,
      fromPeerId: over.fromPeerId ?? this.inv.hostPeerId,
      ...(payload === undefined ? {} : { payload }),
    };
    this.t!.send(JSON.stringify(env));
  }

  /** Send text that is not a valid envelope. */
  sendText(raw: string): void {
    this.t!.send(raw);
  }

  types(): string[] {
    return this.messages.map((m) => decodeEnvelope(m).type);
  }
}