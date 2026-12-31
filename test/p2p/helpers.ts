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
