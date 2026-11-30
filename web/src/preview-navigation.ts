import type { PreviewBootstrap } from "../../shared/preview-protocol.ts";
import type { PreviewConnection } from "./preview-channel.ts";

// Serialized into trusted support. File-stack links belong to the destination
// card; following one must not replace the source card's document or identity.
export function installPreviewNavigation(
  config: PreviewBootstrap,
  connection: PreviewConnection,
): void {
  let paths = new Set<string>();
  let fitContent = false;
  let lastNavigation: number | undefined;
  let frame = 0;
  const fragmentTarget = (hash: string): HTMLElement | null => {
    try {
      const id = decodeURIComponent(hash.slice(1));
      return id
        ? (document.getElementById(id) ?? document.getElementsByName(id)[0] ?? null)
        : document.body;
    } catch {
      return null;
    }
  };
  // A fitted document cannot scroll itself; its file stack positions the
  // heading below the sticky controls (or flush for the first heading).
  const reportFragment = (hash: string) => {
    const target = fragmentTarget(hash);
    if (!target) return;
    connection.send({
      type: "r3-preview-fragment",
      top: target.getBoundingClientRect().top + scrollY,
      first: target === document.querySelector("h1, h2, h3, h4, h5, h6"),
    });
  };
  connection.subscribe((message) => {
    if (message?.type !== "r3-preview-display" || message.contextId !== config.contextId) return;
    paths = new Set(message.display?.filePaths ?? []);
    fitContent = !!message.display?.fitContent;
    const navigation = message.display?.navigation;
    if (!navigation || navigation.nonce === lastNavigation) return;
    lastNavigation = navigation.nonce;
    const destination = new URL(location.pathname + navigation.route, location.href);
    if (destination.search !== location.search) {
      // A query can select a different state of this same published document.
      // Keep the scroll handoff out of the browser's Back/Forward history.
      location.replace(location.pathname + navigation.route);
      return;
    }
    if (destination.hash !== location.hash) location.replace(location.pathname + navigation.route);
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => {
      if (destination.hash.length > 1 && message.display?.fitContent) {
        reportFragment(destination.hash);
        return;
      }
      const fragment = fragmentTarget(destination.hash);
      if (!fragment) return;
      fragment.scrollIntoView({
        block: destination.hash.length > 1 ? "center" : "start",
        inline: "nearest",
      });
    });
  });
  window.addEventListener("click", (event) => {
    if (event.defaultPrevented || event.button !== 0 || event.altKey) return;
    const target = event.target instanceof Element ? event.target.closest("a[href]") : null;
    if (!(target instanceof HTMLAnchorElement) || target.hasAttribute("download")) return;
    let destination: URL;
    try {
      destination = new URL(target.href);
    } catch {
      return;
    }
    const root = new URL(config.resourceRoot);
    if (destination.origin !== root.origin || !destination.pathname.startsWith(root.pathname)) {
      // The sandbox blocks popups and top-level navigation, so the app opens
      // links that leave the artifact instead of this frame loading them.
      if (destination.protocol !== "http:" && destination.protocol !== "https:") return;
      event.preventDefault();
      connection.send({
        type: "r3-preview-open-link",
        href: destination.href,
        newTab: event.ctrlKey || event.metaKey || event.shiftKey || target.target === "_blank",
      });
      return;
    }
    if (
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey ||
      (target.target && target.target !== "_self")
    )
      return;
    if (
      fitContent &&
      destination.pathname === location.pathname &&
      destination.search === location.search &&
      destination.hash.length > 1
    ) {
      // The browser still updates the hash natively, but a fitted frame has no
      // scrollbar of its own: ask the file stack to bring the target into view.
      const hash = destination.hash;
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => reportFragment(hash));
      return;
    }
    if (!paths.size) return;
    let path: string;
    try {
      path = decodeURIComponent(destination.pathname.slice(root.pathname.length));
    } catch {
      return;
    }
    if (destination.pathname === location.pathname || !paths.has(path)) return;
    event.preventDefault();
    connection.send({
      type: "r3-preview-navigate",
      targetPath: path,
      route: destination.search + destination.hash || "#",
    });
  });
  window.addEventListener("pagehide", () => cancelAnimationFrame(frame));
}
