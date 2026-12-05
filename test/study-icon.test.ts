import { describe, expect, it } from "vitest";
import { createCustomStudyPkc } from "../src/pkc/create-custom-pkc.js";
import { DEFAULT_PKC_ICON_SVG } from "../src/pkc/default-pkc-icon.js";
import { packStudyPkc, unpackStudyPkc } from "../src/pkc/pack-study.js";
import {
  clampStudyIconSvg,
  resolveStudyListIcon,
  STUDY_LIST_ICON_MAX_PX,
  studyListIconToDataUrl,
} from "../src/pkc/study-icon.js";
import { PKC_STUDY_VERSION, type PkcStudyDocument } from "../src/pkc/study-types.js";
import { utf8Encode } from "../src/utils/binary.js";

const SAMPLE_SVG =
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="24" height="24">` +
  `<circle cx="12" cy="12" r="8"/></svg>`;

describe("study list icon", () => {
  it("round-trips inline svg through pack/unpack", () => {
    const { document, pkc } = createCustomStudyPkc({
      html: "<main>hi</main>",
      icon: { svg: SAMPLE_SVG },
    });
    expect(document.icon?.svg).toContain("<svg");
    expect(document.icon?.svg).toMatch(/width="(24|32)"/);
    expect(document.icon?.svg).toContain(`max-width:${STUDY_LIST_ICON_MAX_PX}px`);

    const loaded = unpackStudyPkc(pkc);
    expect(loaded.icon?.svg).toMatch(/width="(24|32)"/);
    expect(loaded.icon?.svg).toContain("max-height:32px");

    const resolved = resolveStudyListIcon(loaded);
    expect(resolved?.kind).toBe("svg");
    if (resolved?.kind === "svg") {
      expect(resolved.svg).toContain("viewBox");
      expect(resolved.maxPx).toBe(32);
    }
    const dataUrl = studyListIconToDataUrl(resolved);
    expect(dataUrl).toMatch(/^data:image\/svg\+xml/);
    expect(dataUrl).toContain("%3Csvg");
  });

  it("clamps oversized svg icons to 32px", () => {
    const huge = `<svg xmlns="http://www.w3.org/2000/svg" width="128" height="96" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/></svg>`;
    const clamped = clampStudyIconSvg(huge);
    expect(clamped).toContain('width="32"');
    expect(clamped).toContain('height="32"');
    expect(clamped).toContain("max-width:32px");
    expect(clamped).not.toContain("128");
    expect(clamped).not.toContain("96");

    const { document } = createCustomStudyPkc({
      html: "<main>hi</main>",
      icon: { svg: huge },
    });
    expect(document.icon?.svg).toContain('width="32"');
    expect(document.icon?.svg).toContain("max-height:32px");
  });

  it("resolves svg asset bytes when only assetId is set", () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><circle cx="4" cy="4" r="3"/></svg>`;
    const doc: PkcStudyDocument = {
      version: PKC_STUDY_VERSION,
      title: "Asset icon",
      source: null,
      createdAt: new Date().toISOString(),
      markdown: "# x",
      blocks: [],
      chunks: [],
      flashCards: [],
      mcqs: [],
      assets: [
        {
          id: "icon-1",
          mimeType: "image/svg+xml",
          data: utf8Encode(svg),
        },
      ],
      games: [],
      models: { chat: null },
      stats: {
        blockCount: 0,
        chunkCount: 0,
        assetCount: 1,
        flashCardCount: 0,
        mcqCount: 0,
        gameCount: 0,
      },
      icon: { assetId: "icon-1", emoji: "📦" },
    };

    const loaded = unpackStudyPkc(packStudyPkc(doc));
    const resolved = resolveStudyListIcon(loaded);
    expect(resolved?.kind).toBe("asset");
    if (resolved?.kind === "asset") {
      expect(resolved.svg).toContain("<svg");
      expect(studyListIconToDataUrl(resolved)).toContain("svg");
    }
  });

  it("falls back to emoji when no svg/asset", () => {
    const { document } = createCustomStudyPkc({
      title: "Emoji only",
      html: "<main>hi</main>",
      icon: { emoji: "🎮" },
    });
    const resolved = resolveStudyListIcon(document);
    expect(resolved).toEqual({ kind: "emoji", emoji: "🎮" });
    expect(studyListIconToDataUrl(resolved)).toBeNull();
  });

  it("prefers inline svg over emoji", () => {
    const { document } = createCustomStudyPkc({
      html: "<main>hi</main>",
      icon: { svg: SAMPLE_SVG, emoji: "🧪" },
    });
    expect(resolveStudyListIcon(document)?.kind).toBe("svg");
  });

  it("embeds the canonical PKC cartridge SVG when icon is omitted", () => {
    const { document, pkc } = createCustomStudyPkc({
      html: "<main>hi</main>",
    });
    expect(document.icon?.svg).toContain("PKC");
    expect(document.icon?.svg).toContain("cartridge-shell");
    expect(document.icon?.svg).toContain(`max-width:${STUDY_LIST_ICON_MAX_PX}px`);
    expect(DEFAULT_PKC_ICON_SVG).toContain('viewBox="0 0 800 1100"');

    const loaded = unpackStudyPkc(pkc);
    const resolved = resolveStudyListIcon(loaded);
    expect(resolved?.kind).toBe("svg");
    if (resolved?.kind === "svg") {
      expect(resolved.svg).toContain("PKC");
    }
  });

  it("falls back to DEFAULT_PKC_ICON_SVG when listing a pack with no icon", () => {
    const resolved = resolveStudyListIcon({
      icon: undefined,
      assets: [],
    });
    expect(resolved?.kind).toBe("svg");
    if (resolved?.kind === "svg") {
      expect(resolved.svg).toContain("PKC");
    }
    expect(
      resolveStudyListIcon({ icon: undefined, assets: [] }, null, {
        useDefault: false,
      }),
    ).toBeNull();
  });
});
