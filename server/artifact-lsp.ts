import { readFileSync, realpathSync } from "node:fs";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { Hono } from "hono";
import { lspLanguage } from "../shared/lsp.ts";
import {
  ArtifactError,
  artifactSequence,
  requireArtifactPath,
  requireSequence,
} from "./artifact-validation.ts";
import type { ArtifactStore } from "./artifacts.ts";
import type { LspLocation, LspManager } from "./lsp.ts";

// Navigation needs the publisher's source directory (version provenance.sourceDir,
// recorded by `r3 publish --dir`) and a disk file byte-identical to the published one,
// so positions line up and a forged provenance cannot read unrelated files.
async function target(store: ArtifactStore, id: string, seq: number, path: string) {
  const published = await store.readFile(id, seq, path);
  const sourceDir = store.version(id, seq).provenance.sourceDir;
  const lang = lspLanguage(path);
  if (typeof sourceDir !== "string") return { reason: "no source directory recorded" };
  if (!lang) return { reason: "no language server for this file type" };
  try {
    const root = realpathSync(sourceDir);
    const absPath = realpathSync(join(root, path));
    if (!absPath.startsWith(root + sep)) return { reason: "file is outside the source directory" };
    const disk = readFileSync(absPath);
    if (!disk.equals(published))
      return { reason: "file on disk differs from the published version" };
    return { t: { ...lang, root, absPath, text: disk.toString("utf8") } };
  } catch {
    return { reason: "source file not found on this computer" };
  }
}

export function installArtifactLsp(app: Hono, store: ArtifactStore, lsp: LspManager) {
  const resolve = async (c: { req: { query(name: string): string | undefined } }) => {
    const id = c.req.query("artifact") ?? "";
    const seq = artifactSequence(c.req.query("seq"));
    return { id, seq, ...(await target(store, id, seq, requireArtifactPath(c.req.query("path")))) };
  };
  const place = (root: string, files: Set<string>, loc: LspLocation) => {
    const abs = fileURLToPath(loc.uri);
    const rel = abs.startsWith(root + sep)
      ? abs
          .slice(root.length + 1)
          .split(sep)
          .join("/")
      : null;
    const inArtifact = rel !== null && files.has(rel);
    return {
      path: inArtifact ? rel : abs,
      line: loc.line + 1,
      character: loc.character,
      inArtifact,
    };
  };

  app.get("/api/lsp/status", async (c) => {
    const status: Record<string, unknown> = lsp.status();
    if (c.req.query("path")) {
      const { reason } = await resolve(c);
      status.navigation = reason ? { available: false, reason } : { available: true };
    }
    c.header("Cache-Control", "no-store");
    return c.json(status);
  });

  for (const op of ["definition", "references", "hover"] as const) {
    app.get(`/api/lsp/${op}`, async (c) => {
      const { id, seq, t, reason } = await resolve(c);
      if (!t) throw new ArtifactError(`Code navigation unavailable: ${reason}`, 404);
      const line = requireSequence(Number(c.req.query("line") ?? Number.NaN)) - 1;
      const character = requireSequence(Number(c.req.query("character") ?? Number.NaN), true);
      if (op === "hover") return c.json(await lsp.hover(t, line, character));
      const files = new Set(store.files(id, seq).map((f) => f.path));
      const found = await lsp[op](t, line, character);
      return c.json({ locations: found.slice(0, 200).map((l) => place(t.root, files, l)) });
    });
  }

  app.get("/api/lsp/symbols", async (c) => {
    const { t, reason } = await resolve(c);
    if (!t) throw new ArtifactError(`Code navigation unavailable: ${reason}`, 404);
    return c.json({ symbols: (await lsp.symbols(t)).map((s) => ({ ...s, line: s.line + 1 })) });
  });
}
