"use client";

import { AnimatedMenuIconItem } from "@/components/strap/animated-icon-action";
import { useAnimatedIconControls } from "@/components/strap/animated-icon-controls";
import { AnimatedCheckmark } from "@/components/ui/animated-checkmark";
import { ArchiveIcon } from "@/components/ui/archive";
import { Button } from "@/components/ui/button";
import { CloudDownloadIcon } from "@/components/ui/cloud-download";
import { CloudUploadIcon } from "@/components/ui/cloud-upload";
import { CopyIcon } from "@/components/ui/copy";
import { DeleteIcon } from "@/components/ui/delete";
import { DownloadIcon } from "@/components/ui/download";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { FolderUpIcon } from "@/components/ui/folder-up";
import { HistoryIcon } from "@/components/ui/history";
import { STRAP_FILE_NAME } from "@/lib/profile-file";
import { parseStrapMarkdown } from "@/lib/strap-markdown";
import { cn } from "@/lib/utils";
import { ChevronDown, Ellipsis, LoaderCircle } from "lucide-react";
import { useRef, useState, type Dispatch, type SetStateAction } from "react";
import { toast } from "sonner";
import type { StrapActions } from "./types";
import { HeaderLockButton } from "./lock-buttons";

// The file header's action bar: GitHub push/pull, activity toggle, lock, and
// the import/export/archive/delete menu.
export function FileHeaderActions({
  githubConfigured,
  selectedVersionAction,
  setSelectedVersionAction,
  pullDisabled,
  pushDisabled,
  handleOpenPullReview,
  handleOpenPushReview,
  activityOpen,
  setActivityOpen,
  locked,
  toggleLock,
  exportMarkdown,
  importSections,
  canArchiveAll,
  setArchiveAllOpen,
  setDeleteFileOpen,
}: {
  githubConfigured: boolean;
  selectedVersionAction: "push" | "pull";
  setSelectedVersionAction: Dispatch<SetStateAction<"push" | "pull">>;
  pullDisabled: boolean;
  pushDisabled: boolean;
  handleOpenPullReview: () => Promise<void>;
  handleOpenPushReview: () => Promise<void>;
  activityOpen: boolean;
  setActivityOpen: Dispatch<SetStateAction<boolean>>;
  locked: boolean;
  toggleLock: StrapActions["toggleLock"];
  exportMarkdown: StrapActions["exportMarkdown"];
  importSections: StrapActions["importSections"];
  canArchiveAll: boolean;
  setArchiveAllOpen: Dispatch<SetStateAction<boolean>>;
  setDeleteFileOpen: Dispatch<SetStateAction<boolean>>;
}) {
  const [copiedAction, setCopiedAction] = useState<string | null>(null);
  const [importBusy, setImportBusy] = useState(false);
  const importInputRef = useRef<HTMLInputElement | null>(null);
  const versionIcon = useAnimatedIconControls();
  const activityIcon = useAnimatedIconControls();

  async function copyValue(key: string, value: string) {
    await navigator.clipboard.writeText(value);
    setCopiedAction(key);
    window.setTimeout(() => setCopiedAction(null), 1400);
  }

  function markActionComplete(key: string) {
    setCopiedAction(key);
    window.setTimeout(() => setCopiedAction(null), 1400);
  }

  function downloadFile(filename: string, content: string, type: string) {
    const blob = new Blob([content], { type });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    link.click();
    URL.revokeObjectURL(url);
    markActionComplete("download");
  }

  async function handleImportFile(file: File) {
    try {
      setImportBusy(true);
      setCopiedAction(null);

      const markdown = await file.text();
      const parsed = parseStrapMarkdown(markdown);

      if (parsed.sections.length === 0) {
        throw new Error(
          parsed.warnings[0] ?? "Could not import this markdown file",
        );
      }

      await importSections(parsed.sections);
      if (parsed.warnings.length > 0) {
        toast.warning(`Imported ${file.name} with warnings`);
      } else {
        toast.success(`Imported ${file.name}`);
      }
      markActionComplete("import");
    } catch (error) {
      toast.error(
        error instanceof Error
          ? error.message
          : "Could not import this markdown file",
      );
    } finally {
      setImportBusy(false);
      if (importInputRef.current) {
        importInputRef.current.value = "";
      }
    }
  }

  return (
    <div className="flex items-center gap-2 self-start">
      <input
        ref={importInputRef}
        type="file"
        accept=".md,.markdown,text/markdown,text/plain"
        className="hidden"
        onChange={(event) => {
          const file = event.target.files?.[0];
          if (!file) {
            return;
          }

          void handleImportFile(file);
        }}
      />
      <div
        className="flex items-center"
        title={
          githubConfigured
            ? undefined
            : "Connect GitHub and choose a repo in Settings first."
        }
      >
        <Button
          variant="outline"
          size="sm"
          style={{
            borderTopLeftRadius: 13,
            borderBottomLeftRadius: 13,
            borderTopRightRadius: 0,
            borderBottomRightRadius: 0,
            height: 32,
            minHeight: 32,
          }}
          className={cn(
            // Neutral outline pill - this button only OPENS the
            // push/pull dialog. The brand-blue CTA lives on the
            // dialog's final confirm button (Push Strap / Import
            // remote Strap), so we keep the trigger here calm to
            // avoid two competing CTAs on screen.
            "border-r-0 border-[var(--strap-border)] bg-[var(--strap-surface)] px-3 text-[12px] md:px-3.5 md:text-sm",
            !githubConfigured &&
              "text-[var(--strap-text-tertiary)]",
          )}
          onMouseEnter={versionIcon.start}
          onMouseLeave={versionIcon.settle}
          onClick={() => {
            if (selectedVersionAction === "pull") {
              if (!pullDisabled) {
                void handleOpenPullReview();
              }
              return;
            }

            if (!pushDisabled) {
              void handleOpenPushReview();
            }
          }}
          disabled={
            selectedVersionAction === "pull"
              ? pullDisabled
              : pushDisabled
          }
        >
          {selectedVersionAction === "pull" ? (
            <CloudDownloadIcon
              ref={versionIcon.iconRef}
              size={14}
              className="inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center leading-none"
            />
          ) : (
            <CloudUploadIcon
              ref={versionIcon.iconRef}
              size={14}
              className="inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center leading-none"
            />
          )}
          {selectedVersionAction === "pull" ? "Pull" : "Push"}
        </Button>

        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              variant="outline"
              size="icon-sm"
              style={{
                borderTopLeftRadius: 0,
                borderBottomLeftRadius: 0,
                borderTopRightRadius: 13,
                borderBottomRightRadius: 13,
                height: 32,
                width: 32,
                minHeight: 32,
                minWidth: 32,
              }}
              className="group/vcsplit border-[var(--strap-border)] bg-[var(--strap-surface)] data-[state=open]:bg-[var(--strap-surface-raised)]"
              disabled={!githubConfigured}
            >
              <ChevronDown className="h-3.5 w-3.5 transition-transform duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] group-data-[state=open]/vcsplit:rotate-180" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="end"
            className="border-[var(--strap-frame)] bg-[var(--strap-surface)]"
          >
            <AnimatedMenuIconItem
              icon={CloudUploadIcon}
              className="text-sm"
              disabled={pushDisabled}
              onSelect={(event) => {
                event.preventDefault();
                void handleOpenPushReview();
              }}
            >
              Push
            </AnimatedMenuIconItem>
            <AnimatedMenuIconItem
              icon={CloudDownloadIcon}
              className="text-sm"
              disabled={pullDisabled}
              onSelect={(event) => {
                event.preventDefault();
                setSelectedVersionAction("pull");
                void handleOpenPullReview();
              }}
            >
              Pull
            </AnimatedMenuIconItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      {/* Desktop: labelled pill. Mobile: icon-only circle that
          matches the Lock button next to it. */}
      <Button
        variant="outline"
        size="icon-sm"
        aria-label="Activity"
        style={{
          borderRadius: 4,
          height: 32,
          width: 32,
          minHeight: 32,
          minWidth: 32,
        }}
        className={cn(
          "border-[var(--strap-border)] bg-[var(--strap-surface)] md:hidden",
          activityOpen && "bg-[var(--strap-surface-raised)]",
        )}
        onMouseEnter={activityIcon.start}
        onMouseLeave={activityIcon.settle}
        onClick={() => {
          setActivityOpen((current) => !current);
        }}
      >
        <HistoryIcon
          ref={activityIcon.iconRef}
          size={14}
          className="inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center leading-none"
        />
      </Button>
      <Button
        variant="outline"
        size="sm"
        style={{ borderRadius: 4, height: 32, minHeight: 32 }}
        className={cn(
          "hidden border-[var(--strap-border)] bg-[var(--strap-surface)] px-3 text-[12px] md:inline-flex md:px-3.5 md:text-sm",
          activityOpen && "bg-[var(--strap-surface-raised)]",
        )}
        onMouseEnter={activityIcon.start}
        onMouseLeave={activityIcon.settle}
        onClick={() => {
          setActivityOpen((current) => !current);
        }}
      >
        <HistoryIcon
          ref={activityIcon.iconRef}
          size={14}
          className="inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center leading-none"
        />
        Activity
      </Button>

      <HeaderLockButton
        locked={locked}
        onToggle={toggleLock}
      />

      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="outline"
            size="icon-sm"
            style={{
              borderRadius: 4,
              height: 32,
              width: 32,
              minHeight: 32,
              minWidth: 32,
            }}
            className="border-[var(--strap-border)] bg-[var(--strap-surface)] data-[state=open]:bg-[var(--strap-surface-raised)]"
          >
            <Ellipsis className="h-3.5 w-3.5" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="end"
          className="border-[var(--strap-frame)] bg-[var(--strap-surface)]"
        >
          <AnimatedMenuIconItem
            icon={FolderUpIcon}
            showIcon={!importBusy && copiedAction !== "import"}
            className="text-sm"
            disabled={importBusy}
            onSelect={(event) => {
              event.preventDefault();
              importInputRef.current?.click();
            }}
          >
            {importBusy
              ? "Importing"
              : copiedAction === "import"
                ? "Imported"
                : "Import"}
            {importBusy ? (
              <LoaderCircle className="h-3.5 w-3.5 animate-spin" />
            ) : copiedAction === "import" ? (
              <AnimatedCheckmark />
            ) : null}
          </AnimatedMenuIconItem>
          <AnimatedMenuIconItem
            icon={DownloadIcon}
            showIcon={copiedAction !== "download"}
            className="text-sm"
            onSelect={(event) => {
              event.preventDefault();
              downloadFile(
                STRAP_FILE_NAME,
                exportMarkdown(),
                "text/markdown;charset=utf-8",
              );
            }}
          >
            {copiedAction === "download" ? (
              <AnimatedCheckmark />
            ) : null}
            {copiedAction === "download" ? "Exported" : "Export"}
          </AnimatedMenuIconItem>
          <AnimatedMenuIconItem
            icon={CopyIcon}
            showIcon={copiedAction !== "copy"}
            className="min-w-[82px] text-sm"
            onSelect={(event) => {
              event.preventDefault();
              void copyValue("copy", exportMarkdown());
            }}
          >
            {copiedAction === "copy" ? (
              <AnimatedCheckmark />
            ) : null}
            {copiedAction === "copy" ? "Copied" : "Copy"}
          </AnimatedMenuIconItem>
          {canArchiveAll ? (
            <>
              <DropdownMenuSeparator />
              <AnimatedMenuIconItem
                icon={ArchiveIcon}
                className="text-sm"
                onSelect={() => {
                  window.setTimeout(
                    () => setArchiveAllOpen(true),
                    0,
                  );
                }}
              >
                Archive
              </AnimatedMenuIconItem>
            </>
          ) : null}
          <AnimatedMenuIconItem
            icon={DeleteIcon}
            className="mt-1 bg-[var(--strap-danger-fill)] text-sm text-white hover:bg-[var(--strap-danger-fill-hover)] hover:text-white focus:bg-[var(--strap-danger-fill-hover)] focus:text-white data-[highlighted]:bg-[var(--strap-danger-fill-hover)] data-[highlighted]:text-white not-data-[variant=destructive]:focus:**:text-white"
            onSelect={() => {
              // Let the menu close first, then open the dialog on
              // the next tick so its enter animation plays (two
              // Radix overlays in the same tick skips it).
              window.setTimeout(() => setDeleteFileOpen(true), 0);
            }}
          >
            Delete
          </AnimatedMenuIconItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}
