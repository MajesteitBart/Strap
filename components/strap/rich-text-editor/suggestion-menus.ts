"use client";

// Hooks behind the / command menu and the # section-reference menu.

import type { SectionTagTarget } from "@/components/strap/extensions/inline-tag";
import {
  SECTION_REFERENCE_PICKER_GAP,
  SECTION_REFERENCE_PICKER_MAX_ROWS,
  SECTION_REFERENCE_PICKER_PADDING,
  SECTION_REFERENCE_PICKER_ROW_HEIGHT,
} from "@/components/strap/section-reference-picker";
import { rankMentionSections } from "@/lib/panel/mentions";
import { Extension } from "@tiptap/core";
import Suggestion, { exitSuggestion, type SuggestionKeyDownProps, type SuggestionProps } from "@tiptap/suggestion";
import type { RefObject } from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { SlashCommand, SlashMenuState, SectionTagMenuState } from "./types";
import { slashPluginKey, sectionTagPluginKey, sectionTagRefocusMetaKey } from "./editor-config";
import { findSectionTagSuggestionMatch } from "./tag-normalization";
import { matchesSlashCommand } from "./slash-commands";

// The `/` command menu: Tiptap suggestion plugin, keyboard handling and the
// position of the floating list.
export function useSlashCommandMenu({
  readOnly,
  commands,
}: {
  readOnly: boolean;
  commands: SlashCommand[];
}) {
  const slashItemsRef = useRef<SlashCommand[]>([]);
  const slashSuggestionRef = useRef<SuggestionProps<
    SlashCommand,
    SlashCommand
  > | null>(null);
  const slashIndexRef = useRef(0);
  const slashSelectRef = useRef<((item: SlashCommand) => void) | null>(null);
  const [slashState, setSlashState] = useState<SlashMenuState | null>(null);
  const [slashIndex, setSlashIndex] = useState(0);

  // We mirror the slash items + active index into refs *synchronously*
  // inside `updateSlashMenu` (below) and the index setters, instead of via
  // a useEffect. The previous version was racing: if you typed `/h` and
  // pressed Enter very fast, the Suggestion plugin's `onKeyDown` fired
  // before the post-render effect ran, so `slashItemsRef.current` still
  // pointed at the unfiltered items - Enter then tried to run an index
  // that no longer existed in the filtered list, the menu exited, and
  // Tiptap inserted a newline. Synchronous refs make Enter always pick
  // from the freshest items.
  useEffect(() => {
    slashIndexRef.current = slashIndex;
  }, [slashIndex]);

  const updateSlashMenu = useCallback(
    (props: SuggestionProps<SlashCommand, SlashCommand>) => {
      // Keep the ref in sync as the items themselves change - synchronous
      // update before the state setter so handleSlashKeyDown sees the fresh
      // list even if Enter fires inside the same tick.
      slashItemsRef.current = props.items;
      slashSuggestionRef.current = props;
      if (readOnly || !props.clientRect) {
        setSlashState(null);
        return;
      }

      const clientRect = props.clientRect();

      if (!clientRect) {
        setSlashState(null);
        return;
      }

      if (
        clientRect.bottom < 0 ||
        clientRect.top > window.innerHeight ||
        clientRect.right < 0 ||
        clientRect.left > window.innerWidth
      ) {
        setSlashState(null);
        return;
      }

      const estimatedMenuHeight = Math.min(
        Math.max(props.items.length, 1) * 64 + 56,
        420,
      );
      const viewportBottomSpace = window.innerHeight - clientRect.bottom;
      const placeAbove = viewportBottomSpace < estimatedMenuHeight + 24;
      const menuWidth = 220;
      const left = Math.max(
        8,
        Math.min(clientRect.left, window.innerWidth - menuWidth - 8),
      );

      setSlashState({
        query: props.query,
        items: props.items,
        x: left,
        placeAbove,
        top: placeAbove ? undefined : clientRect.bottom + 10,
        bottomOffset: placeAbove
          ? Math.max(window.innerHeight - clientRect.top + 10, 0)
          : undefined,
      });
    },
    [readOnly],
  );

  useEffect(() => {
    if (!slashState) return;

    function repositionSlashMenu() {
      const props = slashSuggestionRef.current;
      if (!props) {
        setSlashState(null);
        return;
      }
      updateSlashMenu(props);
    }

    window.addEventListener("scroll", repositionSlashMenu, true);
    window.addEventListener("resize", repositionSlashMenu);
    return () => {
      window.removeEventListener("scroll", repositionSlashMenu, true);
      window.removeEventListener("resize", repositionSlashMenu);
    };
  }, [slashState, updateSlashMenu]);

  function handleSlashKeyDown({ event, view }: SuggestionKeyDownProps) {
    const items = slashItemsRef.current;

    if (!items.length) {
      if (event.key === "Escape") {
        exitSuggestion(view, slashPluginKey);
        return true;
      }

      return false;
    }

    if (event.key === "ArrowDown") {
      event.preventDefault();
      setSlashIndex((current) => (current + 1) % items.length);
      return true;
    }

    if (event.key === "ArrowUp") {
      event.preventDefault();
      setSlashIndex((current) =>
        current === 0 ? items.length - 1 : current - 1,
      );
      return true;
    }

    if (event.key === "Enter") {
      event.preventDefault();
      // Clamp the active index so a quick `/h<Enter>` after the items
      // shrink can never index past the end of the filtered list.
      const safeIndex = Math.min(slashIndexRef.current, items.length - 1);
      const item = items[Math.max(safeIndex, 0)];

      if (item) {
        slashSelectRef.current?.(item);
      }

      return true;
    }

    if (event.key === "Escape") {
      event.preventDefault();
      exitSuggestion(view, slashPluginKey);
      return true;
    }

    return false;
  }

  function selectSlashItem(item: SlashCommand) {
    slashSelectRef.current?.(item);
  }

  const slashCommandExtension = useMemo(
    () =>
      Extension.create({
        name: "slash-command",
        addProseMirrorPlugins() {
          return [
            Suggestion<SlashCommand, SlashCommand>({
              editor: this.editor,
              pluginKey: slashPluginKey,
              char: "/",
              allowSpaces: true,
              startOfLine: true,
              items: ({ query }) =>
                commands.filter((command) =>
                  matchesSlashCommand(command, query),
                ),
              command: ({ editor, range, props }) => {
                props.run(editor, range);
              },
              render: () => ({
                onStart: (props) => {
                  slashSelectRef.current = props.command;
                  setSlashIndex(0);
                  updateSlashMenu(props);
                },
                onUpdate: (props) => {
                  slashSelectRef.current = props.command;
                  setSlashIndex((current) =>
                    props.items.length === 0
                      ? 0
                      : Math.min(current, props.items.length - 1),
                  );
                  updateSlashMenu(props);
                },
                onKeyDown: (props) => handleSlashKeyDown(props),
                onExit: () => {
                  slashSelectRef.current = null;
                  slashSuggestionRef.current = null;
                  setSlashIndex(0);
                  setSlashState(null);
                },
              }),
            }),
          ];
        },
      }),
    [commands, updateSlashMenu],
  );

  return {
    slashState,
    slashIndex,
    setSlashIndex,
    selectSlashItem,
    slashCommandExtension,
  };
}

