"use client";

// The activity sidebar: filters, actor avatars and activity rows.

import { AgentIconStack } from "@/components/strap/agent-icon-stack";
import { normalizeStrapAttribution } from "@/components/strap/brand-attribution";
import {
  DiffBadge,
  computeDiffParts,
  summarizeDiff,
} from "@/components/strap/inline-proposal-diff";
import { ShortcutKey } from "@/components/strap/shortcut-key";
import { Button } from "@/components/ui/button";
import { HistoryIcon } from "@/components/ui/history";
import { ScrollArea } from "@/components/ui/scroll-area";
import { richTextContentEquivalent } from "@/lib/rich-text";
import {
  getProposalPreviewText,
  type ActivityEntry,
  type ActivityStatus,
  type Proposal,
  type StrapSection,
} from "@/lib/strap-data";
import { cn } from "@/lib/utils";
import { AnimatePresence, motion } from "framer-motion";
import { ChevronDown, X } from "lucide-react";
import Image from "@/components/ui/image";
import { memo, useEffect, useMemo, useState, type ReactNode } from "react";
import {
  formatDayLabel,
  activityStatuses,
  formatRelativeTime,
  uniqueAgentNames,
  getProposalStatusStyles,
  activityStatusLabelMap,
} from "./format";

function ActivityFilterPill({
  active,
  tone = "blue",
  onClick,
  children,
}: {
  active: boolean;
  tone?: "blue" | "green" | "red" | "orange" | "purple";
  onClick: () => void;
  children: ReactNode;
}) {
  const activeClass =
    tone === "green"
      ? "border-[var(--strap-success)] bg-[var(--strap-environments-tint)] text-[var(--strap-success)]"
      : tone === "red"
        ? "border-[var(--strap-danger)] bg-[var(--strap-warning-tint)] text-[var(--strap-danger)]"
        : tone === "orange"
          ? "border-[var(--strap-caution)] bg-[var(--strap-agents-tint)] text-[var(--strap-caution)]"
          : tone === "purple"
            ? "border-[var(--strap-secrets)] bg-[var(--strap-secrets-tint)] text-[var(--strap-secrets-text)]"
            : "border-[var(--strap-accent)] bg-[var(--strap-context-tint)] text-[var(--strap-context)]";

  return (
    <motion.button
      type="button"
      whileTap={{ scale: 0.985 }}
      onClick={onClick}
      className={cn(
        "rounded-md border px-3 py-1.5 text-[12px] font-medium outline-none transition-colors focus:outline-none focus-visible:outline-none",
        active
          ? activeClass
          : "border-[var(--strap-border)] bg-[var(--strap-surface)] text-[var(--strap-text-secondary)] hover:border-[var(--strap-border-strong)] hover:bg-[var(--strap-surface-raised)] hover:text-[var(--strap-text-primary)]",
      )}
    >
      {children}
    </motion.button>
  );
}

// A person's profile picture in the activity feed (squircle, sized to match the
// agent glyph), with an initials fallback. Agents keep their AgentIconStack.
function ActivityActorAvatar({
  avatarUrl,
  initials,
  name,
}: {
  avatarUrl?: string;
  initials?: string;
  name: string;
}) {
  const [failed, setFailed] = useState(false);
  const showImage = Boolean(avatarUrl) && !failed;
  return (
    <span className="ml-0.5 mt-[2px] flex h-4 w-4 shrink-0 items-center justify-center overflow-hidden rounded-[5px] border border-[var(--strap-border)] bg-[var(--strap-surface-raised)]">
      {showImage && avatarUrl ? (
        <Image
          src={avatarUrl}
          alt=""
          width={16}
          height={16}
          referrerPolicy="no-referrer"
          onError={() => setFailed(true)}
          className="h-4 w-4 rounded-[5px] object-cover"
        />
      ) : (
        <span className="text-[8px] font-medium leading-none text-[var(--strap-text-secondary)]">
          {initials || name.slice(0, 1).toUpperCase()}
        </span>
      )}
    </span>
  );
}

