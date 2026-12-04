"use client";

// Confirmation dialogs for renaming, deleting and archiving sections and the file.

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { AlertTriangle } from "lucide-react";
import type { Dispatch, SetStateAction } from "react";
import { toast } from "sonner";
import type { SectionNameTarget, StrapActions } from "./types";

export function RenameSectionDialog({
  renameSectionState,
  setRenameSectionState,
  renameSection,
}: {
  renameSectionState: SectionNameTarget | null;
  setRenameSectionState: Dispatch<SetStateAction<SectionNameTarget | null>>;
  renameSection: StrapActions["renameSection"];
}) {
  return (
    <Dialog
      open={Boolean(renameSectionState)}
      onOpenChange={(open) => !open && setRenameSectionState(null)}
    >
      <DialogContent className="rounded-[var(--radius-xl)] border-[var(--strap-frame)] bg-[var(--strap-surface)]">
        <DialogHeader>
          <DialogTitle>Rename section</DialogTitle>
          <DialogDescription>
            Update the section title without changing its content.
          </DialogDescription>
        </DialogHeader>
        <Input
          value={renameSectionState?.name ?? ""}
          onChange={(event) =>
            setRenameSectionState((current) =>
              current ? { ...current, name: event.target.value } : current,
            )
          }
          className="h-11 rounded-xl border-[var(--strap-border)] bg-[var(--strap-surface)] px-4 text-[15px]"
          onKeyDown={(event) => {
            if (event.key === "Enter" && renameSectionState?.name.trim()) {
              renameSection(renameSectionState.id, renameSectionState.name);
              setRenameSectionState(null);
            }
          }}
        />
        <DialogFooter className="flex-row items-center justify-between border-t-[var(--strap-border)] bg-[var(--strap-surface)] sm:justify-between">
          <Button
            variant="ghost"
            className="rounded-md"
            onClick={() => setRenameSectionState(null)}
          >
            Cancel
          </Button>
          <Button
            className="rounded-md bg-[var(--strap-accent)] text-white transition-colors hover:bg-[var(--strap-accent-hover)]"
            onClick={() => {
              if (!renameSectionState?.name.trim()) {
                return;
              }
              renameSection(renameSectionState.id, renameSectionState.name);
              setRenameSectionState(null);
            }}
          >
            Save
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function DeleteSectionDialog({
  deleteSectionState,
  setDeleteSectionState,
  deleteSection,
}: {
  deleteSectionState: SectionNameTarget | null;
  setDeleteSectionState: Dispatch<SetStateAction<SectionNameTarget | null>>;
  deleteSection: StrapActions["deleteSection"];
}) {
  return (
    <Dialog
      open={Boolean(deleteSectionState)}
      onOpenChange={(open) => !open && setDeleteSectionState(null)}
    >
      <DialogContent className="rounded-[var(--radius-xl)] border-[var(--strap-frame)] bg-[var(--strap-surface)]">
        <DialogHeader>
          <DialogTitle>Delete section</DialogTitle>
          <DialogDescription>
            Remove {deleteSectionState?.name ?? "this section"} from the file.
          </DialogDescription>
        </DialogHeader>
        <DialogFooter className="flex-row items-center justify-between border-t-[var(--strap-border)] bg-[var(--strap-surface)] sm:justify-between">
          <Button
            variant="ghost"
            className="rounded-md"
            onClick={() => setDeleteSectionState(null)}
          >
            Cancel
          </Button>
          <Button
            className="rounded-md bg-[var(--strap-danger-fill)] text-white hover:bg-[var(--strap-danger-fill-hover)]"
            onClick={() => {
              if (!deleteSectionState) {
                return;
              }
              deleteSection(deleteSectionState.id);
              setDeleteSectionState(null);
            }}
          >
            Delete
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function DeleteFileDialog({
  deleteFileOpen,
  setDeleteFileOpen,
  clearSections,
}: {
  deleteFileOpen: boolean;
  setDeleteFileOpen: Dispatch<SetStateAction<boolean>>;
  clearSections: StrapActions["clearSections"];
}) {
  return (
    <Dialog open={deleteFileOpen} onOpenChange={setDeleteFileOpen}>
      <DialogContent className="rounded-[var(--radius-xl)] border-[var(--strap-frame)] bg-[var(--strap-surface)]">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-3">
            <AlertTriangle className="h-5 w-5 text-[var(--strap-danger)]" />
            Delete Strap file
          </DialogTitle>
          <DialogDescription>
            Wipes every section, proposal, and activity entry. Your account
            stays. This cannot be undone.
          </DialogDescription>
        </DialogHeader>
        <DialogFooter className="flex-row items-center justify-between border-t-[var(--strap-border)] bg-[var(--strap-surface)] sm:justify-between">
          <Button
            variant="ghost"
            className="rounded-md"
            onClick={() => setDeleteFileOpen(false)}
          >
            Cancel
          </Button>
          <Button
            className="rounded-md bg-[var(--strap-danger-fill)] text-white hover:bg-[var(--strap-danger-fill-hover)]"
            onClick={() => {
              clearSections();
              setDeleteFileOpen(false);
            }}
          >
            Delete file
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function ArchiveAllDialog({
  archiveAllOpen,
  setArchiveAllOpen,
  archiveCreed,
}: {
  archiveAllOpen: boolean;
  setArchiveAllOpen: Dispatch<SetStateAction<boolean>>;
  archiveCreed: StrapActions["archiveCreed"];
}) {
  return (
    <Dialog open={archiveAllOpen} onOpenChange={setArchiveAllOpen}>
      <DialogContent className="rounded-[var(--radius-xl)] border-[var(--strap-frame)] bg-[var(--strap-surface)]">
        <DialogHeader>
          <DialogTitle>Archive all sections</DialogTitle>
          <DialogDescription>
            This moves every section to your archive and starts you with a
            single fresh section. Nothing is deleted - restore any section
            anytime in Settings, under Archived.
          </DialogDescription>
        </DialogHeader>
        <DialogFooter className="flex-row items-center justify-between border-t-[var(--strap-border)] bg-[var(--strap-surface)] sm:justify-between">
          <Button
            variant="ghost"
            className="rounded-md"
            onClick={() => setArchiveAllOpen(false)}
          >
            Cancel
          </Button>
          <Button
            className="rounded-md bg-[var(--strap-text-primary)] px-4 text-[var(--strap-button-primary-fg)] hover:bg-[var(--strap-button-primary-hover)]"
            onClick={() => {
              archiveCreed();
              setArchiveAllOpen(false);
              toast.success("All sections archived");
            }}
          >
            Archive all
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
