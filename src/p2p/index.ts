/**
 * Peer-to-peer session layer for pack-it-pkc.
 *
 * The PKC file itself does no networking — this module sits beside game
 * packs and uses host-app signalling + direct WebRTC (or memory transport
 * in tests). Import: `@annadata/pack-it-pkc/p2p`.
 */

export { P2pError, isP2pError, type P2pErrorKind } from "./errors.js";
export {
  P2P_MAX_MESSAGE_BYTES,
  SeqIssuer,
  SeqTracker,
  decodeEnvelope,
  encodeEnvelope,
  utf8ByteLength,
  type P2pEnvelope,
  type P2pMessageType,
} from "./messages.js";
export {
  MemorySignallingHub,
  type P2pSignalKind,
  type P2pSignalMessage,
  type P2pSignalling,
} from "./signalling.js";
export {
  createTransport,
  resetMemoryTransports,
  type ArmGuestOptions,
  type ConnectAsHostOptions,
  type CreateTransportOptions,
  type P2pTransport,
  type P2pTransportState,
} from "./transport.js";
export { ChessSyncEngine, expectedColorForSeat } from "./chess-sync.js";
export {
  createP2pHost,
  joinP2pSession,
  asTestSession,
} from "./session.js";
export type {
  P2pRole,
  P2pMode,
  P2pStatus,
  P2pGameKind,
  P2pPlayer,
  P2pInvite,
  P2pAction,
  P2pChessSyncState,
  P2pHostState,
  P2pMoveSquares,
  P2pMoveDetail,
  P2pSessionEvents,
  CreateP2pHostOptions,
  JoinP2pSessionOptions,
  P2pSession,
  RTCIceServer,
} from "./types.js";
