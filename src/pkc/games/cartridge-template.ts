import { STUDY_GAME_MODULE_VERSION } from "./assemble-game.js";
import type { StudyGameBridge, StudyGameModule } from "../study-types.js";

/**
 * Starter HTML/CSS/JS for a sandboxed Study game cartridge.
 * Host apps copy/adapt this template, then pack with `createCustomStudyPkc`.
 */
export const STUDY_GAME_CARTRIDGE_TEMPLATE_HTML = `
<header class="pkc-cart-toolbar">
  <span class="pkc-cart-title" id="pkc-title">Game</span>
  <button type="button" class="pkc-cart-btn" id="pkc-close">Close</button>
</header>
<main class="pkc-cart-main" id="pkc-main">
  <p class="pkc-cart-hint">Replace this markup with your game UI.</p>
</main>
`.trim();

export const STUDY_GAME_CARTRIDGE_TEMPLATE_CSS = `
html, body { margin: 0; height: 100%; font-family: system-ui, sans-serif; background: #12141a; color: #e8eaef; }
.pkc-cart-toolbar { display: flex; justify-content: space-between; align-items: center; gap: 8px; padding: 8px 10px; border-bottom: 1px solid #2c3344; }
.pkc-cart-main { padding: 16px; }
.pkc-cart-btn { font: inherit; padding: 6px 10px; border-radius: 8px; border: 1px solid #2c3344; background: #1a1d26; color: inherit; cursor: pointer; }
.pkc-cart-hint { margin: 0; opacity: 0.75; }
`.trim();

export const STUDY_GAME_CARTRIDGE_TEMPLATE_JS = `
(function () {
  var boot = window.__PKC_GAME__ || {};
  var titleEl = document.getElementById("pkc-title");
  if (titleEl) titleEl.textContent = boot.title || "Game";

  function post(type, payload) {
    try {
      if (window.parent && window.parent !== window) {
        var msg = { source: "pkc-game", type: type };
        if (payload) for (var k in payload) msg[k] = payload[k];
        window.parent.postMessage(msg, "*");
      }
    } catch (_) {}
  }

  var closeBtn = document.getElementById("pkc-close");
  if (closeBtn) closeBtn.addEventListener("click", function () { post("close"); });

  post("ready", { title: boot.title || "Game", kind: boot.kind || "custom" });
})();
`.trim();

/** Default solo-puzzle bridge: host may dismiss Play. */
export const STUDY_GAME_DEFAULT_BRIDGE: StudyGameBridge = {
  permissions: ["close"],
};

/**
 * Build a `StudyGameModule` from the starter template (optionally overridden parts).
 */
export function buildStudyGameCartridgeTemplate(overrides: {
  html?: string;
  css?: string;
  js?: string;
} = {}): StudyGameModule {
  return {
    version: STUDY_GAME_MODULE_VERSION,
    html: overrides.html ?? STUDY_GAME_CARTRIDGE_TEMPLATE_HTML,
    css: overrides.css ?? STUDY_GAME_CARTRIDGE_TEMPLATE_CSS,
    js: overrides.js ?? STUDY_GAME_CARTRIDGE_TEMPLATE_JS,
  };
}
