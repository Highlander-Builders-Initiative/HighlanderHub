"use client";

import {
  motion,
  useAnimationFrame,
  useMotionValue,
  useReducedMotion,
} from "motion/react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { LuPause, LuPlay } from "react-icons/lu";
import type { CampusEvent } from "@/types/event";
import { FlyerTile } from "./FlyerTile";

// The wall scrolls slowly; this is the resting pace in pixels per second.
const SPEED_PX_PER_SEC = 32;
// Hover lets the strip keep breathing without snapping to a stop, so the
// spotlight effect stays legible without forcing the eye to chase tiles.
const HOVER_SPEED_FACTOR = 0.3;
const TILE_GAP_PX = 20;
const DRAG_CLICK_THRESHOLD_PX = 6;
const WHEEL_RESUME_DELAY_MS = 180;
// Spotlight falloff: tiles within this distance of the focal point earn
// a non-zero focal value; past it they sit flat.
const FOCAL_RADIUS_PX = 240;
// Frame-rate-independent glide rates for focal X and speed. Higher =
// snappier toward target.
const FOCAL_LERP_PER_SEC = 9;
const SPEED_LERP_PER_SEC = 5;
// Below this the spotlight is invisible, so the tiles are left flat.
const MIN_INTENSITY = 0.001;
// The first screenful of real tiles loads at once; the rest load lazily.
const EAGER_TILES = 5;
// Cap the distinct flyers so the hero stays a brief, scannable preview rather
// than a long tab sequence; the full set lives behind "Browse events".
const MAX_DISTINCT = 14;

/** A short lineup sits still. Longer ones loop, with drag and keyboard
 * navigation available even when auto-scroll is paused. */
