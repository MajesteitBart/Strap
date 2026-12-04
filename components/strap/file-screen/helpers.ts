// File screen helpers: the navigation intent key, stable identities, and
// scrolling the file to a section or proposal.

import type { Proposal } from "@/lib/strap-data";
import { useRef } from "react";
import type { FileRevealTarget } from "./types";

export const FILE_NAV_INTENT_KEY = "creed:file-nav-intent";

// Returns the previous value while the new one is deep-equal, so derived
// arrays/objects keep a stable identity across unrelated re-renders (they'd
// otherwise bust the memoized section cards on every keystroke).
export function useJsonStable<T>(value: T): T {
  const ref = useRef(value);
  if (
    ref.current !== value &&
    JSON.stringify(ref.current) !== JSON.stringify(value)
  ) {
    ref.current = value;
  }
  return ref.current;
}

export const EMPTY_PROPOSALS: Proposal[] = [];

export function findFileRevealElement(
  container: HTMLElement,
  target: FileRevealTarget,
) {
  const attribute =
    target.type === "proposal" ? "data-proposal-id" : "data-section-id";
  const datasetKey = target.type === "proposal" ? "proposalId" : "sectionId";

  return (
    Array.from(container.querySelectorAll<HTMLElement>(`[${attribute}]`)).find(
      (element) => element.dataset[datasetKey] === target.id,
    ) ?? null
  );
}

export function scrollFileElementIntoView(
  container: HTMLElement,
  element: HTMLElement,
  behavior: ScrollBehavior,
) {
  const targetTop = getFileElementScrollTop(container, element);

  container.scrollTo({ top: targetTop, behavior });
}

export function getFileElementScrollTop(container: HTMLElement, element: HTMLElement) {
  const stickyHeader = container.querySelector<HTMLElement>(
    "[data-file-sticky-header]",
  );
  const stickyOffset = stickyHeader?.getBoundingClientRect().height ?? 96;
  const containerRect = container.getBoundingClientRect();
  const elementRect = element.getBoundingClientRect();

  return Math.max(
    container.scrollTop +
      elementRect.top -
      containerRect.top -
      stickyOffset -
      16,
    0,
  );
}
