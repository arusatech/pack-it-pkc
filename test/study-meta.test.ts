import { describe, expect, it } from "vitest";
import { createCustomStudyPkc } from "../src/pkc/create-custom-pkc.js";
import { packStudyPkc, unpackStudyPkc } from "../src/pkc/pack-study.js";
import {
  formatStudyAwardLine,
  studyListName,
} from "../src/pkc/study-meta.js";

describe("study pack metadata", () => {
  it("packs display name, icon, award, and competition rules", () => {
    const { document, pkc } = createCustomStudyPkc({
      title: "chess-pack",
      displayName: "chess",
      html: "<p>board</p>",
      icon: { emoji: "♟️" },
      award: { prize: "$10000", motion: "bounce" },
      competition: "Local venue round, then city finals. AI is not allowed.",
    });

    expect(document.displayName).toBe("chess");
    expect(document.icon?.emoji).toBe("♟️");
    expect(document.award?.prize).toBe("$10000");
    expect(document.award?.motion).toBe("bounce");
    expect(document.competition?.rules).toContain("city finals");
    expect(studyListName(document)).toBe("chess");
    expect(formatStudyAwardLine(document.award)).toBe("$10000");

    const loaded = unpackStudyPkc(pkc);
    expect(loaded.displayName).toBe("chess");
    expect(loaded.award?.prize).toBe("$10000");
    expect(loaded.award?.motion).toBe("bounce");
    expect(loaded.competition?.rules).toContain("AI is not allowed");
  });

  it("packs the game owner public id", () => {
    const { document, pkc } = createCustomStudyPkc({
      title: "chess",
      html: "<p>board</p>",
    });
    document.owner = { publicId: "d7jg4tw", name: "Sponsor" };
    const loaded = unpackStudyPkc(packStudyPkc(document));
    expect(loaded.owner).toEqual({ publicId: "D7JG4TW", name: "Sponsor" });
  });

  it("drops award motion when the prize text is blank", () => {
    const { document } = createCustomStudyPkc({
      title: "chess",
      html: "<p>board</p>",
      award: { prize: "  ", motion: "bounce" },
    });
    expect(document.award).toBeUndefined();
  });

  it("keeps older packs valid when the new fields are absent", () => {
    const { document } = createCustomStudyPkc({
      title: "Plain",
      html: "<p>ok</p>",
    });
    delete document.displayName;
    delete document.award;
    delete document.competition;
    const loaded = unpackStudyPkc(packStudyPkc(document));
    expect(loaded.displayName).toBeUndefined();
    expect(loaded.award).toBeUndefined();
    expect(loaded.competition).toBeUndefined();
    expect(studyListName(loaded)).toBe("Plain");
  });
});
