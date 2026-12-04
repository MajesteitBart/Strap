"use client";

// Header status: the always-loaded word budget and the save state.

import { useAnimatedIconControls } from "@/components/strap/animated-icon-controls";
import { ClockIcon } from "@/components/ui/clock";
import { alwaysLoadedWordCount, STRAP_WORD_BUDGET, type StrapSection } from "@/lib/strap-data";
import { cn } from "@/lib/utils";
import { useEffect, useMemo, useRef, useState } from "react";
import { formatRelativeTime } from "./format";

// How much of the profile every agent reads with each request. Sections marked
// "Load only when relevant" don't count; agents fetch those when needed.
export function ProfileBudget({ sections }: { sections: StrapSection[] }) {
  const words = useMemo(() => alwaysLoadedWordCount(sections), [sections]);
  const over = words > STRAP_WORD_BUDGET;
  return (
    <p
      className={cn(
        "mt-1 text-[13px]",
        over ? "text-[var(--strap-warning)]" : "text-[var(--strap-text-tertiary)]",
      )}
    >
      {words} of {STRAP_WORD_BUDGET} words load with every agent request
      {over ? ". Tighten it, or set rarely needed sections to load only when relevant." : ""}
    </p>
  );
}

// The header save indicator. Owns the animated clock so its 60s relative-label
// ticker re-renders only this line, not the whole editor.
export function SaveStatus({
  saving,
  lastSavedAt,
}: {
  saving: boolean;
  lastSavedAt: number | null;
}) {
  // Same icon + animation as the activity button (HistoryIcon driven by
  // useAnimatedIconControls), but fired by a save starting instead of a hover.
  // start() plays the full animation once and the hook auto-settles it.
  const { iconRef: saveIconRef, start: startSaveIcon } =
    useAnimatedIconControls();
  const wasSavingRef = useRef(saving);
  useEffect(() => {
    if (saving && !wasSavingRef.current) {
      startSaveIcon();
    }
    wasSavingRef.current = saving;
  }, [saving, startSaveIcon]);

  // Re-render once a minute so "Saved Xm ago" ages while the user is idle.
  // Nothing to age while saving, or before the first save (static "Saved").
  const [, setTick] = useState(0);
  useEffect(() => {
    if (saving || lastSavedAt === null) return;
    const id = window.setInterval(() => setTick((value) => value + 1), 60_000);
    return () => window.clearInterval(id);
  }, [saving, lastSavedAt]);

  const label = saving
    ? "Saving…"
    : lastSavedAt
      ? `Saved ${formatRelativeTime(new Date(lastSavedAt).toISOString())}`
      : "Saved";

  return (
    <div className="mt-2 flex items-center gap-2 text-sm text-[var(--strap-text-secondary)]">
      <ClockIcon ref={saveIconRef} size={14} className="h-3.5 w-3.5 shrink-0" />
      {label}
    </div>
  );
}
