"use client";

// The selection bubble toolbar and its buttons.

import { cn } from "@/lib/utils";
import type { Editor } from "@tiptap/core";
import { AnimatePresence, motion } from "framer-motion";
import {
  Bold,
  Code2,
  Heading2,
  Heading3,
  Heading4,
  Italic,
  Link2,
  Strikethrough,
} from "lucide-react";
import type { CSSProperties, ReactNode } from "react";
import { createPortal } from "react-dom";
import type { SelectionToolbarState } from "./types";

// The bubble menu shown over a text selection, portalled to the body so
// scroll containers and transforms can't clip it.
export function SelectionToolbarPortal({
  editor,
  selectionToolbar,
  readOnly,
  editorThemeStyle,
  onToggleLink,
}: {
  editor: Editor | null;
  selectionToolbar: SelectionToolbarState | null;
  readOnly: boolean;
  editorThemeStyle: CSSProperties;
  onToggleLink: () => void;
}) {
  return typeof document !== "undefined"
    ? createPortal(
        <AnimatePresence>
          {editor && selectionToolbar && !readOnly ? (
            <motion.div
              initial={{
                opacity: 0,
                y: selectionToolbar.placeBelow ? -4 : 4,
                scale: 0.98,
              }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{
                opacity: 0,
                y: selectionToolbar.placeBelow ? -4 : 4,
                scale: 0.98,
              }}
              transition={{ duration: 0.12, ease: [0.22, 1, 0.36, 1] }}
              className={cn(
                "fixed z-50 flex -translate-x-1/2 items-center gap-0.5 rounded-lg border border-[var(--strap-border)] bg-[var(--strap-surface)] p-1 text-[var(--strap-text-primary)] shadow-[0_6px_20px_rgba(28,28,26,0.10)]",
                selectionToolbar.placeBelow
                  ? "translate-y-0"
                  : "-translate-y-full",
              )}
              style={{
                ...editorThemeStyle,
                left: selectionToolbar.x,
                top: selectionToolbar.y,
              }}
              onMouseDown={(event) => {
                // Prevent the editor from blurring when a toolbar button is
                // clicked - keeps the selection alive so the command applies.
                event.preventDefault();
              }}
            >
              <ToolbarButton
                active={editor.isActive("heading", { level: 2 })}
                disabled={
                  editor.isActive("code") || editor.isActive("codeBlock")
                }
                onClick={() =>
                  editor.chain().focus().toggleHeading({ level: 2 }).run()
                }
                label="Heading 2"
              >
                <Heading2 className="h-3.5 w-3.5" />
              </ToolbarButton>
              <ToolbarButton
                active={editor.isActive("heading", { level: 3 })}
                disabled={
                  editor.isActive("code") || editor.isActive("codeBlock")
                }
                onClick={() =>
                  editor.chain().focus().toggleHeading({ level: 3 }).run()
                }
                label="Heading 3"
              >
                <Heading3 className="h-3.5 w-3.5" />
              </ToolbarButton>
              <ToolbarButton
                active={editor.isActive("heading", { level: 4 })}
                disabled={
                  editor.isActive("code") || editor.isActive("codeBlock")
                }
                onClick={() =>
                  editor.chain().focus().toggleHeading({ level: 4 }).run()
                }
                label="Heading 4"
              >
                <Heading4 className="h-3.5 w-3.5" />
              </ToolbarButton>
              <ToolbarDivider />
              <ToolbarButton
                active={editor.isActive("bold")}
                disabled={
                  editor.isActive("code") ||
                  !editor.can().chain().focus().toggleBold().run()
                }
                onClick={() => editor.chain().focus().toggleBold().run()}
                label="Bold"
              >
                <Bold className="h-3.5 w-3.5" />
              </ToolbarButton>
              <ToolbarButton
                active={editor.isActive("italic")}
                disabled={
                  editor.isActive("code") ||
                  !editor.can().chain().focus().toggleItalic().run()
                }
                onClick={() => editor.chain().focus().toggleItalic().run()}
                label="Italic"
              >
                <Italic className="h-3.5 w-3.5" />
              </ToolbarButton>
              <ToolbarButton
                active={editor.isActive("strike")}
                disabled={
                  editor.isActive("code") ||
                  !editor.can().chain().focus().toggleStrike().run()
                }
                onClick={() => editor.chain().focus().toggleStrike().run()}
                label="Strikethrough"
              >
                <Strikethrough className="h-3.5 w-3.5" />
              </ToolbarButton>
              <ToolbarButton
                active={editor.isActive("code")}
                disabled={!editor.can().chain().focus().toggleCode().run()}
                onClick={() => editor.chain().focus().toggleCode().run()}
                label="Inline code"
              >
                <Code2 className="h-3.5 w-3.5" />
              </ToolbarButton>
              <ToolbarDivider />
              <ToolbarButton
                active={editor.isActive("link")}
                disabled={
                  editor.isActive("code") || editor.isActive("codeBlock")
                }
                onClick={onToggleLink}
                label="Link"
              >
                <Link2 className="h-3.5 w-3.5" />
              </ToolbarButton>
            </motion.div>
          ) : null}
        </AnimatePresence>,
        document.body,
      )
    : null;
}

function ToolbarButton({
  active,
  disabled,
  children,
  onClick,
  label,
}: {
  active?: boolean;
  disabled?: boolean;
  children: ReactNode;
  onClick: () => void;
  label?: string;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      aria-label={label}
      title={label}
      className={cn(
        "flex h-7 w-7 items-center justify-center rounded-md text-[var(--strap-text-secondary)] transition-colors duration-100 hover:bg-[var(--strap-surface-raised)] hover:text-[var(--strap-text-primary)] disabled:cursor-not-allowed disabled:opacity-35 disabled:hover:bg-transparent disabled:hover:text-[var(--strap-text-secondary)]",
        active &&
          "bg-[var(--strap-surface-raised)] text-[var(--strap-text-primary)]",
      )}
    >
      {children}
    </button>
  );
}

function ToolbarDivider() {
  return (
    <span aria-hidden className="mx-0.5 h-4 w-px bg-[var(--strap-border)]" />
  );
}
