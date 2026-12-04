"use client";

// Section-level change list for the GitHub push and pull reviews.

import {
  DiffBadge,
  computeDiffParts,
  htmlToText,
  summarizeDiff,
} from "@/components/strap/inline-proposal-diff";
import { accentColorMap, accentTintMap, type AccentKey, type StrapSection } from "@/lib/strap-data";
import { cn } from "@/lib/utils";
import { AnimatePresence, motion } from "framer-motion";
import { ChevronDown } from "lucide-react";
import { useMemo, useState, type ReactNode } from "react";
import { resolveSectionAccent } from "./format";

type SectionChangeKind = "added" | "removed" | "modified";

type SectionLike = {
  id: string;
  name: string;
  accent: AccentKey;
  content: string;
};

type SectionChange = {
  id: string;
  name: string;
  accent: AccentKey;
  kind: SectionChangeKind;
  // "before" / "after" relative to the direction (push or pull) being shown.
  existingContent: string;
  nextContent: string;
};

function matchSection(section: SectionLike, pool: SectionLike[]) {
  const byId = pool.find((candidate) => candidate.id === section.id);
  if (byId) {
    return byId;
  }
  const normalized = section.name.trim().toLowerCase();
  return pool.find(
    (candidate) => candidate.name.trim().toLowerCase() === normalized,
  );
}

// Diff two section sets into add / remove / modify rows. `before` is the
// current state of the destination and `after` is what it becomes, so for a
// push before=remote/after=local and for a pull before=local/after=remote.
// Accents always resolve against the local sections so colours match the app.
export function computeSectionChanges(
  before: SectionLike[],
  after: SectionLike[],
  localSections: StrapSection[],
): SectionChange[] {
  const changes: SectionChange[] = [];
  const consumedBeforeIds = new Set<string>();

  for (const next of after) {
    const prev = matchSection(next, before);
    const accent = resolveSectionAccent(next, localSections);
    if (!prev) {
      changes.push({
        id: next.id,
        name: next.name,
        accent,
        kind: "added",
        existingContent: "",
        nextContent: next.content,
      });
    } else {
      consumedBeforeIds.add(prev.id);
      changes.push({
        id: next.id,
        name: next.name,
        accent,
        kind: "modified",
        existingContent: prev.content,
        nextContent: next.content,
      });
    }
  }

  for (const prev of before) {
    if (consumedBeforeIds.has(prev.id)) {
      continue;
    }
    changes.push({
      id: prev.id,
      name: prev.name,
      accent: resolveSectionAccent(prev, localSections),
      kind: "removed",
      existingContent: prev.content,
      nextContent: "",
    });
  }

  return changes;
}

// Smooth height + fade reveal, shared by every change row. Eases out (expo) so
// the dropdown glides open rather than snapping.
function SmoothExpand({
  open,
  children,
}: {
  open: boolean;
  children: ReactNode;
}) {
  return (
    <AnimatePresence initial={false}>
      {open ? (
        <motion.div
          key="content"
          initial={{ height: 0, opacity: 0 }}
          animate={{ height: "auto", opacity: 1 }}
          exit={{ height: 0, opacity: 0 }}
          transition={{
            height: { duration: 0.42, ease: [0.22, 1, 0.36, 1] },
            opacity: { duration: 0.3, ease: "easeOut" },
          }}
          className="overflow-hidden"
        >
          {children}
        </motion.div>
      ) : null}
    </AnimatePresence>
  );
}

const CHEVRON_CLASS =
  "h-3.5 w-3.5 shrink-0 transition-transform duration-200 ease-[cubic-bezier(0.22,1,0.36,1)]";

