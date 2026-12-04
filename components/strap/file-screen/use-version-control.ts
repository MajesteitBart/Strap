"use client";

import type { StrapSection } from "@/lib/strap-data";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import type { StrapActions, GitHubVersionStatus, GitHubPullPreview } from "./types";

// GitHub push/pull for the file: sync status, previews, dialogs and the
// requests behind them.
export function useGitHubVersionControl({
  state,
  exportMarkdown,
  refreshState,
}: {
  state: StrapActions["state"];
  exportMarkdown: StrapActions["exportMarkdown"];
  refreshState: StrapActions["refreshState"];
}) {
  const [pushDialogOpen, setPushDialogOpen] = useState(false);
  const [pullDialogOpen, setPullDialogOpen] = useState(false);
  const [pushMessage, setPushMessage] = useState("Update Strap");
  const [pushBusy, setPushBusy] = useState(false);
  const [pullBusy, setPullBusy] = useState(false);
  const [versionStatusBusy, setVersionStatusBusy] = useState(false);
  const [versionStatus, setVersionStatus] =
    useState<GitHubVersionStatus | null>(null);
  const [pullPreview, setPullPreview] = useState<GitHubPullPreview | null>(
    null,
  );
  const [pullPreviewRenderKey, setPullPreviewRenderKey] = useState(0);
  const [showPullPreview, setShowPullPreview] = useState(false);
  const [pushPreview, setPushPreview] = useState<{
    sections: StrapSection[];
    warnings: string[];
  } | null>(null);
  const [pushPreviewRenderKey, setPushPreviewRenderKey] = useState(0);
  const [showPushPreview, setShowPushPreview] = useState(false);
  const [pushPreviewBusy, setPushPreviewBusy] = useState(false);
  const [selectedVersionAction, setSelectedVersionAction] = useState<
    "push" | "pull"
  >("push");

  const githubConfigured =
    state.settings.integrations.github.status === "connected" &&
    Boolean(state.settings.versionControl.repoOwner) &&
    Boolean(state.settings.versionControl.repoName) &&
    Boolean(state.settings.versionControl.branch);

  const pushDisabled =
    !githubConfigured ||
    versionStatusBusy ||
    versionStatus?.syncStatus === "up-to-date" ||
    versionStatus?.syncStatus === "remote-ahead";
  // Pull is allowed any time GitHub is configured - including when the
  // local file is "local-ahead." That way, as soon as you make a local
  // edit, you can still click Pull to refresh against the latest remote
  // commit. The pull-preview API always fetches fresh from the GitHub
  // contents endpoint (no caching - see `githubRequest` in lib/github.ts)
  // so the dialog shows the true current state of the remote.
  const pullDisabled = !githubConfigured || versionStatusBusy;
  const primaryVersionAction =
    versionStatus?.syncStatus === "remote-ahead" ||
    versionStatus?.syncStatus === "diverged"
      ? "pull"
      : "push";

  useEffect(() => {
    if (pushDisabled && pullDisabled) {
      setSelectedVersionAction(primaryVersionAction);
    }
  }, [primaryVersionAction, pullDisabled, pushDisabled]);

  useEffect(() => {
    let cancelled = false;

    async function loadVersionStatus() {
      if (state.settings.integrations.github.status !== "connected") {
        setVersionStatus({
          connected: false,
          configured: false,
          syncStatus: "not-configured",
        });
        return;
      }

      try {
        setVersionStatusBusy(true);
        const buffer = await crypto.subtle.digest(
          "SHA-256",
          new TextEncoder().encode(exportMarkdown()),
        );
        const localHash = Array.from(new Uint8Array(buffer))
          .map((value) => value.toString(16).padStart(2, "0"))
          .join("");
        const response = await fetch(
          `/api/app/github/status?localHash=${localHash}`,
          {
            method: "GET",
            cache: "no-store",
          },
        );
        const payload = (await response.json()) as GitHubVersionStatus & {
          error?: string;
        };

        if (!response.ok) {
          throw new Error(
            payload?.error || "Could not load GitHub version status",
          );
        }

        if (!cancelled) {
          setVersionStatus(payload);
        }
      } catch (error) {
        if (!cancelled) {
          toast.error(
            error instanceof Error
              ? error.message
              : "Could not load GitHub version status",
          );
        }
      } finally {
        if (!cancelled) {
          setVersionStatusBusy(false);
        }
      }
    }

    // Trailing debounce: the sections change on every keystroke, and each run
    // exports and hashes the whole file and hits the GitHub status API. One
    // check after the typing burst settles gives the same answer.
    const debounce = window.setTimeout(() => void loadVersionStatus(), 1_500);

    return () => {
      cancelled = true;
      window.clearTimeout(debounce);
    };
    // exportMarkdown is identity-stable (the provider hands out proxy
    // actions), so the sections are the explicit content dependency.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    state.sections,
    state.settings.integrations.github.status,
    state.settings.versionControl.repoOwner,
    state.settings.versionControl.repoName,
    state.settings.versionControl.branch,
    state.settings.versionControl.lastSyncedContentHash,
  ]);

  async function handleOpenPushReview() {
    setSelectedVersionAction("push");
    setPushMessage("Update Strap");
    setPushPreview(null);
    setPushDialogOpen(true);

    if (!githubConfigured) {
      return;
    }

    try {
      setPushPreviewBusy(true);
      const buffer = await crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(exportMarkdown()),
      );
      const localHash = Array.from(new Uint8Array(buffer))
        .map((value) => value.toString(16).padStart(2, "0"))
        .join("");

      const response = await fetch("/api/app/github/pull/preview", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ localHash }),
      });

      // No creed.md in the repo yet: nothing remote to diff against, so every
      // local section reads as an addition.
      if (response.status === 404) {
        setPushPreview({ sections: [], warnings: [] });
        setPushPreviewRenderKey((current) => current + 1);
        return;
      }

      const payload = (await response.json()) as GitHubPullPreview & {
        error?: string;
      };
      if (!response.ok) {
        throw new Error(payload?.error || "Could not preview the push");
      }

      setPushPreview({
        sections: payload.sections,
        warnings: payload.warnings ?? [],
      });
      setPushPreviewRenderKey((current) => current + 1);
    } catch (error) {
      // Leave the dialog open so the user can still push; just surface why the
      // preview is missing.
      toast.error(
        error instanceof Error ? error.message : "Could not preview the push",
      );
    } finally {
      setPushPreviewBusy(false);
    }
  }

  async function handlePushCreed() {
    try {
      setSelectedVersionAction("push");
      setPushBusy(true);
      const localMarkdown = exportMarkdown();
      const buffer = await crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(localMarkdown),
      );
      const localHash = Array.from(new Uint8Array(buffer))
        .map((value) => value.toString(16).padStart(2, "0"))
        .join("");
      const response = await fetch("/api/app/github/push", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          markdown: localMarkdown,
          localHash,
          message: pushMessage.trim() || "Update Strap",
        }),
      });
      const payload = (await response.json()) as { error?: string };

      if (!response.ok) {
        throw new Error(payload.error || "Could not push Strap to GitHub.");
      }

      await refreshState();
      toast.success("Pushed Strap to GitHub");
      setPushDialogOpen(false);
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : "Could not push Strap",
      );
    } finally {
      setPushBusy(false);
    }
  }

  async function handleOpenPullReview() {
    try {
      setSelectedVersionAction("pull");
      setPullBusy(true);
      setPullDialogOpen(true);
      setPullPreview(null);

      const buffer = await crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(exportMarkdown()),
      );
      const localHash = Array.from(new Uint8Array(buffer))
        .map((value) => value.toString(16).padStart(2, "0"))
        .join("");

      const response = await fetch("/api/app/github/pull/preview", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ localHash }),
      });
      const payload = (await response.json()) as GitHubPullPreview & {
        error?: string;
      };

      if (!response.ok) {
        throw new Error(payload?.error || "Could not preview GitHub import");
      }

      setPullPreview(payload);
      setPullPreviewRenderKey((current) => current + 1);
    } catch (error) {
      toast.error(
        error instanceof Error
          ? error.message
          : "Could not preview GitHub import",
      );
      setPullDialogOpen(false);
    } finally {
      setPullBusy(false);
    }
  }

  async function handleApplyPull() {
    if (!pullPreview) {
      return;
    }

    try {
      setPullBusy(true);
      const response = await fetch("/api/app/github/pull/apply", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          sections: pullPreview.sections,
          remoteSha: pullPreview.remoteSha,
          remoteMessage: pullPreview.remoteMessage,
          remoteCommittedAt: pullPreview.remoteCommittedAt,
          remoteContentHash: pullPreview.remoteContentHash,
          remotePath: pullPreview.path,
        }),
      });
      const payload = (await response.json()) as { error?: string };

      if (!response.ok) {
        throw new Error(payload.error || "Could not import Strap from GitHub");
      }

      await refreshState();
      toast.success("Pulled Strap from GitHub");
      setPullDialogOpen(false);
      setPullPreview(null);
    } catch (error) {
      toast.error(
        error instanceof Error
          ? error.message
          : "Could not import Strap from GitHub",
      );
    } finally {
      setPullBusy(false);
    }
  }

  useEffect(() => {
    if (!pullDialogOpen || !pullPreview) {
      setShowPullPreview(false);
      return;
    }

    setShowPullPreview(false);
    let secondFrame = 0;
    const firstFrame = requestAnimationFrame(() => {
      secondFrame = requestAnimationFrame(() => {
        setShowPullPreview(true);
      });
    });

    return () => {
      cancelAnimationFrame(firstFrame);
      if (secondFrame) {
        cancelAnimationFrame(secondFrame);
      }
    };
  }, [pullDialogOpen, pullPreview, pullPreviewRenderKey]);

  useEffect(() => {
    if (!pushDialogOpen || !pushPreview) {
      setShowPushPreview(false);
      return;
    }

    setShowPushPreview(false);
    let secondFrame = 0;
    const firstFrame = requestAnimationFrame(() => {
      secondFrame = requestAnimationFrame(() => {
        setShowPushPreview(true);
      });
    });

    return () => {
      cancelAnimationFrame(firstFrame);
      if (secondFrame) {
        cancelAnimationFrame(secondFrame);
      }
    };
  }, [pushDialogOpen, pushPreview, pushPreviewRenderKey]);

  return {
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
  };
}
