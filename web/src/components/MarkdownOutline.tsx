import { useEffect, useState } from "react";
import { useTranslation } from "../i18n.ts";

type Heading = { id: string; label: string; level: number };

function parseHeadings(data: unknown, contextId: string, path: string): Heading[] | null {
  if (typeof data !== "object" || data === null) return null;
  const message = data as Record<string, unknown>;
  if (
    message.type !== "r3-preview-outline" ||
    message.contextId !== contextId ||
    message.path !== path ||
    !Array.isArray(message.headings)
  )
    return null;
  const headings: Heading[] = [];
  for (const item of message.headings) {
    if (typeof item !== "object" || item === null) return null;
    const { id, label, level } = item as Record<string, unknown>;
    if (
      typeof id !== "string" ||
      !id ||
      typeof label !== "string" ||
      !label ||
      typeof level !== "number" ||
      !Number.isInteger(level) ||
      level < 1 ||
      level > 6
    )
      return null;
    headings.push({ id, label, level });
  }
  return headings;
}

// Port-bound heading picker for rendered Markdown. Asks the preview for its
// outline, then asks it to jump when a heading is chosen.
export function MarkdownOutline({
  port,
  contextId,
  path,
}: {
  port: MessagePort;
  contextId: string;
  path: string;
}) {
  const { t } = useTranslation();
  const [headings, setHeadings] = useState<Heading[]>([]);
  useEffect(() => {
    setHeadings([]);
    const onMessage = (event: MessageEvent) => {
      const next = parseHeadings(event.data, contextId, path);
      if (next) setHeadings(next);
    };
    port.addEventListener("message", onMessage);
    port.postMessage({ contextId, type: "r3-preview-outline-request" });
    return () => port.removeEventListener("message", onMessage);
  }, [port, contextId, path]);
  if (!headings.length) return null;
  const label = t("markdownOutline.label");
  return (
    <select
      aria-label={label}
      value=""
      onChange={(event) => {
        const id = event.currentTarget.value;
        if (id) port.postMessage({ contextId, type: "r3-preview-heading", id });
      }}
      className="min-w-0 max-w-36 shrink-0 truncate rounded border border-neutral-300 bg-transparent px-1 text-[0.625rem] font-medium text-neutral-700 focus-visible:outline-2 focus-visible:outline-primary-500 max-md:max-w-28 dark:border-neutral-700 dark:text-neutral-300"
    >
      <option value="" disabled>
        {label}
      </option>
      {headings.map((heading, index) => (
        <option key={`${index}:${heading.id}`} value={heading.id}>
          {"\u00a0\u00a0".repeat(heading.level - 1)}
          {heading.label}
        </option>
      ))}
    </select>
  );
}
