import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { MarkdownArticle } from "./MarkdownArticle.js";

describe("MarkdownArticle", () => {
  it("renders GFM tables with inline Markdown and column alignment", () => {
    const markup = renderToStaticMarkup(
      <MarkdownArticle
        source={`Intro
| Decision | Owner | Expression |
| :--- | :---: | ---: |
| **Retention** | Human | \`state|hash\` |
| Escaped \\| pipe | Council | [Record](/record) |`}
      />,
    );

    expect(markup).toContain("<table>");
    expect(markup).toContain('<th scope="col" style="text-align:left">Decision</th>');
    expect(markup).toContain('<th scope="col" style="text-align:center">Owner</th>');
    expect(markup).toContain('<th scope="col" style="text-align:right">Expression</th>');
    expect(markup).toContain("<strong>Retention</strong>");
    expect(markup).toContain("<code>state|hash</code>");
    expect(markup).toContain("Escaped | pipe");
    expect(markup).toContain('<a href="/record"');
    expect(markup).not.toContain(":---");
  });

  it("pads short rows, ignores extra cells, and preserves non-table pipe text", () => {
    const markup = renderToStaticMarkup(
      <MarkdownArticle
        compact
        source={`A | B is ordinary prose.

| One | Two |
| --- | --- |
| only one |
| first | second | ignored |`}
      />,
    );

    expect(markup).toContain("markdown-article markdown-compact");
    expect(markup).toContain("<p>A | B is ordinary prose.</p>");
    expect(markup).toContain("<td>only one</td><td></td>");
    expect(markup).toContain("<td>first</td><td>second</td>");
    expect(markup).not.toContain("ignored");
  });
});
