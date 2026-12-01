import type { PreviewBootstrap } from "../../shared/preview-protocol.ts";
import type { PreviewConnection } from "./preview-channel.ts";

// Serialized into trusted support for rendered Markdown only. It reports the
// document's own headings to the parent and selects one on request; it never
// carries HTML, routes or links.
export function installPreviewOutline(
  config: PreviewBootstrap,
  connection: PreviewConnection,
): void {
  let fitContent = false;
  const headings = (): HTMLHeadingElement[] =>
    Array.from(
      document.querySelectorAll<HTMLHeadingElement>(
        "main h1[id], main h2[id], main h3[id], main h4[id], main h5[id], main h6[id]",
      ),
    ).filter((heading) => !!heading.textContent?.trim());
  connection.subscribe((message) => {
    if (message?.contextId !== config.contextId) return;
    if (message.type === "r3-preview-display") {
      fitContent = !!message.display?.fitContent;
    } else if (message.type === "r3-preview-outline-request") {
      connection.send({
        type: "r3-preview-outline",
        headings: headings().map((heading) => ({
          id: heading.id,
          label: (heading.textContent ?? "").replace(/\s+/g, " ").trim(),
          level: Number(heading.tagName.slice(1)),
        })),
      });
    } else if (message.type === "r3-preview-heading" && typeof message.id === "string") {
      const target = headings().find((heading) => heading.id === message.id);
      if (!target) return;
      // Same report as a fitted fragment: the file stack positions the heading
      // below its sticky controls (or flush for the first heading).
      if (fitContent) {
        connection.send({
          type: "r3-preview-fragment",
          top: target.getBoundingClientRect().top + scrollY,
          first: target === document.querySelector("h1, h2, h3, h4, h5, h6"),
        });
      } else target.scrollIntoView();
    }
  });
}
