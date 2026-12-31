/**
 * Every time limit and size limit of the P2P session layer, in one place.
 * Internal: tests and the internal session factory override these; the public
 * options do not expose them.
 */
export const P2P_DEFAULTS = {
  /** Host: a reserved seat is held this long while WebRTC connects. */
  reservationMs: 20_000,
  /** Guest: no answer to join-request. */
  guestWaitMs: 45_000,
  /** Guest: total wait from the first join-request once queued. */
  guestQueuedWaitMs: 60_000,
  /** Host: a dropped guest's seat is held this long. */
  holdMs: 120_000,
  /** Transport: how long "disconnected" may last before the link is closed. */
  disconnectGraceMs: 30_000,
  /** Guest: interval between reconnect signals. */
  reconnectRetryMs: 3_000,
  /** Host: one reconnect attempt (connect plus hello). */
  reconnectAttemptMs: 15_000,
  /** Guest: give up reconnecting after this long. */
  guestReconnectLimitMs: 120_000,
  /** Guest (reconnect): welcome must arrive this long after the channel opens. */
  welcomeWaitMs: 5_000,
  /** Guest (first join): welcome must arrive this long after join-ok. */
  joinWelcomeMs: 30_000,
  /** checkConnection(): wait for a reply to the ping. */
  checkReplyMs: 5_000,
  pingMs: 15_000,
  missLimit: 3,
  /** Host transport: minimum gap between offer resends. */
  offerResendMs: 3_000,
  /** Transport: overall connect limit. */
  connectTimeoutMs: 30_000,
  /** Host: queued join requests. */
  queueMax: 5,
  maxGroupPlayers: 6,
  inviteTtlMs: 120_000,
} as const;

export type P2pLimits = { -readonly [K in keyof typeof P2P_DEFAULTS]: number };

/** Protocol version this release sends in invites and join requests. */
export const P2P_PROTOCOL_VERSION = 2;
