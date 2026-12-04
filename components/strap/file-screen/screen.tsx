"use client";

// The file screen: the Strap's sections, header actions and dialogs.

import { StrapFindReplace } from "@/components/strap/find-replace";
import { InlineNewSectionProposal } from "@/components/strap/inline-proposal-diff";
import { ReviewPill } from "@/components/strap/review-pill";
import { SectionHistorySheet } from "@/components/strap/section-history-sheet";
import { useStrapShellFileActions } from "@/components/strap/shell";
import { useStrap } from "@/components/strap/strap-provider";
import { StrapTitle } from "@/components/strap/strap-switcher";
import {
  normalizeLegacyProposalDraft,
  normalizeProposalForSection,
  sectionToMarkdown,
  type AccentKey,
  type SectionLoading,
  type Proposal,
  type StrapSection,
} from "@/lib/strap-data";
import { Reorder } from "framer-motion";
import { useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import type { SectionCardHandlers } from "./types";
import { useJsonStable, FILE_NAV_INTENT_KEY, EMPTY_PROPOSALS } from "./helpers";
import { SaveStatus, ProfileBudget } from "./status";
import { useGitHubVersionControl } from "./use-version-control";
import { useSectionComposer } from "./use-section-composer";
import { useFileReveal } from "./use-file-reveal";
import { FileHeaderActions } from "./header-actions";
import { SectionComposer } from "./section-composer";
import { PushDialog, PullDialog } from "./version-control-dialogs";
import {
  RenameSectionDialog,
  DeleteSectionDialog,
  DeleteFileDialog,
  ArchiveAllDialog,
} from "./section-dialogs";
import { SectionCardBound } from "./section-card";
import { ActivityRail } from "./activity-rail";

export function FileScreen() {
  const {
    state,
    toggleLock,
    toggleSectionLock,
    updateRichTextSection,
    fileProposalEdit,
    reorderSections,
    addSection,
    addSectionAfter,
    renameSection,
    setSectionAccent,
    setSectionLoading,
    deleteSection,
    archiveSection,
    archiveCreed,
    clearSections,
    acceptProposal,
    acceptProposals,
    rejectProposal,
    withdrawProposal,
    importSections,
    exportMarkdown,
    refreshState,
    markGettingStartedStep,
  } = useStrap();
  // Company role gates. In personal mode the sole user is effectively the owner.
  // Managers (owner/admin) create sections; plain members cannot. Section
  // creation is owner/admin-only to keep the shared file's shape managed.
  const companyRole =
    state.creedType === "company" ? state.company?.myRole : undefined;
  const isCompanyManager = companyRole === "owner" || companyRole === "admin";
  const canCreateSections = state.creedType !== "company" || isCompanyManager;
  // Reordering (drag) is owner/admin-only in company mode - members can't drag.
  const canReorderSections = state.creedType !== "company" || isCompanyManager;
  // Archived sections stay in state (so they persist) but are hidden from the
  // editor; the section list renders from this live set.
  const visibleSections = useMemo(
    () => state.sections.filter((section) => !section.archived),
    [state.sections],
  );
  // json-stable: names/accents change rarely, so the identity survives
  // keystrokes and the memoized section cards don't see a new prop.
  const visibleSectionTagTargets = useJsonStable(
    useMemo(
      () =>
        visibleSections.map((section) => ({
          id: section.id,
          name: section.name,
          accent: section.accent,
        })),
      [visibleSections],
    ),
  );
  const pendingProposals = useMemo(
    () => state.proposals.filter((proposal) => proposal.status === "pending"),
    [state.proposals],
  );
  const normalizedPendingProposals = useMemo(
    () =>
      pendingProposals.map((proposal) =>
        normalizeProposalForSection(
          {
            ...proposal,
            draft: normalizeLegacyProposalDraft(proposal.draft),
          },
          state.sections.find((section) => section.id === proposal.sectionId),
        ),
      ),
    [pendingProposals, state.sections],
  );
  // json-stable: normalization rebuilds proposal objects every pass, but
  // proposals change rarely - keeping the array identity stable keeps the
  // per-section buckets (and the memoized cards holding them) stable too.
  const stablePendingProposals = useJsonStable(normalizedPendingProposals);
  const proposalsBySectionId = useMemo(() => {
    const buckets = new Map<string, Proposal[]>();
    for (const proposal of stablePendingProposals) {
      const bucket = buckets.get(proposal.sectionId) ?? [];
      bucket.push(proposal);
      buckets.set(proposal.sectionId, bucket);
    }
    return buckets;
  }, [stablePendingProposals]);
  const [activityOpen, setActivityOpen] = useState(false);
  // Watching the state covers every open path at once (the A shortcut, the
  // header buttons, shell intents), so the "Check activity" getting-started
  // step can't be missed by a new entry point.
  useEffect(() => {
    if (activityOpen) markGettingStartedStep("activity");
  }, [activityOpen, markGettingStartedStep]);

  // Plain A toggles the activity sidebar (guarded like the shell's other
  // single-key shortcuts: K panel, M theme, S sidebar).
  // We skip when the user is typing inside an input / textarea / contenteditable
  // so basic editing still works.
  useEffect(() => {
    function isEditable(target: EventTarget | null): boolean {
      if (!(target instanceof HTMLElement)) return false;
      const tag = target.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT")
        return true;
      if (target.isContentEditable) return true;
      return false;
    }

    function handleKeyDown(event: KeyboardEvent) {
      if (event.key !== "a" && event.key !== "A") return;
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
        return;
      if (event.isComposing || event.repeat || event.defaultPrevented) return;
      if (isEditable(event.target)) return;
      event.preventDefault();
      setActivityOpen((current) => !current);
    }

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, []);
  const {
    pushDialogOpen,
    setPushDialogOpen,
    pullDialogOpen,
    setPullDialogOpen,
    pushMessage,
    setPushMessage,
    pushBusy,
    pullBusy,
    pullPreview,
    pullPreviewRenderKey,
    showPullPreview,
    pushPreview,
    pushPreviewRenderKey,
    showPushPreview,
    pushPreviewBusy,
    selectedVersionAction,
    setSelectedVersionAction,
    githubConfigured,
    pushDisabled,
    pullDisabled,
    handleOpenPushReview,
    handlePushCreed,
    handleOpenPullReview,
    handleApplyPull,
  } = useGitHubVersionControl({ state, exportMarkdown, refreshState });
  // Version-history sheet target (company owner/admin only).
  const [historySectionState, setHistorySectionState] = useState<{
    id: string;
    name: string;
  } | null>(null);
  const [renameSectionState, setRenameSectionState] = useState<{
    id: string;
    name: string;
  } | null>(null);
  const [deleteSectionState, setDeleteSectionState] = useState<{
    id: string;
    name: string;
  } | null>(null);
  const [deleteFileOpen, setDeleteFileOpen] = useState(false);
  const [archiveAllOpen, setArchiveAllOpen] = useState(false);
  // "Edit" a pending proposal from the top ReviewPill: hand the section its
  // draft content to re-open (the section consumes it into its local editor
  // draft). Keyed by section id so only the target section picks it up.
  const [reopenDraft, setReopenDraft] = useState<{
    sectionId: string;
    content: string;
  } | null>(null);
  const editorScrollRef = useRef<HTMLDivElement | null>(null);
  const {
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
  } = useSectionComposer({
    state,
    normalizedPendingProposals,
    addSection,
    addSectionAfter,
    editorScrollRef,
  });
  const {
    revealEditorTarget,
    handleSectionSelect,
    revealProposalOrSection,
    handleProposalSelect,
  } = useFileReveal({ state, normalizedPendingProposals, editorScrollRef });
  // True only while a section drag is in progress; gates the Reorder layout
  // animation so framer doesn't measure every section on every height change
  // (see the layout prop on Reorder.Item).
  const [reorderActive, setReorderActive] = useState(false);
  useEffect(() => {
    if (!reorderActive) return;
    // Safety net: a pointerdown on the drag handle that never becomes a drag
    // doesn't fire onDragEnd, so the pointer release clears the flag.
    const clear = () => setReorderActive(false);
    window.addEventListener("pointerup", clear);
    window.addEventListener("pointercancel", clear);
    return () => {
      window.removeEventListener("pointerup", clear);
      window.removeEventListener("pointercancel", clear);
    };
  }, [reorderActive]);

  // Stable dispatch table for the memoized section cards: identity never
  // changes (safe to hold in a memoized card across skipped renders), while
  // calls always run the freshest closures via the ref.
  const sectionHandlersImpl = {
    reopenConsumed: () => setReopenDraft(null),
    submitProposal: (sectionId: string, content: string) =>
      fileProposalEdit(sectionId, content),
    toggleLock: (sectionId: string) => toggleSectionLock(sectionId),
    acceptProposal: (proposalId: string) => void acceptProposal(proposalId),
    rejectProposal: (proposalId: string) => rejectProposal(proposalId),
    withdrawProposal: (proposalId: string) => withdrawProposal(proposalId),
    changeRichText: (sectionId: string, content: string) =>
      updateRichTextSection(sectionId, content),
    rename: (sectionId: string, name: string) =>
      setRenameSectionState({ id: sectionId, name }),
    history: (sectionId: string, name: string) =>
      setHistorySectionState({ id: sectionId, name }),
    copy: (section: StrapSection) =>
      void navigator.clipboard.writeText(sectionToMarkdown(section).trim()),
    setAccent: (sectionId: string, accent: AccentKey) =>
      setSectionAccent(sectionId, accent),
    setLoading: (sectionId: string, loading: SectionLoading) =>
      setSectionLoading(sectionId, loading),
    // Defer so the section menu closes before the dialog opens, letting the
    // dialog play its enter animation.
    requestDelete: (sectionId: string, name: string) =>
      void window.setTimeout(
        () => setDeleteSectionState({ id: sectionId, name }),
        0,
      ),
    archive: (sectionId: string, name: string) => {
      archiveSection(sectionId);
      toast.success(`Archived "${name}"`);
    },
    addSectionAfter: (sectionId: string) => openComposerAndReveal(sectionId),
    dragActiveChange: (active: boolean) => setReorderActive(active),
  };
  const sectionHandlersRef = useRef(sectionHandlersImpl);
  sectionHandlersRef.current = sectionHandlersImpl;
  const sectionHandlers = useMemo<SectionCardHandlers>(() => {
    const proxies = {} as Record<string, (...args: unknown[]) => unknown>;
    for (const key of Object.keys(sectionHandlersRef.current)) {
      proxies[key] = (...args: unknown[]) =>
        (
          sectionHandlersRef.current[
            key as keyof typeof sectionHandlersRef.current
          ] as (...a: unknown[]) => unknown
        )(...args);
    }
    return proxies as unknown as SectionCardHandlers;
  }, []);

  // Panel/shell can open the push review and the activity sidebar. The push
  // opener goes through a ref because handleOpenPushReview is re-created every
  // render; the ref keeps shellFileActions stable so the shell registration
  // effect doesn't churn.
  const openPushFromShellRef = useRef<() => void>(() => {});
  useEffect(() => {
    openPushFromShellRef.current = () => {
      void handleOpenPushReview();
    };
  });

  const shellFileActions = useMemo(
    () => ({
      // Members can't create sections, so the shell/command "add section" entry
      // is a no-op for them (the affordance is also hidden in the UI).
      onAddSection: canCreateSections
        ? () => openComposerAndReveal()
        : undefined,
      onSectionSelect: handleSectionSelect,
      onProposalSelect: handleProposalSelect,
      onOpenPush: () => openPushFromShellRef.current(),
      onSetActivityOpen: (open: boolean) => setActivityOpen(open),
    }),
    [
      handleSectionSelect,
      handleProposalSelect,
      openComposerAndReveal,
      canCreateSections,
    ],
  );
  useStrapShellFileActions(shellFileActions);

  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }

    const rawIntent = window.sessionStorage.getItem(FILE_NAV_INTENT_KEY);
    if (!rawIntent) {
      return;
    }

    let cancelled = false;
    let timeoutId = 0;

    timeoutId = window.setTimeout(() => {
      if (cancelled) {
        return;
      }

      try {
        const intent = JSON.parse(rawIntent) as
          | { type: "section"; sectionId: string }
          | { type: "compose" }
          | { type: "proposal"; proposalId: string }
          | { type: "push" }
          | { type: "activity"; open: boolean };

        if (intent.type === "push") {
          window.sessionStorage.removeItem(FILE_NAV_INTENT_KEY);
          openPushFromShellRef.current();
          return;
        }

        if (intent.type === "activity") {
          window.sessionStorage.removeItem(FILE_NAV_INTENT_KEY);
          setActivityOpen(intent.open);
          return;
        }

        if (intent.type === "compose") {
          window.sessionStorage.removeItem(FILE_NAV_INTENT_KEY);
          if (!cancelled) {
            openComposerAndReveal();
          }
          return;
        }

        if (intent.type === "section") {
          window.sessionStorage.removeItem(FILE_NAV_INTENT_KEY);
          revealEditorTarget({ type: "section", id: intent.sectionId });
          return;
        }

        if (intent.type === "proposal") {
          window.sessionStorage.removeItem(FILE_NAV_INTENT_KEY);
          revealProposalOrSection(intent.proposalId);
        }
      } catch {
        window.sessionStorage.removeItem(FILE_NAV_INTENT_KEY);
      }
    }, 140);

    return () => {
      cancelled = true;
      window.clearTimeout(timeoutId);
    };
  }, [openComposerAndReveal, revealEditorTarget, revealProposalOrSection]);

  return (
    <>
      <div className="relative flex h-full min-h-0 bg-[var(--strap-surface)] transition-colors duration-200">
        <div className="min-w-0 flex-1">
          <div
            ref={editorScrollRef}
            className="h-full overflow-y-auto overscroll-contain strap-scrollbar"
          >
            <div className="mx-auto max-w-[920px] px-4 py-6 pb-28 md:px-12 md:py-10 md:pb-10 xl:px-16">
              <div
                data-file-sticky-header
                className="sticky top-0 z-20 mb-8 -mx-4 bg-[color:var(--strap-surface)]/95 px-4 pb-5 pt-2 backdrop-blur-sm md:-mx-12 md:mb-12 md:px-12 md:pb-7 xl:-mx-16 xl:px-16"
              >
                <div className="flex flex-col gap-6 md:flex-row md:items-start md:justify-between">
                  <div>
                    <StrapTitle />
                    <SaveStatus
                      saving={state.saving}
                      lastSavedAt={state.lastSavedAt}
                    />
                    {state.creedType !== "company" ? (
                      <ProfileBudget sections={state.sections} />
                    ) : null}
                  </div>

                  <FileHeaderActions
                    githubConfigured={githubConfigured}
                    selectedVersionAction={selectedVersionAction}
                    setSelectedVersionAction={setSelectedVersionAction}
                    pullDisabled={pullDisabled}
                    pushDisabled={pushDisabled}
                    handleOpenPullReview={handleOpenPullReview}
                    handleOpenPushReview={handleOpenPushReview}
                    activityOpen={activityOpen}
                    setActivityOpen={setActivityOpen}
                    locked={state.locked}
                    toggleLock={toggleLock}
                    exportMarkdown={exportMarkdown}
                    importSections={importSections}
                    canArchiveAll={state.creedType !== "company" || isCompanyManager}
                    setArchiveAllOpen={setArchiveAllOpen}
                    setDeleteFileOpen={setDeleteFileOpen}
                  />
                </div>

                {/* Review pill lives inside the sticky header block so both
                    pin to the top of the scroll viewport together. Visually
                    distinct via its own card chrome and a top margin - but
                    structurally they share the same sticky context, which
                    means the pill always rides directly under the header
                    while the user scrolls through the file. */}
                {normalizedPendingProposals.length > 0 ? (
                  <div className="mt-5 flex justify-start">
                    <ReviewPill
                      proposals={normalizedPendingProposals.map((proposal) => {
                        const target = state.sections.find(
                          (s) => s.id === proposal.sectionId,
                        );
                        return {
                          proposal,
                          existingContent: target?.content ?? "",
                          sectionName: target?.name ?? proposal.sectionName,
                          canReview:
                            state.creedType !== "company" ||
                            (state.company?.myPermissions?.[
                              proposal.sectionId
                            ] ?? "direct") === "direct",
                        };
                      })}
                      onAcceptAll={() => {
                        // Single-commit batch accept - bypasses the
                        // per-proposal server-state fetch that was
                        // re-introducing already-accepted proposals.
                        acceptProposals(
                          normalizedPendingProposals.map((p) => p.id),
                        );
                      }}
                      onRejectAll={() => {
                        normalizedPendingProposals.forEach((p) =>
                          rejectProposal(p.id),
                        );
                      }}
                      onAcceptOne={(id) => {
                        void acceptProposal(id);
                      }}
                      onRejectOne={(id) => {
                        rejectProposal(id);
                      }}
                      onDeleteOne={(id) => {
                        withdrawProposal(id);
                      }}
                      onEditOne={(proposal) => {
                        // Re-open the draft in its section, withdraw the pending
                        // one, and scroll there so they continue editing.
                        const html =
                          proposal.draft.kind === "rich-text"
                            ? (proposal.draft.contentHtml ?? "")
                            : "";
                        setReopenDraft({
                          sectionId: proposal.sectionId,
                          content: html,
                        });
                        withdrawProposal(proposal.id);
                        revealEditorTarget({
                          type: "section",
                          id: proposal.sectionId,
                        });
                      }}
                      onJumpToProposal={(proposal) => {
                        const targetId =
                          proposal.draft.kind === "new-section"
                            ? null
                            : proposal.sectionId;
                        if (!targetId) return;
                        revealEditorTarget({
                          type: "section",
                          id: targetId,
                        });
                      }}
                    />
                  </div>
                ) : null}
              </div>

              {
                <>
                  <Reorder.Group
                    axis="y"
                    values={visibleSections.map((section) => section.id)}
                    onReorder={reorderSections}
                    className="space-y-10 md:space-y-16"
                  >
                    {visibleSections.map((section) => {
                      const isOverridden = state.sectionLockOverrides.includes(
                        section.id,
                      );
                      const baseLocked = isOverridden
                        ? !state.locked
                        : state.locked;
                      // Company mode: a member with Read-only access on this
                      // section cannot edit it. Direct/Proposal-only stay
                      // editable (Proposal-only edits are filed as proposals by
                      // the provider).
                      const myPerm =
                        state.creedType === "company"
                          ? (state.company?.myPermissions?.[section.id] ??
                            "direct")
                          : "direct";
                      const companyReadOnly =
                        state.creedType === "company" && myPerm === "read-only";
                      const sectionLocked = baseLocked || companyReadOnly;
                      // A company member with Proposal-only edits by hand into a local
                      // draft, then submits it as a proposal (no autosave). Only when
                      // not otherwise locked.
                      const proposeMode =
                        state.creedType === "company" &&
                        myPerm === "propose" &&
                        !sectionLocked;
                      // Who may accept/reject proposals on this section: owner/admin
                      // (always "direct") and Direct-edit members. Proposal-only
                      // members see proposals preview-only.
                      const canReview =
                        state.creedType !== "company" || myPerm === "direct";
                      // A member's per-section read-only. Drives the "look but
                      // don't touch" treatment: no drag, no kebab, a click shows
                      // an amber "read-only" toast instead of letting them edit.
                      const readOnlyMember =
                        state.creedType === "company" && myPerm === "read-only";
                      const canArchiveSection =
                        state.creedType !== "company" || isCompanyManager;
                      return (
                        <SectionCardBound
                          key={section.id}
                          section={section}
                          sectionTagTargets={visibleSectionTagTargets}
                          locked={sectionLocked}
                          proposeMode={proposeMode}
                          canReview={canReview}
                          readOnlyMember={readOnlyMember}
                          canDrag={canReorderSections}
                          dragActive={reorderActive}
                          reopenDraft={
                            reopenDraft?.sectionId === section.id
                              ? reopenDraft.content
                              : null
                          }
                          globalLocked={state.locked}
                          proposals={
                            proposalsBySectionId.get(section.id) ??
                            EMPTY_PROPOSALS
                          }
                          canHistory={
                            state.creedType === "company" && isCompanyManager
                          }
                          canArchive={canArchiveSection}
                          canSetLoading={state.creedType !== "company"}
                          canAddAfter={canCreateSections}
                          handlers={sectionHandlers}
                        />
                      );
                    })}
                  </Reorder.Group>

                  {visibleSections.length === 0 ? (
                    <div className="flex flex-col items-center justify-center gap-2 rounded-[var(--radius-xl)] border border-dashed border-[var(--strap-border)] px-4 py-16 text-center">
                      <div className="text-[15px] font-medium text-[var(--strap-text-primary)]">
                        {state.sections.length > 0
                          ? "Every section is archived"
                          : "Your Strap is empty"}
                      </div>
                      <div className="max-w-sm text-[13px] leading-6 text-[var(--strap-text-secondary)]">
                        {state.sections.length > 0
                          ? "Restore a section from Settings, under Archived, to bring it back into your Strap."
                          : canCreateSections
                            ? "Add a section to start building your context."
                            : "Your team has not added any sections yet."}
                      </div>
                    </div>
                  ) : null}

                  {normalizedPendingProposals.filter(
                    (p) => p.draft.kind === "new-section",
                  ).length > 0 ? (
                    <div className="mt-10 space-y-3 md:mt-16">
                      {normalizedPendingProposals
                        .filter((p) => p.draft.kind === "new-section")
                        .map((p) => (
                          <div key={p.id} data-proposal-id={p.id}>
                            <InlineNewSectionProposal
                              proposal={p}
                              agentName={p.agentName}
                              onAccept={() => {
                                void acceptProposal(p.id);
                              }}
                              onReject={() => {
                                rejectProposal(p.id);
                              }}
                            />
                          </div>
                        ))}
                    </div>
                  ) : null}

                  {canCreateSections ? (
                    <SectionComposer
                      composerAreaRef={composerAreaRef}
                      composerCardRef={composerCardRef}
                      inputRef={inputRef}
                      composerOpen={composerOpen}
                      composerRevealed={composerRevealed}
                      setComposerOpen={setComposerOpen}
                      setComposerRevealed={setComposerRevealed}
                      composerName={composerName}
                      setComposerName={setComposerName}
                      setComposerStarter={setComposerStarter}
                      insertAfterId={insertAfterId}
                      setInsertAfterId={setInsertAfterId}
                      suggestedSections={suggestedSections}
                      submitComposer={submitComposer}
                      addSection={addSection}
                      addSectionAfter={addSectionAfter}
                      openComposerAndReveal={openComposerAndReveal}
                    />
                  ) : null}
                </>
              }
            </div>
          </div>
        </div>

        <ActivityRail
          activity={state.activity}
          creedType={state.creedType === "company" ? "company" : "personal"}
          proposals={state.proposals}
          sections={state.sections}
          open={activityOpen}
          onClose={() => setActivityOpen(false)}
        />
      </div>

      <StrapFindReplace scrollRef={editorScrollRef} />

      <PushDialog
        pushDialogOpen={pushDialogOpen}
        setPushDialogOpen={setPushDialogOpen}
        versionControlPath={state.settings.versionControl.path}
        pushPreview={pushPreview}
        pushPreviewBusy={pushPreviewBusy}
        visibleSections={visibleSections}
        showPushPreview={showPushPreview}
        pushPreviewRenderKey={pushPreviewRenderKey}
        pushMessage={pushMessage}
        setPushMessage={setPushMessage}
        handlePushCreed={handlePushCreed}
        pushBusy={pushBusy}
        githubConfigured={githubConfigured}
      />

      <PullDialog
        pullDialogOpen={pullDialogOpen}
        setPullDialogOpen={setPullDialogOpen}
        versionControlPath={state.settings.versionControl.path}
        pullPreview={pullPreview}
        pullBusy={pullBusy}
        visibleSections={visibleSections}
        showPullPreview={showPullPreview}
        pullPreviewRenderKey={pullPreviewRenderKey}
        handleApplyPull={handleApplyPull}
      />

      {historySectionState && state.creedId ? (
        <SectionHistorySheet
          open
          onOpenChange={(open) => !open && setHistorySectionState(null)}
          creedId={state.creedId}
          sectionId={historySectionState.id}
          sectionName={historySectionState.name}
          onRestored={() => void refreshState()}
        />
      ) : null}

      <RenameSectionDialog
        renameSectionState={renameSectionState}
        setRenameSectionState={setRenameSectionState}
        renameSection={renameSection}
      />

      <DeleteSectionDialog
        deleteSectionState={deleteSectionState}
        setDeleteSectionState={setDeleteSectionState}
        deleteSection={deleteSection}
      />

      <DeleteFileDialog
        deleteFileOpen={deleteFileOpen}
        setDeleteFileOpen={setDeleteFileOpen}
        clearSections={clearSections}
      />

      <ArchiveAllDialog
        archiveAllOpen={archiveAllOpen}
        setArchiveAllOpen={setArchiveAllOpen}
        archiveCreed={archiveCreed}
      />
    </>
  );
}
