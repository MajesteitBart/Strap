"use client";

// The rich text editor for one Strap section.

import { InlineTagMark, type SectionTagTarget } from "@/components/strap/extensions/inline-tag";
import type { Editor } from "@tiptap/core";
import { EditorContent, useEditor } from "@tiptap/react";
import { exitSuggestion } from "@tiptap/suggestion";
import type { CSSProperties } from "react";
import { startTransition, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { RichTextEditorProps, SelectionToolbarState, SlashCommand } from "./types";
import {
  withAlpha,
  createBaseExtensions,
  handleEditorClick,
  handleEditorKeyDown,
  sectionTagPluginKey,
  sectionTagRefocusMetaKey,
} from "./editor-config";
import { normalizeSectionReferenceTags } from "./tag-normalization";
import { buildSlashCommands } from "./slash-commands";
import { useSlashCommandMenu, useSectionTagMenu } from "./suggestion-menus";
import { SectionTagPickerPortal, SlashMenuPortal } from "./menus";
import { SelectionToolbarPortal } from "./toolbar";
import { LinkDialog } from "./link-dialog";

export function RichTextEditor({
  sectionId,
  content,
  readOnly = false,
  placeholder = "Write something useful for your future agents.",
  accentColor = "#6B7280",
  sectionTagTargets = [],
  density = "default",
  onChange,
  onAddSectionAfter,
}: RichTextEditorProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  // Track the most recent HTML we emitted so the content-sync effect can
  // skip the round-trip getHTML() / setContent() when the parent rerenders
  // with the same string we just sent it. Without this every keystroke
  // serializes the entire ProseMirror doc twice.
  const lastEmittedHtmlRef = useRef<string | null>(content);
  const sectionTagTargetsRef = useRef<SectionTagTarget[]>(sectionTagTargets);
  const [selectionToolbar, setSelectionToolbar] =
    useState<SelectionToolbarState | null>(null);
  const [linkDialogOpen, setLinkDialogOpen] = useState(false);
  const [linkDraft, setLinkDraft] = useState("");
  const [modifierLinkMode, setModifierLinkMode] = useState(false);
  const editorThemeStyle = useMemo(
    () =>
      ({
        "--section-accent": accentColor,
        "--section-accent-tint": withAlpha(accentColor, 0.11),
        "--section-accent-border": withAlpha(accentColor, 0.12),
        "--section-accent-bar": withAlpha(accentColor, 0.82),
      }) as CSSProperties,
    [accentColor],
  );

  useEffect(() => {
    sectionTagTargetsRef.current = sectionTagTargets;
  }, [sectionTagTargets]);

  const commands = useMemo<SlashCommand[]>(
    () => buildSlashCommands(onAddSectionAfter),
    [onAddSectionAfter],
  );

  const inlineTagExtension = useMemo(
    () =>
      InlineTagMark.configure({
        getTargets: () => sectionTagTargetsRef.current,
      }),
    [],
  );

  const sectionIdRef = useRef(sectionId);
  useEffect(() => {
    sectionIdRef.current = sectionId;
  }, [sectionId]);

  const {
    slashState,
    slashIndex,
    setSlashIndex,
    selectSlashItem,
    slashCommandExtension,
  } = useSlashCommandMenu({ readOnly, commands });
  const {
    sectionTagState,
    sectionTagIndex,
    setSectionTagIndex,
    selectSectionTagItem,
    sectionTagExtension,
    resetSectionTagMenu,
  } = useSectionTagMenu({ readOnly, containerRef, sectionTagTargetsRef });

  const editor = useEditor({
    immediatelyRender: false,
    editable: !readOnly,
    extensions: [
      ...createBaseExtensions(placeholder),
      inlineTagExtension,
      slashCommandExtension,
      sectionTagExtension,
    ],
    content,
    editorProps: {
      attributes: {
        class:
          density === "continuation"
            ? "continuation-editor min-h-[56px] pb-0 text-[var(--strap-text-primary)]"
            : "min-h-[56px] pb-2 text-[var(--strap-text-primary)]",
      },
      handleClick: handleEditorClick,
      handleKeyDown: handleEditorKeyDown,
    },
    onUpdate({ editor }) {
      const html = normalizeSectionReferenceTags(
        editor.getHTML(),
        sectionTagTargetsRef.current,
      );
      lastEmittedHtmlRef.current = html;
      // Push the parent state update into a transition so React doesn't block
      // the keystroke's paint on the resulting cascade of re-renders.
      // Persistence is already debounced downstream (see creed-provider).
      startTransition(() => {
        onChange(html);
      });
      syncSelectionToolbar(editor);
    },
    onSelectionUpdate({ editor }) {
      syncSelectionToolbar(editor);
    },
  });

  const closeSectionTagMenu = useCallback(() => {
    if (editor) {
      exitSuggestion(editor.view, sectionTagPluginKey);
    }
    resetSectionTagMenu();
  }, [editor, resetSectionTagMenu]);

  const refreshSectionTagMenu = useCallback(() => {
    if (!editor || readOnly) return;
    window.requestAnimationFrame(() => {
      if (!editor.isFocused) return;
      editor.view.dispatch(
        editor.state.tr.setMeta(sectionTagRefocusMetaKey, true),
      );
    });
  }, [editor, readOnly]);

  useEffect(() => {
    if (!sectionTagState) return;

    function isInsideSectionTagSurface(target: EventTarget | null) {
      if (!(target instanceof Node)) return false;
      return Boolean(
        containerRef.current?.contains(target) ||
        (target instanceof Element &&
          target.closest("[data-creed-section-tag-popup]")),
      );
    }

    function onPointerDown(event: PointerEvent) {
      if (!isInsideSectionTagSurface(event.target)) {
        closeSectionTagMenu();
      }
    }

    function onFocusIn(event: FocusEvent) {
      if (!isInsideSectionTagSurface(event.target)) {
        closeSectionTagMenu();
      }
    }

    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("focusin", onFocusIn, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("focusin", onFocusIn, true);
    };
  }, [closeSectionTagMenu, sectionTagState]);

  useEffect(() => {
    if (!editor || readOnly) return;

    function onKeyDown(event: KeyboardEvent) {
      if (event.metaKey || event.ctrlKey) {
        setModifierLinkMode(true);
      }
    }

    function onKeyUp(event: KeyboardEvent) {
      if (!(event.metaKey || event.ctrlKey)) {
        setModifierLinkMode(false);
      }
    }

    function onBlur() {
      setModifierLinkMode(false);
    }

    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", onBlur);
    };
  }, [editor, readOnly]);

  useEffect(() => {
    if (!editor || readOnly) return;

    function onPointerUp(event: PointerEvent) {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (!containerRef.current?.contains(target)) return;
      if (
        target instanceof Element &&
        target.closest("[data-creed-section-tag-popup]")
      ) {
        return;
      }
      refreshSectionTagMenu();
    }

    document.addEventListener("pointerup", onPointerUp, true);
    return () => {
      document.removeEventListener("pointerup", onPointerUp, true);
    };
  }, [editor, readOnly, refreshSectionTagMenu]);

  function syncSelectionToolbar(currentEditor: Editor) {
    if (readOnly) {
      setSelectionToolbar(null);
      return;
    }

    const { state } = currentEditor;
    const { selection } = state;

    // Bail for empty selections, NodeSelections (drag handles), and any
    // selection where the editor isn't focused - Notion only shows the
    // bubble menu while a *user* selection is live.
    if (selection.empty || !currentEditor.isFocused) {
      setSelectionToolbar(null);
      return;
    }

    const SELECTION_GAP = 8;
    const TOOLBAR_HEIGHT = 36;
    const VIEWPORT_PADDING = 8;
    const VIEWPORT_WIDTH = window.innerWidth;
    const VIEWPORT_HEIGHT = window.innerHeight;

    // Use ProseMirror's selection coordinates as the source of truth. Browser
    // DOM Range rectangles can include odd line boxes inside list items, which
    // makes the toolbar jump far away from the highlighted text.
    let rect: DOMRect | null = null;
    try {
      const start = currentEditor.view.coordsAtPos(selection.from);
      const end = currentEditor.view.coordsAtPos(selection.to);
      const left = Math.min(start.left, end.left);
      const right = Math.max(start.right, end.right);
      const top = Math.min(start.top, end.top);
      const bottom = Math.max(start.bottom, end.bottom);
      rect = new DOMRect(left, top, right - left, bottom - top);
    } catch {
      const domSelection = window.getSelection();
      if (domSelection && domSelection.rangeCount > 0) {
        const domRects = Array.from(
          domSelection.getRangeAt(0).getClientRects(),
        ).filter((item) => item.width > 0 || item.height > 0);
        rect = domRects[0] ?? null;
      }
    }

    if (!rect) return;

    // Centre horizontally on the selection's bounding rect, then clamp so the
    // toolbar never crosses the viewport edge - the rendered element uses a
    // -50% translateX, so x is the centre point.
    const centreX = rect.left + rect.width / 2;
    const placeBelow =
      rect.top - TOOLBAR_HEIGHT - SELECTION_GAP < VIEWPORT_PADDING;
    const y = placeBelow
      ? Math.min(
          rect.bottom + SELECTION_GAP,
          VIEWPORT_HEIGHT - TOOLBAR_HEIGHT - VIEWPORT_PADDING,
        )
      : Math.max(rect.top - SELECTION_GAP, VIEWPORT_PADDING + TOOLBAR_HEIGHT);

    // Clamp X so the toolbar stays fully on-screen even when the selection
    // hugs the left/right edge of the viewport. We assume a 320px max width;
    // the actual element is shorter but this gives a safe margin.
    const HALF_WIDTH = 160;
    const x = Math.max(
      VIEWPORT_PADDING + HALF_WIDTH,
      Math.min(centreX, VIEWPORT_WIDTH - VIEWPORT_PADDING - HALF_WIDTH),
    );

    setSelectionToolbar((prev) => {
      if (
        prev &&
        prev.x === x &&
        prev.y === y &&
        prev.placeBelow === placeBelow
      ) {
        return prev;
      }
      return { x, y, placeBelow };
    });
  }

  function toggleLink() {
    if (!editor) {
      return;
    }

    const previous = editor.getAttributes("link").href as string | undefined;
    setLinkDraft(previous ?? "");
    setLinkDialogOpen(true);
  }

  function submitLink() {
    if (!editor) {
      return;
    }

    if (!linkDraft.trim()) {
      editor.chain().focus().extendMarkRange("link").unsetLink().run();
      setLinkDialogOpen(false);
      return;
    }

    editor
      .chain()
      .focus()
      .extendMarkRange("link")
      .setLink({ href: linkDraft.trim() })
      .run();
    setLinkDialogOpen(false);
  }

  function removeLink() {
    if (!editor) {
      return;
    }
    editor
      .chain()
      .focus()
      .extendMarkRange("link")
      .unsetLink()
      .run();
    setLinkDialogOpen(false);
  }

  // Reposition the bubble menu on scroll/resize so it stays glued to the
  // selection when the page or any scroll container moves under it.
  useEffect(() => {
    if (!editor) return;

    function reposition() {
      if (!editor) return;
      syncSelectionToolbar(editor);
    }

    window.addEventListener("scroll", reposition, true);
    window.addEventListener("resize", reposition);
    return () => {
      window.removeEventListener("scroll", reposition, true);
      window.removeEventListener("resize", reposition);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editor]);

  // Hide the toolbar when the editor loses focus so it doesn't linger after
  // the user clicks away (e.g. into a sidebar / dialog).
  useEffect(() => {
    if (!editor) return;
    function onFocus() {
      refreshSectionTagMenu();
    }

    function onBlur() {
      // Defer one frame: clicking a toolbar button blurs the editor briefly,
      // we don't want to dismiss the toolbar before the click resolves.
      window.setTimeout(() => {
        if (editor && !editor.isFocused) {
          setSelectionToolbar(null);
          closeSectionTagMenu();
        }
      }, 0);
    }
    editor.on("focus", onFocus);
    editor.on("blur", onBlur);
    return () => {
      editor.off("focus", onFocus);
      editor.off("blur", onBlur);
    };
  }, [closeSectionTagMenu, editor, refreshSectionTagMenu]);

  useEffect(() => {
    if (!editor) {
      return;
    }

    const normalizedContent = normalizeSectionReferenceTags(
      content,
      sectionTagTargetsRef.current,
    );

    // Fast path: the parent re-rendered with the exact string we just emitted -
    // no need to serialize + diff the doc, definitely no need to setContent.
    if (normalizedContent === lastEmittedHtmlRef.current) {
      editor.setEditable(!readOnly);
      return;
    }

    if (editor.getHTML() !== normalizedContent) {
      editor.commands.setContent(normalizedContent, { emitUpdate: false });
      lastEmittedHtmlRef.current = normalizedContent;
    }

    editor.setEditable(!readOnly);
  }, [content, editor, readOnly]);

  return (
    <div
      ref={containerRef}
      className="relative"
      data-modifier-link-mode={modifierLinkMode ? "true" : undefined}
      style={editorThemeStyle}
    >
      <SelectionToolbarPortal
        editor={editor}
        selectionToolbar={selectionToolbar}
        readOnly={readOnly}
        editorThemeStyle={editorThemeStyle}
        onToggleLink={toggleLink}
      />

      <EditorContent editor={editor} />

      <SectionTagPickerPortal
        sectionTagState={sectionTagState}
        activeIndex={sectionTagIndex}
        onActiveIndexChange={setSectionTagIndex}
        onSelect={selectSectionTagItem}
      />

      <LinkDialog
        open={linkDialogOpen}
        onOpenChange={setLinkDialogOpen}
        value={linkDraft}
        onValueChange={setLinkDraft}
        onSubmit={submitLink}
        onRemove={removeLink}
      />

      <SlashMenuPortal
        slashState={slashState}
        activeIndex={slashIndex}
        sectionId={sectionId}
        editorThemeStyle={editorThemeStyle}
        onActiveIndexChange={setSlashIndex}
        onSelect={selectSlashItem}
      />
    </div>
  );
}
