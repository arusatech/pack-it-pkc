/**
 * Signalling is an interface only — the host app carries offer/answer/ICE/
 * invite tickets (MQTT lobby, QR, …). The library never opens a websocket.
 */

export type P2pSignalKind =
  | "invite"
  | "join-request"
  | "join-ok"
  | "join-queued"
  | "join-reject"
  | "offer"
  | "answer"
  | "ice"
  | "reconnect";

export type P2pSignalMessage = {
  kind: P2pSignalKind;
  sessionId: string;
  fromPeerId: string;
  toPeerId?: string;
  /** Opaque SDP / ICE / invite payload. */
  body: unknown;
};

export interface P2pSignalling {
  sendSignal(message: P2pSignalMessage): void | Promise<void>;
  /** Register a handler; returns unsubscribe. */
  onSignal(handler: (message: P2pSignalMessage) => void): () => void;
}

/**
 * In-memory signalling hub for Vitest loopback tests (and local demos).
 * Routes by optional toPeerId, otherwise broadcasts to all other peers.
 */
export class MemorySignallingHub {
  private peers = new Map<string, Set<(m: P2pSignalMessage) => void>>();

  createAdapter(peerId: string): P2pSignalling {
    if (!this.peers.has(peerId)) this.peers.set(peerId, new Set());
    const handlers = this.peers.get(peerId)!;

    return {
      sendSignal: (message) => {
        const msg = { ...message, fromPeerId: message.fromPeerId || peerId };
        if (msg.toPeerId) {
          const set = this.peers.get(msg.toPeerId);
          if (!set) return;
          for (const h of set) h(msg);
          return;
        }
        for (const [id, set] of this.peers) {
          if (id === peerId) continue;
          for (const h of set) h(msg);
        }
      },
      onSignal: (handler) => {
        handlers.add(handler);
        return () => {
          handlers.delete(handler);
        };
      },
    };
  }
}
