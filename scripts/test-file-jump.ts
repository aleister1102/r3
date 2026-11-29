import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createArtifactApi } from "../server/artifact-api.ts";
import { openArtifactStorage } from "../server/artifact-storage.ts";
import { eventually, openTestBrowser } from "./browser.ts";
import { browserLoweredCssPlugin } from "./spa-css.ts";

// A file jump must stay on its target while the files above it hydrate and grow
// after the jump's first frames. Blobs above the target arrive late on purpose.
const build = await Bun.build({
  entrypoints: [join(import.meta.dir, "preview-workspace-fixture.tsx")],
  target: "browser",
  minify: true,
  define: { "process.env.NODE_ENV": '"production"' },
  plugins: [await browserLoweredCssPlugin()],
});
if (!build.success) throw new Error("File jump acceptance workspace failed to build");
const assets = new Map(build.outputs.map((output) => [output.path.split("/").at(-1)!, output]));
const script = build.outputs
  .find((output) => output.path.endsWith(".js"))!
  .path.split("/")
  .at(-1)!;
const css = build.outputs
  .find((output) => output.path.endsWith(".css"))!
  .path.split("/")
  .at(-1)!;

const TARGET = "part-20.ts";
const { promise: aboveTarget, resolve: releaseNeighbors } = Promise.withResolvers<void>();
const root = await mkdtemp(join(tmpdir(), "r3-file-jump-"));
const storage = await openArtifactStorage({ databasePath: join(root, "store.sqlite") });
const actor = { role: "human" as const, sessionId: null };
const artifact = storage.artifacts.create({ kind: "files", actor, title: "File jump" });
await storage.artifacts.publish(artifact.id, {
  actor,
  expectedSeq: 0,
  publicationKey: "files",
  content: {
    kind: "files",
    files: Array.from({ length: 30 }, (_, index) => ({
      path: `part-${String(index).padStart(2, "0")}.ts`,
      mediaType: "text/plain",
      base64: Buffer.from(`export const part = ${index};\n`.repeat(100)).toString("base64"),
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
    const url = new URL(request.url);
    if (url.pathname.endsWith("/source")) {
      const path = url.searchParams.get("path") ?? "";
      if (path !== TARGET) await aboveTarget;
    }
    if (url.pathname.startsWith("/api/")) return api.app.fetch(request);
    const asset = assets.get(url.pathname.slice(1));
    if (asset) return new Response(asset);
    return new Response(
      `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/${css}"><style>html,body,#root{height:100%;margin:0}#root{display:flex;flex-direction:column}</style></head><body><div id="root"></div><script type="module" src="/${script}"></script></body></html>`,
      { headers: { "content-type": "text/html" } },
    );
  },
});

let browser: Awaited<ReturnType<typeof openTestBrowser>> | undefined;
try {
  browser = await openTestBrowser();
  const { targetId } = await browser.send("Target.createTarget", { url: "about:blank" });
  const page = await browser.attach(targetId);
  await page.command("Emulation.setDeviceMetricsOverride", {
    width: 1400,
    height: 1000,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await page.command("Page.navigate", {
    url: `http://localhost:${app.port}/?artifact=${artifact.id}&version=1`,
  });
  await eventually(
    () => page.evaluate("document.querySelectorAll('[data-file]').length === 30"),
    "complete progressive file stack",
  );
  const press = async (key: string, code: string, text?: string) => {
    await page.command("Input.dispatchKeyEvent", {
      type: "keyDown",
      key,
      code,
      ...(text ? { text, unmodifiedText: text } : {}),
    });
    await page.command("Input.dispatchKeyEvent", { type: "keyUp", key, code });
  };
  await press("f", "KeyF", "f");
  await eventually(
    () => page.evaluate("!!document.querySelector('.r3-file-picker input')"),
    "file picker opened by its shortcut",
  );
  await page.command("Input.insertText", { text: TARGET });
  await press("Enter", "Enter", "\r");
  const hydrated = (path: string) =>
    page.evaluate(`!!document.querySelector('[data-file="${path}"] [data-line]')`);
  const offset = () =>
    page.evaluate<number>(`(() => {
    const pane = document.querySelector('[data-artifact-content]');
    const file = pane.querySelector('[data-file="${TARGET}"]');
    const sticky = Number.parseFloat(getComputedStyle(pane).getPropertyValue('--pane-sticky-h')) || 0;
    return file.getBoundingClientRect().top - pane.getBoundingClientRect().top - sticky;
  })()`);
  await eventually(
    async () => (await hydrated(TARGET)) && Math.abs(await offset()) < 2,
    "target aligns before neighboring sources are released",
  );
  releaseNeighbors();
  await eventually(() => hydrated("part-19.ts"), "file above the target hydrates");
  const finalOffset = await offset();
  assert(
    Math.abs(finalOffset) < 2,
    `jumped file stays under the toolbar after the files above it hydrate (off by ${finalOffset}px)`,
  );
} finally {
  releaseNeighbors();
  await browser?.close();
  app.stop(true);
  await rm(root, { recursive: true, force: true });
}
