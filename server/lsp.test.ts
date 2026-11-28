import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { installArtifactLsp } from "./artifact-lsp.ts";
import type { ArtifactStore } from "./artifacts.ts";
import { FrameParser, frame, LspManager, parseCommand } from "./lsp.ts";

const dir = mkdtempSync(join(tmpdir(), "r3-lsp-test-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

test("frames round-trip across arbitrary chunk boundaries, including multibyte text", () => {
  const messages = [
    { id: 1, result: "héllo ✓" },
    { method: "x", params: { a: [1, 2] } },
  ];
  const bytes = Buffer.concat(messages.map(frame));
  const parser = new FrameParser();
  const out: unknown[] = [];
  for (let i = 0; i < bytes.length; i += 3) out.push(...parser.push(bytes.subarray(i, i + 3)));
  expect(out).toEqual(messages);
  expect(() => new FrameParser().push(Buffer.from("Foo: 1\r\n\r\n"))).toThrow("Content-Length");
});

test("commands split on whitespace with quotes grouping", () => {
  expect(parseCommand(`ty "my server" 'a b'`)).toEqual(["ty", "my server", "a b"]);
});

// A stand-in server: answers initialize/definition/shutdown and exits on "exit".
const fake = join(dir, "fake-lsp.ts");
writeFileSync(
  fake,
  `import { frame, FrameParser } from ${JSON.stringify(join(import.meta.dir, "lsp.ts"))};
const parser = new FrameParser();
process.stdin.on("data", (chunk) => {
  for (const m of parser.push(chunk)) {
    if (m.method === "exit") process.exit(0);
    if (m.id === undefined) continue;
    const result = m.method === "textDocument/definition"
      ? [{ uri: m.params.textDocument.uri, range: { start: { line: 1, character: 2 }, end: { line: 1, character: 5 } } }]
      : m.method === "initialize" ? { capabilities: {} } : null;
    process.stdout.write(frame({ jsonrpc: "2.0", id: m.id, result }));
  }
});
`,
);
writeFileSync(join(dir, "a.ts"), "const a = 1;\n");

test("manager starts a server lazily per root, resolves requests, and stops it on close", async () => {
  const lsp = new LspManager({ typescript: `${process.execPath} ${fake}` });
  expect(lsp.status().servers).toEqual([]);
  const t = {
    language: "typescript",
    languageId: "typescript",
    root: dir,
    absPath: join(dir, "a.ts"),
    text: "const a = 1;\n",
  };
  const found = await lsp.definition(t, 0, 6);
  expect(found).toEqual([{ uri: expect.stringContaining("a.ts"), line: 1, character: 2 }]);
  expect(lsp.status().servers).toEqual([
    { language: "typescript", root: dir, state: "running", restarts: 0 },
  ]);
  await lsp.close();
});

test("status endpoint lists languages, overrides, and disabled servers without spawning", async () => {
  const app = new Hono();
  installArtifactLsp(
    app,
    {} as ArtifactStore,
    new LspManager({ python: "", markdown: "definitely-not-installed --stdio" }),
  );
  const body = await (await app.request("/api/lsp/status")).json();
  expect(body.servers).toEqual([]);
  expect(body.languages).toEqual([
    {
      language: "typescript",
      command: "tsgo --lsp --stdio",
      enabled: true,
      available: expect.any(Boolean),
    },
    { language: "python", command: "", enabled: false, available: false },
    {
      language: "markdown",
      command: "definitely-not-installed --stdio",
      enabled: true,
      available: false,
    },
  ]);
});
