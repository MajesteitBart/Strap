// Tiptap setup shared by every editor instance: plugin keys, base extensions,
// click and key handlers, and accent color blending.

import CodeBlockLowlight from "@tiptap/extension-code-block-lowlight";
import Placeholder from "@tiptap/extension-placeholder";
import { NodeSelection, PluginKey } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";
import StarterKit from "@tiptap/starter-kit";
import { common, createLowlight } from "lowlight";

export const slashPluginKey = new PluginKey("creedSlashCommand");
export const sectionTagPluginKey = new PluginKey("creedSectionTag");
export const sectionTagRefocusMetaKey = "creedSectionTagRefocus";

// Pre-bundled curated language set: js/ts/jsx/tsx, python, ruby, go, rust,
// java, c/cpp, cs, php, swift, kotlin, json, yaml, bash, sql, html, css,
// markdown, etc. Auto-detects when no language is specified on the node.
const lowlight = createLowlight(common);

// Convert a CSS color value (hex or CSS variable reference) into an
// alpha-blended variant. The accent system stores most colours as fixed
// hex strings, but the `mono` accent resolves to a `var(--accent-color-
// mono)` reference so it can theme-swap black ↔ white. parseInt-based
// hex parsing chokes on `var(...)` inputs and silently returns NaN,
// which produced invisible accent bars / tints in mono sections. Falling
// back to a runtime `color-mix(...)` expression keeps both shapes
// working uniformly.
export function withAlpha(color: string, alpha: number) {
  if (color.startsWith("#")) {
    const normalized = color.replace("#", "");
    const bigint = Number.parseInt(normalized, 16);
    if (Number.isFinite(bigint)) {
      const r = (bigint >> 16) & 255;
      const g = (bigint >> 8) & 255;
      const b = bigint & 255;
      return `rgba(${r}, ${g}, ${b}, ${alpha})`;
    }
  }
  // Anything that isn't a parseable hex (CSS vars, named colors, etc.)
  // gets blended via color-mix so the browser does the arithmetic with
  // the resolved colour at paint time.
  const pct = Math.max(0, Math.min(100, Math.round(alpha * 100)));
  return `color-mix(in srgb, ${color} ${pct}%, transparent)`;
}

// The schema and formatting extensions every editor instance shares. The
// suggestion menus and inline tags are added per instance.
export function createBaseExtensions(placeholder: string) {
  return [
    StarterKit.configure({
      heading: {
        levels: [2, 3, 4],
      },
      bulletList: {
        HTMLAttributes: {
          class: "creed-list creed-list-bullet",
        },
      },
      orderedList: {
        HTMLAttributes: {
          class: "creed-list creed-list-ordered",
        },
      },
      listItem: {
        HTMLAttributes: {
          class: "creed-list-item",
        },
      },
      blockquote: {
        HTMLAttributes: {
          class: "creed-callout",
        },
      },
      codeBlock: false,
      link: {
        openOnClick: false,
      },
    }),
    CodeBlockLowlight.configure({
      lowlight,
      // `null` here defers to lowlight.highlightAuto when the node has no
      // language attribute set, so longer snippets pick up the right
      // grammar without users needing to choose one.
      defaultLanguage: null,
      exitOnTripleEnter: false,
      HTMLAttributes: {
        class: "creed-code-block",
      },
    }),
    Placeholder.configure({
      placeholder,
    }),
  ];
}

// Cmd/Ctrl-click opens a link in a new tab instead of placing the caret.
export function handleEditorClick(_view: EditorView, _pos: number, event: MouseEvent) {
  if (!(event.metaKey || event.ctrlKey)) {
    return false;
  }

  const target =
    event.target instanceof Element
      ? event.target
      : event.target instanceof Text
        ? event.target.parentElement
        : null;
  if (!target) {
    return false;
  }

  const link = target.closest<HTMLAnchorElement>("a[href]");
  if (!link) {
    return false;
  }

  event.preventDefault();
  window.open(link.href, "_blank", "noopener,noreferrer");
  return true;
}

// Backspace removes a selected divider, or the divider just above an empty
// caret position, in one keystroke.
export function handleEditorKeyDown(view: EditorView, event: KeyboardEvent) {
  if (event.key !== "Backspace") {
    return false;
  }

  const { state } = view;
  const { selection } = state;

  if (
    selection instanceof NodeSelection &&
    selection.node.type.name === "horizontalRule"
  ) {
    event.preventDefault();
    view.dispatch(state.tr.deleteSelection().scrollIntoView());
    return true;
  }

  if (!selection.empty) {
    return false;
  }

  const { $from } = selection;

  if (
    $from.depth === 0 ||
    $from.parentOffset !== 0 ||
    !$from.parent.isTextblock
  ) {
    return false;
  }

  const parentDepth = $from.depth - 1;
  const siblingIndex = $from.index(parentDepth);

  if (siblingIndex === 0) {
    return false;
  }

  const parentNode = $from.node(parentDepth);
  const previousNode = parentNode.child(siblingIndex - 1);

  if (previousNode.type.name !== "horizontalRule") {
    return false;
  }

  const currentBlockStart = $from.before($from.depth);
  const previousNodeStart = currentBlockStart - previousNode.nodeSize;

  event.preventDefault();
  view.dispatch(
    state.tr
      .delete(
        previousNodeStart,
        previousNodeStart + previousNode.nodeSize,
      )
      .scrollIntoView(),
  );
  return true;
}
