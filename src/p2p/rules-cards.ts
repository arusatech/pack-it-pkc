/**
 * Cards rules plug-in: a pass-through. The host accepts any defined action
 * and relays it in order, as it always has. There is no rules engine yet.
 */

import type { P2pRules } from "./rules.js";

export function createCardsRules(): P2pRules {
  return {
    kind: "cards",
    wireType: "action",

    parse(payload) {
      const action = (payload as { action?: unknown } | null | undefined)?.action;
      return { action };
    },

    toWire: (action) => ({ action }),

    apply(action) {
      if (action === undefined) {
        return { ok: false, kind: "illegal-action", reason: "Empty action" };
      }
      return {
        ok: true,
        echo: { action },
        event: { type: "action", action },
      };
    },

    applyEcho(echo) {
      const action = (echo as { action?: unknown } | null | undefined)?.action;
      return { kind: "applied", event: { type: "action", action } };
    },

    snapshot: () => ({ fen: "", moves: [] }),
    load: () => {
      /* nothing to restore: cards keep no position */
    },
    position: () => "",
    history: () => [],
  };
}
