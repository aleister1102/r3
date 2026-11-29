// Wrapped rows need shrinkable code columns (minmax(0,1fr)) and pre-wrap text.
// Literal strings so Tailwind sees every class.
export interface WrapClasses {
  wrap: string;
  nowrap: string;
}

export const wrapClass = (pair: WrapClasses, wrap: boolean): string =>
  wrap ? pair.wrap : pair.nowrap;

export const CODE_TEXT: WrapClasses = {
  wrap: "shiki-code px-2 whitespace-pre-wrap break-words",
  nowrap: "shiki-code px-2 whitespace-pre",
};

export const SOURCE_GRID: WrapClasses = {
  wrap: "grid min-w-full grid-cols-[3.5rem_minmax(0,1fr)] font-mono text-xs max-md:grid-cols-[2.5rem_minmax(0,1fr)]",
  nowrap: "grid min-w-full grid-cols-[3.5rem_1fr] font-mono text-xs max-md:grid-cols-[2.5rem_1fr]",
};

// The unified row grid shared by the hunk row and the normal row. --gutter-w is
// the single source of the gutter column width: the two grid columns and
// GutterCell's sticky new-side pin (left-[var(--gutter-w)]) all read it. Below md
// the columns compress (3rem → 2.25rem) to give the code more of a phone's width.
export const DIFF_GRID: WrapClasses = {
  wrap: "grid min-w-full [--gutter-w:3rem] max-md:[--gutter-w:2.25rem] grid-cols-[var(--gutter-w)_var(--gutter-w)_minmax(0,1fr)] font-mono text-xs",
  nowrap:
    "grid min-w-full [--gutter-w:3rem] max-md:[--gutter-w:2.25rem] grid-cols-[var(--gutter-w)_var(--gutter-w)_1fr] font-mono text-xs",
};

// The split (side-by-side) row grid: ONE gutter per half, since each half shows
// only its own side's numbers. Same --gutter-w as the unified grid.
export const SPLIT_GRID: WrapClasses = {
  wrap: "grid min-w-full [--gutter-w:3rem] max-md:[--gutter-w:2.25rem] grid-cols-[var(--gutter-w)_minmax(0,1fr)] font-mono text-xs",
  nowrap:
    "grid min-w-full [--gutter-w:3rem] max-md:[--gutter-w:2.25rem] grid-cols-[var(--gutter-w)_1fr] font-mono text-xs",
};
