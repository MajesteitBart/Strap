"use client";

// One section of the file: editor, header controls and its pending proposals.

import { AnimatedMenuIconItem } from "@/components/strap/animated-icon-action";
import { InlineMetaProposal, InlineProposalDiff } from "@/components/strap/inline-proposal-diff";
import { RichTextEditor } from "@/components/strap/rich-text-editor";
import { ArchiveIcon } from "@/components/ui/archive";
import { Button } from "@/components/ui/button";
import { ClockIcon } from "@/components/ui/clock";
import { CopyIcon } from "@/components/ui/copy";
import { DeleteIcon } from "@/components/ui/delete";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuPortal,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { GripVerticalIcon } from "@/components/ui/grip-vertical";
import { HistoryIcon } from "@/components/ui/history";
import { SquarePenIcon } from "@/components/ui/square-pen";
import { StampIcon, type StampIconHandle } from "@/components/ui/stamp";
import { SimpleTooltip } from "@/components/ui/tooltip";
import { fireConfetti } from "@/lib/confetti";
import {
  VISIBLE_ACCENT_KEYS,
  accentColorMap,
  accentLabelMap,
  isOnDemand,
  type AccentKey,
  type SectionLoading,
  type Proposal,
  type StrapSection,
} from "@/lib/strap-data";
import { cn } from "@/lib/utils";
import { AnimatePresence, Reorder, motion, useDragControls } from "framer-motion";
import { Check, ChevronDown, ChevronLeft, Ellipsis, LoaderCircle, Send } from "lucide-react";
import { memo, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import type { SectionCardHandlers } from "./types";
import { SectionLockButton } from "./lock-buttons";

// Memo boundary for the section list. Every prop here is either a primitive,
// identity-stable across unrelated commits (section objects, presence
// arrays, proposal buckets, tag targets), or the stable `handlers` table -
// so typing in one section no longer re-renders the other N-1 cards. The
// closures below are recreated only when THIS card's data changes, and they
// dispatch through `handlers`, which always runs the freshest implementation.
export const SectionCardBound = memo(function SectionCardBound({
  section,
  editingBy,
  sectionTagTargets,
  locked,
  proposeMode,
  canReview,
  readOnlyMember,
  canDrag,
  dragActive,
  reopenDraft,
  globalLocked,
  proposals,
  canHistory,
  canArchive,
  canSetLoading,
  canAddAfter,
  handlers,
}: {
  section: StrapSection;
  editingBy?: string[];
  sectionTagTargets: Array<{ id: string; name: string; accent?: AccentKey }>;
  locked: boolean;
  proposeMode: boolean;
  canReview: boolean;
  readOnlyMember: boolean;
  canDrag: boolean;
  dragActive: boolean;
  reopenDraft: string | null;
  globalLocked: boolean;
  proposals: Proposal[];
  canHistory: boolean;
  canArchive: boolean;
  canSetLoading: boolean;
  canAddAfter: boolean;
  handlers: SectionCardHandlers;
}) {
  return (
    <SectionCard
      section={section}
      editingBy={editingBy}
      sectionTagTargets={sectionTagTargets}
      locked={locked}
      proposeMode={proposeMode}
      canReview={canReview}
      readOnlyMember={readOnlyMember}
      canDrag={canDrag}
      dragActive={dragActive}
      onDragActiveChange={handlers.dragActiveChange}
      reopenDraft={reopenDraft}
      onReopenConsumed={handlers.reopenConsumed}
      onSubmitProposal={(content) =>
        handlers.submitProposal(section.id, content)
      }
      globalLocked={globalLocked}
      onToggleLock={() => handlers.toggleLock(section.id)}
      proposals={proposals}
      onAcceptProposal={handlers.acceptProposal}
      onRejectProposal={handlers.rejectProposal}
      onWithdrawProposal={handlers.withdrawProposal}
      onChangeRichText={(content) =>
        handlers.changeRichText(section.id, content)
      }
      onRename={() => handlers.rename(section.id, section.name)}
      onHistory={
        canHistory
          ? () => handlers.history(section.id, section.name)
          : undefined
      }
      onCopy={() => handlers.copy(section)}
      onSetAccent={(accent) => handlers.setAccent(section.id, accent)}
      onSetLoading={
        canSetLoading
          ? (loading) => handlers.setLoading(section.id, loading)
          : undefined
      }
      onDelete={() => handlers.requestDelete(section.id, section.name)}
      onArchive={
        canArchive
          ? () => handlers.archive(section.id, section.name)
          : undefined
      }
      onAddSectionAfter={
        canAddAfter ? () => handlers.addSectionAfter(section.id) : undefined
      }
    />
  );
});

function SectionCard({
  section,
  editingBy,
  sectionTagTargets,
  locked,
  proposeMode = false,
  canReview = true,
  readOnlyMember = false,
  canDrag = true,
  dragActive = false,
  onDragActiveChange,
  reopenDraft = null,
  onReopenConsumed,
  onSubmitProposal,
  globalLocked,
  onToggleLock,
  proposals,
  onAcceptProposal,
  onRejectProposal,
  onWithdrawProposal,
  onChangeRichText,
  onRename,
  onHistory,
  onSetAccent,
  onSetLoading,
  onCopy,
  onDelete,
  onArchive,
  onAddSectionAfter,
}: {
  section: StrapSection;
  // Company only: names of other members currently editing this section.
  editingBy?: string[];
  sectionTagTargets: Array<{ id: string; name: string; accent?: AccentKey }>;
  locked: boolean;
  // Company Proposal-only: edits are buffered locally and submitted as a
  // proposal via the header button, instead of autosaving.
  proposeMode?: boolean;
  // Whether this viewer can accept/reject proposals on this section.
  canReview?: boolean;
  // Per-member read-only: look-but-don't-touch. No drag, no kebab; a click on
  // the body shows an amber read-only toast.
  readOnlyMember?: boolean;
  // Whether this viewer may reorder sections (owner/admin, or personal). When
  // false the drag handle is hidden and there's no icon left of the name.
  canDrag?: boolean;
  // True only while a drag is in progress. Gates the Reorder layout
  // animation: with layout always on, framer re-measures every section in
  // the group whenever any of them changes height (i.e. on every keystroke),
  // which is the dominant jank with many sections.
  dragActive?: boolean;
  onDragActiveChange?: (active: boolean) => void;
  // When the ReviewPill's "Edit" fires for a proposal on this section, its draft
  // content arrives here to be loaded back into the local editor draft.
  reopenDraft?: string | null;
  onReopenConsumed?: () => void;
  onSubmitProposal?: (content: string) => Promise<boolean> | boolean | void;
  globalLocked: boolean;
  onToggleLock: () => void;
  proposals: Proposal[];
  onAcceptProposal: (proposalId: string) => void;
  onRejectProposal: (proposalId: string) => void;
  onWithdrawProposal: (proposalId: string) => void;
  onChangeRichText: (content: string) => void;
  onRename: () => void;
  // Opens the version-history sheet; company owner/admin only, so the item
  // is hidden when absent.
  onHistory?: () => void;
  onSetAccent: (accent: AccentKey) => void;
  // Personal Straps only: whether agents get this section with every request
  // or fetch it when a task needs it.
  onSetLoading?: (loading: SectionLoading) => void;
  onCopy: () => void;
  onDelete: () => void;
  onArchive?: () => void;
  onAddSectionAfter?: () => void;
}) {
  const dragControls = useDragControls();
  // Proposal-only draft buffer: null = clean (mirrors canonical section.content),
  // otherwise the member's unsent local edit. Reset whenever the section id
  // changes so a draft never leaks across sections.
  const [proposalDraft, setProposalDraft] = useState<string | null>(null);
  const [submittingProposal, setSubmittingProposal] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  useEffect(() => {
    setProposalDraft(null);
  }, [section.id]);
  // "Edit" from the ReviewPill hands us the withdrawn proposal's content to
  // resume from; load it into the local draft, then clear the request.
  useEffect(() => {
    if (reopenDraft != null) {
      setProposalDraft(reopenDraft);
      onReopenConsumed?.();
    }
  }, [reopenDraft, onReopenConsumed]);
  // Draft is only non-null when it genuinely differs from canonical (the editor
  // emits an onChange echo on init/normalize; we collapse those back to null).
  const proposalDirty = proposeMode && proposalDraft !== null;
  async function submitProposal() {
    if (!proposalDirty || !onSubmitProposal || submittingProposal) return;
    setSubmittingProposal(true);
    const ok = await onSubmitProposal(proposalDraft ?? section.content);
    setSubmittingProposal(false);
    if (ok !== false) setProposalDraft(null);
  }
  // "Edit" on your own pending proposal: pull its draft back into the editor so
  // you continue where you left off, and withdraw the pending one (you'll
  // re-submit when done). "Delete" just withdraws it.
  function editProposal(p: Proposal) {
    const html =
      p.draft.kind === "rich-text"
        ? (p.draft.contentHtml ?? section.content)
        : section.content;
    setProposalDraft(html === section.content ? null : html);
    onWithdrawProposal(p.id);
  }
  const accent = accentColorMap[section.accent];
  // Ref so the Colour sub-trigger row can drive the stamp animation when
  // the row itself is hovered (not just the icon's own hit-target).
  const stampIconRef = useRef<StampIconHandle | null>(null);

  return (
    <Reorder.Item
      value={section.id}
      dragListener={false}
      dragControls={dragControls}
      // Reorder.Item defaults layout to true (and types it `true |
      // "position"`), but an explicit false is honoured at runtime and is
      // the only way to switch the projection measurement off. Without
      // this, framer measures every section in the group whenever any of
      // them changes height - i.e. on every keystroke.
      layout={(dragActive || false) as true}
      onDragEnd={() => onDragActiveChange?.(false)}
      data-section-id={section.id}
      data-theme-snapshot-section
      id={section.id}
      className="scroll-mt-24"
    >
      <section className="group relative">
        {/* Only reorderers (owner/admin, or the personal user) get the drag
            handle. Members can't reorder, so they get no icon at all on the
            left of the section name. */}
        {canDrag ? (
          <button
            type="button"
            onPointerDown={(event) => {
              onDragActiveChange?.(true);
              dragControls.start(event);
            }}
            className="group/drag absolute -left-7 top-1 hidden rounded-full p-1 text-[var(--strap-text-secondary)] transition-colors duration-150 hover:text-[var(--strap-text-primary)] xl:flex"
          >
            <GripVerticalIcon className="h-4 w-4" size={16} />
          </button>
        ) : null}

        <div className="mb-6 flex items-start justify-between gap-4">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-3">
              <span
                className="inline-block h-9 w-[3px] rounded-none"
                style={{ backgroundColor: accent }}
              />
              <div className="flex min-w-0 flex-wrap items-center gap-2.5">
                <span
                  className="text-[15px] font-medium leading-none md:text-[16px]"
                  style={{ color: accent }}
                >
                  {section.name}
                  {isOnDemand(section) ? (
                    <span className="ml-2 align-middle text-[12px] font-normal text-[var(--strap-text-tertiary)]">
                      Loads when relevant
                    </span>
                  ) : null}
                </span>

                {editingBy && editingBy.length > 0 ? (
                  <span
                    className="inline-flex items-center gap-1.5 rounded-[var(--radius-md)] border border-[var(--strap-border)] bg-[var(--strap-surface-raised)] px-2 py-1 text-[11px] leading-none text-[var(--strap-text-secondary)]"
                    title={`${editingBy.join(", ")} ${editingBy.length === 1 ? "is" : "are"} editing this section`}
                  >
                    <span className="h-1.5 w-1.5 rounded-full bg-[var(--strap-caution)]" />
                    {editingBy[0]}
                    {editingBy.length > 1 ? ` +${editingBy.length - 1}` : ""}
                    {" editing"}
                  </span>
                ) : null}
                <button
                  type="button"
                  aria-label={
                    collapsed
                      ? `Expand ${section.name}`
                      : `Collapse ${section.name}`
                  }
                  aria-expanded={!collapsed}
                  onClick={() => setCollapsed((value) => !value)}
                  className="-ml-2 inline-flex h-9 w-10 shrink-0 items-center justify-center pl-2 text-[var(--strap-text-secondary)] transition-colors duration-150 hover:text-[var(--strap-text-primary)]"
                >
                  <ChevronDown
                    className={cn(
                      "h-4 w-4 transition-transform duration-200 ease-[cubic-bezier(0.22,1,0.36,1)]",
                      collapsed ? "-rotate-90" : "rotate-0",
                    )}
                  />
                </button>
              </div>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-0.5">
            {readOnlyMember ? null : (
              <AnimatePresence initial={false}>
                {proposeMode && proposalDirty ? (
                  <motion.div
                    key={`${section.id}-submit-proposal`}
                    initial={{ opacity: 0, scale: 0.8 }}
                    animate={{ opacity: 1, scale: 1 }}
                    exit={{ opacity: 0, scale: 0.8 }}
                    transition={{ duration: 0.15, ease: [0.22, 1, 0.36, 1] }}
                  >
                    <SimpleTooltip label="Submit as proposal">
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        onClick={() => void submitProposal()}
                        disabled={submittingProposal}
                        aria-label="Submit as proposal"
                        className="text-[var(--strap-text-secondary)] transition-colors duration-150 hover:text-[var(--strap-text-primary)]"
                      >
                        {submittingProposal ? (
                          <LoaderCircle className="h-4 w-4 animate-spin" />
                        ) : (
                          <Send className="h-4 w-4" />
                        )}
                      </Button>
                    </SimpleTooltip>
                  </motion.div>
                ) : null}
              </AnimatePresence>
            )}

            <AnimatePresence initial={false}>
              {globalLocked ? (
                <motion.div
                  key={`${section.id}-section-lock`}
                  initial={{ opacity: 0, scale: 0.88, width: 0 }}
                  animate={{ opacity: 1, scale: 1, width: 28 }}
                  exit={{ opacity: 0, scale: 0.88, width: 0 }}
                  transition={{ duration: 0.18, ease: [0.22, 1, 0.36, 1] }}
                  className="overflow-hidden"
                >
                  <SectionLockButton
                    locked={locked}
                    title={
                      locked ? `Unlock ${section.name}` : `Lock ${section.name}`
                    }
                    onToggle={onToggleLock}
                  />
                </motion.div>
              ) : null}
            </AnimatePresence>

            {readOnlyMember ? null : (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    className="text-[var(--strap-text-secondary)] transition-colors duration-150 hover:text-[var(--strap-text-primary)] data-[state=open]:text-[var(--strap-text-primary)]"
                  >
                    <Ellipsis className="h-4 w-4" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent
                  align="end"
                  className="border-[var(--strap-frame)] bg-[var(--strap-surface)]"
                >
                  <AnimatedMenuIconItem
                    icon={SquarePenIcon}
                    className="text-sm"
                    onSelect={onRename}
                  >
                    Rename
                  </AnimatedMenuIconItem>
                  {/*
                Colour sub-menu. Hover-driven on desktop via Radix's default
                Sub behaviour, with a custom chevron that flips < → > on
                hover/open so the affordance matches the profile-menu
                Feedback row. The default trailing chevron is hidden.
              */}
                  <DropdownMenuSub>
                    <DropdownMenuSubTrigger
                      onMouseEnter={() =>
                        stampIconRef.current?.startAnimation()
                      }
                      onMouseLeave={() => stampIconRef.current?.stopAnimation()}
                      className="group/colour rounded-[var(--radius-md)] gap-1.5 px-2.5 py-2 text-sm [&>svg:last-of-type]:hidden"
                    >
                      <StampIcon
                        ref={stampIconRef}
                        size={14}
                        className="inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center leading-none"
                      />
                      <span className="flex-1 text-left">Colour</span>
                      <ChevronLeft
                        className={cn(
                          "h-3.5 w-3.5 shrink-0 text-[var(--strap-text-tertiary)] transition-transform duration-200 ease-[cubic-bezier(0.22,1,0.36,1)]",
                          "group-hover/colour:rotate-180 group-data-[state=open]/colour:rotate-180",
                        )}
                      />
                    </DropdownMenuSubTrigger>
                    <DropdownMenuPortal>
                      <DropdownMenuSubContent
                        // Matches the gap the profile dropdown uses from its
                        // trigger button (see feedback-menu.tsx). Bridging
                        // pseudo widens to cover the 14px gap so cursor travel
                        // between trigger row and picker doesn't dismiss it.
                        sideOffset={14}
                        alignOffset={0}
                        className="relative w-auto border-[var(--strap-frame)] bg-[var(--strap-surface)] p-2 before:pointer-events-auto before:absolute before:-left-4 before:top-0 before:bottom-0 before:w-4 before:content-['']"
                      >
                        <div className="grid grid-cols-4 gap-1.5">
                          {VISIBLE_ACCENT_KEYS.map((accentKey) => {
                            const selected =
                              section.accent === accentKey ||
                              // The legacy `custom` storage value renders as mono
                              // in the palette, so a section saved as "custom"
                              // should highlight the mono cell.
                              (accentKey === "mono" &&
                                section.accent === "custom");
                            return (
                              <button
                                key={accentKey}
                                type="button"
                                aria-label={accentLabelMap[accentKey]}
                                aria-pressed={selected}
                                onClick={(event) => {
                                  const rect =
                                    event.currentTarget.getBoundingClientRect();
                                  onSetAccent(accentKey);
                                  fireConfetti(
                                    rect.left + rect.width / 2,
                                    rect.top + rect.height / 2,
                                    accentColorMap[accentKey],
                                  );
                                }}
                                // The selected tick is painted in the app background colour
                                // so it reads as cut out of the filled swatch.
                                className="group/swatch relative flex aspect-square h-7 w-7 items-center justify-center overflow-hidden rounded-md transition-transform duration-150 active:scale-95"
                                style={{
                                  backgroundColor: accentColorMap[accentKey],
                                }}
                              >
                                <span className="pointer-events-none absolute inset-0 bg-black/0 transition-colors duration-150 group-hover/swatch:bg-black/15" />
                                {selected ? (
                                  <Check
                                    className="relative h-4 w-4"
                                    strokeWidth={3}
                                    style={{ color: "var(--strap-background)" }}
                                  />
                                ) : null}
                              </button>
                            );
                          })}
                        </div>
                      </DropdownMenuSubContent>
                    </DropdownMenuPortal>
                  </DropdownMenuSub>
                  <AnimatedMenuIconItem
                    icon={CopyIcon}
                    className="text-sm"
                    onSelect={onCopy}
                  >
                    Copy
                  </AnimatedMenuIconItem>
                  {onHistory ? (
                    <AnimatedMenuIconItem
                      icon={HistoryIcon}
                      className="text-sm"
                      onSelect={() =>
                        // Defer so the menu closes before the dialog opens,
                        // letting the dialog play its enter animation.
                        window.setTimeout(onHistory, 0)
                      }
                    >
                      History
                    </AnimatedMenuIconItem>
                  ) : null}
                  {onSetLoading ? (
                    <AnimatedMenuIconItem
                      icon={ClockIcon}
                      className="text-sm"
                      onSelect={() =>
                        onSetLoading(isOnDemand(section) ? "always" : "on-demand")
                      }
                    >
                      {isOnDemand(section)
                        ? "Load with every request"
                        : "Load only when relevant"}
                    </AnimatedMenuIconItem>
                  ) : null}
                  {onArchive ? (
                    <>
                      <DropdownMenuSeparator />
                      <AnimatedMenuIconItem
                        icon={ArchiveIcon}
                        className="text-sm"
                        onSelect={onArchive}
                      >
                        Archive
                      </AnimatedMenuIconItem>
                    </>
                  ) : null}
                  {/* Solid red, matching the file menu's Delete. */}
                  <AnimatedMenuIconItem
                    icon={DeleteIcon}
                    className="mt-1 bg-[var(--strap-danger-fill)] text-sm text-white hover:bg-[var(--strap-danger-fill-hover)] hover:text-white focus:bg-[var(--strap-danger-fill-hover)] focus:text-white data-[highlighted]:bg-[var(--strap-danger-fill-hover)] data-[highlighted]:text-white not-data-[variant=destructive]:focus:**:text-white"
                    onSelect={onDelete}
                  >
                    Delete
                  </AnimatedMenuIconItem>
                </DropdownMenuContent>
              </DropdownMenu>
            )}
          </div>
        </div>

        <div
          className={cn(
            "grid transition-[grid-template-rows] duration-[280ms] ease-[cubic-bezier(0.22,1,0.36,1)]",
            collapsed ? "grid-rows-[0fr]" : "grid-rows-[1fr]",
          )}
        >
          <div className="min-h-0 overflow-hidden">
            <div
              className={cn(
                "transition-[opacity,transform] ease-[cubic-bezier(0.22,1,0.36,1)]",
                collapsed
                  ? "pointer-events-none -translate-y-1 opacity-0 duration-150"
                  : "translate-y-0 opacity-100 duration-200",
              )}
              aria-hidden={collapsed}
            >
              {proposals.length > 0 ? (
                <div className="mb-4 space-y-3">
                  {proposals.map((p) => {
                    const kind = p.draft.kind;
                    if (
                      kind === "delete-section" ||
                      kind === "rename-section" ||
                      kind === "recolor-section"
                    ) {
                      return (
                        <InlineMetaProposal
                          key={p.id}
                          proposal={p}
                          existingName={section.name}
                          existingAccent={accentColorMap[section.accent]}
                          agentName={p.agentName}
                          canReview={canReview}
                          onAccept={() => onAcceptProposal(p.id)}
                          onReject={() => onRejectProposal(p.id)}
                        />
                      );
                    }
                    return (
                      <InlineProposalDiff
                        key={p.id}
                        proposal={p}
                        existingContent={section.content}
                        agentName={p.agentName}
                        canReview={canReview}
                        mine={Boolean(p.mine)}
                        onAccept={() => onAcceptProposal(p.id)}
                        onReject={() => onRejectProposal(p.id)}
                        onEdit={() => editProposal(p)}
                        onDelete={() => onWithdrawProposal(p.id)}
                      />
                    );
                  })}
                </div>
              ) : null}

              <div
                // Read-only for this member: nothing is greyed, but a click on the
                // body (as if to edit) surfaces an amber "read-only" nudge. Text
                // selection still works, so we skip the toast mid-selection.
                onClick={
                  readOnlyMember
                    ? () => {
                        if ((window.getSelection()?.toString() ?? "") === "") {
                          toast.warning("This section is read-only.");
                        }
                      }
                    : undefined
                }
              >
                <RichTextEditor
                  sectionId={section.id}
                  content={
                    proposeMode
                      ? (proposalDraft ?? section.content)
                      : section.content
                  }
                  readOnly={locked}
                  accentColor={accentColorMap[section.accent]}
                  sectionTagTargets={sectionTagTargets}
                  onChange={
                    proposeMode
                      ? (html) =>
                          setProposalDraft(
                            html === section.content ? null : html,
                          )
                      : onChangeRichText
                  }
                  onAddSectionAfter={onAddSectionAfter}
                />
              </div>
            </div>
          </div>
        </div>
      </section>
    </Reorder.Item>
  );
}
