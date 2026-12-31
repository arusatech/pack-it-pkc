import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  MemorySignallingHub,
  createP2pHost,
  joinP2pSession,
  resetMemoryTransports,
  type RTCIceServer,
} from "../../src/p2p/index.js";
import { createHostWithRules } from "../../src/p2p/session.js";
import { createCardsRules } from "../../src/p2p/rules-cards.js";

type Config = { iceServers?: RTCIceServer[]; iceTransportPolicy?: string };

/** Records the config each RTCPeerConnection is made with. Never connects. */
class RecordingPc {
  static configs: Config[] = [];
  static offerBodies: unknown[] = [];
  connectionState = "new";
  onicecandidate = null;
  onconnectionstatechange = null;
  ondatachannel = null;
  constructor(config: Config) {
    RecordingPc.configs.push(config);
  }
  createDataChannel() {
    return {
      readyState: "connecting",
      send() {},
      close() {},
      onopen: null,
      onclose: null,
      onerror: null,
      onmessage: null,
    };
  }
  async createOffer() {
    return { type: "offer", sdp: "o" };
  }
  async createAnswer() {
    return { type: "answer", sdp: "a" };
  }
  async setLocalDescription() {}
  async setRemoteDescription() {}
  async addIceCandidate() {}
  close() {}
}

async function waitFor(pred: () => boolean, ms = 2000): Promise<void> {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > ms) throw new Error("waitFor timeout");
    await new Promise((r) => setTimeout(r, 10));
  }
}

const STATIC: RTCIceServer[] = [{ urls: "stun:static.example" }];
const FRESH: RTCIceServer[] = [{ urls: "turn:fresh.example", username: "u", credential: "c" }];

beforeEach(() => {
  RecordingPc.configs = [];
  (globalThis as { RTCPeerConnection?: unknown }).RTCPeerConnection = RecordingPc;
});
afterEach(() => {
  delete (globalThis as { RTCPeerConnection?: unknown }).RTCPeerConnection;
  resetMemoryTransports();
});

describe("session passes the ICE options to its transports", () => {
  it("host: getIceServers is called for each new connection, with the policy", async () => {
    const hub = new MemorySignallingHub();
    let calls = 0;
    const host = createP2pHost({
      packId: "Games/Chess.pkc",
      game: "chess",
      maxPlayers: 2,
      displayName: "Host",
      signalling: hub.createAdapter("h"),
      peerId: "h",
      transportKind: "webrtc",
      iceServers: STATIC,
      getIceServers: async () => {
        calls++;
        return FRESH;
      },
      iceTransportPolicy: "relay",
    });
    const invite = host.createInvite();
    const guestSide = hub.createAdapter("g");
    await guestSide.sendSignal({
      kind: "join-request",
      sessionId: invite.sessionId,
      fromPeerId: "g",
      toPeerId: "h",
      body: { ticket: invite.ticket, displayName: "G", v: 2 },
    });
    await waitFor(() => RecordingPc.configs.length === 1);
    expect(calls).toBe(1);
    expect(RecordingPc.configs[0]).toEqual({
      iceServers: FRESH,
      iceTransportPolicy: "relay",
    });
    host.close();
  });

  it("guest: the armed peer connection uses the options", async () => {
    const hub = new MemorySignallingHub();
    let calls = 0;
    const host = createHostWithRules(
      {
        packId: "Games/Cards.pkc",
        game: "cards",
        maxPlayers: 2,
        displayName: "Host",
        signalling: hub.createAdapter("h"),
        peerId: "h",
        transportKind: "memory",
        memoryHubId: "ice-g",
      },
      createCardsRules(),
    );
    const guest = joinP2pSession({
      invite: host.createInvite(),
      displayName: "Guest",
      signalling: hub.createAdapter("g"),
      peerId: "g",
      transportKind: "webrtc",
      iceServers: STATIC,
      getIceServers: async () => {
        calls++;
        return FRESH;
      },
      iceTransportPolicy: "relay",
    });
    await waitFor(() => RecordingPc.configs.length >= 1);
    expect(calls).toBeGreaterThanOrEqual(1);
    expect(RecordingPc.configs[0]).toEqual({
      iceServers: FRESH,
      iceTransportPolicy: "relay",
    });
    guest.close();
    host.close();
  });

  it("without the new options the config is just the static servers", async () => {
    const hub = new MemorySignallingHub();
    const host = createP2pHost({
      packId: "Games/Chess.pkc",
      game: "chess",
      maxPlayers: 2,
      displayName: "Host",
      signalling: hub.createAdapter("h"),
      peerId: "h",
      transportKind: "webrtc",
      iceServers: STATIC,
    });
    const invite = host.createInvite();
    await hub.createAdapter("g").sendSignal({
      kind: "join-request",
      sessionId: invite.sessionId,
      fromPeerId: "g",
      toPeerId: "h",
      body: { ticket: invite.ticket, displayName: "G", v: 2 },
    });
    await waitFor(() => RecordingPc.configs.length === 1);
    expect(RecordingPc.configs[0]).toEqual({ iceServers: STATIC });
    host.close();
  });
});
