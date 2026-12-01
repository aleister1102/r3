import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createArtifactApi } from "../server/artifact-api.ts";
import { openArtifactStorage } from "../server/artifact-storage.ts";
import { eventually, openTestBrowser } from "./browser.ts";
import { browserLoweredCssPlugin } from "./spa-css.ts";

// File cards in a files stack and in a diff keep their visible fold state across
// a reload, per artifact, and fall back to usable defaults when browser storage
// is unavailable. Real publication/source/diff endpoints, temporary storage, fresh
// browser profile; the only observed signal is each card's Expand/Collapse button.
const build = await Bun.build({
  entrypoints: [join(import.meta.dir, "preview-workspace-fixture.tsx")],
  target: "browser",
  minify: true,
  define: { "process.env.NODE_ENV": '"production"' },
  plugins: [await browserLoweredCssPlugin()],
});
if (!build.success) throw new Error("Fold reload acceptance workspace failed to build");
const assets = new Map(build.outputs.map((output) => [output.path.split("/").at(-1)!, output]));
const script = build.outputs
  .find((output) => output.path.endsWith(".js"))!
  .path.split("/")
  .at(-1)!;
const css = build.outputs
  .find((output) => output.path.endsWith(".css"))!
  .path.split("/")
  .at(-1)!;

const PATHS = ["a.ts", "b.ts", "c.ts", "d.ts"];
const body = (name: string) => `export const ${name.replace(".ts", "")} = 1;\n`.repeat(20);
const root = await mkdtemp(join(tmpdir(), "r3-fold-reload-"));
const storage = await openArtifactStorage({ databasePath: join(root, "store.sqlite") });
const actor = { role: "human" as const, sessionId: null };
const files = storage.artifacts.create({ kind: "files", actor, title: "Fold files" });
await storage.artifacts.publish(files.id, {
  actor,
  expectedSeq: 0,
  publicationKey: "files",
  content: {
    kind: "files",
    files: PATHS.map((path) => ({
      path,
      mediaType: "text/plain",
      base64: Buffer.from(body(path)).toString("base64"),
    })),
  },
});
const diff = storage.artifacts.create({ kind: "diff", actor, title: "Fold diff" });
await storage.artifacts.publish(diff.id, {
  actor,
  expectedSeq: 0,
  publicationKey: "diff",
  content: {
    kind: "diff",
    patch: PATHS.map(
      (path) =>
        `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1,2 @@\n-before\n+after\n+${path}\n`,
    ).join(""),
  },
});
// Directory fixtures: three folders called "ui", a chained "one/two", and a
// folder that holds both files and a sub-folder.
const NESTED = [
  "deep/g.ts",
  "deep/one/two/h.ts",
  "docs/ui/a.ts",
  "docs/ui/c.ts",
  "src/lib/a.ts",
  "src/ui/a.ts",
  "src/ui/b.ts",
  "src/ui/inner/i.ts",
  "ui/a.ts",
];
// Sidebar rows in page order: "+dir/" open, "-dir/" closed, bare path for a
// visible file. "docs" holds one folder only, so it shows as the chained row "docs/ui".
const ALL_OPEN = [
  "+deep/",
  "+deep/one/two/",
  "deep/one/two/h.ts",
  "deep/g.ts",
  "+docs/ui/",
  "docs/ui/a.ts",
  "docs/ui/c.ts",
  "+src/",
  "+src/lib/",
  "src/lib/a.ts",
  "+src/ui/",
  "+src/ui/inner/",
  "src/ui/inner/i.ts",
  "src/ui/a.ts",
  "src/ui/b.ts",
  "+ui/",
  "ui/a.ts",
];
// Close `dir` in an expected row list: its own row flips, its subtree goes.
const closeDir = (rows: string[], dir: string) =>
  rows
    .filter((row) => !row.replace(/^[+-]/, "").startsWith(`${dir}/`) || row.endsWith(`${dir}/`))
    .map((row) => (row === `+${dir}/` ? `-${dir}/` : row));
