import { useQuery } from "@tanstack/react-query";
import { type LspFile, type LspPlace, type LspSymbol, lspLanguage } from "../../shared/lsp.ts";
import { artifactApi } from "./artifact-api.ts";

export type { LspFile, LspPlace, LspSymbol };

const at = (f: LspFile, line: number, character: number) => ({ ...f, line, character });
export const lspApi = {
  status: (f: LspFile) =>
    artifactApi.lsp<{ navigation?: { available: boolean; reason?: string } }>("status", { ...f }),
  definition: (f: LspFile, line: number, character: number) =>
    artifactApi.lsp<{ locations: LspPlace[] }>("definition", at(f, line, character)),
  references: (f: LspFile, line: number, character: number) =>
    artifactApi.lsp<{ locations: LspPlace[] }>("references", at(f, line, character)),
  hover: (f: LspFile, line: number, character: number) =>
    artifactApi.lsp<{ text: string }>("hover", at(f, line, character)),
  symbols: (f: LspFile) => artifactApi.lsp<{ symbols: LspSymbol[] }>("symbols", { ...f }),
};

// True when the daemon has a source directory for this file; false hides every
// navigation affordance (including on the static demo, where the route is absent).
export function useLspAvailable(file: LspFile, enabled: boolean) {
  const { artifact, seq, path } = file;
  const query = useQuery({
    queryKey: ["lsp-status", artifact, seq, path],
    queryFn: () => lspApi.status({ artifact, seq, path }),
    enabled: enabled && lspLanguage(path) !== null,
    staleTime: 30_000,
    retry: false,
  });
  return query.data?.navigation?.available === true;
}
