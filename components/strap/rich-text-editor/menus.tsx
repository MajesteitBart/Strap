"use client";

// Floating lists for the / command menu and the # section-reference menu.

import type { SectionTagTarget } from "@/components/strap/extensions/inline-tag";
import { SectionReferencePicker } from "@/components/strap/section-reference-picker";
import { AnimatePresence, motion } from "framer-motion";
import type { CSSProperties } from "react";
import { createPortal } from "react-dom";
import type { SectionTagMenuState, SlashMenuState, SlashCommand } from "./types";

export function SectionTagPickerPortal({
  sectionTagState,
  activeIndex,
  onActiveIndexChange,
  onSelect,
}: {
  sectionTagState: SectionTagMenuState | null;
  activeIndex: number;
  onActiveIndexChange: (index: number) => void;
  onSelect: (item: SectionTagTarget) => void;
}) {
  return typeof document !== "undefined"
    ? createPortal(
        <AnimatePresence>
          {sectionTagState ? (
            <motion.div
              initial={{
                opacity: 0,
                y: sectionTagState.placeAbove ? 4 : -4,
                scale: 0.98,
              }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{
                opacity: 0,
                y: sectionTagState.placeAbove ? 4 : -4,
                scale: 0.98,
              }}
              transition={{ duration: 0.12, ease: [0.22, 1, 0.36, 1] }}
            >
              <SectionReferencePicker
                dataAttribute="data-creed-section-tag-popup"
                items={sectionTagState.items}
                activeIndex={activeIndex}
                onActiveIndexChange={onActiveIndexChange}
                onSelect={onSelect}
                emptyMessage={
                  sectionTagState.query.trim()
                    ? "No sections match"
                    : undefined
                }
                style={{
                  left: sectionTagState.x,
                  width: sectionTagState.width,
                  top: sectionTagState.placeAbove
                    ? undefined
                    : sectionTagState.top,
                  bottom: sectionTagState.placeAbove
                    ? sectionTagState.bottomOffset
                    : undefined,
                }}
              />
            </motion.div>
          ) : null}
        </AnimatePresence>,
        document.body,
      )
    : null;
}

export function SlashMenuPortal({
  slashState,
  activeIndex,
  sectionId,
  editorThemeStyle,
  onActiveIndexChange,
  onSelect,
}: {
  slashState: SlashMenuState | null;
  activeIndex: number;
  sectionId: string;
  editorThemeStyle: CSSProperties;
  onActiveIndexChange: (index: number) => void;
  onSelect: (command: SlashCommand) => void;
}) {
  return typeof document !== "undefined"
    ? createPortal(
        <AnimatePresence>
          {slashState && slashState.items.length > 0 ? (
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={{ duration: 0.12, ease: "easeOut" }}
              className="fixed z-50 w-[220px] overflow-hidden rounded-xl border border-[var(--strap-border)] bg-[var(--strap-surface)] p-1 shadow-[0_8px_24px_rgba(28,28,26,0.08)]"
              style={{
                ...editorThemeStyle,
                left: slashState.x,
                top: slashState.placeAbove ? undefined : slashState.top,
                bottom: slashState.placeAbove
                  ? slashState.bottomOffset
                  : undefined,
              }}
            >
              {slashState.items.map((command, index) => {
                const Icon = command.icon;
                const isActive = index === activeIndex;

                return (
                  <button
                    key={`${sectionId}-${command.title}`}
                    type="button"
                    data-active={isActive}
                    className="editor-command-item flex w-full items-center gap-2.5 rounded-md px-2.5 py-1.5 text-left text-[13px] text-[var(--strap-text-primary)] transition-colors duration-100"
                    onMouseEnter={() => onActiveIndexChange(index)}
                    onMouseDown={(event) => {
                      event.preventDefault();
                      onSelect(command);
                    }}
                  >
                    <Icon className="h-3.5 w-3.5 shrink-0 text-[var(--strap-text-tertiary)]" />
                    <span className="flex-1 truncate font-medium">
                      {command.title}
                    </span>
                    {isActive ? (
                      <span className="text-[11px] text-[var(--strap-text-tertiary)]">
                        {command.description}
                      </span>
                    ) : null}
                  </button>
                );
              })}
            </motion.div>
          ) : null}
        </AnimatePresence>,
        document.body,
      )
    : null;
}
