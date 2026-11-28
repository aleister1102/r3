import { useQuery } from "@tanstack/react-query";
import { ArtifactClient } from "../../shared/artifact-client.ts";
import { TOKEN } from "./api.ts";
import { applicationFetch } from "./application-fetch.ts";
import { hrefFor } from "./router.ts";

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

// Mirrors the extensions the daemon maps to a language server.
const SUPPORTED = /\.(?:[cm]?[jt]sx?|pyi?|md|markdown)$/i;
export const lspSupported = (path: string) => SUPPORTED.test(path);

const get = <T>(op: string, params: Record<string, string | number>) =>
  new ArtifactClient({
    url: `${location.origin}${hrefFor("/")}`,
    token: TOKEN,
    fetch: applicationFetch,
  }).json<T>("GET", `/api/lsp/${op}?${new URLSearchParams(params as Record<string, string>)}`);

export interface LspFile {
  artifact: string;
  seq: number;
  path: string;
}
export const lspApi = {
  status: (f: LspFile) =>
    get<{ navigation?: { available: boolean; reason?: string } }>("status", { ...f }),
  definition: (f: LspFile, line: number, character: number) =>
    get<{ locations: LspPlace[] }>("definition", { ...f, line, character }),
  references: (f: LspFile, line: number, character: number) =>
    get<{ locations: LspPlace[] }>("references", { ...f, line, character }),
  hover: (f: LspFile, line: number, character: number) =>
    get<{ text: string }>("hover", { ...f, line, character }),
  symbols: (f: LspFile) => get<{ symbols: LspSymbol[] }>("symbols", { ...f }),
};

// True when the daemon has a source directory for this file; false hides every
// navigation affordance (including on the static demo, where the route is absent).
export function useLspAvailable(file: LspFile, enabled: boolean) {
  const { artifact, seq, path } = file;
  const query = useQuery({
    queryKey: ["lsp-status", artifact, seq, path],
    queryFn: () => lspApi.status({ artifact, seq, path }),
    enabled: enabled && lspSupported(path),
    staleTime: 30_000,
    retry: false,
  });
  return query.data?.navigation?.available === true;
}
