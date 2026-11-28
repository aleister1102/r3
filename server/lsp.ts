// Language-server navigation. A server runs per (language, workspace root) and
// speaks JSON-RPC over stdio. No installed dependency does LSP framing, so a small
// Content-Length framer lives here.

import { pathToFileURL } from "node:url";
import { ArtifactError } from "./artifact-validation.ts";

export const LSP_DEFAULTS: Record<string, string> = {
  typescript: "tsgo --lsp --stdio",
  python: "ty server",
  markdown: "marksman server",
};

const BY_EXTENSION: Record<string, [language: string, languageId: string]> = {
  ts: ["typescript", "typescript"],
  mts: ["typescript", "typescript"],
  cts: ["typescript", "typescript"],
  tsx: ["typescript", "typescriptreact"],
  js: ["typescript", "javascript"],
  mjs: ["typescript", "javascript"],
  cjs: ["typescript", "javascript"],
  jsx: ["typescript", "javascriptreact"],
  py: ["python", "python"],
  pyi: ["python", "python"],
  md: ["markdown", "markdown"],
  markdown: ["markdown", "markdown"],
};

export function lspLanguage(path: string): { language: string; languageId: string } | null {
  const hit = BY_EXTENSION[path.split(".").at(-1)?.toLowerCase() ?? ""];
  return hit ? { language: hit[0], languageId: hit[1] } : null;
}

