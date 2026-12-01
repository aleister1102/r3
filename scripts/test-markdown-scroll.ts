import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createArtifactApi } from "../server/artifact-api.ts";
import { openArtifactStorage } from "../server/artifact-storage.ts";
import { PREVIEW_PREFIX } from "../server/preview-contexts.ts";
import { PreviewHost } from "../server/preview-host.ts";
import { previewSupport } from "../server/preview-support.ts";
import { eventually, openTestBrowser } from "./browser.ts";
import { browserLoweredCssPlugin } from "./spa-css.ts";

// A rendered Markdown file that grows after the reader wheeled past its
// provisional shell into the next source must not drag the reader back into it.
const build = await Bun.build({
  entrypoints: [join(import.meta.dir, "preview-workspace-fixture.tsx")],
  target: "browser",
  minify: true,
  define: { "process.env.NODE_ENV": '"production"' },
  plugins: [await browserLoweredCssPlugin()],
});
if (!build.success) throw new Error("Markdown scroll acceptance workspace failed to build");
const assets = new Map(build.outputs.map((output) => [output.path.split("/").at(-1)!, output]));
const script = [...assets.keys()].find((name) => name.endsWith(".js"))!;
const css = [...assets.keys()].find((name) => name.endsWith(".css"))!;

const DOC = "skills/audit/SKILL.md";
const NEXT = "skills/audit/zz-big.py";
const python = (lines: number) =>
  Array.from({ length: lines }, (_, i) => `def f${i}(value):\n    return value + ${i}\n`).join(
    "\n",
  );
const text = (path: string) =>
  path === DOC
    ? `# Audit\n\n${Array.from({ length: 60 }, (_, i) => `## Step ${i}\n\n${"Readable words keep the line wrapping. ".repeat(10)}\n`).join("\n")}`
    : python(path === NEXT ? 4500 : 30);
const paths = [
  ...Array.from({ length: 20 }, (_, i) => `a/mod-${String(i).padStart(2, "0")}.py`),
  DOC,
  NEXT,
  ...Array.from({ length: 5 }, (_, i) => `z/mod-${i}.py`),
];
const root = await mkdtemp(join(tmpdir(), "r3-markdown-scroll-"));
const storage = await openArtifactStorage({ databasePath: join(root, "store.sqlite") });
const actor = { role: "human" as const, sessionId: null };
const artifact = storage.artifacts.create({ kind: "files", actor, title: "Markdown scroll" });
await storage.artifacts.publish(artifact.id, {
  actor,
  expectedSeq: 0,
  publicationKey: "files",
  content: {
    kind: "files",
    files: paths.map((path) => ({
      path,
      mediaType: path === DOC ? "text/markdown" : "text/x-python",
      base64: Buffer.from(text(path)).toString("base64"),
    })),
  },
});
const preview = new PreviewHost(storage.artifacts, previewSupport);
const api = createArtifactApi(
  storage,
  {
    token: randomBytes(32).toString("base64url"),
    requireLogin: false,
    version: "acceptance",
    allowedHost: (host) => host === "localhost",
  },
  { previews: preview },
);
const { promise: held, resolve: release } = Promise.withResolvers<void>();
const app = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  idleTimeout: 0,
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname.endsWith("/previews")) await held;
    if (url.pathname.startsWith(PREVIEW_PREFIX)) return preview.fetch(request);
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
    () => page.evaluate(`document.querySelectorAll('[data-file]').length === ${paths.length}`),
    "complete progressive file stack",
  );
  // Offset of the next source relative to the pane top.
  const nextTop = () =>
    page.evaluate<number>(`(() => {
    const pane = document.querySelector('[data-artifact-content]');
    return pane.querySelector('[data-file="${NEXT}"]').getBoundingClientRect().top - pane.getBoundingClientRect().top;
  })()`);
  const bounds = await page.evaluate<{ x: number; y: number }>(`(() => {
    const r = document.querySelector('[data-artifact-content]').getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  const wheel = (deltaY: number) =>
    page.command("Input.dispatchMouseEvent", { type: "mouseWheel", ...bounds, deltaX: 0, deltaY });
  // Cross the file header, not just the trailing edge of the placeholder.
  for (let i = 0; i < 100 && (await nextTop()) > -100; i++) {
    await wheel(1500);
    await Bun.sleep(30);
  }
  const before = await nextTop();
  assert(before <= -100, "reader reached the next source");
  release();
  await eventually(
    () =>
      page.evaluate(
        `document.querySelector('[data-file="${DOC}"] iframe')?.getBoundingClientRect().height > 3 * innerHeight`,
      ),
    "the Markdown preview above the reader grows to its measured height",
  );
  const after = await nextTop();
  assert(
    Math.abs(after - before) < 2,
    `reader stays in the next source when the document above grows (moved ${after - before}px)`,
  );
  await wheel(600);
  await eventually(async () => (await nextTop()) < after - 300, "wheel advances");
} finally {
  release();
  await browser?.close();
  app.stop(true);
  await rm(root, { recursive: true, force: true });
}
