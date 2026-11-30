import { expect, test } from "bun:test";
import { FoldStates, foldKey } from "./fold-state.ts";

function memory() {
  let stored: string | null = null;
  return {
    storage: () => ({
      getItem: () => stored,
      setItem: (_: string, value: string) => {
        stored = value;
      },
    }),
    raw: () => stored,
  };
}

test("explicit fold states round-trip, are scoped, and are forgotten per artifact", () => {
  const m = memory();
  const folds = new FoldStates(m.storage);
  const a = foldKey("artifact_a", 2, "file", "a.md");
  const b = foldKey("artifact_b", 1, "diff", "a.md");
  folds.set(a, false);
  folds.set(b, true);
  folds.flush();
  const restored = new FoldStates(m.storage);
  expect(restored.get(a)).toBe(false);
  expect(restored.get(b)).toBe(true);
  expect(restored.get(foldKey("artifact_a", 3, "file", "a.md"))).toBeUndefined();
  expect(restored.get(undefined)).toBeUndefined();
  restored.forget("artifact_a");
  expect(new FoldStates(m.storage).get(a)).toBeUndefined();
  expect(new FoldStates(m.storage).get(b)).toBe(true);
});

test("directory folds are keyed by full path, artifact and version", () => {
  const key = (version: number, path: string) => foldKey("artifact_a", version, "dir", path);
  expect(key(1, "src/ui")).not.toBe(key(1, "docs/ui"));
  expect(key(1, "src/ui")).not.toBe(key(2, "src/ui"));
  expect(key(1, "src/ui")).not.toBe(foldKey("artifact_a", 1, "file", "src/ui"));
  const m = memory();
  const folds = new FoldStates(m.storage);
  folds.set(key(1, "src/ui"), false);
  folds.flush();
  const restored = new FoldStates(m.storage);
  expect(restored.get(key(1, "src/ui"))).toBe(false);
  expect(restored.get(key(1, "docs/ui"))).toBeUndefined();
});

test("missing, throwing or corrupt storage is harmless", () => {
  const throwing = new FoldStates(() => {
    throw new Error("denied");
  });
  throwing.set("k", true);
  throwing.flush();
  expect(throwing.get("k")).toBe(true);
  const corrupt = new FoldStates(() => ({
    getItem: () => '[["k",1],"x",["j",false]]',
    setItem() {},
  }));
  expect(corrupt.get("k")).toBeUndefined();
  expect(corrupt.get("j")).toBe(false);
  expect(new FoldStates(() => null).get("k")).toBeUndefined();
});
