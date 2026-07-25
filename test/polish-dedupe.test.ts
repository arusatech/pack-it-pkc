import { describe, expect, it } from "vitest";
import {
  dedupeAdjacentChemistryBlocks,
  dedupeRepeatedChemistryBlocks,
  polishStudyChatReply,
} from "../src/pkc/study-chat/polish.js";

const EQ = "Zn(s) + Cu^{2+}(aq) -> Zn^{2+}(aq) + Cu(s)";
const EQ_MHCHEM = "Zn(s) + Cu^2+(aq) -> Zn^2+(aq) + Cu(s)";

describe("dedupeAdjacentChemistryBlocks", () => {
  it("collapses bare \\ce{…}\\ce{…}", () => {
    const input = `\\ce{${EQ}}\\ce{${EQ}}`;
    expect(dedupeAdjacentChemistryBlocks(input)).toBe(`\\ce{${EQ}}`);
  });

  it("collapses $\\ce{…}$$\\ce{…}$", () => {
    const input = `$\\ce{${EQ}}$$\\ce{${EQ}}$`;
    expect(dedupeAdjacentChemistryBlocks(input)).toBe(`$\\ce{${EQ}}$`);
  });

  it("collapses mixed $ wrap then bare", () => {
    const input = `$\\ce{${EQ}}$\\ce{${EQ}}`;
    expect(dedupeAdjacentChemistryBlocks(input)).toBe(`$\\ce{${EQ}}$`);
  });
});

describe("dedupeRepeatedChemistryBlocks", () => {
  it("drops a second copy separated by prose", () => {
    const input =
      `This cell converts the chemical $\\ce{${EQ}}$ electrical energy $\\ce{${EQ}}$`;
    const out = dedupeRepeatedChemistryBlocks(input);
    expect((out.match(/\\ce\{/g) ?? []).length).toBe(1);
    expect(out).toMatch(/chemical/);
    expect(out).toMatch(/electrical energy/);
  });

  it("handles display-math $$\\ce{…}$$ without stray dollar signs", () => {
    const input = `$$\\ce{${EQ}}$$ then again $$\\ce{${EQ}}$$`;
    const out = dedupeRepeatedChemistryBlocks(input);
    expect((out.match(/\\ce\{/g) ?? []).length).toBe(1);
    expect(out.startsWith("$$\\ce{")).toBe(true);
    expect(out).toMatch(/\$\$\\ce\{[\s\S]*?\}\$\$/);
    expect((out.match(/\$/g) ?? []).length % 2).toBe(0);
    expect(out).not.toMatch(/\$\$\$/);
  });
});

describe("polishStudyChatReply", () => {
  it("dedupes duplicated Daniell reaction in a chat reply", () => {
    const input =
      `This cell converts chemical energy. $\\ce{${EQ}}$$\\ce{${EQ}}$ We studied the Daniell cell.`;
    const out = polishStudyChatReply(input);
    const count = (out.match(/\\ce\{/g) ?? []).length;
    expect(count).toBe(1);
  });

  it("dedupes formula repeated around 'electrical energy'", () => {
    const input =
      `We had studied the construction This cell converts the chemical $\\ce{${EQ_MHCHEM}}$ electrical energy $\\ce{${EQ_MHCHEM}}$`;
    const out = polishStudyChatReply(input);
    expect((out.match(/\\ce\{/g) ?? []).length).toBe(1);
    expect(out.toLowerCase()).toContain("electrical energy");
  });
});
