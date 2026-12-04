"use client";

// Animated lock toggles for the whole file and for a single section.

import { Button } from "@/components/ui/button";
import { LockIcon, type LockIconHandle } from "@/components/ui/lock";
import { LockOpenIcon, type LockOpenIconHandle } from "@/components/ui/lock-open";
import { cn } from "@/lib/utils";
import { useRef } from "react";

// Animated Lock / LockOpen button shared by the header (master) and per-section.
// The lucide-animated icons fire `startAnimation()` on demand - the button
// triggers the animation on click, *not* hover, so the user sees the latch
// move in response to the new state.
function AnimatedLockButton({
  locked,
  title,
  onToggle,
  size = "sm",
}: {
  locked: boolean;
  title: string;
  onToggle: () => void;
  size?: "sm" | "header";
}) {
  const lockRef = useRef<LockIconHandle | null>(null);
  const openRef = useRef<LockOpenIconHandle | null>(null);
  const dimensions = size === "header" ? "h-8 w-8" : "h-7 w-7";
  const iconSize = size === "header" ? 14 : 16;

  return (
    <button
      type="button"
      aria-label={title}
      title={title}
      aria-pressed={locked}
      onClick={() => {
        // Play the *target* state's icon animation so the click reads as
        // "this is what just happened". After the toggle the matching ref
        // will be the rendered one in the next frame.
        const next = !locked;
        onToggle();
        // Defer to next tick so the new icon has mounted before we trigger.
        window.requestAnimationFrame(() => {
          if (next) {
            lockRef.current?.startAnimation();
          } else {
            openRef.current?.startAnimation();
          }
        });
      }}
      className={cn(
        "inline-flex shrink-0 items-center justify-center rounded-full text-[var(--strap-text-secondary)] transition-colors duration-150 hover:bg-[var(--strap-surface-raised)] hover:text-[var(--strap-text-primary)]",
        dimensions,
      )}
    >
      {locked ? (
        <LockIcon ref={lockRef} size={iconSize} className="h-4 w-4" />
      ) : (
        <LockOpenIcon ref={openRef} size={iconSize} className="h-4 w-4" />
      )}
    </button>
  );
}

export function HeaderLockButton({
  locked,
  onToggle,
}: {
  locked: boolean;
  onToggle: () => void;
}) {
  // Two-button pattern, identical to the Activity button:
  // mobile renders an icon-only `size="icon-sm"` circle, desktop renders a
  // labelled `size="sm"` pill with the SAME className the Activity pill uses.
  const mobileLockRef = useRef<LockIconHandle | null>(null);
  const mobileOpenRef = useRef<LockOpenIconHandle | null>(null);
  const desktopLockRef = useRef<LockIconHandle | null>(null);
  const desktopOpenRef = useRef<LockOpenIconHandle | null>(null);
  const title = locked ? "Locked" : "Unlocked";

  function trigger(refs: {
    lock: typeof mobileLockRef;
    open: typeof mobileOpenRef;
  }) {
    const next = !locked;
    onToggle();
    window.requestAnimationFrame(() => {
      if (next) refs.lock.current?.startAnimation();
      else refs.open.current?.startAnimation();
    });
  }

  return (
    <>
      <Button
        variant="outline"
        size="icon-sm"
        aria-label={title}
        aria-pressed={locked}
        style={{
          borderRadius: 4,
          height: 32,
          width: 32,
          minHeight: 32,
          minWidth: 32,
        }}
        className={cn(
          "border-[var(--strap-border)] bg-[var(--strap-surface)] md:hidden",
          locked && "bg-[var(--strap-surface-raised)]",
        )}
        onClick={() => trigger({ lock: mobileLockRef, open: mobileOpenRef })}
      >
        {locked ? (
          <LockIcon
            ref={mobileLockRef}
            size={14}
            className="inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center leading-none"
          />
        ) : (
          <LockOpenIcon
            ref={mobileOpenRef}
            size={14}
            className="inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center leading-none"
          />
        )}
      </Button>
      <Button
        variant="outline"
        size="sm"
        aria-pressed={locked}
        style={{ borderRadius: 4, height: 32, minHeight: 32 }}
        className="hidden border-[var(--strap-border)] bg-[var(--strap-surface)] px-3 text-[12px] md:inline-flex md:px-3.5 md:text-sm"
        onClick={() => trigger({ lock: desktopLockRef, open: desktopOpenRef })}
      >
        {locked ? (
          <LockIcon
            ref={desktopLockRef}
            size={14}
            className="inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center leading-none"
          />
        ) : (
          <LockOpenIcon
            ref={desktopOpenRef}
            size={14}
            className="inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center leading-none"
          />
        )}
        {title}
      </Button>
    </>
  );
}

export function SectionLockButton({
  locked,
  title,
  onToggle,
}: {
  locked: boolean;
  title: string;
  onToggle: () => void;
}) {
  return (
    <AnimatedLockButton
      locked={locked}
      onToggle={onToggle}
      title={title}
      size="sm"
    />
  );
}