// One row in a push / pull preview. Modified sections render the accent-tinted
// diff dropdown; added / removed sections render the clean green / red
// dashed-border dropdown (same language as the inline proposal cards) that
// expands to show the content being added or deleted - no diff.
function SectionChangeRow({ change }: { change: SectionChange }) {
  const [expanded, setExpanded] = useState(false);
  const { kind, name, accent } = change;

  const parts = useMemo(
    () =>
      kind === "modified"
        ? computeDiffParts(change.existingContent, change.nextContent)
        : [],
    [kind, change.existingContent, change.nextContent],
  );
  const stats = useMemo(() => summarizeDiff(parts), [parts]);

  if (kind === "added" || kind === "removed") {
    const added = kind === "added";
    const content = added ? change.nextContent : change.existingContent;
    const containerClass = added
      ? "border-[var(--strap-success)]/35 bg-[var(--strap-environments-tint)]/40"
      : "border-[var(--strap-danger)]/35 bg-[var(--strap-warning-tint)]/40";
    const toneClass = added
      ? "text-[var(--strap-success)]"
      : "text-[var(--strap-danger)]";
    const dividerClass = added
      ? "border-[var(--strap-success)]/20"
      : "border-[var(--strap-danger)]/20";

    return (
      <div
        className={cn(
          "overflow-hidden rounded-xl border border-dashed",
          containerClass,
        )}
      >
        <button
          type="button"
          onClick={() => setExpanded((value) => !value)}
          className="flex w-full items-center justify-between gap-3 px-3.5 py-2 text-left"
          aria-expanded={expanded}
        >
          <span className="truncate text-[14px] font-medium text-[var(--strap-text-primary)]">
            {name}
          </span>
          <span className="flex shrink-0 items-center gap-2.5">
            <span
              className={cn(
                "inline-flex items-center gap-1 rounded-[var(--radius-md)] bg-[var(--strap-surface)] px-2 py-1 text-[11px] font-medium",
                toneClass,
              )}
            >
              <span className="font-mono leading-none">
                {added ? "+" : "−"}
              </span>
              {added ? "Added" : "Removed"}
            </span>
            <ChevronDown
              className={cn(
                CHEVRON_CLASS,
                toneClass,
                expanded ? "rotate-0" : "-rotate-90",
              )}
            />
          </span>
        </button>
        <SmoothExpand open={expanded}>
          <div className={cn("border-t", dividerClass)} />
          <div className="strap-diff-block px-4 py-3 text-[14px] leading-7 text-[var(--strap-text-primary)]">
            {htmlToText(content) || "(empty)"}
          </div>
        </SmoothExpand>
      </div>
    );
  }

  const unchanged = stats.added === 0 && stats.removed === 0;

  return (
    // Modified: one accent-tinted block where the header and the expanded
    // dropdown share the same section tint as a continuation.
    <div
      className="overflow-hidden rounded-xl"
      style={{ backgroundColor: accentTintMap[accent] }}
    >
      <button
        type="button"
        onClick={() => setExpanded((value) => !value)}
        className="flex w-full items-center justify-between gap-3 px-3.5 py-2 text-left"
        aria-expanded={expanded}
      >
        <span
          className="truncate text-[14px] font-medium"
          style={{ color: accentColorMap[accent] }}
        >
          {name}
        </span>
        <span className="flex shrink-0 items-center gap-2.5">
          {/* The +/- numbers sit in their own surface-coloured mini card so
              they stay legible on top of the section's accent tint. */}
          <span className="inline-flex items-center gap-1.5 rounded-[var(--radius-md)] bg-[var(--strap-surface)] px-2 py-1">
            <DiffBadge tone="added" count={stats.added} />
            <DiffBadge tone="removed" count={stats.removed} />
          </span>
          <ChevronDown
            className={cn(CHEVRON_CLASS, expanded ? "rotate-0" : "-rotate-90")}
            style={{ color: accentColorMap[accent] }}
          />
        </span>
      </button>
      <SmoothExpand open={expanded}>
        {/* Inside the tinted dropdown, an inset card on the normal surface
            colour (no border) so the diff stays legible regardless of the
            section's accent tint. */}
        <div className="px-2 pb-2">
          <div className="strap-diff-block rounded-sm bg-[var(--strap-surface)] px-3.5 py-3">
            {unchanged ? (
              <span className="text-[var(--strap-text-tertiary)]">
                No textual change
              </span>
            ) : (
              parts.map((part, index) => {
                if (part.added) {
                  return (
                    <span key={index} className="strap-diff-add">
                      {part.value}
                    </span>
                  );
                }
                if (part.removed) {
                  return (
                    <span key={index} className="strap-diff-remove">
                      {part.value}
                    </span>
                  );
                }
                return <span key={index}>{part.value}</span>;
              })
            )}
          </div>
        </div>
      </SmoothExpand>
    </div>
  );
}

// The animated, scrollable list of section changes shared by both the push and
// pull dialogs.
export function SectionChangeList({
  changes,
  heading,
  show,
  renderKey,
}: {
  changes: SectionChange[];
  heading: string;
  show: boolean;
  renderKey: number;
}) {
  return (
    <AnimatePresence mode="wait" initial={false}>
      {show ? (
        <motion.div
          key={renderKey}
          initial={{ opacity: 0, y: 14 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0, y: -6 }}
          transition={{ duration: 0.32, ease: [0.22, 1, 0.36, 1] }}
          className="rounded-[var(--radius-lg)] border border-[var(--strap-border)] bg-[var(--strap-surface)]"
        >
          <div className="border-b border-[var(--strap-border)] px-4 py-3 text-[13px] font-medium text-[var(--strap-text-secondary)]">
            {heading}
          </div>
          <div className="max-h-[280px] overflow-y-auto px-4 py-3">
            <motion.div
              className="space-y-2"
              initial="hidden"
              animate="visible"
              variants={{
                hidden: {},
                visible: {
                  transition: { staggerChildren: 0.08, delayChildren: 0.16 },
                },
              }}
            >
              {changes.map((change) => (
                <motion.div
                  key={`${change.kind}-${change.id}`}
                  variants={{
                    hidden: { opacity: 0, y: 10 },
                    visible: {
                      opacity: 1,
                      y: 0,
                      transition: { duration: 0.28, ease: [0.22, 1, 0.36, 1] },
                    },
                  }}
                >
                  <SectionChangeRow change={change} />
                </motion.div>
              ))}
            </motion.div>
          </div>
        </motion.div>
      ) : null}
    </AnimatePresence>
  );
}
