"use client";

import {
  PiBookOpenTextDuotone,
  PiBriefcaseDuotone,
  PiHandHeartDuotone,
  PiMegaphoneDuotone,
  PiPaletteDuotone,
  PiSquaresFourDuotone,
  PiUsersThreeDuotone,
  PiVolleyballDuotone,
} from "react-icons/pi";
import { CATEGORY_PILL } from "@/lib/category-colors";
import type { EventCategory } from "@/types/event";
import { CATEGORIES, type CategoryValue } from "./events-filters";
import {
  EventFilterRow,
  FILTER_GROUP_CLASS,
  type FilterLayout,
} from "./EventFilterRow";

const TOPIC_ICONS = {
  all: PiSquaresFourDuotone,
  hangout: PiUsersThreeDuotone,
  get_involved: PiMegaphoneDuotone,
  career: PiBriefcaseDuotone,
  academic: PiBookOpenTextDuotone,
  sports: PiVolleyballDuotone,
  arts: PiPaletteDuotone,
  volunteering: PiHandHeartDuotone,
};

function TopicIcon({ value }: { value: CategoryValue }) {
  const Icon = TOPIC_ICONS[value];
  return <Icon aria-hidden className="mr-2.5 h-5 w-5 shrink-0" />;
}

function activeText(value: CategoryValue) {
  return value === "all" ? "text-highlander" : CATEGORY_PILL[value as EventCategory].text;
}

/** Match the selected topic to its card tag. All uses the site blue. */
function highlightClass(value: CategoryValue) {
  return value === "all"
    ? "bg-highlander/10"
    : CATEGORY_PILL[value as EventCategory].highlight;
}

type EventCategoryFilterProps = {
  layout: FilterLayout;
  category: CategoryValue;
  onCategoryChange: (cat: CategoryValue) => void;
  counts: Map<CategoryValue, number>;
  /** Counts are still loading: show a placeholder instead of a misleading 0. */
  countsPending?: boolean;
};

export function EventCategoryFilter({
  layout,
  category,
  onCategoryChange,
  counts,
  countsPending = false,
}: EventCategoryFilterProps) {
  return (
    <div
      className={FILTER_GROUP_CLASS[layout]}
      role="group"
      aria-label="Filter events by category"
    >
      {CATEGORIES.map((c) => (
        <EventFilterRow
          key={c.value}
          id={c.value}
          layout={layout}
          leading={layout === "rail" && <TopicIcon value={c.value} />}
          pressed={category === c.value}
          selectedClass={`${highlightClass(c.value)} ${activeText(c.value)}`}
          onClick={() => onCategoryChange(c.value)}
          count={counts.get(c.value) ?? 0}
          countsPending={countsPending}
        >
          {c.label}
        </EventFilterRow>
      ))}
    </div>
  );
}
