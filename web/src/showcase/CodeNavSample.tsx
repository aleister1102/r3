import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import type { LspFile, LspPlace } from "../../../shared/lsp.ts";
import { OutlineButton } from "../components/CodeNav.tsx";
import { SourceCode } from "../components/SourceCode.tsx";

const file: LspFile = { artifact: "artifact_documents", seq: 1, path: "main.ts" };
const text = [
  'import { greet } from "./util.ts";',
  "",
  'const message = greet("r3");',
  "console.log(message);",
];
const data = {
  lines: text.map((line, i) => ({
    lineNo: i + 1,
    text: line,
    html: line.replace(/&/g, "&amp;").replace(/</g, "&lt;"),
  })),
};
const definition: LspPlace = { path: "util.ts", line: 1, character: 16, inArtifact: true };
const references: LspPlace[] = [
  { path: "main.ts", line: 1, character: 9, inArtifact: true },
  { path: "main.ts", line: 3, character: 16, inArtifact: true },
  definition,
  { path: "/usr/lib/lib.d.ts", line: 42, character: 3, inArtifact: false },
];

// Tap `greet` (or select it) to open the panel; results come from seeded cache
// entries, so the sample needs no language server.
export function CodeNavSample({ announce }: { announce: (text: string) => void }) {
  const client = useQueryClient();
  useState(() => {
    for (const line of [1, 3]) {
      const character = line === 1 ? 9 : 16;
      client.setQueryData(["lsp-hover", file, line, character], {
        text: "```ts\nfunction greet(name: string): string\n```",
      });
      client.setQueryData(["lsp-places", "definition", file, line, character], {
        locations: [{ ...definition, inArtifact: false, path: "/src/util.ts" }],
      });
      client.setQueryData(["lsp-places", "references", file, line, character], {
        locations: references,
      });
    }
    client.setQueryData(["lsp-symbols", file], {
      symbols: [{ name: "message", kind: 13, line: 3, depth: 0 }],
    });
  });
  const open = (path: string, line: number) => announce(`Sample jump: ${path}:${line}`);
  return (
    <div className="max-w-2xl border border-neutral-300 dark:border-neutral-700">
      <div className="flex items-center justify-between border-b border-neutral-300 px-3 py-1 text-xs dark:border-neutral-700">
        <span className="font-mono">{file.path}</span>
        <OutlineButton file={file} onOpen={open} />
      </div>
      <SourceCode
        data={data}
        path={file.path}
        regions={[]}
        onPickLines={(_, start, end) => announce(`Sample line target: ${start}–${end}`)}
        nav={{ file, onOpen: open }}
      />
    </div>
  );
}