export function frame(message: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(message));
  return Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`), body]);
}

// Incremental decoder: feed raw chunks, get every complete message so far.
export class FrameParser {
  private buffer = Buffer.alloc(0);
  push(chunk: Uint8Array): unknown[] {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    const out: unknown[] = [];
    for (;;) {
      const end = this.buffer.indexOf("\r\n\r\n");
      if (end < 0) break;
      const length = /content-length:\s*(\d+)/i.exec(this.buffer.toString("latin1", 0, end))?.[1];
      if (length === undefined) throw new Error("LSP frame without Content-Length");
      const start = end + 4;
      if (this.buffer.length < start + Number(length)) break;
      out.push(JSON.parse(this.buffer.toString("utf8", start, start + Number(length))));
      this.buffer = this.buffer.subarray(start + Number(length));
    }
    return out;
  }
}

type Message = {
  id?: number | string;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { message: string };
};

class LspClient {
  private nextId = 1;
  private pending = new Map<
    number,
    { resolve: (v: unknown) => void; reject: (e: Error) => void }
  >();
  private proc: Bun.Subprocess<"pipe", "pipe", "ignore">;
  readonly opened = new Map<string, { version: number; text: string }>();
  readonly exited: Promise<number>;

  constructor(cmd: string[], root: string) {
    this.proc = Bun.spawn({ cmd, cwd: root, stdin: "pipe", stdout: "pipe", stderr: "ignore" });
    void this.read();
    this.exited = this.proc.exited.then((code) => {
      for (const p of this.pending.values()) p.reject(new Error("language server exited"));
      this.pending.clear();
      return code;
    });
  }

  private async read() {
    const parser = new FrameParser();
    try {
      for await (const chunk of this.proc.stdout)
        for (const message of parser.push(chunk)) this.handle(message as Message);
    } catch {
      this.proc.kill();
    }
  }

  private handle(message: Message) {
    if (message.method !== undefined && message.id !== undefined) {
      // Server-to-client requests (configuration, capability registration, progress)
      // must be answered or some servers stall.
      const items = (message.params as { items?: unknown[] } | undefined)?.items;
      const result =
        message.method === "workspace/configuration" ? (items ?? []).map(() => null) : null;
      this.write({ jsonrpc: "2.0", id: message.id, result });
    } else if (typeof message.id === "number") {
      const p = this.pending.get(message.id);
      this.pending.delete(message.id);
      if (message.error) p?.reject(new Error(message.error.message));
      else p?.resolve(message.result);
    }
  }

  private write(message: unknown) {
    this.proc.stdin.write(frame(message));
    this.proc.stdin.flush();
  }

  notify(method: string, params: unknown) {
    this.write({ jsonrpc: "2.0", method, params });
  }

  request(method: string, params: unknown, timeoutMs = 20_000): Promise<unknown> {
    const id = this.nextId++;
    const { promise, resolve, reject } = Promise.withResolvers<unknown>();
    const timer = setTimeout(() => {
      this.pending.delete(id);
      reject(new Error(`${method} timed out`));
    }, timeoutMs);
    this.pending.set(id, {
      resolve: (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      reject: (e) => {
        clearTimeout(timer);
        reject(e);
      },
    });
    try {
      this.write({ jsonrpc: "2.0", id, method, params });
    } catch (error) {
      this.pending.get(id)?.reject(error as Error);
      this.pending.delete(id);
    }
    return promise;
  }

  async close() {
    try {
      await this.request("shutdown", null, 1000);
      this.notify("exit", null);
    } catch {}
    this.proc.kill();
    await this.exited;
  }
}

interface Entry {
  language: string;
  root: string;
  restarts: number;
  state: "starting" | "running" | "crashed" | "failed";
  client?: Promise<LspClient>;
}

export interface LspLocation {
  uri: string;
  line: number;
  character: number;
}
export interface LspSymbol {
  name: string;
  kind: number;
  line: number;
  depth: number;
}

const MAX_RESTARTS = 3;

export function parseCommand(command: string): string[] {
  return [...command.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3]);
}

export class LspManager {
  private entries = new Map<string, Entry>();
  private closed = false;
  // `commands` overrides LSP_DEFAULTS per language; an empty string turns a language off.
  constructor(private commands: Record<string, string> = {}) {}

  command(language: string): string[] {
    return parseCommand(this.commands[language] ?? LSP_DEFAULTS[language] ?? "");
  }

  status() {
    return {
      languages: Object.keys(LSP_DEFAULTS).map((language) => {
        const cmd = this.command(language);
        return {
          language,
          command: cmd.join(" "),
          enabled: cmd.length > 0,
          available: cmd.length > 0 && Bun.which(cmd[0]) !== null,
        };
      }),
      servers: [...this.entries.values()].map(({ language, root, state, restarts }) => ({
        language,
        root,
        state,
        restarts,
      })),
    };
  }

  private async start(entry: Entry): Promise<LspClient> {
    const cmd = this.command(entry.language);
    if (!cmd.length || !Bun.which(cmd[0]))
      throw new ArtifactError(
        `No language server for ${entry.language} (${cmd[0] ?? "disabled"})`,
        503,
      );
    const client = new LspClient(cmd, entry.root);
    const crashed = () => {
      entry.client = undefined;
      entry.state = ++entry.restarts > MAX_RESTARTS ? "failed" : "crashed";
    };
    try {
      const uri = pathToFileURL(entry.root).href;
      await client.request("initialize", {
        processId: process.pid,
        rootUri: uri,
        workspaceFolders: [{ uri, name: "root" }],
        capabilities: {
          textDocument: {
            hover: { contentFormat: ["markdown", "plaintext"] },
            documentSymbol: { hierarchicalDocumentSymbolSupport: true },
            definition: { linkSupport: true },
          },
        },
      });
      client.notify("initialized", {});
    } catch (error) {
      void client.close();
      crashed();
      throw new ArtifactError(`Language server failed to start: ${(error as Error).message}`, 502);
    }
    entry.state = "running";
    void client.exited.then(() => {
      if (!this.closed && entry.state === "running") crashed();
    });
    return client;
  }

  private async client(language: string, root: string): Promise<LspClient> {
    if (this.closed) throw new ArtifactError("Language servers are shut down", 503);
    const key = `${language}\0${root}`;
    let entry = this.entries.get(key);
    if (!entry) {
      entry = { language, root, restarts: 0, state: "starting" };
      this.entries.set(key, entry);
    }
    if (entry.state === "failed")
      throw new ArtifactError(`Language server for ${language} failed ${MAX_RESTARTS} times`, 503);
    if (!entry.client) {
      entry.state = "starting";
      const started = this.start(entry);
      entry.client = started;
      started.catch(() => {
        if (entry.client === started) entry.client = undefined;
      });
    }
    return entry.client;
  }

  private async call(
    t: { language: string; languageId: string; root: string; absPath: string; text: string },
    method: string,
    extra: Record<string, unknown>,
  ): Promise<unknown> {
    const client = await this.client(t.language, t.root);
    const uri = pathToFileURL(t.absPath).href;
    const doc = client.opened.get(uri);
    if (!doc) {
      client.opened.set(uri, { version: 1, text: t.text });
      client.notify("textDocument/didOpen", {
        textDocument: { uri, languageId: t.languageId, version: 1, text: t.text },
      });
    } else if (doc.text !== t.text) {
      doc.version++;
      doc.text = t.text;
      client.notify("textDocument/didChange", {
        textDocument: { uri, version: doc.version },
        contentChanges: [{ text: t.text }],
      });
    }
    try {
      return await client.request(method, { textDocument: { uri }, ...extra });
    } catch (error) {
      throw new ArtifactError(`Language server error: ${(error as Error).message}`, 502);
    }
  }

  async definition(t: Parameters<LspManager["call"]>[0], line: number, character: number) {
    return locations(
      await this.call(t, "textDocument/definition", { position: { line, character } }),
    );
  }

  async references(t: Parameters<LspManager["call"]>[0], line: number, character: number) {
    return locations(
      await this.call(t, "textDocument/references", {
        position: { line, character },
        context: { includeDeclaration: true },
      }),
    );
  }

  async hover(t: Parameters<LspManager["call"]>[0], line: number, character: number) {
    const result = (await this.call(t, "textDocument/hover", {
      position: { line, character },
    })) as {
      contents?: unknown;
    } | null;
    return { text: hoverText(result?.contents) };
  }

  async symbols(t: Parameters<LspManager["call"]>[0]): Promise<LspSymbol[]> {
    const result = (await this.call(t, "textDocument/documentSymbol", {})) as Array<{
      name: string;
      kind: number;
      selectionRange?: { start: { line: number } };
      location?: { range: { start: { line: number } } };
      children?: unknown[];
    }> | null;
    const out: LspSymbol[] = [];
    const walk = (list: NonNullable<typeof result>, depth: number) => {
      for (const s of list) {
        const line = (s.selectionRange ?? s.location?.range)?.start.line ?? 0;
        out.push({ name: s.name, kind: s.kind, line, depth });
        if (s.children) walk(s.children as NonNullable<typeof result>, depth + 1);
      }
    };
    walk(result ?? [], 0);
    return out;
  }

  async close() {
    this.closed = true;
    const clients = [...this.entries.values()].map((e) => e.client);
    this.entries.clear();
    await Promise.all(
      clients.map((c) =>
        c?.then(
          (client) => client.close(),
          () => {},
        ),
      ),
    );
  }
}

function locations(result: unknown): LspLocation[] {
  const list = Array.isArray(result) ? result : result ? [result] : [];
  return list.flatMap((item) => {
    const l = item as {
      uri?: string;
      range?: { start: { line: number; character: number } };
      targetUri?: string;
      targetSelectionRange?: { start: { line: number; character: number } };
    };
    const uri = l.targetUri ?? l.uri;
    const start = l.targetSelectionRange?.start ?? l.range?.start;
    return uri && start ? [{ uri, line: start.line, character: start.character }] : [];
  });
}

function hoverText(contents: unknown): string {
  if (!contents) return "";
  if (typeof contents === "string") return contents;
  if (Array.isArray(contents)) return contents.map(hoverText).filter(Boolean).join("\n\n");
  const c = contents as { value?: string; language?: string };
  if (typeof c.value !== "string") return "";
  return c.language ? `\`\`\`${c.language}\n${c.value}\n\`\`\`` : c.value;
}
