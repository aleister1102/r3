import { describe, expect, test } from "bun:test";
import { DOCUMENT_RENDERER_REVISION, renderArtifactDocument } from "./artifact-document.ts";

describe("retained Markdown documents", () => {
  test("local links, images and fragments retain ordinary document URL semantics", async () => {
    const source =
      "# Section\n\n[Next](../next.md#section)\n\n![Diagram](./diagram.svg)\n\n# Section\n";
    const result = await renderArtifactDocument(source, "docs/index.md");
    expect(result.revision).toBe(DOCUMENT_RENDERER_REVISION);
    expect(result.html).toContain('href="../next.md#section"');
    expect(result.html).toContain('src="./diagram.svg"');
    expect(result.html).toContain('id="section"');
    expect(result.html).toContain('id="section-1"');
    expect(result.html).not.toContain("data-line-start");
    expect(result.html).not.toContain("r3-doclink");
  });

  test("published prose escapes raw HTML and preserves code highlighting and safe diagrams", async () => {
    const result = await renderArtifactDocument(
      '<script>alert("no")</script>\n\n```ts\nconst answer = 42;\n```\n\n```mermaid\ngraph TD\n  A[Hello] --> B[World]\n```',
      "index.md",
    );
    expect(result.html).not.toContain("<script>");
    expect(result.html).toContain("&lt;script&gt;");
    expect(result.html).toContain('class="shiki-code language-ts"');
    expect(result.html).toContain("<svg");
    expect(result.html).not.toContain("data-line-start");
  });

  describe("front matter", () => {
    const render = async (source: string) =>
      (await renderArtifactDocument(source, "index.md")).html;
    const hasMetadata = (html: string) => html.includes("<details") && html.includes("Metadata");

    test("a mapping becomes escaped original YAML in a collapsed Metadata block", async () => {
      const html = await render(
        '---\ntitle: "<script>alert(1)</script> & more"\nbase: &a [1, 2]\ncopy: *a\n---\n# Body\n',
      );
      expect(html).toContain("<details");
      expect(html).toContain("<summary");
      expect(html).toContain("Metadata");
      expect(html).toContain("<pre");
      expect(html).toContain("<code");
      expect(html).not.toContain("<script>");
      expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt; &amp; more");
      // Anchors and aliases are shown as written, never expanded.
      expect(html).toContain("&amp;a [1, 2]");
      expect(html).toContain("copy: *a");
      expect(html).toContain("<h1");
      expect(html).not.toContain("---");
    });

    test("multiline and nested YAML is shown verbatim", async () => {
      const html = await render(
        "---\nauthor:\n  name: Ada\n  tags:\n    - a\n    - b\nsummary: |\n  line one\n  line two\n---\nBody text\n",
      );
      expect(html).toContain("author:\n  name: Ada\n  tags:\n    - a\n    - b\n");
      expect(html).toContain("summary: |\n  line one\n  line two");
      expect(html).toContain("Body text");
    });

    test("BOM, CRLF, trailing whitespace and a '...' closer are accepted", async () => {
      const html = await render("\uFEFF---  \t\r\ntitle: Hi\r\n...\r\n# Body\r\n");
      expect(hasMetadata(html)).toBe(true);
      expect(html).toContain("title: Hi");
      expect(html).toContain("<h1");
      expect(html).not.toContain("...");
    });

    test("empty or comment-only front matter is hidden", async () => {
      for (const source of ["---\n---\n# Body\n", "---\n# just a note\n\n---\n# Body\n"]) {
        const html = await render(source);
        expect(hasMetadata(html)).toBe(false);
        expect(html).not.toContain("just a note");
        expect(html).toContain("<h1");
        expect(html).not.toContain("<hr");
      }
    });

    test("a thematic break right after front matter stays in the body", async () => {
      const html = await render("---\na: 1\n---\n---\ntext\n");
      expect(hasMetadata(html)).toBe(true);
      expect(html.match(/<hr/g)?.length).toBe(1);
      expect(html).toContain("text");
    });

    test("delimiters inside fenced code or later in the body are not front matter", async () => {
      for (const source of [
        "```yaml\n---\na: 1\n---\n```\n",
        "# Title\n\n---\na: 1\n---\n\ntext\n",
        "intro\n---\na: 1\n---\n",
      ]) {
        expect(hasMetadata(await render(source))).toBe(false);
      }
      // The fence stays a highlighted code block, not a Metadata block.
      expect(await render("```yaml\n---\na: 1\n---\n```\n")).toContain("language-yaml");
    });

    test("invalid, non-mapping, unterminated or malformed front matter falls back to Markdown", async () => {
      const cases = [
        "---\na: [unclosed\n---\n# Body\n",
        "---\n- one\n- two\n---\n# Body\n",
        "---\njust a scalar\n---\n# Body\n",
        "---\ntitle: x\n# Body\n",
        " ---\ntitle: x\n---\n# Body\n",
        "---\ntitle: x\n  ---\n# Body\n",
        "--- x\ntitle: x\n---\n# Body\n",
      ];
      for (const source of cases) {
        const html = await render(source);
        expect(hasMetadata(html)).toBe(false);
      }
      const unterminated = await render("---\ntitle: x\n");
      expect(unterminated).toContain("<hr");
      expect(unterminated).toContain("title: x");
    });
  });
});
