import { type RefObject, useEffect, useRef } from "react";
import { fileScrollKey, type ScrollToLine } from "./virtual.tsx";

export interface ArtifactCodeJump {
  path: string;
  start?: number;
  end?: number;
  side: "old" | "new";
  nonce: number;
}

// Observe hydration as well as the first paint: a retained context request can
// finish after the first scroll attempt. Each effect cleanup invalidates every
// queued frame so an older Locate cannot steal a newer jump.
//
// Neighbours above the target keep hydrating and measuring after the first
// frames (and a files review turns native scroll anchoring off), so a settled
// jump stays pinned: any later layout change re-aligns it until the reader
// interacts or `onSettled` hands scrolling to a rendered document.
export function useArtifactCodeJump({
  scopeRef,
  jump,
  seq,
  ready,
  scrollToLine,
  activate,
  onSettled,
}: {
  scopeRef: RefObject<HTMLElement | null>;
  jump: ArtifactCodeJump | null;
  seq: number | null;
  ready: boolean;
  scrollToLine: ScrollToLine;
  activate: (path: string, onReady?: () => void) => boolean;
  /** Return true when a rendered document took over scrolling. */
  onSettled?: (nonce: number) => boolean;
}) {
  const ownsScroll = useRef(false);
  useEffect(() => {
    const root = scopeRef.current;
    if (!root || !ready || !jump) return;
    let live = true;
    let frame = 0;
    let settled = false;
    let opening = false;
    let settleFrames = 0;
    let hydrated = false;
    let highlighting = true;
    let interrupted = false;
    let anchor: number | undefined;
    let lastWrittenTop: number | undefined;
    ownsScroll.current = true;
    let feedbackTimer: ReturnType<typeof setTimeout> | undefined;
    const selector = `[data-file="${CSS.escape(jump.path)}"]`;
    const clear = () => {
      for (const row of root.querySelectorAll(".r3-active-line"))
        row.classList.remove("r3-active-line");
    };
    const dismiss = () => {
      highlighting = false;
      interrupted = settled = true;
      ownsScroll.current = false;
      clearTimeout(feedbackTimer);
      cancelAnimationFrame(frame);
      frame = 0;
      clear();
    };
    const releaseIfMoved = () => {
      if (interrupted || lastWrittenTop === undefined) return;
      // A shrinking stack can clamp our own write. Any other pane movement
      // takes precedence, including scroll chained from a preview iframe.
      const expected = Math.min(lastWrittenTop, root.scrollHeight - root.clientHeight);
      if (Math.abs(root.scrollTop - expected) > 1) dismiss();
    };
    const paint = () => {
      frame = 0;
      if (!live || opening) return;
      releaseIfMoved();
      if (interrupted) return;
      const file = root.querySelector<HTMLElement>(selector);
      clear();
      if (!file) return;
      if (!settled) {
        // A retained preview can be hydrated while its fold is still opening.
        // A fixed number of frames cannot guarantee the final scroll extent.
        const transitions = file
          .getAnimations({ subtree: true })
          .filter(
            (animation) =>
              "transitionProperty" in animation &&
              animation.transitionProperty === "grid-template-rows" &&
              animation.playState === "running",
          );
        if (transitions.length) {
          opening = true;
          void Promise.allSettled(transitions.map((animation) => animation.finished)).then(() => {
            opening = false;
            if (!live || interrupted) return;
            settleFrames = 0;
            schedule();
          });
          return;
        }
      }
      if (highlighting && jump.start !== undefined) {
        for (const row of file.querySelectorAll<HTMLElement>(
          `[data-line][data-side="${jump.side}"], [data-${jump.side}-line]`,
        )) {
          const line = Number(row.getAttribute(`data-${jump.side}-line`) ?? row.dataset.line);
          if (line >= jump.start && line <= (jump.end ?? jump.start))
            row.classList.add("r3-active-line");
        }
      }
      if (anchor !== undefined) {
        // Follow layout shifts above the file without undoing scroll input
        // inside the preview iframe, which the parent window never receives.
        const offset =
          file.getBoundingClientRect().top - root.getBoundingClientRect().top + root.scrollTop;
        if (Math.abs(offset - anchor) > 0.5) root.scrollTop += offset - anchor;
        lastWrittenTop = root.scrollTop;
        anchor = offset;
        return;
      }
      if (!align(file)) return;
      if (jump.start === undefined) lastWrittenTop = root.scrollTop;
      if (settled) return;
      if (++settleFrames >= 4) {
        settled = true;
        if (hydrated) {
          const handedOff = onSettled?.(jump.nonce) === true;
          if (handedOff || jump.start === undefined)
            anchor =
              file.getBoundingClientRect().top - root.getBoundingClientRect().top + root.scrollTop;
          feedbackTimer = setTimeout(() => {
            highlighting = false;
            clear();
          }, 2000);
          if (handedOff) lastWrittenTop = root.scrollTop;
        }
      } else frame = requestAnimationFrame(paint);
    };
    const align = (file: HTMLElement) => {
      if (jump.start !== undefined) {
        const virtual = scrollToLine(fileScrollKey(seq, jump.path), jump.start, jump.side);
        const row = file.querySelector<HTMLElement>(
          `[data-line="${jump.start}"][data-side="${jump.side}"], [data-${jump.side}-line="${jump.start}"]`,
        );
        if (!virtual && !row) return false;
        if (!virtual && row)
          root.scrollTo({
            top:
              root.scrollTop +
              row.getBoundingClientRect().top -
              root.getBoundingClientRect().top -
              root.clientHeight * 0.3,
          });
      } else {
        const toolbar =
          Number.parseFloat(getComputedStyle(root).getPropertyValue("--pane-sticky-h")) || 0;
        root.scrollTo({
          top:
            root.scrollTop +
            file.getBoundingClientRect().top -
            root.getBoundingClientRect().top -
            toolbar,
        });
      }
      return true;
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(paint);
    };
    // Measured rows and hydrated bodies resize blocks without adding nodes.
    const resize = new ResizeObserver(schedule);
    const watch = () => {
      for (const block of root.querySelectorAll("[data-file]")) resize.observe(block);
    };
    const observer = new MutationObserver(() => {
      watch();
      schedule();
    });
    observer.observe(root, { childList: true, subtree: true });
    watch();
    const registered = activate(jump.path, () => {
      if (!live || interrupted) return;
      hydrated = true;
      // A distant file's placeholder can be shorter than the viewport. The
      // provisional jump then clamps at the old scroll limit; align again when
      // its real body arrives, even if the initial paint frames already settled.
      settled = false;
      settleFrames = 0;
      schedule();
    });
    if (!registered) hydrated = true;
    schedule();
    const events = ["pointerdown", "wheel", "keydown", "touchstart"] as const;
    for (const event of events)
      window.addEventListener(event, dismiss, { capture: true, passive: true });
    root.addEventListener("scroll", releaseIfMoved, { passive: true });
    return () => {
      live = false;
      ownsScroll.current = false;
      root.removeEventListener("scroll", releaseIfMoved);
      clearTimeout(feedbackTimer);
      for (const event of events) window.removeEventListener(event, dismiss, true);
      cancelAnimationFrame(frame);
      observer.disconnect();
      resize.disconnect();
      clear();
    };
  }, [scopeRef, jump, seq, ready, scrollToLine, activate, onSettled]);
  return ownsScroll;
}
