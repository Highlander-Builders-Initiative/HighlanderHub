"use client";

import { cn } from "@/lib/utils";
import {
  Children,
  cloneElement,
  isValidElement,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type ReactElement,
  type ReactNode,
} from "react";

type AnimatedBackgroundChild = ReactElement<{
  "data-id": string;
  className?: string;
  children?: ReactNode;
}>;

/** How the highlight moves between items. `duration` is in seconds; 0 moves it at once. */
export type AnimatedBackgroundTransition = {
  duration?: number;
  /** A CSS easing function. */
  ease?: string;
};

export type AnimatedBackgroundProps = {
  children: AnimatedBackgroundChild[] | AnimatedBackgroundChild;
  defaultValue?: string;
  onValueChange?: (newActiveId: string | null) => void;
  /**
   * Highlight classes. Pass a function to tint the highlight per active item
   * (e.g. a per-category color); it receives the currently-active `data-id`.
   */
  className?: string | ((activeId: string | null) => string);
  transition?: AnimatedBackgroundTransition;
  enableHover?: boolean;
};

const DEFAULT_TRANSITION = {
  duration: 0.25,
  // The site's ease-out-expo: motion eases out.
  ease: "cubic-bezier(0.16, 1, 0.3, 1)",
};

function prefersReducedMotion() {
  return window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
}

/**
 * Slides a single shared background between its children. With `enableHover`
 * the highlight follows the pointer (and clears on leave); otherwise it tracks
 * the clicked/selected child. After motion-primitives' component, without its
 * animation library: the highlight sits in the active child, and a move
 * animates it from where the last one stood (a FLIP transform on the
 * compositor). Under reduced motion, or with a zero duration, it moves at once.
 */
export function AnimatedBackground({
  children,
  defaultValue,
  onValueChange,
  className,
  transition,
  enableHover = false,
}: AnimatedBackgroundProps) {
  const [activeId, setActiveId] = useState<string | null>(
    defaultValue ?? null
  );
  const highlightRef = useRef<HTMLDivElement | null>(null);
  const lastRectRef = useRef<DOMRect | null>(null);
  const duration = transition?.duration ?? DEFAULT_TRANSITION.duration;
  const ease = transition?.ease ?? DEFAULT_TRANSITION.ease;

  const handleSetActiveId = (id: string | null) => {
    setActiveId(id);
    onValueChange?.(id);
  };

  useEffect(() => {
    if (defaultValue !== undefined) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- defaultValue is a parent-controlled reset
      setActiveId(defaultValue);
    }
  }, [defaultValue]);

  // Animate each move from the previous highlight's box to the new one. The
  // first highlight (or one after none) fades in instead.
  useLayoutEffect(() => {
    if (duration <= 0) {
      lastRectRef.current = null;
      return;
    }
    const el = highlightRef.current;
    const previous = lastRectRef.current;
    const next = el?.getBoundingClientRect() ?? null;
    lastRectRef.current = next;
    if (!el || !next || prefersReducedMotion() || typeof el.animate !== "function") return;

    const keyframes =
      previous && next.width > 0 && next.height > 0
        ? [
            {
              transformOrigin: "0 0",
              transform: `translate(${previous.left - next.left}px, ${
                previous.top - next.top
              }px) scale(${previous.width / next.width}, ${previous.height / next.height})`,
            },
            { transformOrigin: "0 0", transform: "none" },
          ]
        : [{ opacity: 0 }, { opacity: 1 }];
    const animation = el.animate(keyframes, { duration: duration * 1000, easing: ease });
    return () => animation.cancel();
  }, [activeId, duration, ease]);

  return Children.map(children, (child, index) => {
    if (!isValidElement(child)) return child;

    const props = child.props as {
      "data-id": string;
      className?: string;
      children?: ReactNode;
    };
    const dataId = props["data-id"];
    // Hover mode follows the pointer for a preview, then rests back on the
    // selected item (`defaultValue`) on leave, rather than clearing entirely.
    // It does not fire `onValueChange` (hover never changes the selection);
    // children own their click handlers. Click mode tracks the clicked item.
    const interactionProps = enableHover
      ? {
          onMouseEnter: () => setActiveId(dataId),
          onMouseLeave: (event: ReactMouseEvent<HTMLElement>) => {
            // Only fall back to the selected item when the pointer leaves the
            // whole group. Moving between sibling items (or across the gaps
            // between them) keeps the highlight tracking, so it never darts
            // back to the selected item mid-traverse.
            const group = event.currentTarget.parentElement;
            const next = event.relatedTarget as Node | null;
            if (group && next && group.contains(next)) return;
            setActiveId(defaultValue ?? null);
          },
        }
      : {
          onClick: () => handleSetActiveId(dataId),
        };

    return cloneElement(
      child as ReactElement<Record<string, unknown>>,
      {
        key: index,
        className: cn("relative inline-flex", props.className),
        "data-checked": activeId === dataId ? "true" : "false",
        ...interactionProps,
      },
      <>
        {activeId === dataId && (
          <div
            ref={highlightRef}
            aria-hidden
            className={cn(
              "absolute inset-0",
              typeof className === "function" ? className(activeId) : className
            )}
          />
        )}
        <span className="relative z-10 flex w-full items-center justify-center">
          {props.children}
        </span>
      </>
    );
  });
}
