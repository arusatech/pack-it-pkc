import { describe, expect, it } from "vitest";

import {
  extractPrimaryChemistrySpan,
  isMostlyProse,
  isRealChemistryFormula,
  looksLikeChemistry,
  normalizeChemistryInText,
  normalizeChemistryMarkupForStudy,
  plainChemistryToMhchem,
  stripSpuriousChemistryWraps,
} from "../src/pdf/chemistry-normalize.js";
import { processTaggedFormulaText } from "../src/pdf/pdf-block-region-processor.js";
import { prepareContentForAutoRender } from "../src/pdf/katex-service.js";

describe("formula region prose vs chemistry", () => {
  const galvanicProse =
    "to electrical energy and has an electrical potential equal to 1.1 V when concentration of Zn^{2+} and Cu^{2+} ions is unity (1 mol dm^{–3})^{*}. Such a device is called a galvanic or a voltaic cell.";

  it("does not treat galvanic-cell prose as a whole chemistry formula", () => {
    expect(looksLikeChemistry(galvanicProse)).toBe(false);
    expect(isMostlyProse(galvanicProse)).toBe(true);
  });

  it("does not wrap galvanic prose in a single \\ce{…}", () => {
    const out = plainChemistryToMhchem(galvanicProse);
    expect(out.startsWith("\\ce{")).toBe(false);
    expect(out).toContain("$\\ce{Zn^{2+}}$");
    expect(out).toContain("$\\ce{Cu^{2+}}$");
    expect(out).toMatch(/galvanic or a voltaic cell/);
  });

  it("formula tag on galvanic prose keeps full text (not only Zn^2+)", () => {
    const out = processTaggedFormulaText(galvanicProse);
    expect(out.content).not.toBe("$\\ce{Zn^2+}$");
    expect(out.content).not.toMatch(/^\\ce\{Zn/);
    expect(out.content).toMatch(/galvanic or a voltaic cell/);
    expect(out.content).toMatch(/electrical potential/);
    expect(out.content).toMatch(/\\ce\{Zn/);
    expect(out.content).toMatch(/\\ce\{Cu/);
    expect(out.contentFormat === "mixed" || out.contentFormat === "plain").toBe(true);
  });

  it("formula tag on raw OCR prose (Zn2+ / Cu2+) keeps the sentence", () => {
    const rawOcr =
      "to electrical energy and has an electrical potential equal to 1.1 V when concentration of Zn2+ and Cu2+ ions is unity (1 mol dm–3)*. Such a device is called a galvanic or a voltaic cell.";
    const out = processTaggedFormulaText(rawOcr);
    expect(out.content).not.toBe("$\\ce{Zn^2+}$");
    expect(out.content).toMatch(/electrical potential equal to 1\.1 V/);
    expect(out.content).toMatch(/galvanic or a voltaic cell/);
    expect(out.content).toContain("$\\ce{Zn^{2+}}$");
    expect(out.content).toContain("$\\ce{Cu^{2+}}$");
    expect(out.contentFormat).toBe("mixed");
  });

  it("force unwraps short pre-wrapped English (not isMostlyProse but not chemistry)", () => {
    expect(isMostlyProse("Hello world")).toBe(false);
    expect(isRealChemistryFormula("Hello world")).toBe(false);
    const out = plainChemistryToMhchem("\\ce{Hello world}", { force: true });
    expect(out.startsWith("\\ce{")).toBe(false);
    expect(out).toMatch(/Hello world/);
  });

  it("force keeps a real pre-wrapped formula", () => {
    expect(plainChemistryToMhchem("\\ce{H2O}", { force: true })).toBe("\\ce{H2O}");
  });

  it("counts species tokens as chemistry, not prose", () => {
    expect(isMostlyProse("Redox cell: Zn(s) + Cu2+(aq) -> Zn2+(aq) + Cu(s)")).toBe(false);
    expect(isMostlyProse("Zn(s) + Cu2+(aq) -> Zn2+(aq) + Cu(s)")).toBe(false);
  });

  it("still wraps a real redox equation in \\ce{…}", () => {
    const rxn = "Zn(s) + Cu2+(aq) -> Zn2+(aq) + Cu(s)";
    expect(plainChemistryToMhchem(rxn)).toBe(
      "\\ce{Zn(s) + Cu^2+(aq) -> Zn^2+(aq) + Cu(s)}",
    );
  });

  it("force wrap extracts reaction when OCR mixed in a label", () => {
    const mixed = "Redox cell: Zn(s) + Cu2+(aq) -> Zn2+(aq) + Cu(s)";
    expect(plainChemistryToMhchem(mixed, { force: true })).toBe(
      "\\ce{Zn(s) + Cu^2+(aq) -> Zn^2+(aq) + Cu(s)}",
    );
  });

  it("force wrap always starts with \\ce{ for unicode subscripts", () => {
    expect(plainChemistryToMhchem("H₂O", { force: true })).toBe("\\ce{H2O}");
    expect(plainChemistryToMhchem("Cu²⁺(aq)", { force: true })).toBe("\\ce{Cu^2+(aq)}");
  });

  it("extractPrimaryChemistrySpan finds reaction inside prose", () => {
    const span = extractPrimaryChemistrySpan(
      "The half cell Zn(s) + Cu2+(aq) -> Zn2+(aq) + Cu(s) occurs.",
    );
    expect(span).toMatch(/Zn\(s\).*Cu\(s\)/);
  });

  it("formula tag routes clear math (trig / integral) to latex", () => {
    const trig = processTaggedFormulaText("sin(x) + cos(x) = 1");
    expect(trig.contentFormat).toBe("latex");
    expect(trig.content).toMatch(/\\sin/);
    expect(trig.content).toMatch(/\\cos/);

    const integral = processTaggedFormulaText("∫_0^1 x^2 dx");
    expect(integral.contentFormat).toBe("latex");
    expect(integral.content).toMatch(/\\int/);
  });

  it("formula tag forces \\ce{ for chemistry OCR", () => {
    const out = processTaggedFormulaText("Zn(s) + Cu2+(aq) -> Zn2+(aq) + Cu(s)");
    expect(out.contentFormat).toBe("mhchem");
    expect(out.content).toBe("\\ce{Zn(s) + Cu^2+(aq) -> Zn^2+(aq) + Cu(s)}");
  });

  it("strips mistaken whole-paragraph \\ce wraps then promotes ions", () => {
    const broken = `\\ce{${galvanicProse}}`;
    const stripped = stripSpuriousChemistryWraps(broken);
    expect(stripped).not.toContain("\\ce{to electrical");
    const prepared = prepareContentForAutoRender(broken);
    expect(prepared).toContain("$\\ce{Zn^{2+}}$");
    expect(prepared).toContain("$\\ce{Cu^{2+}}$");
    expect(prepared).not.toMatch(/^\$\\ce\{to electrical/);
  });

  it("preserves user \\ce{ZnSO_{4}, CuSO_{4}} in text regions for study", () => {
    const edited = "Electrolyte is \\ce{ZnSO_{4} ,CuSO_{4}} in the cell.";
    const out = normalizeChemistryMarkupForStudy(edited);
    expect(out).toContain("$\\ce{ZnSO_{4}, CuSO_{4}}$");
    expect(out).toContain("Electrolyte is");
    expect(isRealChemistryFormula("ZnSO_{4}, CuSO_{4}")).toBe(true);
  });

  it("normalizeChemistryInText keeps prose and wraps ions", () => {
    const out = normalizeChemistryInText(galvanicProse);
    expect(out).toContain("$\\ce{Zn^{2+}}$");
    expect(out).toContain("voltaic cell");
  });
});
