import { describe, expect, it } from "vitest";
import {
  P2P_MAX_MESSAGE_BYTES,
  P2pError,
  SeqTracker,
  decodeEnvelope,
  encodeEnvelope,
  utf8ByteLength,
} from "../../src/p2p/index.js";

describe("p2p messages", () => {
  it("encodes and decodes envelopes", () => {
    const raw = encodeEnvelope({
      type: "move",
      sessionId: "s1",
      seq: 3,
      gameId: "Games/Chess.pkc",
      fromPeerId: "p1",
      payload: { san: "e4" },
    });
    const env = decodeEnvelope(raw);
    expect(env.type).toBe("move");
    expect(env.seq).toBe(3);
    expect((env.payload as { san: string }).san).toBe("e4");
  });

  it("rejects unknown types and oversized messages", () => {
    expect(() =>
      decodeEnvelope(
        JSON.stringify({
          type: "nope",
          sessionId: "s",
          seq: 1,
          gameId: "g",
          fromPeerId: "p",
        }),
      ),
    ).toThrow(P2pError);

    const huge = "x".repeat(P2P_MAX_MESSAGE_BYTES + 10);
    expect(utf8ByteLength(huge)).toBeGreaterThan(P2P_MAX_MESSAGE_BYTES);
    expect(() =>
      encodeEnvelope({
        type: "action",
        sessionId: "s",
        seq: 1,
        gameId: "g",
        fromPeerId: "p",
        payload: { huge },
      }),
    ).toThrow(/64 KB/);
  });

  it("drops duplicate / out-of-order seq", () => {
    const t = new SeqTracker();
    expect(t.accept("a", 1)).toBe(true);
    expect(t.accept("a", 2)).toBe(true);
    expect(t.accept("a", 2)).toBe(false);
    expect(t.accept("a", 1)).toBe(false);
    expect(t.accept("b", 1)).toBe(true);
  });
});
