import { useQuery } from "@tanstack/react-query";
import {
  type CSSProperties,
  type MouseEvent,
  type ReactNode,
  useEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "../i18n.ts";
import { type LspFile, type LspPlace, lspApi } from "../lsp.ts";
import { usePointerCoarse } from "../mobile/usePointerCoarse.ts";
import { cn, StrokeIcon } from "../ui.tsx";

export type CodeNavOpen = (path: string, line: number) => void;

// Fixed panel: beside the tap point on desktop, a bottom sheet below md so a
// thumb can reach it. Outside taps, Escape, and scrolling dismiss it.
function Sheet({
  at,
  label,
  onClose,
  children,
}: {
  at: { x: number; y: number };
  label: string;
  onClose: () => void;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const away = (e: Event) => {
      if (!ref.current?.contains(e.target as Node)) onClose();
    };
    const key = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("pointerdown", away, true);
    window.addEventListener("scroll", away, { capture: true, passive: true });
    window.addEventListener("keydown", key);
    return () => {
      window.removeEventListener("pointerdown", away, true);
      window.removeEventListener("scroll", away, true);
      window.removeEventListener("keydown", key);
    };
  }, [onClose]);
  const width = Math.min(380, window.innerWidth - 16);
  // Below the word when the top half of the viewport, otherwise above it (the panel is at most half the viewport tall).
  const above = at.y > window.innerHeight / 2;
  const style = {
    "--x": `${Math.max(8, Math.min(at.x, window.innerWidth - width - 8))}px`,
    "--y": `${above ? window.innerHeight - at.y + 40 : at.y}px`,
  } as CSSProperties;
  return createPortal(
    // biome-ignore lint/a11y/useKeyWithClickEvents: portal clicks must not bubble through React to the file header
    <div
      ref={ref}
      onClick={(e) => e.stopPropagation()}
      role="dialog"
      aria-label={label}
      style={style}
      className={cn(
        "fixed z-50 flex max-h-[50dvh] flex-col overflow-hidden rounded-lg border border-neutral-200 bg-white text-xs shadow-lg max-md:inset-x-2 max-md:bottom-2 md:left-[var(--x)] md:w-[380px] dark:border-neutral-700 dark:bg-neutral-900",
        above ? "md:bottom-[var(--y)]" : "md:top-[var(--y)]",
      )}
    >
      <div className="flex items-center justify-between gap-2 border-b border-neutral-200 px-2 py-1 dark:border-neutral-700">
        <span className="truncate font-mono font-medium">{label}</span>
        <button
          type="button"
          aria-label={t("codeNav.close")}
          onClick={onClose}
          className="flex min-h-9 min-w-9 items-center justify-center rounded hover:bg-neutral-100 dark:hover:bg-neutral-800"
        >
          <StrokeIcon className="size-3.5">
            <path d="M6 6l12 12M18 6 6 18" />
          </StrokeIcon>
        </button>
      </div>
      <div className="overflow-y-auto">{children}</div>
    </div>,
    document.body,
  );
}

const rowClass =
  "block min-h-9 w-full px-3 py-2 text-left font-mono hover:bg-neutral-100 dark:hover:bg-neutral-800";

function Places({ places, onOpen }: { places: LspPlace[]; onOpen: (p: LspPlace) => void }) {
  const { t } = useTranslation();
  if (!places.length) return <p className="p-3 text-neutral-500">{t("codeNav.noResults")}</p>;
  return (
    <ul>
      {places.map((p) => (
        <li key={`${p.path}:${p.line}:${p.character}`}>
          {p.inArtifact ? (
            <button
              type="button"
              className={cn(rowClass, "text-primary-600 dark:text-primary-400")}
              onClick={() => onOpen(p)}
            >
              {p.path}:{p.line}
            </button>
          ) : (
            <span className={cn(rowClass, "cursor-default break-all text-neutral-500")}>
              {p.path}:{p.line}
            </span>
          )}
        </li>
      ))}
    </ul>
  );
}

const stripFences = (text: string) => text.replace(/^```\w*\n?|\n?```$/gm, "").trim();

