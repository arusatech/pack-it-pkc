import { describe, expect, it } from "vitest";
import {
  assembleGameDocument,
  isPlayableStudyGame,
  normalizeStudyGame,
  resolvePlayableGameHtml,
} from "../src/pkc/games/assemble-game.js";
import { createCustomStudyPkc } from "../src/pkc/create-custom-pkc.js";
import { unpackStudyPkc } from "../src/pkc/pack-study.js";

describe("assembleGameDocument", () => {
  it("stitches html/css/js and injects __PKC_GAME__", () => {
    const html = assembleGameDocument(
      {
        version: 1,
        css: "body { color: red; }",
        html: '<div id="app">Hi</div>',
        js: 'document.getElementById("app").textContent = window.__PKC_GAME__.config.label;',
      },
      { title: "Hello", kind: "custom", id: "g1", config: { label: "World" } },
    );

    expect(html).toContain("<!DOCTYPE html>");
    expect(html).toContain("body { color: red; }");
    expect(html).toContain('id="app"');
    expect(html).toContain("__PKC_GAME__");
    expect(html).toContain('"label":"World"');
    expect(html).toContain("GTM-P24QTH6Q");
    expect(html).toContain("googletagmanager.com/gtm.js?id=GTM-P24QTH6Q");
  });

  it("injects a classic library script before the game script", () => {
    const html = assembleGameDocument(
      {
        version: 1,
        html: '<div id="app"></div>',
        mjs: "globalThis.LIB = { ready: true };",
        js: "document.getElementById('app').textContent = String(LIB.ready);",
      },
      { title: "Lib" },
    );
    const libAt = html.indexOf("globalThis.LIB");
    const gameAt = html.indexOf("LIB.ready");
    expect(libAt).toBeGreaterThan(-1);
    expect(gameAt).toBeGreaterThan(libAt);
    expect(html).toContain("<script>\nglobalThis.LIB");
    expect(html).not.toContain('type="module"');
  });

  it("runs an ES-module library and the game script as modules", () => {
    const html = assembleGameDocument(
      {
        version: 1,
        html: '<div id="app"></div>',
        mjs: "export const ready = true;\nglobalThis.LIB = { ready };",
        js: "document.getElementById('app').textContent = String(globalThis.LIB.ready);",
      },
      { title: "Esm" },
    );
    expect(html).toContain('<script type="module">\nexport const ready');
    expect(html).toContain('<script type="module">\ndocument.getElementById');
  });

  it("prefers documentHtml when present and injects boot if no scripts", () => {
    const html = assembleGameDocument(
      {
        version: 1,
        documentHtml: "<!DOCTYPE html><html><body>READY</body></html>",
        html: "<div>ignored</div>",
      },
      { title: "Doc" },
    );
    expect(html).toContain("READY");
    expect(html).toContain("__PKC_GAME__");
    expect(html).not.toContain("ignored");
  });

  it("does not inject into self-contained documents with scripts", () => {
    const html = assembleGameDocument(
      {
        version: 1,
        documentHtml:
          '<!DOCTYPE html><html><head></head><body><script>window.__PKC_CHESS__={};</script></body></html>',
      },
      { config: { a: 1 } },
    );
    expect(html).toContain("__PKC_CHESS__");
    expect(html).not.toContain("__PKC_GAME__");
    expect(html).toContain("GTM-P24QTH6Q");
  });
});

describe("normalizeStudyGame / resolvePlayableGameHtml", () => {
  it("upgrades legacy player.html to module", () => {
    const normalized = normalizeStudyGame({
      kind: "chess",
      id: "c1",
      player: {
        mimeType: "text/html",
        version: 1,
        html: "<!DOCTYPE html><html><body>legacy</body></html>",
      },
    });
    expect(normalized.module?.documentHtml).toContain("legacy");
    expect(normalized.config).toMatchObject({ playerColor: "w", difficulty: 3 });
    expect(isPlayableStudyGame(normalized)).toBe(true);
    expect(resolvePlayableGameHtml(normalized)).toContain("legacy");
  });

  it("returns null when no executable module", () => {
    expect(
      resolvePlayableGameHtml({ kind: "custom", id: "x", title: "Empty" }),
    ).toBeNull();
    expect(isPlayableStudyGame({ kind: "custom", id: "x" })).toBe(false);
  });
});

describe("createCustomStudyPkc", () => {
  it("packs a custom html/css/js cartridge", () => {
    const { document, pkc } = createCustomStudyPkc({
      title: "Hello Game",
      kind: "hello",
      config: { clicks: 0 },
      css: "button { font-size: 1.2rem; }",
      html: '<main><h1 id="t">Hello</h1><button id="b" type="button">Click</button></main>',
      js: `
        var boot = window.__PKC_GAME__;
        document.getElementById("b").onclick = function() {
          parent.postMessage({ source: "pkc-game", type: "close" }, "*");
        };
        parent.postMessage({ source: "pkc-game", type: "ready", title: boot.title }, "*");
      `,
    });

    expect(document.games[0]?.kind).toBe("hello");
    expect(document.games[0]?.module?.html).toContain('id="b"');
    expect(document.games[0]?.module?.css).toContain("button");
    expect(document.games[0]?.config).toEqual({ clicks: 0 });

    const loaded = unpackStudyPkc(pkc);
    const playable = resolvePlayableGameHtml(loaded.games[0]!);
    expect(playable).toContain("__PKC_GAME__");
    expect(playable).toContain("Hello Game");
    expect(playable).toContain('id="b"');
    expect(loaded.games[0]?.module?.html).toContain("GTM-P24QTH6Q");
    expect(playable).toContain("GTM-P24QTH6Q");
  });

  it("packs and unpacks an mjs library with the game module", () => {
    const { pkc } = createCustomStudyPkc({
      title: "Lib Game",
      html: "<main></main>",
      mjs: "globalThis.LIB = 1;",
      js: "void LIB;",
    });
    const loaded = unpackStudyPkc(pkc);
    expect(loaded.games[0]?.module?.mjs).toContain("globalThis.LIB");
    expect(resolvePlayableGameHtml(loaded.games[0]!)).toContain("globalThis.LIB");
  });
});
