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

const build = await Bun.build({
  entrypoints: [join(import.meta.dir, "preview-workspace-fixture.tsx")],
  target: "browser",
  minify: true,
  define: { "process.env.NODE_ENV": '"production"' },
  plugins: [await browserLoweredCssPlugin()],
});
if (!build.success) throw new Error("File navigation workspace failed to build");
const assets = new Map(build.outputs.map((output) => [output.path.split("/").at(-1)!, output]));
const js = [...assets.keys()].find((name) => name.endsWith(".js"))!;
const css = [...assets.keys()].find((name) => name.endsWith(".css"))!;
const root = await mkdtemp(join(tmpdir(), "r3-file-navigation-"));
const storage = await openArtifactStorage({ databasePath: join(root, "store.sqlite") });
const actor = { role: "human" as const, sessionId: null };
const artifact = storage.artifacts.create({ kind: "files", actor, title: "File navigation" });
const paragraphs = (count: number) =>
  Array.from({ length: count }, (_, index) => `Paragraph ${index}\n\n`).join("");
await storage.artifacts.publish(artifact.id, {
  actor,
  expectedSeq: 0,
  publicationKey: "navigation",
  content: {
    kind: "files",
    files: [
      {
        path: "a.md",
        mediaType: "text/markdown",
        base64: Buffer.from(
          "# Source document\n\n[Local](#local)\n\n[Destination](b.md#target)\n\n" +
            "[Top](b.md)\n\n[First heading](b.md#destination-document)\n\n" +
            "[Query](b.md?mode=detail#target)\n\n[Missing](missing.md#target)\n\n" +
            "[Source](source.txt)\n\n[Same file](a.md#local)\n\n[Same file repeat](a.md#repeat)\n\n" +
            "[Encoded](#caf%C3%A9)\n\n[Repeated](#repeat-1)\n\n[First here](#source-document)\n\n" +
            "[Absent](#absent)\n\n## Repeat\n\n" +
            paragraphs(8) +
            "## Café\n\n" +
            paragraphs(8) +
            "## Repeat\n\n" +
            paragraphs(8) +
            "## Local\n\n" +
            paragraphs(35),
        ).toString("base64"),
      },
      {
        path: "b.md",
        mediaType: "text/markdown",
        base64: Buffer.from(
          `# Destination document\n\n${paragraphs(75)}## Target\n\n${paragraphs(25)}`,
        ).toString("base64"),
      },
      {
        path: "source.txt",
        mediaType: "text/plain",
        base64: Buffer.from("Published source").toString("base64"),
      },
    ],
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
let destinationRead = Promise.resolve();
let releaseDestinationRead: (() => void) | undefined;
const app = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    const url = new URL(request.url);
    const path = url.pathname;
    if (path.endsWith("/r3/markdown") && url.searchParams.get("path") === "b.md")
      await destinationRead;
    if (path.startsWith(PREVIEW_PREFIX)) return preview.fetch(request);
    if (path.startsWith("/api/")) return api.app.fetch(request);
    const asset = assets.get(path.slice(1));
    if (asset) return new Response(asset);
    return new Response(
      `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/${css}"><style>html,body,#root{height:100%;margin:0}#root{display:flex;flex-direction:column}</style></head><body><div id="root"></div><script type="module" src="/${js}"></script></body></html>`,
      { headers: { "content-type": "text/html" } },
    );
  },
});
type Browser = Awaited<ReturnType<typeof openTestBrowser>>;
type Page = Awaited<ReturnType<Browser["attach"]>>;
type DocumentFrame = ReturnType<Page["inContext"]> & { contextId: number };
let browser: Browser | undefined;
try {
  browser = await openTestBrowser();
  for (const width of [1400, 390]) {
    destinationRead = new Promise((resolve) => {
      releaseDestinationRead = resolve;
    });
    const { browserContextId } = await browser.send("Target.createBrowserContext");
    const { targetId } = await browser.send("Target.createTarget", {
      url: "about:blank",
      browserContextId,
    });
    const page: Page = await browser.attach(targetId);
    await page.command("Emulation.setDeviceMetricsOverride", {
      width,
      height: 1000,
      deviceScaleFactor: 1,
      mobile: width < 768,
    });
    await page.command("Page.navigate", { url: `http://localhost:${app.port}/` });
    const documentAt = async (path: string, search?: string): Promise<DocumentFrame | null> => {
      for (const context of page.contexts.values()) {
        if (!context.auxData?.isDefault) continue;
        try {
          const frame = page.inContext(context.id);
          if (
            await frame.evaluate(
              `location.pathname.endsWith(${JSON.stringify(`/${path}`)}) && !!document.querySelector('main')${search === undefined ? "" : ` && location.search === ${JSON.stringify(search)}`}`,
            )
          )
            return { ...frame, contextId: context.id };
        } catch {
          /* Native query changes replace the current document. */
        }
      }
      return null;
    };
    const source = await eventually(() => documentAt("a.md"), "source Markdown");
    await eventually(
      () =>
        page.evaluate(
          "document.querySelector('[data-file=\"a.md\"] iframe')?.getAttribute('aria-hidden') === 'false'",
        ),
      "source preview is ready",
    );
    assert.equal(await documentAt("b.md"), null, "the destination document starts unloaded");
    const paneTop = (value: number) =>
      page.evaluate(`document.querySelector('[data-artifact-content]').scrollTop = ${value}`);
    const sourceLanded = async (id: string) => {
      const heading = await source.evaluate<number | null>(
        `document.getElementById(${JSON.stringify(id)})?.getBoundingClientRect().top ?? null`,
      );
      if (heading === null) return false;
      return page.evaluate<boolean>(`(() => {
        const card = document.querySelector('[data-file="a.md"]');
        const frame = card.querySelector('iframe');
        const header = card.querySelector('[data-file-header]');
        const pane = document.querySelector('[data-artifact-content]');
        const toolbar = [...pane.querySelectorAll('*')].find((element) => {
          const style = getComputedStyle(element);
          return style.position === 'sticky' && style.top === '0px';
        });
        if (${JSON.stringify(id)} === 'source-document')
          return Math.abs(card.getBoundingClientRect().top - toolbar.getBoundingClientRect().bottom + 1) <= 2;
        return Math.abs(frame.getBoundingClientRect().top + ${heading} - header.getBoundingClientRect().bottom - 8) <= 2;
      })()`);
    };
    const localLinks: [string, string][] = [
      ["#repeat-1", "repeat-1"],
      ["#caf%C3%A9", "café"],
      ["a.md#local", "local"],
      ["#source-document", "source-document"],
      ["a.md#repeat", "repeat"],
      ["#local", "local"],
    ];
    for (const [href, id] of localLinks) {
      // Start from the opposite end so a no-op cannot pass.
      await paneTop(id === "source-document" ? 3000 : 0);
      await source.evaluate(
        `document.querySelector(${JSON.stringify(`a[href="${href}"]`)}).click()`,
      );
      await eventually(() => sourceLanded(id), `same-document link ${href} scrolls the file stack`);
    }
    await eventually(() => source.evaluate("location.hash === '#local'"), "native local anchor");
    await paneTop(0);
    for (const [href, init] of [
      ["#repeat-1", "ctrlKey: true"],
      ["#repeat-1", "metaKey: true"],
      ["#repeat-1", "shiftKey: true"],
      ["#repeat-1", "altKey: true"],
      ["#absent", "button: 0"],
    ])
      assert.equal(
        await source.evaluate<boolean>(`(() => {
          let prevented;
          window.addEventListener('click', event => { prevented = event.defaultPrevented; event.preventDefault(); }, { once: true });
          document.querySelector(${JSON.stringify(`a[href="${href}"]`)}).dispatchEvent(
            new MouseEvent('click', { bubbles: true, cancelable: true, ${init} }));
          return prevented;
        })()`),
        false,
        `${href} with ${init} keeps native semantics`,
      );
    await Bun.sleep(300);
    assert.equal(
      await page.evaluate<number>(`document.querySelector('[data-artifact-content]').scrollTop`),
      0,
      "modified and missing same-document links do not scroll",
    );
    const historyLength = await page.evaluate<number>("history.length");
    const targetVisible = async (search: string, id = "target") => {
      try {
        const frame = await documentAt("b.md", search);
        if (!frame || !(await frame.evaluate("location.hash === '#" + id + "'"))) return false;
        const heading = await frame.evaluate<number>(
          "document.getElementById('" + id + "').getBoundingClientRect().top",
        );
        return await page.evaluate(
          `(() => {
          const frame = document.querySelector('[data-file="b.md"] iframe');
          const pane = document.querySelector('[data-artifact-content]');
          if (!frame || frame.getAttribute('aria-hidden') !== 'false') return false;
          const top = frame.getBoundingClientRect().top + ${heading};
          const header = document.querySelector('[data-file="b.md"] [data-file-header]');
          const card = document.querySelector('[data-file="b.md"]');
          const toolbar = [...pane.querySelectorAll('*')].find((element) => {
            const style = getComputedStyle(element);
            return style.position === 'sticky' && style.top === '0px';
          });
          if (${JSON.stringify(id)} === 'destination-document') {
            // The first heading opens the file: its card sits flush under the toolbar.
            return Math.abs(card.getBoundingClientRect().top - toolbar.getBoundingClientRect().bottom + 1) <= 2;
          }
          // Interior headings land 8px under the file's sticky header.
          return Math.abs(top - header.getBoundingClientRect().bottom - 8) <= 2;
        })()`,
        );
      } catch {
        return false;
      }
    };
    const follow = async (href: string, search: string, growSource = false, id = "target") => {
      await source.evaluate(
        `document.querySelector(${JSON.stringify(`a[href="${href}"]`)}).click()`,
      );
      if (growSource) {
        // Stand-in for late content (e.g. an image) growing the source above the
        // destination after the jump's first frames but before the destination loads.
        await Bun.sleep(400);
        await page.evaluate(`(() => {
          const spacer = document.createElement('div');
          spacer.style.height = '1500px';
          document.querySelector('[data-file="a.md"]').append(spacer);
        })()`);
        await Bun.sleep(200);
      }
      releaseDestinationRead?.();
      await eventually(() => targetVisible(search, id), `destination heading for ${href}`);
      assert.equal(
        await source.evaluate("document.querySelector('h1').textContent"),
        "Source document",
      );
      assert.equal(await source.evaluate("location.hash"), "#local");
      assert.equal(
        await page.evaluate("history.length"),
        historyLength,
        "handoff only scrolls the stack",
      );
    };
    await follow("b.md#target", "", true);
    await page.evaluate(
      'document.querySelector(\'[data-file="b.md"] button[title="Collapse"]\').click()',
    );
    await follow("b.md?mode=detail#target", "?mode=detail");
    // A plain fragment link must not inherit the destination's previous query.
    await follow("b.md#target", "");
    await follow("b.md#destination-document", "", false, "destination-document");
    await follow("b.md#target", "");
    await source.evaluate("document.querySelector('a[href=\"b.md\"]').click()");
    await eventually(async () => {
      const frame = await documentAt("b.md", "");
      if (!frame || !(await frame.evaluate("location.hash === ''"))) return false;
      const heading = await frame.evaluate<number>(
        "document.querySelector('h1').getBoundingClientRect().top",
      );
      return page.evaluate(`(() => {
        const frame = document.querySelector('[data-file="b.md"] iframe');
        const pane = document.querySelector('[data-artifact-content]');
        const header = document.querySelector('[data-file="b.md"] [data-file-header]');
        const top = frame.getBoundingClientRect().top + ${heading};
        return Math.abs(frame.getBoundingClientRect().top - pane.getBoundingClientRect().top) < 100 &&
          top >= header.getBoundingClientRect().bottom && top < pane.getBoundingClientRect().bottom - 40;
      })()`);
    }, "a link without a fragment opens the top of the long destination");
    for (const href of ["missing.md#target", "source.txt"]) {
      assert.equal(
        await source.evaluate(`(() => {
          let intercepted;
          window.addEventListener('click', event => {
            intercepted = event.defaultPrevented;
            event.preventDefault();
          }, { once: true });
          document.querySelector(${JSON.stringify(`a[href="${href}"]`)}).click();
          return intercepted;
        })()`),
        false,
        "missing and non-document links retain their existing native behavior",
      );
    }
    await source.evaluate("location.href = 'b.md#target'");
    const restored = await eventually(async () => {
      const frame = await documentAt("a.md");
      return frame?.contextId !== source.contextId ? frame : null;
    }, "source restored after native replacement");
    assert.equal(
      await restored.evaluate("document.querySelector('h1').textContent"),
      "Source document",
    );
    await eventually(() => targetVisible(""), "native replacement hands off its fragment");
    if (width === 1400) {
      await page.evaluate(
        `window.dispatchEvent(new KeyboardEvent('keydown', {key:'f', bubbles:true}))`,
      );
      await eventually(
        () => page.evaluate("!!document.querySelector('.r3-file-picker input')"),
        "file picker opens",
      );
      await page.command("Input.insertText", { text: "b.md" });
      await page.command("Input.dispatchKeyEvent", {
        type: "keyDown",
        key: "Enter",
        code: "Enter",
      });
      await page.command("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter" });
      const pane = `document.querySelector('[data-artifact-content]')`;
      const position = () => page.evaluate<number>(`${pane}.scrollTop`);
      const point = await eventually(
        () =>
          page.evaluate<{ x: number; y: number } | null>(`(() => {
        const pane = ${pane};
        const card = pane.querySelector('[data-file="b.md"]');
        const p = pane.getBoundingClientRect();
        const sticky = parseFloat(getComputedStyle(pane).getPropertyValue('--pane-sticky-h')) || 0;
        if (Math.abs(card.getBoundingClientRect().top - p.top - sticky) > 2) return null;
        const x = p.left + p.width / 2, y = p.top + p.height / 2;
        return document.elementFromPoint(x, y) === card.querySelector('iframe') ? { x, y } : null;
      })()`),
        "picker jump lands on the long rendered document",
      );
      const before = await position();
      await page.command("Input.dispatchMouseEvent", {
        type: "mouseWheel",
        ...point,
        deltaX: 0,
        deltaY: 600,
      });
      await eventually(
        async () => (await position()) > before + 300,
        "wheel scrolls through the preview",
      );
      await page.evaluate(`(() => {
        const {promise, resolve} = Promise.withResolvers();
        ${pane}.append(document.createComment('layout update'));
        requestAnimationFrame(() => requestAnimationFrame(resolve));
        return promise;
      })()`);
      assert((await position()) > before + 300, "layout updates preserve the reader's scroll");
    }
    await browser.send("Target.closeTarget", { targetId });
    await browser.send("Target.disposeBrowserContext", { browserContextId });
  }
  console.log(
    "File preview links: desktop/mobile heading handoff, cold/folded targets, query reset, native local anchors, source preservation, and replacement recovery passed.",
  );
} finally {
  releaseDestinationRead?.();
  await browser?.close();
  api.close();
  preview.close();
  await app.stop(true);
  storage.close();
  await rm(root, { recursive: true, force: true });
}
