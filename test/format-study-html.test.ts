import { describe, expect, it } from "vitest";
import { formatStudyHtml } from "../src/pkc/study-chat/format-html.js";
import { polishStudyChatReply } from "../src/pkc/study-chat/polish.js";

describe("formatStudyHtml", () => {
  it("escapes HTML in plain text", () => {
    const html = formatStudyHtml("a <b> & c");
    expect(html).toContain("&lt;b&gt;");
    expect(html).toContain("&amp;");
    expect(html).not.toContain("<b>");
  });

  it("renders inline math delimiters", () => {
    const html = formatStudyHtml("Energy $E=mc^2$ units");
    expect(html).toContain("katex");
    expect(html).toContain("Energy");
    expect(html).toContain("units");
  });

  it("turns preserved newlines into <br />", () => {
    const html = formatStudyHtml("Line one\r\nLine two\n\nLine three");
    expect(html).toContain("Line one<br />");
    expect(html).toContain("Line two<br />");
    expect(html).toContain("Line three");
  });
});

describe("polishStudyChatReply newlines", () => {
  it("normalizes CR/LF but keeps paragraph breaks", () => {
    const out = polishStudyChatReply("First paragraph.\r\n\r\nSecond paragraph.");
    expect(out).toContain("First paragraph.\n\nSecond paragraph.");
    expect(out).not.toContain("\r");
  });
});
