"use client";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { getSectionSuggestions } from "@/lib/strap-data";
import { cn } from "@/lib/utils";
import { motion } from "framer-motion";
import { Plus, X } from "lucide-react";
import type { Dispatch, RefObject, SetStateAction } from "react";
import type { StrapActions } from "./types";

// The "New section" card at the end of the file, or the button that opens it.
export function SectionComposer({
  composerAreaRef,
  composerCardRef,
  inputRef,
  composerOpen,
  composerRevealed,
  setComposerOpen,
  setComposerRevealed,
  composerName,
  setComposerName,
  setComposerStarter,
  insertAfterId,
  setInsertAfterId,
  suggestedSections,
  submitComposer,
  addSection,
  addSectionAfter,
  openComposerAndReveal,
}: {
  composerAreaRef: RefObject<HTMLDivElement | null>;
  composerCardRef: RefObject<HTMLDivElement | null>;
  inputRef: RefObject<HTMLInputElement | null>;
  composerOpen: boolean;
  composerRevealed: boolean;
  setComposerOpen: Dispatch<SetStateAction<boolean>>;
  setComposerRevealed: Dispatch<SetStateAction<boolean>>;
  composerName: string;
  setComposerName: Dispatch<SetStateAction<string>>;
  setComposerStarter: Dispatch<SetStateAction<string | undefined>>;
  insertAfterId: string | null;
  setInsertAfterId: Dispatch<SetStateAction<string | null>>;
  suggestedSections: ReturnType<typeof getSectionSuggestions>;
  submitComposer: () => void;
  addSection: StrapActions["addSection"];
  addSectionAfter: StrapActions["addSectionAfter"];
  openComposerAndReveal: (afterSectionId?: string) => void;
}) {
  return (
    <div ref={composerAreaRef} className="mt-10 md:mt-16">
      {composerOpen ? (
        <motion.div
          ref={composerCardRef}
          initial={false}
          animate={
            composerRevealed
              ? { opacity: 1, y: 0, scale: 1 }
              : { opacity: 0, y: 10, scale: 0.99 }
          }
          transition={{
            duration: 0.26,
            ease: [0.22, 1, 0.36, 1],
          }}
          className={cn(
            "rounded-lg border border-[var(--strap-border)] bg-[var(--strap-surface)] p-4 sm:p-5",
            !composerRevealed && "pointer-events-none",
          )}
        >
          <div className="flex items-center justify-between gap-3">
            <div className="min-w-0">
              <div className="text-[13px] font-medium text-[var(--strap-text-primary)]">
                New section
              </div>
              <div className="mt-0.5 hidden text-[12px] text-[var(--strap-text-secondary)] sm:block">
                Pick a starter or name your own.
              </div>
            </div>
            <Button
              variant="ghost"
              size="icon-sm"
              className="rounded-md"
              onClick={() => {
                setComposerOpen(false);
                setComposerRevealed(false);
              }}
              aria-label="Close composer"
            >
              <X className="h-4 w-4" />
            </Button>
          </div>

          <Input
            ref={inputRef}
            value={composerName}
            onChange={(event) =>
              setComposerName(event.target.value)
            }
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                submitComposer();
              }
            }}
            placeholder="Section name..."
            className="mt-4 h-10 rounded-md border-[var(--strap-border)] bg-[var(--strap-surface)] px-3 text-[14px]"
          />

          <div className="mt-3 flex flex-wrap gap-1.5">
            {suggestedSections.map((suggestion) => (
              <button
                key={suggestion.name}
                type="button"
                onClick={() => {
                  setComposerName(suggestion.name);
                  setComposerStarter(suggestion.starter);
                  if (!insertAfterId) {
                    addSection(
                      suggestion.name,
                      suggestion.starter,
                    );
                  } else {
                    addSectionAfter(
                      insertAfterId,
                      suggestion.name,
                      suggestion.starter,
                    );
                  }
                  setComposerOpen(false);
                  setComposerRevealed(false);
                  setInsertAfterId(null);
                }}
                className="rounded-md border border-[var(--strap-border)] bg-[var(--strap-surface)] px-2.5 py-1 text-[12px] font-medium text-[var(--strap-text-secondary)] transition-colors duration-150 hover:bg-[var(--strap-surface-raised)] hover:text-[var(--strap-text-primary)]"
              >
                {suggestion.name}
              </button>
            ))}
          </div>

          <div className="mt-4 flex items-center justify-between gap-2">
            <Button
              variant="ghost"
              className="rounded-md text-[var(--strap-text-secondary)] hover:bg-[var(--strap-surface-raised)] hover:text-[var(--strap-text-primary)]"
              onClick={() => {
                setComposerOpen(false);
                setComposerRevealed(false);
              }}
            >
              Cancel
            </Button>
            <Button
              onClick={submitComposer}
              className="rounded-md bg-[var(--strap-accent)] px-4 text-white hover:bg-[var(--strap-accent-hover)]"
            >
              Create
            </Button>
          </div>
        </motion.div>
      ) : (
        <button
          type="button"
          onClick={() => openComposerAndReveal()}
          className="flex w-full items-center justify-center gap-2 rounded-lg border border-dashed border-[var(--strap-border-strong)] bg-[var(--strap-surface)] px-4 py-3.5 text-sm font-medium text-[var(--strap-text-secondary)] transition-colors duration-150 hover:border-[var(--strap-text-secondary)] hover:bg-[var(--strap-surface-raised)] hover:text-[var(--strap-text-primary)]"
        >
          <Plus className="h-3.5 w-3.5" />
          Add section
        </button>
      )}
    </div>
  );
}
