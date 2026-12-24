"use client";

import { useEffect, useRef, useState } from "react";
import { usePathname } from "next/navigation";
import { LuArrowRight, LuArrowUpRight, LuChevronLeft, LuChevronRight, LuPause, LuPlay } from "react-icons/lu";
import { EventCard, EventCardIconDefs } from "@/components/events/EventCard";
import { ClubAvatar } from "@/components/ui/ClubAvatar";
import type { CampusDaypart } from "@/lib/daylight";
import type { CampusEvent } from "@/types/event";
import { PostedFlyer } from "./PostedFlyer";
import styles from "./FlyerTrace.module.css";

type Example = {
  event: CampusEvent;
  day: { label: string; weekday: string };
};

export function FlyerTrace({ examples, daypart }: { examples: Example[]; daypart: CampusDaypart }) {
  const [front, setFront] = useState(0);
  const [paused, setPaused] = useState(false);
  const [hovering, setHovering] = useState(false);
  const container = useRef<HTMLElement>(null);
  const count = examples.length;
  const pathname = usePathname();

  useEffect(() => {
    if (count < 2 || paused || hovering || pathname !== "/about") return;
    const reduced = matchMedia("(prefers-reduced-motion: reduce)");
    const timer = window.setInterval(() => {
      if (document.hidden || reduced.matches || !container.current) return;
      const bounds = container.current.getBoundingClientRect();
      if (bounds.bottom > 0 && bounds.top < window.innerHeight) {
        setFront((current) => (current + 1) % count);
      }
    }, 5500);
    return () => window.clearInterval(timer);
  }, [count, paused, hovering, pathname]);

  if (!count) return null;
  const index = front % count;
  const active = examples[index].event;
  const handle = active.hostHandle?.replace(/^@/, "");
  const hasPosters = Boolean(active.imageUrl);

  function select(next: number) {
    setPaused(true);
    setFront((next + count) % count);
  }

  return (
    <figure
      ref={container}
      aria-label="Examples from the calendar"
      className={`campus-sky ${styles.figure}`}
      data-daypart={daypart}
      onFocus={(e) => {
        if (e.target.matches("a")) setPaused(true);
      }}
    >
      <div
        className={`events-page font-body [--font-body:var(--font-ui)] ${styles.example}`}
        onPointerEnter={(e) => setHovering(e.pointerType === "mouse")}
        onPointerLeave={() => setHovering(false)}
      >
        {hasPosters && (
          <>
            <div className={styles.stack}>
              {examples.map(({ event }, i) => {
                const offset = (i + count - index) % count;
                if (count === 1) {
                  return (
                    <div key={event.id} className={styles.poster} data-position="front">
                      <PostedFlyer event={event} />
                    </div>
                  );
                }
                return (
                  <button
                    key={event.id}
                    type="button"
                    className={`interactive-focus ${styles.poster}`}
                    aria-label={offset === 0 ? "Show next flyer" : `Show listing for ${event.title}`}
                    data-position={offset === 0 ? "front" : offset === 1 ? "right" : "left"}
                    onFocus={() => setPaused(true)}
                    onClick={() => select(offset === 0 ? index + 1 : i)}
                  >
                    <PostedFlyer event={event} />
                  </button>
                );
              })}
            </div>
            <LuArrowRight aria-hidden className="mx-auto h-6 w-6 rotate-90 text-highlander md:rotate-0" />
          </>
        )}
        {/* Let the longest listing set the height so the article stays put. */}
        <div className={styles.listings} aria-live={paused ? "polite" : "off"}>
          <EventCardIconDefs />
          {examples.map(({ event, day }, i) => (
            <div key={event.id} className={styles.listing} aria-hidden={i !== index} inert={i !== index}>
              <p className="mb-2 flex flex-wrap items-baseline gap-x-2 text-lg font-semibold tracking-[-0.01em]">
                {day.label}
                <span className="font-medium text-muted">{day.weekday}</span>
              </p>
              <EventCard event={event} />
            </div>
          ))}
        </div>
      </div>
      <figcaption className={styles.caption}>
        {active.sourceUrl && hasPosters && (
          <a
            href={active.sourceUrl}
            target="_blank"
            rel="noreferrer"
            className="interactive-focus inline-flex min-h-11 min-w-0 items-center gap-2 font-medium hover:underline"
          >
            <ClubAvatar handle={handle} name={active.host} size={22} />
            <span className="truncate">{handle ? `@${handle}` : active.host || "Original post"}</span>
            <LuArrowUpRight aria-hidden className="h-4 w-4 shrink-0" />
          </a>
        )}
        {count > 1 && (
          <div className={styles.controls}>
            <button type="button" aria-label="Previous example" className="interactive-focus press" onClick={() => select(index - 1)}>
              <LuChevronLeft aria-hidden />
            </button>
            <span className="tabular-nums">{index + 1} / {count}</span>
            <button type="button" aria-label="Next example" className="interactive-focus press" onClick={() => select(index + 1)}>
              <LuChevronRight aria-hidden />
            </button>
            <button type="button" aria-label={paused ? "Play examples" : "Pause examples"} className="interactive-focus press motion-reduce:hidden" onClick={() => setPaused(!paused)}>
              {paused ? <LuPlay aria-hidden /> : <LuPause aria-hidden />}
            </button>
          </div>
        )}
      </figcaption>
    </figure>
  );
}