function WordPanel({
  file,
  word,
  line,
  character,
  at,
  initialOp,
  onOpen,
  onClose,
}: {
  file: LspFile;
  word: string;
  line: number;
  character: number;
  at: { x: number; y: number };
  initialOp?: "definition" | "references";
  onOpen: CodeNavOpen;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const [op, setOp] = useState<"definition" | "references" | null>(initialOp ?? null);
  const hover = useQuery({
    queryKey: ["lsp-hover", file, line, character],
    queryFn: () => lspApi.hover(file, line, character),
    staleTime: 60_000,
    retry: false,
  });
  const found = useQuery({
    queryKey: ["lsp-places", op, file, line, character],
    queryFn: () => lspApi[op!](file, line, character),
    enabled: op !== null,
    staleTime: 60_000,
    retry: false,
  });
  const go = (p: LspPlace) => {
    onClose();
    onOpen(p.path, p.line);
  };
  const places = found.data?.locations;
  const single =
    op === "definition" && places?.length === 1 && places[0].inArtifact ? places[0] : null;
  // biome-ignore lint/correctness/useExhaustiveDependencies: jump once per result
  useEffect(() => {
    if (single) go(single);
  }, [single]);
  const text = hover.data ? stripFences(hover.data.text) : "";
  return (
    <Sheet at={at} label={word} onClose={onClose}>
      <div className="flex gap-1 p-2">
        {(["definition", "references"] as const).map((name) => (
          <button
            key={name}
            type="button"
            aria-pressed={op === name}
            onClick={() => setOp(name)}
            className="min-h-9 flex-1 rounded bg-neutral-100 px-2 font-medium hover:bg-neutral-200 aria-pressed:bg-neutral-200 dark:bg-neutral-800 dark:hover:bg-neutral-700 dark:aria-pressed:bg-neutral-700"
          >
            {t(name === "definition" ? "codeNav.definition" : "codeNav.references")}
          </button>
        ))}
      </div>
      {op ? (
        found.isPending ? (
          <p className="p-3 text-neutral-500">{t("codeNav.loading")}</p>
        ) : found.error ? (
          <p role="alert" className="p-3 text-red-600">
            {found.error.message}
          </p>
        ) : (
          <Places places={places ?? []} onOpen={go} />
        )
      ) : hover.isPending ? (
        <p className="p-3 text-neutral-500">{t("codeNav.loading")}</p>
      ) : (
        <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words px-3 pb-3 font-mono">
          {text || t("codeNav.noHover")}
        </pre>
      )}
    </Sheet>
  );
}

// Tap an identifier for hover, definition and references. Only a collapsed,
// single click acts, so drag/double-click selection for comments is untouched.
export function CodeNav({
  file,
  lines,
  onOpen,
  children,
}: {
  file: LspFile;
  lines: { text: string }[];
  onOpen: CodeNavOpen;
  children: ReactNode;
}) {
  const [word, setWord] = useState<{
    word: string;
    line: number;
    character: number;
    x: number;
    y: number;
    op?: "definition" | "references";
  } | null>(null);
  const [picked, setPicked] = useState<{
    word: string;
    line: number;
    character: number;
    x: number;
    y: number;
  } | null>(null);
  const { t } = useTranslation();
  const coarse = usePointerCoarse();
  const timer = useRef(0);
  const click = (e: MouseEvent) => {
    clearTimeout(timer.current);
    if (e.detail > 1 || !window.getSelection()?.isCollapsed) return;
    const code = (e.target as Element).closest("[data-source-text]");
    const row = code?.closest("[data-line]");
    if (!code || !row) return;
    const point = document.caretPositionFromPoint?.(e.clientX, e.clientY);
    const caret = point
      ? { node: point.offsetNode, offset: point.offset }
      : (() => {
          const r = document.caretRangeFromPoint?.(e.clientX, e.clientY);
          return r && { node: r.startContainer, offset: r.startOffset };
        })();
    if (!caret || !code.contains(caret.node)) return;
    const range = document.createRange();
    range.setStart(code, 0);
    range.setEnd(caret.node, caret.offset);
    const offset = range.toString().length;
    const lineNo = Number((row as HTMLElement).dataset.line);
    const text = lines[lineNo - 1]?.text ?? "";
    for (const m of text.matchAll(/[\w$]+/g)) {
      if (offset >= m.index && offset <= m.index + m[0].length) {
        const next = {
          word: m[0],
          line: lineNo,
          character: m.index,
          x: e.clientX,
          y: e.clientY + 14,
        };
        // Wait out a double-click: its second click cancels this, leaving the selection to comments.
        timer.current = window.setTimeout(() => {
          if (window.getSelection()?.isCollapsed) setWord(next);
        }, 250);
        return;
      }
    }
    setWord(null);
  };
  // A selection that is exactly one identifier gets Definition/References buttons
  // next to it. The selection itself is left alone, so commenting works as before.
  useEffect(() => {
    let settle = 0;
    const onChange = () => {
      clearTimeout(settle);
      setPicked(null);
      settle = window.setTimeout(() => {
        const selection = window.getSelection();
        const range = selection?.rangeCount ? selection.getRangeAt(0) : null;
        if (!range || range.collapsed) return;
        const code = range.startContainer.parentElement?.closest("[data-source-text]");
        const row = code?.closest("[data-line]");
        if (!code || !row || !code.contains(range.endContainer)) return;
        const prefix = document.createRange();
        prefix.setStart(code, 0);
        prefix.setEnd(range.startContainer, range.startOffset);
        const character = prefix.toString().length;
        const line = Number((row as HTMLElement).dataset.line);
        const selected = range.toString();
        const text = lines[line - 1]?.text ?? "";
        if (
          !/^[\w$]+$/.test(selected) ||
          text.slice(character, character + selected.length) !== selected
        )
          return;
        const rect = range.getBoundingClientRect();
        setPicked({
          word: selected,
          line,
          character,
          x: rect.left,
          y: rect.bottom + (coarse ? 48 : 6),
        });
      }, 250);
    };
    document.addEventListener("selectionchange", onChange);
    return () => {
      clearTimeout(settle);
      document.removeEventListener("selectionchange", onChange);
    };
  }, [lines, coarse]);
  return (
    <>
      {/* biome-ignore lint/a11y/useKeyWithClickEvents: pointer-only enhancement; the outline offers a keyboard path */}
      <div onClick={click}>{children}</div>
      {picked && !word && (
        <SelectionActions
          at={picked}
          labels={[t("codeNav.definition"), t("codeNav.references")]}
          onPick={(op) => {
            setWord({ ...picked, op });
            setPicked(null);
          }}
        />
      )}
      {word && (
        <WordPanel
          key={`${word.line}:${word.character}:${word.op}`}
          file={file}
          word={word.word}
          line={word.line}
          character={word.character}
          at={word}
          initialOp={word.op}
          onOpen={onOpen}
          onClose={() => setWord(null)}
        />
      )}
    </>
  );
}

function SelectionActions({
  at,
  onPick,
  labels,
}: {
  at: { x: number; y: number };
  onPick: (op: "definition" | "references") => void;
  labels: [string, string];
}) {
  const style = {
    left: Math.max(8, Math.min(at.x, window.innerWidth - 220)),
    top: Math.min(at.y, window.innerHeight - 56),
  };
  return createPortal(
    <div
      style={style}
      onMouseDown={(e) => e.preventDefault()}
      className="fixed z-50 flex gap-1 rounded-lg border border-neutral-200 bg-white p-1 text-xs shadow-lg select-none dark:border-neutral-700 dark:bg-neutral-900"
    >
      {(["definition", "references"] as const).map((op, i) => (
        <button
          key={op}
          type="button"
          onClick={() => onPick(op)}
          className="min-h-9 rounded px-3 font-medium whitespace-nowrap hover:bg-neutral-100 dark:hover:bg-neutral-800"
        >
          {labels[i]}
        </button>
      ))}
    </div>,
    document.body,
  );
}

export function OutlineButton({ file, onOpen }: { file: LspFile; onOpen: CodeNavOpen }) {
  const { t } = useTranslation();
  const [at, setAt] = useState<{ x: number; y: number } | null>(null);
  const symbols = useQuery({
    queryKey: ["lsp-symbols", file],
    queryFn: () => lspApi.symbols(file),
    enabled: at !== null,
    staleTime: 60_000,
    retry: false,
  });
  return (
    <>
      <button
        type="button"
        aria-label={t("codeNav.outline")}
        title={t("codeNav.outline")}
        onClick={(e) => {
          e.stopPropagation();
          const r = e.currentTarget.getBoundingClientRect();
          setAt({ x: r.left, y: r.bottom + 4 });
        }}
        className="flex shrink-0 items-center justify-center rounded px-1.5 py-0.5 text-[0.625rem] font-medium text-neutral-600 ring-1 ring-inset ring-neutral-300 hover:bg-neutral-100 max-md:min-w-7 pointer-coarse:min-h-7 pointer-coarse:min-w-7 dark:text-neutral-400 dark:ring-neutral-700 dark:hover:bg-neutral-800"
      >
        <span className="max-md:sr-only">{t("codeNav.outline")}</span>
        <StrokeIcon className="hidden size-3.5 max-md:block">
          <path d="M4 6h16M8 12h12M12 18h8" />
        </StrokeIcon>
      </button>
      {at && (
        <Sheet at={at} label={t("codeNav.outline")} onClose={() => setAt(null)}>
          {symbols.isPending ? (
            <p className="p-3 text-neutral-500">{t("codeNav.loading")}</p>
          ) : symbols.error ? (
            <p role="alert" className="p-3 text-red-600">
              {symbols.error.message}
            </p>
          ) : symbols.data.symbols.length ? (
            <ul>
              {symbols.data.symbols.map((s) => (
                <li key={`${s.line}:${s.name}:${s.depth}`}>
                  <button
                    type="button"
                    className={rowClass}
                    style={{ paddingLeft: `${0.75 + s.depth * 0.75}rem` }}
                    onClick={() => {
                      setAt(null);
                      onOpen(file.path, s.line);
                    }}
                  >
                    {s.name} <span className="text-neutral-500">:{s.line}</span>
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="p-3 text-neutral-500">{t("codeNav.noResults")}</p>
          )}
        </Sheet>
      )}
    </>
  );
}
