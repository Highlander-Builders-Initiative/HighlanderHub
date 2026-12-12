"use client";

import { useState } from "react";
import { EventFlyerImage } from "@/components/events/EventFlyerImage";
import { eventFlyerAlt } from "@/lib/events/a11y";
import type { CampusEvent } from "@/types/event";

export function PostedFlyer({ event }: { event: CampusEvent }) {
  const [broken, setBroken] = useState(false);
  return event.imageUrl && !broken ? (
    <EventFlyerImage
      src={event.imageUrl}
      alt={eventFlyerAlt(event)}
      width={192}
      height={240}
      className="h-full w-full rounded-lg object-contain"
      onError={() => setBroken(true)}
    />
  ) : (
    <span className="line-clamp-4 px-2 text-sm font-semibold">{event.title}</span>
  );
}
