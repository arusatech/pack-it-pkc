/** Typed errors for the peer-to-peer session layer. */

export type P2pErrorKind =
  | "not-connected"
  | "illegal-move"
  | "illegal-action"
  | "invite-expired"
  | "invite-rejected"
  | "session-full"
  | "game-started"
  | "direct-connect-failed"
  | "timeout"
  | "oversized-message"
  | "protocol"
  | "closed"
  | "host-left"
  | "host-unavailable"
  | "version-mismatch";

export class P2pError extends Error {
  readonly kind: P2pErrorKind;

  constructor(kind: P2pErrorKind, message: string) {
    super(message);
    this.name = "P2pError";
    this.kind = kind;
  }
}

export function isP2pError(err: unknown): err is P2pError {
  return err instanceof P2pError;
}
