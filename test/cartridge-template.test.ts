import { describe, expect, it } from "vitest";
import {
  buildStudyGameCartridgeTemplate,
  STUDY_GAME_DEFAULT_BRIDGE,
} from "../src/pkc/games/cartridge-template.js";
import { createCustomStudyPkc } from "../src/pkc/create-custom-pkc.js";
import { resolvePlayableGameHtml } from "../src/pkc/games/assemble-game.js";

describe("study game cartridge template", () => {
  it("packs the starter template into a playable Study PKC with default icon", () => {
    const module = buildStudyGameCartridgeTemplate();
    const { document, pkc } = createCustomStudyPkc({
      title: "Template Game",
      kind: "template-demo",
      html: module.html,
      css: module.css,
      js: module.js,
      bridge: STUDY_GAME_DEFAULT_BRIDGE,
    });

    expect(pkc.byteLength).toBeGreaterThan(100);
    expect(document.icon?.svg).toContain("PKC");
    expect(document.games[0]?.bridge?.permissions).toEqual(["close"]);

    const html = resolvePlayableGameHtml(document.games[0]!);
    expect(html).toContain("__PKC_GAME__");
    expect(html).toContain("pkc-close");
    expect(html).toContain('source: "pkc-game"');
  });
});
