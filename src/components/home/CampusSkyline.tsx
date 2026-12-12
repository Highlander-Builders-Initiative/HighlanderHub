import { FallbackImage } from "@/components/ui/FallbackImage";
import type { CampusDaypart } from "@/lib/daylight";
import daySkyline from "./campus-skyline-day.webp";
import goldenSkyline from "./campus-skyline-golden.webp";
import nightSkyline from "./campus-skyline-night.webp";

// The server selects one 4000x1484 illustration using Riverside's solar
// elevation. Day and night have transparent skies. Golden hour keeps the
// sun's glow and blends its painted sky into the hero background in CSS.
const ART = { day: daySkyline, golden: goldenSkyline, night: nightSkyline };

// Rendered width once the height floor kicks in (240px x the art's 4000:1484
// ratio). Below that viewport width the image is wider than the screen.
const FLOOR_WIDTH = 647;

export function CampusSkyline({ daypart }: { daypart: CampusDaypart }) {
  return (
    <div
      aria-hidden
      className="skyline-root pointer-events-none absolute inset-x-0 bottom-0"
    >
      <FallbackImage
        src={ART[daypart]}
        alt=""
        fill
        preload
        quality={90}
        sizes={`(max-width: ${FLOOR_WIDTH}px) ${FLOOR_WIDTH}px, 100vw`}
        className="object-cover object-[78%_12%]"
      />
      <svg
        viewBox="0 0 130 80"
        fill="currentColor"
        className="absolute left-[56%] top-[11%] hidden w-[7%] text-ink/60 lg:block"
      >
        <path d="M3 52q10-5 19 1 4-10 18-11-11 4-17 16Q14 51 3 52Z" />
        <path d="M67 9q12-2 19 5 9-8 21-5-13 0-21 10-7-8-19-10Z" />
        <path d="M87 60q9-4 16 0 4-7 14-8-9 4-13 12-8-5-17-4Z" />
      </svg>
    </div>
  );
}
