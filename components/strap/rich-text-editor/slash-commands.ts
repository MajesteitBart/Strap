// The / command menu entries and how a query matches them.

import type { Editor, Range } from "@tiptap/core";
import {
  Code2,
  Heading2,
  Heading3,
  Heading4,
  List,
  ListOrdered,
  MessageSquareQuote,
  Minus,
  Pilcrow,
  PlusSquare,
} from "lucide-react";
import type { SlashCommand } from "./types";

function insertContentAndSelect(
  editor: Editor,
  range: Range,
  content: Parameters<Editor["commands"]["insertContentAt"]>[1],
  selectionOffset: number,
  replaceBlock = false,
) {
  const targetRange = replaceBlock
    ? {
        from: editor.state.selection.$from.before(
          editor.state.selection.$from.depth,
        ),
        to: editor.state.selection.$from.after(
          editor.state.selection.$from.depth,
        ),
      }
    : range;

  return editor
    .chain()
    .focus()
    .insertContentAt(targetRange, content, { updateSelection: false })
    .setTextSelection(targetRange.from + selectionOffset)
    .run();
}

export function matchesSlashCommand(command: SlashCommand, query: string) {
  const normalizedQuery = query.trim().toLowerCase();

  if (!normalizedQuery) {
    return true;
  }

  const haystack = [
    command.title,
    command.description,
    ...(command.keywords ?? []),
  ]
    .join(" ")
    .toLowerCase();

  return haystack.includes(normalizedQuery);
}

// The slash menu's block commands, in menu order. `onAddSectionAfter` backs
// the "New section" entry.
export function buildSlashCommands(onAddSectionAfter?: () => void): SlashCommand[] {
  return [
    {
      title: "Text",
      description: "Plain paragraph",
      icon: Pilcrow,
      keywords: ["paragraph", "body", "text"],
      run: (editor, range) => {
        // Insert a short Lorem ipsum placeholder so the user sees
        // something happened - and select it so the next keystroke
        // replaces it cleanly.
        const placeholder =
          "Lorem ipsum dolor sit amet, consectetur adipiscing elit.";
        const startPos = range.from;
        editor
          .chain()
          .focus()
          .deleteRange(range)
          .setParagraph()
          .insertContent(placeholder)
          .setTextSelection({
            from: startPos,
            to: startPos + placeholder.length,
          })
          .run();
      },
    },
    {
      title: "Heading 2",
      description: "Section heading",
      icon: Heading2,
      keywords: ["heading", "title", "h2"],
      run: (editor, range) =>
        editor
          .chain()
          .focus()
          .deleteRange(range)
          .setHeading({ level: 2 })
          .run(),
    },
    {
      title: "Heading 3",
      description: "Subsection heading",
      icon: Heading3,
      keywords: ["heading", "subtitle", "h3"],
      run: (editor, range) =>
        editor
          .chain()
          .focus()
          .deleteRange(range)
          .setHeading({ level: 3 })
          .run(),
    },
    {
      title: "Heading 4",
      description: "Minor heading",
      icon: Heading4,
      keywords: ["heading", "minor", "h4"],
      run: (editor, range) =>
        editor
          .chain()
          .focus()
          .deleteRange(range)
          .setHeading({ level: 4 })
          .run(),
    },
    {
      title: "Bullet list",
      description: "Unordered list",
      icon: List,
      keywords: ["list", "bullets", "unordered"],
      run: (editor, range) =>
        editor.chain().focus().deleteRange(range).toggleBulletList().run(),
    },
    {
      title: "Numbered list",
      description: "Ordered list",
      icon: ListOrdered,
      keywords: ["ordered", "list", "numbers", "numbered"],
      run: (editor, range) =>
        editor.chain().focus().deleteRange(range).toggleOrderedList().run(),
    },
    {
      title: "Code block",
      description: "Monospace block",
      icon: Code2,
      keywords: ["code", "snippet", "terminal", "config"],
      run: (editor, range) =>
        insertContentAndSelect(
          editor,
          range,
          {
            type: "codeBlock",
            // Leave language unset so lowlight auto-detects from content
            // as the user types or pastes a snippet.
            attrs: { language: null },
          },
          1,
          true,
        ),
    },
    {
      title: "Callout",
      description: "Highlighted note",
      icon: MessageSquareQuote,
      keywords: ["callout", "note", "tip", "highlight"],
      run: (editor, range) =>
        insertContentAndSelect(
          editor,
          range,
          {
            type: "blockquote",
            content: [{ type: "paragraph" }],
          },
          2,
          true,
        ),
    },
    {
      title: "Divider",
      description: "Section break",
      icon: Minus,
      keywords: ["divider", "separator", "rule"],
      run: (editor, range) =>
        insertContentAndSelect(
          editor,
          range,
          [{ type: "horizontalRule" }, { type: "paragraph" }],
          2,
          true,
        ),
    },
    {
      title: "New section",
      description: "Add section below",
      icon: PlusSquare,
      keywords: ["new section", "add section", "insert section"],
      run: (editor, range) => {
        editor.chain().focus().deleteRange(range).run();
        onAddSectionAfter?.();
      },
    },
  ];
}
