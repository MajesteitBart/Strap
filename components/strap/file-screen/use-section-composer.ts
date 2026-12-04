"use client";

import { getSectionSuggestions, hasSectionName, type Proposal } from "@/lib/strap-data";
import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { toast } from "sonner";
import type { StrapActions } from "./types";
import { scrollFileElementIntoView, getFileElementScrollTop } from "./helpers";

// State and scrolling for the "New section" composer at the end of the file.
export function useSectionComposer({
  state,
  normalizedPendingProposals,
  addSection,
  addSectionAfter,
  editorScrollRef,
}: {
  state: StrapActions["state"];
  normalizedPendingProposals: Proposal[];
  addSection: StrapActions["addSection"];
  addSectionAfter: StrapActions["addSectionAfter"];
  editorScrollRef: RefObject<HTMLDivElement | null>;
}) {
  const [composerOpen, setComposerOpen] = useState(false);
  const [composerRevealed, setComposerRevealed] = useState(false);
  const [composerName, setComposerName] = useState("");
  const [composerStarter, setComposerStarter] = useState<string | undefined>();
  const [insertAfterId, setInsertAfterId] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const composerAreaRef = useRef<HTMLDivElement | null>(null);
  const composerCardRef = useRef<HTMLDivElement | null>(null);
  const cancelComposerRevealRef = useRef<() => void>(() => {});

  useEffect(() => {
    if (composerOpen && composerRevealed) {
      inputRef.current?.focus({ preventScroll: true });
    }
  }, [composerOpen, composerRevealed]);

  const openComposer = useCallback((afterSectionId?: string) => {
    setInsertAfterId(afterSectionId ?? null);
    setComposerOpen(true);
    setComposerName("");
    setComposerStarter(undefined);
  }, []);

  const scrollComposerIntoView = useCallback(
    (behavior: ScrollBehavior = "smooth") => {
      const container = editorScrollRef.current;
      const composerArea = composerAreaRef.current;

      if (!container || !composerArea) {
        return false;
      }

      scrollFileElementIntoView(container, composerArea, behavior);

      return true;
    },
    [editorScrollRef],
  );

  const openComposerAndReveal = useCallback(
    (afterSectionId?: string) => {
      cancelComposerRevealRef.current();

      if (composerOpen) {
        openComposer(afterSectionId);
        setComposerRevealed(true);
        window.requestAnimationFrame(() => {
          scrollComposerIntoView("smooth");
        });
        return;
      }

      // Mount the full card invisibly before measuring the destination. This
      // gives the scroll container its final height up front, so one smooth
      // scroll can land correctly without a corrective jump after expansion.
      setComposerRevealed(false);
      openComposer(afterSectionId);

      let attempts = 0;
      const tryScroll = () => {
        const container = editorScrollRef.current;
        const composerCard = composerCardRef.current;

        if (container && composerCard) {
          const targetTop = getFileElementScrollTop(container, composerCard);
          const needsScroll = Math.abs(container.scrollTop - targetTop) > 2;
          let finished = false;
          let fallbackId = 0;
          let revealId = 0;
          const cleanup = () => {
            window.clearTimeout(fallbackId);
            window.clearTimeout(revealId);
            container.removeEventListener("scrollend", finish);
          };
          const finish = () => {
            if (finished) return;
            finished = true;
            cleanup();
            revealId = window.setTimeout(() => {
              setComposerRevealed(true);
              cancelComposerRevealRef.current = () => {};
            }, 80);
          };
          cancelComposerRevealRef.current = cleanup;

          if (needsScroll) {
            container.addEventListener("scrollend", finish, { once: true });
            fallbackId = window.setTimeout(finish, 600);
            container.scrollTo({ top: targetTop, behavior: "smooth" });
          } else {
            finish();
          }
          return;
        }

        attempts += 1;
        if (attempts < 24) {
          window.requestAnimationFrame(tryScroll);
        }
      };

      window.requestAnimationFrame(tryScroll);
    },
    [composerOpen, editorScrollRef, openComposer, scrollComposerIntoView],
  );

  useEffect(() => {
    return () => cancelComposerRevealRef.current();
  }, []);

  function submitComposer() {
    const trimmedName = composerName.trim();
    if (!trimmedName) {
      return;
    }

    const occupiedSectionNames = [
      ...state.sections.map((section) => section.name),
      ...normalizedPendingProposals.flatMap((proposal) =>
        proposal.draft.kind === "new-section" ? [proposal.draft.name] : [],
      ),
    ];
    if (hasSectionName(occupiedSectionNames, trimmedName)) {
      toast.error(`A section named "${trimmedName}" already exists.`);
      return;
    }

    if (insertAfterId) {
      addSectionAfter(insertAfterId, trimmedName, composerStarter);
    } else {
      addSection(trimmedName, composerStarter);
    }

    setComposerOpen(false);
    setComposerRevealed(false);
    setComposerName("");
    setComposerStarter(undefined);
    setInsertAfterId(null);
  }

  const suggestedSections = useMemo(() => {
    const occupiedSectionNames = [
      ...state.sections.map((section) => section.name),
      ...normalizedPendingProposals.flatMap((proposal) =>
        proposal.draft.kind === "new-section" ? [proposal.draft.name] : [],
      ),
    ];
    return getSectionSuggestions(occupiedSectionNames);
  }, [normalizedPendingProposals, state.sections]);

  return {
    composerOpen,
    setComposerOpen,
    composerRevealed,
    setComposerRevealed,
    composerName,
    setComposerName,
    setComposerStarter,
    insertAfterId,
    setInsertAfterId,
    inputRef,
    composerAreaRef,
    composerCardRef,
    openComposerAndReveal,
    submitComposer,
    suggestedSections,
  };
}
