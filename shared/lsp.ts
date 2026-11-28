// Shared by the daemon and the web client so both agree on which files navigate.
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

export interface LspFile {
  artifact: string;
  seq: number;
  path: string;
}

export interface LspPlace {
  path: string;
  line: number;
  character: number;
  inArtifact: boolean;
}

export interface LspSymbol {
  name: string;
  kind: number;
  line: number;
  depth: number;
}
