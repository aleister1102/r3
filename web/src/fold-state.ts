const STORAGE_KEY = "r3-fold-state-1";
const LIMIT = 1024;

export type FoldKind = "diff" | "file" | "dir";
export const foldKey = (artifact: string, version: number, kind: FoldKind, path: string) =>
  JSON.stringify([artifact, version, kind, path]);

// File-card open/closed states, kept for the tab session so a reload restores
// what the reader actually left on screen (including fold/unfold-all). Cards
// record only after a change from their initial state, so untouched cards keep
// following their viewed/autoFold defaults.
export class FoldStates {
  private readonly states = new Map<string, boolean>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  constructor(private readonly storage: () => Pick<Storage, "getItem" | "setItem"> | null) {
    try {
      const entries: unknown = JSON.parse(storage()?.getItem(STORAGE_KEY) ?? "[]");
      if (Array.isArray(entries))
        for (const entry of entries.slice(-LIMIT))
          if (Array.isArray(entry) && typeof entry[0] === "string" && typeof entry[1] === "boolean")
            this.states.set(entry[0], entry[1]);
    } catch {
      /* Storage is optional. */
    }
  }
  get(key: string | undefined): boolean | undefined {
    return key === undefined ? undefined : this.states.get(key);
  }
  set(key: string | undefined, open: boolean) {
    if (key === undefined || this.states.get(key) === open) return;
    this.states.delete(key);
    this.states.set(key, open);
    while (this.states.size > LIMIT) this.states.delete(this.states.keys().next().value!);
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.flush(), 200);
  }
  flush() {
    clearTimeout(this.timer);
    try {
      this.storage()?.setItem(STORAGE_KEY, JSON.stringify([...this.states]));
    } catch {
      /* Storage is optional. */
    }
  }
  forget(artifact: string) {
    for (const key of this.states.keys())
      if (key.startsWith(`[${JSON.stringify(artifact)},`)) this.states.delete(key);
    this.flush();
  }
}

export const foldStates = new FoldStates(() => sessionStorage);
if (typeof window !== "undefined") window.addEventListener("pagehide", () => foldStates.flush());