// Runs in the page: walks the sidebar buttons, rebuilding each folder's full path
// from its indent. With a path, clicks that visible folder and reports `clicked`.
const WALK = `function (target) {
  const out = [];
  const stack = [];
  let clicked = false;
  const aside = document.querySelector("aside");
  for (const b of aside ? aside.querySelectorAll("button[aria-expanded], button[title]") : []) {
    if (b.title === "Hide files" || b.title === "Show files") continue;
    const visible = !b.closest("[inert]");
    if (b.hasAttribute("aria-expanded")) {
      stack.length = Math.round(parseFloat(b.parentElement.style.paddingLeft || "0") / 0.75);
      stack.push(b.textContent.replace(/\\/$/, ""));
      const path = stack.join("/");
      out.push({ visible, token: (b.getAttribute("aria-expanded") === "true" ? "+" : "-") + path + "/" });
      if (visible && !clicked && path === target) { b.click(); clicked = true; }
    } else out.push({ visible, token: b.title });
  }
  out.clicked = clicked;
  return out;
}`;
const nested = storage.artifacts.create({ kind: "files", actor, title: "Fold folders" });
for (const [seq, key] of [
  [0, "nested-1"],
  [1, "nested-2"],
] as const)
  await storage.artifacts.publish(nested.id, {
    actor,
    expectedSeq: seq,
    publicationKey: key,
    content: {
      kind: "files",
      files: NESTED.map((path) => ({
        path,
        mediaType: "text/plain",
        base64: Buffer.from(body(path)).toString("base64"),
      })),
    },
  });
const api = createArtifactApi(storage, {
  token: randomBytes(32).toString("base64url"),
  requireLogin: false,
  version: "acceptance",
  allowedHost: (host) => host === "localhost",
});
const app = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    const path = new URL(request.url).pathname;
    if (path.startsWith("/api/")) return api.app.fetch(request);
    const asset = assets.get(path.slice(1));
    if (asset) return new Response(asset);
    return new Response(
      `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/${css}"><style>html,body,#root{height:100%;margin:0}#root{display:flex;flex-direction:column}</style></head><body><div id="root"></div><script type="module" src="/${script}"></script></body></html>`,
      { headers: { "content-type": "text/html" } },
    );
  },
});

