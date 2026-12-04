// Section reference tags (#section): normalizing stored tags against the
// current sections, and matching the # trigger while typing.

import type { SectionTagTarget } from "@/components/strap/extensions/inline-tag";
import type Suggestion from "@tiptap/suggestion";
import type { SuggestionMatch } from "@tiptap/suggestion";

export function normalizeSectionReferenceTags(
  html: string,
  targets: SectionTagTarget[],
) {
  if (typeof window === "undefined" || !html.includes("creed-inline-tag")) {
    return html;
  }

  const parser = new DOMParser();
  const document = parser.parseFromString(`<div>${html}</div>`, "text/html");
  const root = document.body.firstElementChild;
  if (!root) return html;

  const targetByNormalized = new Map<string, SectionTagTarget>();
  for (const target of targets) {
    const names = [target.id, target.name];
    for (const name of names) {
      targetByNormalized.set(
        name
          .trim()
          .toLowerCase()
          .replace(/^#/, "")
          .replace(/[\s_-]+/g, ""),
        target,
      );
    }
  }

  root
    .querySelectorAll<HTMLElement>("span.creed-inline-tag")
    .forEach((node) => {
      const rawValue = node.getAttribute("data-tag") ?? node.textContent ?? "";
      const normalized = rawValue
        .trim()
        .toLowerCase()
        .replace(/^#/, "")
        .replace(/[\s_-]+/g, "");
      const target = targetByNormalized.get(normalized);

      if (!target) {
        const fallbackText = (node.textContent?.trim() || rawValue).replace(
          /^#+/,
          "",
        );
        node.replaceWith(document.createTextNode(`#${fallbackText}`));
        return;
      }

      node.setAttribute("data-tag", target.id);
      node.textContent = target.name;
    });

  return root.innerHTML;
}

export function findSectionTagSuggestionMatch({
  $position,
}: {
  $position: Parameters<
    NonNullable<Parameters<typeof Suggestion>[0]["findSuggestionMatch"]>
  >[0]["$position"];
}): SuggestionMatch {
  const textBeforeCursor = $position.parent.textBetween(
    0,
    $position.parentOffset,
    "",
    "",
  );
  const match = /(^|\s)#([A-Za-z0-9 _-]*)$/.exec(textBeforeCursor);

  if (!match || match.index === undefined) {
    return null;
  }

  const prefixLength = match[1]?.length ?? 0;
  const text = match[0].slice(prefixLength);
  const from = $position.pos - text.length;
  const to = $position.pos;

  if (from < $position.pos && to >= $position.pos) {
    return {
      range: { from, to },
      query: text.slice(1),
      text,
    };
  }

  return null;
}