export function FlyerMarquee({
  events,
  children,
}: {
  events: CampusEvent[];
  children: ReactNode;
}) {
  const [paused, setPaused] = useState(false);
  const viewportRef = useRef<HTMLDivElement>(null);
  const trackRef = useRef<HTMLDivElement>(null);
  const setRef = useRef<HTMLDivElement>(null);
  // Pre-measured tile centers within the track; refreshed on resize so the
  // rAF loop avoids per-frame layout reads.
  const tileGeomRef = useRef<{ el: HTMLElement; centerInTrack: number }[]>([]);
  const setWidthRef = useRef(0);
  const pausedRef = useRef(false);
  const focusPausedRef = useRef(false);
  const dragPausedRef = useRef(false);
  const wheelPausedRef = useRef(false);
  const wheelResumeRef = useRef<number | null>(null);
  const dragDistanceRef = useRef(0);
  const lastDragAtRef = useRef(0);
  const hoveringRef = useRef(false);
  // Negative sentinel = not yet initialised (no layout measured).
  const focalRef = useRef(-1);
  const focalTargetRef = useRef(-1);
  const speedRef = useRef(1);
  const speedTargetRef = useRef(1);
  // Spotlight intensity. Only the hover/focus pointer earns a focal
  // lift — at rest the row reads flat and consistent.
  const intensityRef = useRef(0);
  const intensityTargetRef = useRef(0);
  // True while every tile sits at --focal 0, so a resting strip skips the
  // per-tile style writes. Tiles start flat (the stylesheet's default).
  const tilesFlatRef = useRef(true);
  // Off screen the loop does nothing. Assumed visible until the observer
  // reports, so a strip in the first paint starts moving at once.
  const visibleRef = useRef(true);
  const [setWidth, setSetWidth] = useState(0);
  const x = useMotionValue(0);
  const shouldReduceMotion = useReducedMotion();

  // Image-first so the wall reads rich; image-less events backfill the tail.
  const pool = [
    ...events.filter((e) => e.imageUrl),
    ...events.filter((e) => !e.imageUrl),
  ].slice(0, MAX_DISTINCT);

  // Only loop when a single set fills the viewport. A quiet week should
  // show each event once, including in the keyboard tab order.
  const baseCount = pool.length;
  const looping = setWidth > 0;

  useEffect(() => {
    const el = setRef.current;
    const viewport = viewportRef.current;
    if (!el || !viewport || baseCount === 0) return;

    const measure = () => {
      const width = el.getBoundingClientRect().width;
      setSetWidth(width > viewport.clientWidth ? width + TILE_GAP_PX : 0);
    };
    measure();

    const observer = new ResizeObserver(measure);
    observer.observe(el);
    observer.observe(viewport);

    return () => {
      observer.disconnect();
    };
  }, [baseCount]);

  useEffect(() => {
    return () => {
      if (wheelResumeRef.current !== null) {
        window.clearTimeout(wheelResumeRef.current);
      }
    };
  }, []);

  useEffect(() => {
    setWidthRef.current = setWidth;
    x.set(wrapX(x.get(), setWidth));
    if (!setWidth && !tilesFlatRef.current) {
      for (const { el } of tileGeomRef.current) {
        el.style.removeProperty("--focal");
        el.style.removeProperty("z-index");
      }
      tilesFlatRef.current = true;
    }
  }, [setWidth, x]);

  // Cache each tile's offset within the track. Re-run on resize and on
  // tile-count changes so the rAF loop only ever reads cached numbers.
  useEffect(() => {
    const track = trackRef.current;
    if (!track || baseCount === 0) return;

    const refresh = () => {
      const tiles = Array.from(
        track.querySelectorAll<HTMLElement>("[data-marquee-tile]")
      );
      tileGeomRef.current = tiles.map((el) => ({
        el,
        centerInTrack: el.offsetLeft + el.offsetWidth / 2,
      }));
    };
    refresh();

    const observer = new ResizeObserver(refresh);
    observer.observe(track);
    return () => observer.disconnect();
  }, [baseCount, setWidth]);

  // Anchor the resting focal point at the viewport's horizontal center.
  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const update = () => {
      const rect = el.getBoundingClientRect();
      const cx = rect.width / 2;
      if (focalRef.current < 0) focalRef.current = cx;
      if (!hoveringRef.current) focalTargetRef.current = cx;
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // Stop the loop's work while the strip is scrolled out of view.
  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const observer = new IntersectionObserver(
      ([entry]) => {
        visibleRef.current = entry.isIntersecting;
      },
      { rootMargin: "100px 0px" }
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  useAnimationFrame((_, delta) => {
    const width = setWidthRef.current;
    if (shouldReduceMotion || width <= 0 || !visibleRef.current) return;

    const dt = Math.min(delta / 1000, 0.05);

    // Frame-rate-independent glide: time-constant exponential smoothing.
    if (focalTargetRef.current >= 0) {
      const fT = 1 - Math.exp(-FOCAL_LERP_PER_SEC * dt);
      focalRef.current += (focalTargetRef.current - focalRef.current) * fT;
    }
    const sT = 1 - Math.exp(-SPEED_LERP_PER_SEC * dt);
    speedRef.current += (speedTargetRef.current - speedRef.current) * sT;
    intensityRef.current +=
      (intensityTargetRef.current - intensityRef.current) * sT;

    if (!paused && !pausedRef.current) {
      x.set(wrapX(x.get() - SPEED_PX_PER_SEC * dt * speedRef.current, width));
    }

    const trackX = x.get();
    const focalX = focalRef.current;
    const intensity = intensityRef.current;
    const tiles = tileGeomRef.current;
    if (intensity < MIN_INTENSITY) {
      // At rest: flatten every tile once, then leave their styles alone.
      if (tilesFlatRef.current) return;
      for (let i = 0; i < tiles.length; i++) {
        const { el } = tiles[i];
        el.style.setProperty("--focal", "0");
        el.style.zIndex = "1";
      }
      tilesFlatRef.current = true;
      return;
    }
    tilesFlatRef.current = false;
    for (let i = 0; i < tiles.length; i++) {
      const { el, centerInTrack } = tiles[i];
      const tileCenter = centerInTrack + trackX;
      const dist = Math.abs(tileCenter - focalX);
      const linear = Math.max(0, 1 - dist / FOCAL_RADIUS_PX);
      const eased = linear * linear * (3 - 2 * linear) * intensity;
      el.style.setProperty("--focal", eased.toFixed(3));
      el.style.zIndex = eased > 0.05 ? "2" : "1";
    }
  });

  if (baseCount === 0) return null;

  const updatePaused = () => {
    pausedRef.current =
      focusPausedRef.current ||
      dragPausedRef.current ||
      wheelPausedRef.current;
  };

  const recomputeSpeedTarget = () => {
    speedTargetRef.current = pausedRef.current
      ? 0
      : hoveringRef.current
        ? HOVER_SPEED_FACTOR
        : 1;
  };

  const setFocusPaused = (paused: boolean) => {
    focusPausedRef.current = paused;
    updatePaused();
    recomputeSpeedTarget();
  };
  const setDragPaused = (paused: boolean) => {
    dragPausedRef.current = paused;
    updatePaused();
    recomputeSpeedTarget();
  };
  const setWheelPaused = (paused: boolean) => {
    wheelPausedRef.current = paused;
    updatePaused();
    recomputeSpeedTarget();
  };

  const focalFromClientX = (clientX: number) => {
    const rect = viewportRef.current?.getBoundingClientRect();
    if (!rect) return null;
    return Math.min(rect.width, Math.max(0, clientX - rect.left));
  };

  const handleWheel = (event: React.WheelEvent<HTMLDivElement>) => {
    const width = setWidthRef.current;
    if (width <= 0) return;

    const delta = event.deltaX !== 0 ? event.deltaX : event.shiftKey ? event.deltaY : 0;
    if (delta === 0) return;

    event.preventDefault();
    setWheelPaused(true);
    x.set(wrapX(x.get() - delta, width));

    if (wheelResumeRef.current !== null) {
      window.clearTimeout(wheelResumeRef.current);
    }
    wheelResumeRef.current = window.setTimeout(() => {
      setWheelPaused(false);
      wheelResumeRef.current = null;
    }, WHEEL_RESUME_DELAY_MS);
  };

  const focusTile = (target: EventTarget | null) => {
    if (!(target instanceof HTMLElement)) return;

    const tile = target.closest<HTMLElement>("[data-marquee-tile]");
    const viewport = viewportRef.current;
    if (!tile || !viewport || !looping) return;

    const tileStart = tile.offsetLeft;
    const tileEnd = tileStart + tile.offsetWidth;
    const viewportWidth = viewport.clientWidth;
    const currentX = x.get();
    const visibleStart = -currentX;
    const visibleEnd = visibleStart + viewportWidth;

    if (tileStart < visibleStart) {
      x.set(-tileStart);
    } else if (tileEnd > visibleEnd) {
      x.set(Math.min(0, viewportWidth - tileEnd));
    }
  };

  const strip = (
    <div
      ref={viewportRef}
      onPointerEnter={(event) => {
        hoveringRef.current = true;
        const fx = focalFromClientX(event.clientX);
        if (fx !== null) {
          focalTargetRef.current = fx;
          // Snap focal to pointer on enter so the lift originates under
          // the cursor instead of sweeping in from the previous position.
          focalRef.current = fx;
        }
        intensityTargetRef.current = 1;
        recomputeSpeedTarget();
      }}
      onPointerMove={(event) => {
        if (!hoveringRef.current) return;
        const fx = focalFromClientX(event.clientX);
        if (fx !== null) focalTargetRef.current = fx;
      }}
      onPointerLeave={() => {
        hoveringRef.current = false;
        intensityTargetRef.current = 0;
        recomputeSpeedTarget();
      }}
      onFocusCapture={(event) => {
        setFocusPaused(true);
        focusTile(event.target);
      }}
      onBlurCapture={() => setFocusPaused(false)}
      onWheel={handleWheel}
      className="min-w-0 py-6 [overflow-x:clip] [overflow-y:visible]"
    >
      <motion.div
        ref={trackRef}
        data-marquee-track=""
        data-marquee-width={setWidth}
        drag="x"
        dragListener={looping}
        dragMomentum={false}
        onDragStart={() => {
          dragDistanceRef.current = 0;
          setDragPaused(true);
        }}
        onDrag={(_, info) => {
          dragDistanceRef.current = Math.max(
            dragDistanceRef.current,
            Math.abs(info.offset.x)
          );
          x.set(wrapX(x.get(), setWidthRef.current));
        }}
        onDragEnd={() => {
          if (dragDistanceRef.current > DRAG_CLICK_THRESHOLD_PX) {
            lastDragAtRef.current = performance.now();
          }
          setDragPaused(false);
          x.set(wrapX(x.get(), setWidthRef.current));
        }}
        onClickCapture={(event) => {
          if (performance.now() - lastDragAtRef.current < 250) {
            event.preventDefault();
            event.stopPropagation();
          }
        }}
        style={{ x, gap: TILE_GAP_PX }}
        className={`relative mx-auto flex w-max ${looping ? "cursor-grab active:cursor-grabbing" : ""} [@media(hover:hover)]:[&:has(a:hover)_a:not(:hover)]:grayscale-[.5] [@media(hover:hover)]:[&:has(a:hover)_a:not(:hover)]:opacity-80 [&:has(a:focus-visible)_a:not(:focus-visible)]:grayscale-[.5] [&:has(a:focus-visible)_a:not(:focus-visible)]:opacity-80`}
      >
        <FlyerTileSet events={pool} setRef={setRef} />
        {/* A second, silent copy keeps the seam out of view while dragging. */}
        {looping && <FlyerTileSet events={pool} decorative />}
      </motion.div>
    </div>
  );

  // One or two posters can sit beside the heading on a wide screen.
  const shortLineup = baseCount <= 2;
  const ControlIcon = paused ? LuPlay : LuPause;
  return (
    <section
      aria-labelledby="flyer-heading"
      className={`overflow-clip pb-5 pt-6 md:py-10 ${
        shortLineup ? "lg:flex lg:items-center lg:justify-center lg:gap-[8vw]" : ""
      }`}
    >
      <div
        className={`flex flex-wrap items-center justify-between gap-x-2 px-5 sm:px-6 ${
          shortLineup ? "lg:flex-col lg:items-start lg:gap-3" : "mx-auto max-w-7xl"
        }`}
      >
        <div className="flex items-center gap-2 sm:gap-4">
          <h2 id="flyer-heading" className="text-xl font-semibold tracking-[-0.04em] min-[360px]:text-2xl sm:text-4xl">
            Coming up
          </h2>
          {looping && !shouldReduceMotion && (
            <button
              type="button"
              aria-label={paused ? "Resume scrolling flyers" : "Pause scrolling flyers"}
              onClick={() => setPaused(!paused)}
              className="interactive-focus hit-area press relative grid h-8 w-8 place-items-center rounded-full border border-ink/20 text-ink/75 hover:border-ink hover:text-ink"
            >
              <ControlIcon aria-hidden className="h-3.5 w-3.5 fill-current" />
            </button>
          )}
        </div>
        {children}
      </div>
      {strip}
    </section>
  );
}

function FlyerTileSet({
  events,
  decorative = false,
  setRef,
}: {
  events: CampusEvent[];
  decorative?: boolean;
  setRef?: React.Ref<HTMLDivElement>;
}) {
  return (
    <div ref={setRef} className="flex shrink-0" style={{ gap: TILE_GAP_PX }}>
      {events.map((event, i) => (
        <div
          key={`${event.id}-${decorative ? "duplicate" : "real"}-${i}`}
          data-marquee-tile=""
          className="w-[clamp(192px,80px+21.4vw,244px)] shrink-0"
        >
          <FlyerTile
            event={event}
            size="medium"
            aspectClassName="aspect-[4/5]"
            sizes="(min-width: 768px) 244px, (max-width: 523px) 192px, calc(80px + 21.4vw)"
            decorative={decorative}
            hoverCaption
            loading={!decorative && i < EAGER_TILES ? "eager" : "lazy"}
          />
        </div>
      ))}
    </div>
  );
}

function wrapX(value: number, width: number) {
  if (width <= 0) return 0;

  const wrapped = value % width;
  return wrapped > 0 ? wrapped - width : wrapped;
}