let closeBrowser: (() => Promise<void>) | undefined;
try {
  const browser = await openTestBrowser();
  closeBrowser = browser.close;
  const { targetId } = await browser.send("Target.createTarget", { url: "about:blank" });
  const page = await browser.attach(targetId);
  await page.command("Emulation.setDeviceMetricsOverride", {
    width: 1400,
    height: 1000,
    deviceScaleFactor: 1,
    mobile: false,
  });
  // One character per card in publication order: "x" expanded, "-" collapsed,
  // "?" for a card with no fold control (not rendered yet).
  const readState = () =>
    page.evaluate<string>(`[...document.querySelectorAll('[data-file]')].map(card =>
      card.querySelector('button[title="Collapse"]') ? "x"
        : card.querySelector('button[title="Expand"]') ? "-" : "?").join("")`);
  const ready = (label: string) =>
    eventually(async () => {
      const state = await readState();
      return state.length === PATHS.length && !state.includes("?");
    }, `${label}: every card rendered`);
  const expectState = (expected: string, label: string) =>
    eventually(async () => (await readState()) === expected, `${label} (want ${expected})`);
  const open = async (artifact: { id: string }, label: string) => {
    await page.command("Page.navigate", {
      url: `http://localhost:${app.port}/${artifact.id}?version=1`,
    });
    await ready(label);
  };
  const reload = async (label: string) => {
    // A user reloads well after the click; leave room for any deferred write.
    await Bun.sleep(400);
    await page.command("Page.reload");
    await ready(label);
  };
  const toggle = (path: string) =>
    page.evaluate(
      `document.querySelector('[data-file="${path}"] button[title="Collapse"], [data-file="${path}"] button[title="Expand"]').click()`,
    );
  const press = (title: string) =>
    page.evaluate(`document.querySelector('button[title="${title}"]').click()`);

  const finalState = new Map<string, string>();
  for (const [artifact, kind] of [
    [files, "files"],
    [diff, "diff"],
  ] as const) {
    await open(artifact, `${kind} first visit`);
    // Another artifact's folds (previous loop turn) must not leak in.
    await expectState("xxxx", `${kind}: fresh artifact starts expanded`);

    await toggle("a.ts");
    await toggle("c.ts");
    await expectState("-x-x", `${kind}: manual mixed fold`);
    await reload(`${kind} reload mixed`);
    await expectState("-x-x", `${kind}: mixed state survives reload, current card included`);

    // A later choice replaces the earlier one: the second reload sees the newest.
    await toggle("b.ts");
    await toggle("c.ts");
    await expectState("--xx", `${kind}: changed choices`);
    await reload(`${kind} reload changed`);
    await expectState("--xx", `${kind}: reload shows the latest choices, not the first`);

    // Bulk actions restore as bulk results in both directions.
    await press("Fold all files");
    await expectState("----", `${kind}: fold all`);
    await reload(`${kind} reload folded`);
    await expectState("----", `${kind}: fold all survives reload`);
    await press("Unfold all files");
    await expectState("xxxx", `${kind}: unfold all`);
    await reload(`${kind} reload unfolded`);
    await expectState("xxxx", `${kind}: unfold all survives reload`);

    // An explicit file jump unfolds its target and nothing else, and that
    // result is what a reload shows.
    await press("Fold all files");
    await expectState("----", `${kind}: folded before jump`);
    await page.evaluate("document.querySelector('button[title=\"d.ts\"]').click()");
    await expectState("---x", `${kind}: file list jump unfolds only its target`);
    await reload(`${kind} reload after jump`);
    await expectState("---x", `${kind}: jumped state survives reload`);
    // The selected file, folded by hand afterwards, stays folded on reload.
    await toggle("d.ts");
    await expectState("----", `${kind}: selected card folded by hand`);
    await reload(`${kind} reload selected folded`);
    await expectState("----", `${kind}: hand-folded selected card is not re-opened`);

    // Leave each artifact in a different final state for the isolation check.
    if (kind === "diff") {
      await press("Unfold all files");
      await toggle("b.ts");
      await expectState("x-xx", `${kind}: distinct final state`);
      await Bun.sleep(400);
    }
    finalState.set(kind, await readState());
  }

  // Scope isolation: each artifact still shows its own state after the other changed.
  for (const [artifact, kind] of [
    [files, "files"],
    [diff, "diff"],
  ] as const) {
    await open(artifact, `${kind} revisit`);
    await expectState(finalState.get(kind)!, `${kind}: own state after revisit`);
  }
  // Sidebar folders: nested, chained and same-named directories keep their own
  // open/closed choice across reload and navigation, per artifact version, and
  // fall back to everything open without storage.
  const sidebarOf = (target: { evaluate<T>(expression: string): Promise<T> }) =>
    target.evaluate<string[]>(`(${WALK})().filter(e => e.visible).map(e => e.token)`);
  const sidebar = () => sidebarOf(page);
  const clickDir = (path: string) =>
    page.evaluate<boolean>(`(${WALK})(${JSON.stringify(path)}).clicked`);
  const expectSidebar = (expected: string[], label: string) =>
    eventually(
      async () => JSON.stringify(await sidebar()) === JSON.stringify(expected),
      `${label} (want ${expected.join(" ")})`,
    );
  const openNested = async (artifact: { id: string }, version: number, label: string) => {
    await page.command("Page.navigate", {
      url: `http://localhost:${app.port}/${artifact.id}?version=${version}`,
    });
    await eventually(async () => (await sidebar()).length > 0, `${label}: sidebar rendered`);
  };
  const reloadNested = async (label: string) => {
    await Bun.sleep(400);
    await page.command("Page.reload");
    await eventually(async () => (await sidebar()).length > 0, `${label}: sidebar rendered`);
  };

  await openNested(nested, 1, "nested first visit");
  await expectSidebar(ALL_OPEN, "nested: every folder starts open");

  // Close one of three folders named "ui": the others and their files stay.
  assert.equal(await clickDir("src/ui"), true);
  const srcUiClosed = closeDir(ALL_OPEN, "src/ui");
  await expectSidebar(srcUiClosed, "nested: only src/ui closed");
  // A chained directory ("one/two") is one row with its own state.
  assert.equal(await clickDir("deep/one/two"), true);
  const chainClosed = closeDir(srcUiClosed, "deep/one/two");
  await expectSidebar(chainClosed, "nested: chained directory closed");
  await reloadNested("nested reload");
  await expectSidebar(chainClosed, "nested: folder choices survive reload");

  // Closing a parent hides its subtree; the child keeps its own earlier choice.
  assert.equal(await clickDir("src"), true);
  const parentClosed = closeDir(chainClosed, "src");
  await expectSidebar(parentClosed, "nested: closed parent hides its subtree");
  await reloadNested("nested reload closed parent");
  await expectSidebar(parentClosed, "nested: closed parent stays closed after reload");
  assert.equal(await clickDir("src"), true);
  await expectSidebar(chainClosed, "nested: reopening the parent shows the child's earlier choice");

  // Hiding and showing the whole sidebar keeps folder choices.
  await press("Hide files");
  await eventually(async () => (await sidebar()).length === 0, "sidebar hidden");
  await press("Show files");
  await expectSidebar(chainClosed, "nested: sidebar hide/show keeps folder choices");

  // Leaving the artifact and coming back (same tab) restores the choices.
  await Bun.sleep(400);
  await page.command("Page.navigate", { url: "about:blank" });
  await openNested(nested, 1, "nested return from blank");
  await expectSidebar(chainClosed, "nested: choices survive leaving and returning");
  await open(files, "other artifact between nested visits");
  await openNested(nested, 1, "nested return from other artifact");
  await expectSidebar(chainClosed, "nested: choices survive visiting another artifact");

  // Another version of the same artifact and another artifact have their own.
  await openNested(nested, 2, "nested version 2");
  await expectSidebar(ALL_OPEN, "nested: version 2 starts with every folder open");
  assert.equal(await clickDir("docs/ui"), true);
  await reloadNested("nested version 2 reload");
  assert.equal((await sidebar()).includes("-docs/ui/"), true, "version 2 keeps its own choice");
  await openNested(nested, 1, "nested back to version 1");
  await expectSidebar(chainClosed, "nested: version 1 unaffected by version 2");
  await open(files, "files after nested");
  await expectSidebar(PATHS, "a different artifact's sidebar is unaffected by nested folds");

  // A brand-new tab is a new browser session: nothing carries over.
  const second = await browser.send("Target.createTarget", { url: "about:blank" });
  const other = await browser.attach(second.targetId);
  await other.command("Emulation.setDeviceMetricsOverride", {
    width: 1400,
    height: 1000,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await other.command("Page.navigate", {
    url: `http://localhost:${app.port}/${nested.id}?version=1`,
  });
  await eventually(
    async () => JSON.stringify(await sidebarOf(other)) === JSON.stringify(ALL_OPEN),
    "a new tab starts with every folder open",
  );
  await browser.send("Target.closeTarget", { targetId: second.targetId });
  // Without usable browser storage the page still renders with every card open
  // and folding keeps working for the current document.
  await page.command("Page.addScriptToEvaluateOnNewDocument", {
    source: `for (const name of ["localStorage", "sessionStorage"])
      Object.defineProperty(window, name, { get() { throw new DOMException("denied", "SecurityError"); } });`,
  });
  await open(files, "storage unavailable");
  await expectState("xxxx", "storage unavailable: cards start expanded");
  await toggle("b.ts");
  await expectState("x-xx", "storage unavailable: folding still works");
  await reload("storage unavailable reload");
  await expectState("xxxx", "storage unavailable: nothing to restore after reload");
  await openNested(nested, 1, "nested storage unavailable");
  await expectSidebar(ALL_OPEN, "storage unavailable: every folder starts open");
  assert.equal(await clickDir("src/ui"), true);
  await expectSidebar(srcUiClosed, "storage unavailable: folder folding still works");
  await reloadNested("nested storage unavailable reload");
  await expectSidebar(ALL_OPEN, "storage unavailable: nothing to restore after reload");
  assert.equal(await page.evaluate("!!document.querySelector('[data-file]')"), true);
} finally {
  await closeBrowser?.();
  app.stop(true);
  await rm(root, { recursive: true, force: true });
}
