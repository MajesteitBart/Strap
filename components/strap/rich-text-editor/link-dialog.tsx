"use client";

// Dialog for adding, changing or removing the link on the selection.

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

export function LinkDialog({
  open,
  onOpenChange,
  value,
  onValueChange,
  onSubmit,
  onRemove,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  value: string;
  onValueChange: (value: string) => void;
  onSubmit: () => void;
  onRemove: () => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="rounded-[var(--radius-xl)] border-[var(--strap-frame)] bg-[var(--strap-surface)]">
        <DialogHeader>
          <DialogTitle>Add link</DialogTitle>
          <DialogDescription>
            Paste a URL to create or update the link on the current selection.
          </DialogDescription>
        </DialogHeader>
        <Input
          value={value}
          onChange={(event) => onValueChange(event.target.value)}
          placeholder="https://example.com"
          className="h-11 rounded-xl border-[var(--strap-border)] bg-[var(--strap-surface)] px-4 text-[15px]"
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              onSubmit();
            }
          }}
        />
        <DialogFooter className="flex-row items-center justify-between border-t-[var(--strap-border)] bg-[var(--strap-surface)] sm:justify-between">
          <Button
            variant="ghost"
            className="rounded-md"
            onClick={onRemove}
          >
            Remove
          </Button>
          <Button
            className="rounded-md bg-[var(--strap-accent)] text-white transition-colors hover:bg-[var(--strap-accent-hover)]"
            onClick={onSubmit}
          >
            Save
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