export function ActivityRail({
  activity,
  creedType,
  proposals,
  sections,
  open,
  onClose,
}: {
  activity: ActivityEntry[];
  creedType: "personal" | "company";
  proposals: Proposal[];
  sections: StrapSection[];
  open: boolean;
  onClose: () => void;
}) {
  const [statusFilter, setStatusFilter] = useState<"all" | ActivityStatus>(
    "all",
  );
  const [visibleCount, setVisibleCount] = useState(50);

  const livePendingProposalIds = useMemo(
    () =>
      new Set(
        proposals
          .filter((proposal) => proposal.status === "pending")
          .map((proposal) => proposal.id),
      ),
    [proposals],
  );

  const filteredAll = useMemo(
    () =>
      activity.filter((entry) => {
        if (creedType !== "company" && entry.actorType !== "agent") {
          return false;
        }

        if (
          entry.status === "pending" &&
          (!entry.proposalId || !livePendingProposalIds.has(entry.proposalId))
        ) {
          return false;
        }

        // Hide phantom edits: rows with no diff payload at all, or a direct edit
        // whose before/after differ only by whitespace (someone clicked into a
        // section or bumped the spacebar and saved). New ones are blocked by the
        // server guard, but old rows can still be in local state until refresh.
        const before = entry.beforeText ?? "";
        const after = entry.afterText ?? "";
        const hasBefore = before.trim().length > 0;
        const hasAfter = after.trim().length > 0;
        if (
          (entry.status === "direct" || entry.status === "accepted") &&
          !hasBefore &&
          !hasAfter
        ) {
          return false;
        }
        if (
          entry.status === "direct" &&
          hasBefore &&
          hasAfter &&
          before !== after &&
          richTextContentEquivalent(before, after)
        ) {
          return false;
        }

        if (statusFilter !== "all" && entry.status !== statusFilter) {
          return false;
        }

        return true;
      }),
    [activity, creedType, livePendingProposalIds, statusFilter],
  );

  useEffect(() => {
    setVisibleCount(50);
  }, [statusFilter]);

  const filtered = useMemo(
    () => filteredAll.slice(0, visibleCount),
    [filteredAll, visibleCount],
  );
  const hasMore = filteredAll.length > visibleCount;

  const grouped = filtered.reduce<Record<string, ActivityEntry[]>>(
    (accumulator, entry) => {
      const dayLabel = formatDayLabel(entry.createdAt, entry.dayLabel);

      if (!accumulator[dayLabel]) {
        accumulator[dayLabel] = [];
      }

      accumulator[dayLabel].push(entry);
      return accumulator;
    },
    {},
  );

  return (
    <motion.aside
      initial={false}
      animate={{
        width: open ? 356 : 0,
        opacity: open ? 1 : 0,
        x: open ? 0 : 18,
      }}
      transition={{
        duration: 0.34,
        ease: [0.22, 1, 0.36, 1],
      }}
      className={cn(
        "absolute inset-y-0 right-0 z-30 h-full overflow-hidden border-l border-[var(--strap-border)] bg-[var(--strap-surface)] shadow-[-18px_0_50px_rgba(28,28,26,0.12)] lg:static lg:h-full lg:shrink-0 lg:shadow-none",
        open ? "pointer-events-auto" : "pointer-events-none",
      )}
      style={{
        maxWidth: "min(82vw, 356px)",
      }}
    >
      <div className="flex h-full w-full flex-col p-5 lg:w-[356px]">
        <div className="flex items-start justify-between gap-3">
          <div>
            <div className="flex items-center gap-2.5">
              <div className="text-[15px] font-medium text-[var(--strap-text-primary)]">
                Activity
              </div>
              <ShortcutKey className="hidden md:inline-flex">A</ShortcutKey>
            </div>
            <div className="mt-1 text-[12px] text-[var(--strap-text-tertiary)]">
              {creedType === "company"
                ? "Audit trail for governed collaboration."
                : "Agent changes to your Strap."}
            </div>
          </div>
          <Button variant="ghost" size="icon-sm" onClick={onClose}>
            <X className="h-4 w-4" />
          </Button>
        </div>

        <div className="mt-4 flex flex-wrap gap-2">
          {activityStatuses.map((item) => (
            <ActivityFilterPill
              key={item.value}
              onClick={() => setStatusFilter(item.value)}
              active={statusFilter === item.value}
              tone={
                item.value === "accepted"
                  ? "green"
                  : item.value === "rejected"
                    ? "red"
                    : item.value === "direct"
                      ? "orange"
                      : item.value === "stale"
                        ? "purple"
                        : "blue"
              }
            >
              {item.label}
            </ActivityFilterPill>
          ))}
        </div>

        <ScrollArea className="mt-5 min-h-0 flex-1">
          {filtered.length ? (
            <div className="pr-4">
              <div className="space-y-7">
                {Object.entries(grouped).map(([dayLabel, entries]) => (
                  <div key={dayLabel}>
                    <div className="mb-3 text-[12px] font-medium text-[var(--strap-text-tertiary)]">
                      {dayLabel}
                    </div>
                    <div className="space-y-3">
                      {entries.map((entry) => {
                        // For pending entries we mirror the inline accept-all
                        // card byte-for-byte: same existing content, same
                        // `getProposalPreviewText` result. Without this, the
                        // sidebar diff was off by 1–2 tokens because it used a
                        // stale snapshot stored at proposal-creation time.
                        const liveProposal = entry.proposalId
                          ? proposals.find(
                              (proposal) => proposal.id === entry.proposalId,
                            )
                          : undefined;
                        const liveSection = sections.find(
                          (section) => section.id === entry.sectionId,
                        );
                        const liveExistingContent =
                          entry.status === "pending"
                            ? liveSection?.content
                            : undefined;
                        const liveProposedText =
                          entry.status === "pending" && liveProposal
                            ? getProposalPreviewText(liveProposal.draft)
                            : undefined;
                        return (
                          <ActivityRow
                            key={entry.id}
                            entry={entry}
                            relativeTime={formatRelativeTime(
                              entry.createdAt,
                              entry.timeLabel,
                            )}
                            liveExistingContent={liveExistingContent}
                            liveProposedText={liveProposedText}
                          />
                        );
                      })}
                    </div>
                  </div>
                ))}
              </div>
              {hasMore ? (
                <div className="mt-3">
                  <button
                    type="button"
                    onClick={() => setVisibleCount((current) => current + 50)}
                    className="w-full rounded-md border border-[var(--strap-border)] bg-[var(--strap-surface)] px-3 py-2 text-sm font-medium text-[var(--strap-text-secondary)] transition-colors hover:bg-[var(--strap-surface-raised)] hover:text-[var(--strap-text-primary)]"
                  >
                    Load more · {filteredAll.length - visibleCount} remaining
                  </button>
                </div>
              ) : null}
            </div>
          ) : (
            <div className="flex flex-col items-center justify-center gap-2 px-4 py-10 text-center text-[13px] text-[var(--strap-text-tertiary)]">
              <HistoryIcon size={20} className="opacity-60" />
              <span className="font-medium opacity-60">
                {creedType === "company"
                  ? "Nothing here yet"
                  : "No agent activity yet"}
              </span>
            </div>
          )}
        </ScrollArea>
      </div>
    </motion.aside>
  );
}

