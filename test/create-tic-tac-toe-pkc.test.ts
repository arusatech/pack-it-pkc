import { describe, expect, it } from "vitest";
import { createTicTacToeStudyPkc } from "../src/pkc/create-tic-tac-toe-pkc.js";
import { resolvePlayableGameHtml } from "../src/pkc/games/assemble-game.js";
import { unpackStudyPkc } from "../src/pkc/pack-study.js";

describe("createTicTacToeStudyPkc", () => {
  it("packs a tic-tac-toe cartridge with module parts", () => {
    const { document, pkc } = createTicTacToeStudyPkc({
      title: "Tic Tac Toe",
      mode: "ai",
      difficulty: "hard",
      first: "X",
      playerMark: "X",
    });

    const game = document.games[0]!;
    expect(game.kind).toBe("tic-tac-toe");
    expect(game.config).toMatchObject({
      mode: "ai",
      difficulty: "hard",
      first: "X",
      playerMark: "X",
    });
    expect(game.module?.html).toContain('id="board"');
    expect(game.module?.css).toContain(".cell");
    expect(game.module?.js).toContain("minimax");
    expect(document.stats.gameCount).toBe(1);

    const loaded = unpackStudyPkc(pkc);
    const html = resolvePlayableGameHtml(loaded.games[0]!);
    expect(html).toContain("__PKC_GAME__");
    expect(html).toContain('"difficulty":"hard"');
    expect(html).toContain('id="board"');
  });

  it("tic-tac-toe JS parses and boots against a DOM stub", () => {
    const { document: doc } = createTicTacToeStudyPkc({ title: "Tic Tac Toe" });
    const js = doc.games[0]!.module!.js!;

    const posts: unknown[] = [];
    const makeEl = (): Record<string, unknown> => {
      const el: Record<string, unknown> = {
        textContent: "",
        innerHTML: "",
        className: "",
        type: "",
        hidden: false,
        disabled: false,
        style: {},
        setAttribute() {},
        addEventListener() {},
        appendChild() {},
      };
      return el;
    };
    const fakeDocument = {
      getElementById: () => makeEl(),
      createElement: () => makeEl(),
      addEventListener() {},
    };
    const fakeParent = {
      postMessage: (msg: unknown) => posts.push(msg),
    };
    const fakeWindow = {
      __PKC_GAME__: {
        title: "Tic Tac Toe",
        config: { mode: "pvp", first: "X", playerMark: "X", difficulty: "hard" },
      },
      parent: fakeParent,
    };

    const fn = new Function("window", "document", "parent", js);
    fn(fakeWindow, fakeDocument, fakeParent);

    expect(posts).toContainEqual(
      expect.objectContaining({ source: "pkc-game", type: "ready" }),
    );
  });
});
