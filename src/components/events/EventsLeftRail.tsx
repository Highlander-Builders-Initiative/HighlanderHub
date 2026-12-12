"use client";

import { EventCategoryFilter } from "./EventCategoryFilter";
import { EventFeedSwitches } from "./EventFeedSwitches";
import { EventHostGroupFilter } from "./EventHostGroupFilter";
import type {
  CategoryValue,
  EventFacetCounts,
  EventFeedFacets,
} from "./events-filters";

type Props = {
  category: CategoryValue;
  onCategoryChange: (cat: CategoryValue) => void;
  facets: EventFeedFacets;
  onFacetsChange: (next: Partial<EventFeedFacets>) => void;
  counts: EventFacetCounts;
  countsPending?: boolean;
};

export function EventsLeftRail({
  category,
  onCategoryChange,
  facets,
  onFacetsChange,
  counts,
  countsPending = false,
}: Props) {
  return (
    <div>
      <p className="px-3 pb-3 pt-1 text-[0.9375rem] font-semibold text-ink">Topics</p>

      <EventCategoryFilter
        layout="rail"
        category={category}
        onCategoryChange={onCategoryChange}
        counts={counts.categories}
        countsPending={countsPending}
      />

      <div className="mx-3 my-3 border-t border-ink/10" />
      <EventFeedSwitches
        layout="rail"
        facets={facets}
        onFacetsChange={onFacetsChange}
        counts={counts}
        countsPending={countsPending}
      />

      <p className="mt-4 border-t border-ink/10 px-3 pt-4 pb-3 text-[0.9375rem] font-semibold text-ink">Hosted by</p>
      <EventHostGroupFilter
        layout="rail"
        hostGroup={facets.hostGroup}
        onHostGroupChange={(hostGroup) => onFacetsChange({ hostGroup })}
        counts={counts.hostGroups}
        countsPending={countsPending}
      />
    </div>
  );
}