// The `#` section-reference menu: Tiptap suggestion plugin, keyboard handling
// and the position of the floating picker.
export function useSectionTagMenu({
  readOnly,
  containerRef,
  sectionTagTargetsRef,
}: {
  readOnly: boolean;
  containerRef: RefObject<HTMLDivElement | null>;
  sectionTagTargetsRef: RefObject<SectionTagTarget[]>;
}) {
  const sectionTagItemsRef = useRef<SectionTagTarget[]>([]);
  const sectionTagQueryRef = useRef("");
  const sectionTagSuggestionRef = useRef<SuggestionProps<
    SectionTagTarget,
    SectionTagTarget
  > | null>(null);
  const sectionTagIndexRef = useRef(0);
  const sectionTagSelectRef = useRef<((item: SectionTagTarget) => void) | null>(
    null,
  );
  const [sectionTagState, setSectionTagState] =
    useState<SectionTagMenuState | null>(null);
  const [sectionTagIndex, setSectionTagIndex] = useState(0);

  useEffect(() => {
    sectionTagIndexRef.current = sectionTagIndex;
  }, [sectionTagIndex]);

  const updateSectionTagMenu = useCallback(
    (props: SuggestionProps<SectionTagTarget, SectionTagTarget>) => {
      sectionTagSuggestionRef.current = props;
      sectionTagItemsRef.current = props.items;
      if (readOnly || !containerRef.current || !props.clientRect) {
        setSectionTagState(null);
        return;
      }

      const clientRect = props.clientRect();
      if (!clientRect) {
        setSectionTagState(null);
        return;
      }
      if (
        clientRect.bottom < 0 ||
        clientRect.top > window.innerHeight ||
        clientRect.right < 0 ||
        clientRect.left > window.innerWidth
      ) {
        setSectionTagState(null);
        return;
      }

      const estimatedMenuHeight =
        Math.min(
          Math.max(props.items.length, 1),
          SECTION_REFERENCE_PICKER_MAX_ROWS,
        ) *
          SECTION_REFERENCE_PICKER_ROW_HEIGHT +
        SECTION_REFERENCE_PICKER_PADDING;
      const viewportBottomSpace = window.innerHeight - clientRect.bottom;
      const placeAbove = viewportBottomSpace < estimatedMenuHeight + 24;
      const pickerWidth = 240;
      const left = Math.max(
        8,
        Math.min(clientRect.left, window.innerWidth - pickerWidth - 8),
      );

      setSectionTagState({
        query: props.query,
        items: props.items,
        x: left,
        placeAbove,
        top: placeAbove
          ? undefined
          : clientRect.bottom + SECTION_REFERENCE_PICKER_GAP,
        bottomOffset: placeAbove
          ? Math.max(
              window.innerHeight -
                clientRect.top +
                SECTION_REFERENCE_PICKER_GAP,
              0,
            )
          : undefined,
        width: pickerWidth,
      });
      sectionTagQueryRef.current = props.query;
    },
    [containerRef, readOnly],
  );

  useEffect(() => {
    if (!sectionTagState) return;

    function repositionSectionTagMenu() {
      const props = sectionTagSuggestionRef.current;
      if (!props) {
        setSectionTagState(null);
        return;
      }
      updateSectionTagMenu(props);
    }

    window.addEventListener("scroll", repositionSectionTagMenu, true);
    window.addEventListener("resize", repositionSectionTagMenu);
    return () => {
      window.removeEventListener("scroll", repositionSectionTagMenu, true);
      window.removeEventListener("resize", repositionSectionTagMenu);
    };
  }, [sectionTagState, updateSectionTagMenu]);

  function handleSectionTagKeyDown({ event, view }: SuggestionKeyDownProps) {
    const items = sectionTagItemsRef.current;

    if (!items.length) {
      if (event.key === "Escape") {
        exitSuggestion(view, sectionTagPluginKey);
        return true;
      }

      return false;
    }

    if (event.key === "ArrowDown") {
      event.preventDefault();
      setSectionTagIndex((current) => (current + 1) % items.length);
      return true;
    }

    if (event.key === "ArrowUp") {
      event.preventDefault();
      setSectionTagIndex((current) =>
        current === 0 ? items.length - 1 : current - 1,
      );
      return true;
    }

    if (
      event.key === "Enter" ||
      event.key === "Tab" ||
      (event.key === " " && sectionTagQueryRef.current.trim())
    ) {
      event.preventDefault();
      const safeIndex = Math.min(sectionTagIndexRef.current, items.length - 1);
      const item = items[Math.max(safeIndex, 0)];

      if (item) {
        sectionTagSelectRef.current?.(item);
      }

      return true;
    }

    if (event.key === "Escape") {
      event.preventDefault();
      exitSuggestion(view, sectionTagPluginKey);
      return true;
    }

    return false;
  }

  function selectSectionTagItem(item: SectionTagTarget) {
    sectionTagSelectRef.current?.(item);
  }

  const sectionTagExtension = useMemo(
    () =>
      Extension.create({
        name: "section-tag-suggestion",
        addProseMirrorPlugins() {
          return [
            Suggestion<SectionTagTarget, SectionTagTarget>({
              editor: this.editor,
              pluginKey: sectionTagPluginKey,
              char: "#",
              allowSpaces: true,
              allowedPrefixes: null,
              findSuggestionMatch: findSectionTagSuggestionMatch,
              shouldResetDismissed: ({ transaction }) =>
                transaction.selectionSet ||
                Boolean(transaction.getMeta(sectionTagRefocusMetaKey)),
              items: ({ query }) =>
                rankMentionSections(sectionTagTargetsRef.current, query),
              command: ({ editor, range, props }) => {
                editor
                  .chain()
                  .focus()
                  .insertContentAt(
                    range,
                    [
                      {
                        type: "text",
                        text: props.name,
                        marks: [
                          {
                            type: "creedInlineTag",
                            attrs: { value: props.id },
                          },
                        ],
                      },
                      { type: "text", text: " " },
                    ],
                    { updateSelection: false },
                  )
                  .setTextSelection(range.from + props.name.length + 1)
                  .run();
              },
              render: () => ({
                onStart: (props) => {
                  sectionTagSelectRef.current = props.command;
                  setSectionTagIndex(0);
                  updateSectionTagMenu(props);
                },
                onUpdate: (props) => {
                  sectionTagSelectRef.current = props.command;
                  setSectionTagIndex((current) =>
                    props.items.length === 0
                      ? 0
                      : Math.min(current, props.items.length - 1),
                  );
                  updateSectionTagMenu(props);
                },
                onKeyDown: (props) => handleSectionTagKeyDown(props),
                onExit: () => {
                  sectionTagSelectRef.current = null;
                  sectionTagSuggestionRef.current = null;
                  sectionTagQueryRef.current = "";
                  setSectionTagIndex(0);
                  setSectionTagState(null);
                },
              }),
            }),
          ];
        },
      }),
    [sectionTagTargetsRef, updateSectionTagMenu],
  );

  // Clears the menu's refs and state. Stable, so callers can depend on it
  // without re-running.
  const resetSectionTagMenu = useCallback(() => {
    sectionTagSelectRef.current = null;
    sectionTagSuggestionRef.current = null;
    sectionTagQueryRef.current = "";
    setSectionTagIndex(0);
    setSectionTagState(null);
  }, []);

  return {
    sectionTagState,
    sectionTagIndex,
    setSectionTagIndex,
    selectSectionTagItem,
    sectionTagExtension,
    resetSectionTagMenu,
  };
}
