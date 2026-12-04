// Shared types for the section editor and its menus.

import type { SectionTagTarget } from "@/components/strap/extensions/inline-tag";
import type { Editor, Range } from "@tiptap/core";
import type { ComponentType } from "react";

export type SlashCommand = {
  title: string;
  description: string;
  icon: ComponentType<{ className?: string }>;
  keywords?: string[];
  run: (editor: Editor, range: Range) => void;
};

export type SlashMenuState = {
  query: string;
  items: SlashCommand[];
  x: number;
  placeAbove: boolean;
  top?: number;
  bottomOffset?: number;
};

export type SectionTagMenuState = {
  query: string;
  items: SectionTagTarget[];
  x: number;
  placeAbove: boolean;
  top?: number;
  bottomOffset?: number;
  width: number;
};

export type SelectionToolbarState = {
  // Viewport-relative position; toolbar is rendered with `position: fixed` so
  // it isn't affected by parent transforms or scroll containers.
  x: number;
  y: number;
  /** When true, the toolbar sits below the selection (selection hugs viewport top). */
  placeBelow: boolean;
};

export type RichTextEditorProps = {
  sectionId: string;
  content: string;
  readOnly?: boolean;
  placeholder?: string;
  accentColor?: string;
  sectionTagTargets?: SectionTagTarget[];
  density?: "default" | "continuation";
  onChange: (content: string) => void;
  onAddSectionAfter?: () => void;
};