// The rail stays mounted and re-renders with every keystroke in the editor.
// Rows only change when their entry or live pending text does.
const ActivityRow = memo(ActivityRowContent);

function ActivityRowContent({
  entry,
  relativeTime,
  liveExistingContent,
  liveProposedText,
}: {
  entry: ActivityEntry;
  // Formatted by the rail, so a memoized row still updates when its
  // "just now" turns into "2m".
  relativeTime: string;
  liveExistingContent?: string;
  liveProposedText?: string;
}) {
  const [open, setOpen] = useState(false);
  const agentNames =
    entry.actorType === "agent" ? uniqueAgentNames([entry.actor]) : [];

  // Reuse the in-app diff machinery so activity cards match the inline
  // proposal diff exactly - same word-level highlighting, same +N/−N stats.
  // For pending entries the parent feeds us the same live values the inline
  // card uses; for accepted/rejected/stale entries we fall back to the
  // snapshot stored on the entry.
  const beforeForDiff = liveExistingContent ?? entry.beforeText ?? "";
  const afterForDiff = liveProposedText ?? entry.afterText ?? "";
  const diffParts = useMemo(
    () => computeDiffParts(beforeForDiff, afterForDiff),
    [beforeForDiff, afterForDiff],
  );
  const diffStats = useMemo(() => summarizeDiff(diffParts), [diffParts]);
  const hasTextualChange = diffParts.some((part) => part.added || part.removed);
  // Activity entries from delete-section operations carry a "Keep X" →
  // "Delete X" before/after pair. The outer card stays neutral (full-card
  // red wash felt heavy); we tint only the expanded diff body red below
  // so the deletion reads clearly when the user opens it.
  const isDeletionActivity =
    (entry.afterText?.startsWith("Delete ") ?? false) &&
    (entry.beforeText?.startsWith("Keep ") ?? false);

  return (
    <div className="rounded-lg border border-[var(--strap-border)] bg-[var(--strap-surface)] p-3 transition-colors duration-150 hover:bg-[var(--strap-background)]">
      <button
        type="button"
        className="group w-full text-left"
        onClick={() => setOpen((current) => !current)}
      >
        <div className="flex items-start gap-3">
          {entry.actorType === "agent" ? (
            <AgentIconStack
              agents={agentNames}
              variant="inline"
              className="ml-0.5 mt-[2px] shrink-0"
              itemClassName="h-4 w-4"
            />
          ) : (
            <ActivityActorAvatar
              avatarUrl={entry.avatarUrl}
              initials={entry.avatarInitials}
              name={entry.actor}
            />
          )}
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <div className="text-[13px] font-medium text-[var(--strap-text-primary)]">
                {entry.sectionName}
              </div>
              <span
                className={cn(
                  "rounded-[6px] px-2 py-0.5 text-[10px] font-medium",
                  getProposalStatusStyles(entry.status),
                )}
              >
                {activityStatusLabelMap[entry.status]}
              </span>
              <ChevronDown
                className={cn(
                  "h-3.5 w-3.5 text-[var(--strap-text-tertiary)] transition-transform duration-150 ease-[cubic-bezier(0.22,1,0.36,1)] group-hover:text-[var(--strap-text-secondary)]",
                  open ? "rotate-0" : "-rotate-90",
                )}
              />
            </div>
            <div className="mt-1 flex items-center gap-2 text-[12px] text-[var(--strap-text-secondary)]">
              <span className="truncate">
                {normalizeStrapAttribution(entry.actor)}
              </span>
              {isDeletionActivity ? (
                // A delete-section event is conceptually all-removed (one
                // entire section) - overriding the badge stats keeps the
                // signal honest even though the underlying "Keep X" →
                // "Delete X" diff would otherwise show a confusing
                // +1/−1 split.
                <span className="inline-flex items-center gap-1">
                  <span className="text-[var(--strap-text-tertiary)]">·</span>
                  <DiffBadge tone="added" count={0} />
                  <DiffBadge tone="removed" count={1} />
                </span>
              ) : hasTextualChange ? (
                <span className="inline-flex items-center gap-1">
                  <span className="text-[var(--strap-text-tertiary)]">·</span>
                  <DiffBadge tone="added" count={diffStats.added} />
                  <DiffBadge tone="removed" count={diffStats.removed} />
                </span>
              ) : null}
            </div>
          </div>
          <div className="text-[12px] text-[var(--strap-text-tertiary)]">
            {relativeTime}
          </div>
        </div>
      </button>

      <AnimatePresence>
        {open ? (
          <motion.div
            initial={{ marginTop: 0 }}
            animate={{ marginTop: 12 }}
            exit={{ marginTop: 0 }}
            transition={{ duration: 0.18, ease: [0.22, 1, 0.36, 1] }}
            className="overflow-hidden"
          >
            <motion.div
              initial={{ opacity: 0, height: 0 }}
              animate={{ opacity: 1, height: "auto" }}
              exit={{ opacity: 0, height: 0 }}
              transition={{ duration: 0.18, ease: [0.22, 1, 0.36, 1] }}
              className="overflow-hidden"
            >
              <div className="-mx-3 border-t border-[var(--strap-border)]" />
              <div className="strap-scrollbar strap-diff-block -mx-3 max-h-72 overflow-y-auto px-4 py-3">
                {isDeletionActivity ? (
                  // Render the Delete line as a removal - same red
                  // background + strikethrough as `strap-diff-remove` so
                  // the operation reads consistently with how removed
                  // content is shown in the diff body elsewhere.
                  <span className="strap-diff-remove">
                    Delete {entry.sectionName}
                  </span>
                ) : hasTextualChange ? (
                  diffParts.map((part, index) => {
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
                ) : (
                  // Fall back to the entry's summary so structural events
                  // (e.g. renames / recolors) still tell the user what
                  // happened even when the textual diff is empty.
                  <span className="text-[var(--strap-text-secondary)]">
                    {entry.summary || "No textual change"}
                  </span>
                )}
              </div>
            </motion.div>
          </motion.div>
        ) : null}
      </AnimatePresence>
    </div>
  );
}
