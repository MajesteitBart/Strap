"use client";

import { useStrapShellActiveSection } from "@/components/strap/shell";
import type { Proposal } from "@/lib/strap-data";
import { useCallback, useEffect, useMemo, useRef, type RefObject } from "react";
import type { StrapActions, FileRevealTarget } from "./types";
import { findFileRevealElement, scrollFileElementIntoView } from "./helpers";

// Scrolls the file to a section or proposal, and keeps the shell's active
// section in step with what the user has scrolled to.
export function useFileReveal({
  state,
  normalizedPendingProposals,
  editorScrollRef,
}: {
  state: StrapActions["state"];
  normalizedPendingProposals: Proposal[];
  editorScrollRef: RefObject<HTMLDivElement | null>;
}) {
  const setActiveShellSection = useStrapShellActiveSection();
  const scrollLockRef = useRef<{ sectionId: string; until: number } | null>(
    null,
  );
  const revealFrameRef = useRef<number | null>(null);

  const revealEditorTarget = useCallback(
    (target: FileRevealTarget, behavior: ScrollBehavior = "smooth") => {

      if (revealFrameRef.current !== null) {
        window.cancelAnimationFrame(revealFrameRef.current);
        revealFrameRef.current = null;
      }

      let attempts = 0;
      const tryReveal = () => {
        const container = editorScrollRef.current;
        const element = container
          ? findFileRevealElement(container, target)
          : null;

        if (container && element) {
          scrollFileElementIntoView(container, element, behavior);

          const sectionId =
            target.type === "section"
              ? target.id
              : element.closest<HTMLElement>("[data-section-id]")?.dataset
                  .sectionId;

          if (sectionId) {
            scrollLockRef.current = {
              sectionId,
              until: Date.now() + 1200,
            };
            setActiveShellSection(sectionId);
          }

          revealFrameRef.current = null;
          return;
        }

        attempts += 1;
        if (attempts < 32) {
          revealFrameRef.current = window.requestAnimationFrame(tryReveal);
        } else {
          revealFrameRef.current = null;
        }
      };

      revealFrameRef.current = window.requestAnimationFrame(tryReveal);
    },
    [editorScrollRef, setActiveShellSection],
  );

  useEffect(() => {
    return () => {
      if (revealFrameRef.current !== null) {
        window.cancelAnimationFrame(revealFrameRef.current);
      }
    };
  }, []);

  const handleSectionSelect = useCallback(
    (sectionId: string) => {
      revealEditorTarget({ type: "section", id: sectionId });
    },
    [revealEditorTarget],
  );

  const revealProposalOrSection = useCallback(
    (proposalId: string) => {
      const proposal = normalizedPendingProposals.find(
        (item) => item.id === proposalId,
      );

      if (proposal && proposal.draft.kind !== "new-section") {
        revealEditorTarget({ type: "section", id: proposal.sectionId });
        return;
      }

      revealEditorTarget({ type: "proposal", id: proposalId });
    },
    [normalizedPendingProposals, revealEditorTarget],
  );

  const handleProposalSelect = useCallback(
    (proposalId: string) => {
      revealProposalOrSection(proposalId);
    },
    [revealProposalOrSection],
  );

  // Re-run the scroll tracker when the count of pending new-section
  // proposals changes so newly-mounted `[data-proposal-id]` previews
  // get picked up. Extracted from the deps array to satisfy ESLint's
  // "complex expression in dependency array" rule.
  const pendingNewSectionProposalCount = useMemo(
    () =>
      state.proposals.filter(
        (p) => p.status === "pending" && p.draft.kind === "new-section",
      ).length,
    [state.proposals],
  );

  useEffect(() => {
    const container = editorScrollRef.current;
    if (!container) return;

    // Track both real sections and pending new-section proposals so the
    // sidebar's "active row" highlight follows the user's scroll into a
    // proposal preview the same way it follows real section scrolls.
    const elements = Array.from(
      container.querySelectorAll<HTMLElement>(
        "[data-section-id], [data-proposal-id]",
      ),
    );
    if (elements.length === 0) return;

    function targetIdOf(element: HTMLElement) {
      return element.dataset.sectionId ?? element.dataset.proposalId ?? null;
    }

    function update() {
      const stickyHeader = container?.querySelector<HTMLElement>(
        "[data-file-sticky-header]",
      );
      const offset = (stickyHeader?.getBoundingClientRect().height ?? 96) + 32;
      let bestId: string | null = null;
      let bestDistance = Infinity;

      for (const element of elements) {
        const rect = element.getBoundingClientRect();
        const distance = Math.abs(rect.top - offset);
        if (rect.top - offset <= 0 && rect.bottom > offset) {
          if (distance < bestDistance) {
            bestDistance = distance;
            bestId = targetIdOf(element);
          }
        }
      }

      if (!bestId) {
        const firstVisible = elements.find((element) => {
          const rect = element.getBoundingClientRect();
          return rect.bottom > offset;
        });
        bestId = firstVisible ? targetIdOf(firstVisible) : null;
      }

      const lock = scrollLockRef.current;
      if (lock) {
        if (Date.now() > lock.until || bestId === lock.sectionId) {
          scrollLockRef.current = null;
        } else {
          return;
        }
      }

      setActiveShellSection(bestId);
    }

    update();
    container.addEventListener("scroll", update, { passive: true });
    window.addEventListener("resize", update);

    return () => {
      container.removeEventListener("scroll", update);
      window.removeEventListener("resize", update);
      setActiveShellSection(null);
    };
  }, [
    editorScrollRef,
    setActiveShellSection,
    state.sections.length,
    pendingNewSectionProposalCount,
  ]);

  return {
    revealEditorTarget,
    handleSectionSelect,
    revealProposalOrSection,
    handleProposalSelect,
  };
}
