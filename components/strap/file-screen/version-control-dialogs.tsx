"use client";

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
import { STRAP_FILE_NAME } from "@/lib/profile-file";
import type { StrapSection } from "@/lib/strap-data";
import { LoaderCircle } from "lucide-react";
import type { Dispatch, SetStateAction } from "react";
import type { PushPreview, GitHubPullPreview } from "./types";
import { SectionChangeList, computeSectionChanges } from "./section-changes";

// Reviews the outgoing changes and pushes the file to GitHub.
export function PushDialog({
  pushDialogOpen,
  setPushDialogOpen,
  versionControlPath,
  pushPreview,
  pushPreviewBusy,
  visibleSections,
  showPushPreview,
  pushPreviewRenderKey,
  pushMessage,
  setPushMessage,
  handlePushCreed,
  pushBusy,
  githubConfigured,
}: {
  pushDialogOpen: boolean;
  setPushDialogOpen: Dispatch<SetStateAction<boolean>>;
  versionControlPath: string;
  pushPreview: PushPreview | null;
  pushPreviewBusy: boolean;
  visibleSections: StrapSection[];
  showPushPreview: boolean;
  pushPreviewRenderKey: number;
  pushMessage: string;
  setPushMessage: Dispatch<SetStateAction<string>>;
  handlePushCreed: () => Promise<void>;
  pushBusy: boolean;
  githubConfigured: boolean;
}) {
  return (
    <Dialog open={pushDialogOpen} onOpenChange={setPushDialogOpen}>
      <DialogContent className="rounded-[var(--radius-xl)] border-[var(--strap-frame)] bg-[var(--strap-surface)]">
        <DialogHeader>
          <DialogTitle>Push Strap</DialogTitle>
          <DialogDescription>
            This will save your current Strap as{" "}
            <span className="font-mono text-[13px]">
              {versionControlPath || STRAP_FILE_NAME}
            </span>{" "}
            to GitHub.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
          {pushPreview?.warnings.length ? (
            <div className="rounded-[var(--radius-lg)] border border-[var(--strap-caution)] bg-[var(--strap-agents-tint)] px-4 py-4 text-[14px] leading-7 text-[var(--strap-caution)]">
              {pushPreview.warnings.join(" ")}
            </div>
          ) : null}

          {pushPreviewBusy && !pushPreview ? (
            <div className="py-2 text-[14px] text-[var(--strap-text-secondary)]">
              Checking what will change...
            </div>
          ) : pushPreview ? (
            <SectionChangeList
              changes={computeSectionChanges(
                pushPreview.sections,
                visibleSections,
                visibleSections,
              )}
              heading="Outgoing changes"
              show={showPushPreview}
              renderKey={pushPreviewRenderKey}
            />
          ) : null}

          <div>
            <label className="mb-2 block text-[12px] font-medium text-[var(--strap-text-secondary)]">
              Commit message
            </label>
            <Input
              value={pushMessage}
              onChange={(event) => setPushMessage(event.target.value)}
              className="h-11 rounded-xl border-[var(--strap-border)] bg-[var(--strap-surface)] px-4 text-[14px]"
            />
          </div>
        </div>
        <DialogFooter className="justify-between border-t-[var(--strap-border)] bg-[var(--strap-surface)] sm:justify-between">
          <Button
            variant="ghost"
            className="rounded-md"
            onClick={() => setPushDialogOpen(false)}
          >
            Cancel
          </Button>
          <Button
            className="rounded-md bg-[var(--strap-accent)] text-white transition-colors hover:bg-[var(--strap-accent-hover)]"
            onClick={() => void handlePushCreed()}
            disabled={pushBusy || !githubConfigured}
          >
            {pushBusy ? "Pushing" : "Push Strap"}
            {pushBusy ? (
              <LoaderCircle className="h-4 w-4 animate-spin" />
            ) : null}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// Reviews the remote file before it replaces the local one.
export function PullDialog({
  pullDialogOpen,
  setPullDialogOpen,
  versionControlPath,
  pullPreview,
  pullBusy,
  visibleSections,
  showPullPreview,
  pullPreviewRenderKey,
  handleApplyPull,
}: {
  pullDialogOpen: boolean;
  setPullDialogOpen: Dispatch<SetStateAction<boolean>>;
  versionControlPath: string;
  pullPreview: GitHubPullPreview | null;
  pullBusy: boolean;
  visibleSections: StrapSection[];
  showPullPreview: boolean;
  pullPreviewRenderKey: number;
  handleApplyPull: () => Promise<void>;
}) {
  return (
    <Dialog open={pullDialogOpen} onOpenChange={setPullDialogOpen}>
      <DialogContent className="rounded-[var(--radius-xl)] border-[var(--strap-frame)] bg-[var(--strap-surface)]">
        <DialogHeader>
          <DialogTitle>Pull from GitHub</DialogTitle>
          <DialogDescription>
            Review the remote{" "}
            <span className="font-mono text-[13px]">
              {pullPreview?.path ||
                versionControlPath ||
                STRAP_FILE_NAME}
            </span>{" "}
            before it replaces your local file.
          </DialogDescription>
        </DialogHeader>
        {pullBusy && !pullPreview ? (
          <div className="py-6 text-[14px] text-[var(--strap-text-secondary)]">
            Loading GitHub preview...
          </div>
        ) : pullPreview ? (
          <div className="space-y-4">
            {pullPreview.warnings.length > 0 ? (
              <div className="rounded-[var(--radius-lg)] border border-[var(--strap-caution)] bg-[var(--strap-agents-tint)] px-4 py-4 text-[14px] leading-7 text-[var(--strap-caution)]">
                {pullPreview.warnings.join(" ")}
              </div>
            ) : null}

            <SectionChangeList
              changes={computeSectionChanges(
                visibleSections,
                pullPreview.sections,
                visibleSections,
              )}
              heading="Incoming changes"
              show={showPullPreview}
              renderKey={pullPreviewRenderKey}
            />
          </div>
        ) : null}
        <DialogFooter className="justify-between border-t-[var(--strap-border)] bg-[var(--strap-surface)] sm:justify-between">
          <Button
            variant="ghost"
            className="rounded-md"
            onClick={() => setPullDialogOpen(false)}
          >
            Cancel
          </Button>
          <Button
            className="rounded-md bg-[var(--strap-accent)] text-white transition-colors hover:bg-[var(--strap-accent-hover)]"
            onClick={() => void handleApplyPull()}
            disabled={pullBusy || !pullPreview}
          >
            {pullBusy ? "Importing" : "Import remote Strap"}
            {pullBusy ? (
              <LoaderCircle className="h-4 w-4 animate-spin" />
            ) : null}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
