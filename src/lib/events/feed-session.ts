import type { CampusEvent } from "@/types/event";
import {
  DAY_WINDOWS,
  type DayWindow,
  type EventFeedCursor,
} from "@/types/events-feed";
import {
  CATEGORIES,
  NO_FEED_FACETS,
  type CategoryValue,
  type EventFeedFacets,
} from "@/components/events/events-filters";
import { coerceHostGroupParam } from "@/lib/host-groups";

const FEED_SESSION_KEY = "highlanderhub.eventFeed";
const RETURN_SCROLL_KEY = "highlanderhub.returnScroll";
const RETURN_HISTORY_KEY = "highlanderhubEventReturn";
const FEED_SESSION_TTL_MS = 10 * 60 * 1000;

export type SavedEventFeedSnapshot = EventFeedFacets & {
  path: string;
  scrollY: number;
  events: CampusEvent[];
  hasMore: boolean;
  cursor: EventFeedCursor | null;
  category: CategoryValue;
  query: string;
  dayWindow: DayWindow;
  loadedCount: number;
  eventId?: string;
  eventTop?: number;
  savedAt: number;
};

type SavedEventFeedSnapshotInput = Omit<SavedEventFeedSnapshot, "savedAt">;
type SavedScrollPositionInput = {
  eventId?: string;
  eventTop?: number;
  loadedCount?: number;
};

export type SavedScrollPosition = {
  path: string;
  scrollY: number;
  detailPath: string;
  eventId?: string;
  eventTop?: number;
  loadedCount?: number;
};

let memorySnapshot: SavedEventFeedSnapshot | null = null;
/** A debounced snapshot newer than the one in sessionStorage. */
let snapshotDirty = false;
let flushListening = false;
const fallbackStorage = new Map<string, string>();
const failedWrites = new Set<string>();

function readStorage(key: string) {
  if (failedWrites.has(key)) return fallbackStorage.get(key) ?? null;
  try {
    return window.sessionStorage.getItem(key);
  } catch {
    return fallbackStorage.get(key) ?? null;
  }
}

function writeStorage(key: string, value: string | null) {
  if (value === null) fallbackStorage.delete(key);
  else fallbackStorage.set(key, value);
  try {
    if (value === null) window.sessionStorage.removeItem(key);
    else window.sessionStorage.setItem(key, value);
    failedWrites.delete(key);
  } catch {
    failedWrites.add(key);
  }
}

function persistSnapshot() {
  snapshotDirty = false;
  if (memorySnapshot) {
    writeStorage(FEED_SESSION_KEY, JSON.stringify(memorySnapshot));
  }
}

function flushDirtySnapshot() {
  if (snapshotDirty) persistSnapshot();
}

function flushWhenHidden() {
  if (document.visibilityState === "hidden") flushDirtySnapshot();
}

/**
 * Debounced snapshots wait for the page to be hidden or unloaded before they
 * are serialized: the in-memory copy serves in-app navigation, and only a
 * reload or a restored tab reads sessionStorage. Writing on every appended
 * page meant stringifying the whole loaded feed mid-scroll.
 */
function persistWhenHidden() {
  snapshotDirty = true;
  if (flushListening || typeof window.addEventListener !== "function") return;
  flushListening = true;
  window.addEventListener("pagehide", flushDirtySnapshot);
  document.addEventListener("visibilitychange", flushWhenHidden);
}

function currentPath() {
  return `${window.location.pathname}${window.location.search}`;
}

function isSavedScrollPosition(value: unknown): value is SavedScrollPosition {
  if (!value || typeof value !== "object") return false;
  const saved = value as Partial<SavedScrollPosition>;
  return typeof saved.path === "string" &&
    typeof saved.scrollY === "number" &&
    typeof saved.detailPath === "string";
}

function readSavedScrollPositionRaw() {
  const raw = readStorage(RETURN_SCROLL_KEY);
  if (!raw) return null;

  try {
    const parsed: unknown = JSON.parse(raw);
    return isSavedScrollPosition(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function writeSavedScrollPosition(
  detailPath: string,
  target?: SavedScrollPositionInput
) {
  writeStorage(
    RETURN_SCROLL_KEY,
    JSON.stringify({
      path: currentPath(),
      scrollY: window.scrollY,
      detailPath,
      ...target,
    })
  );
}

function clearSavedScrollPosition() {
  writeStorage(RETURN_SCROLL_KEY, null);
}

function isExpired(savedAt: number) {
  return Date.now() - savedAt > FEED_SESSION_TTL_MS;
}

function isSavedDayWindow(value: unknown): value is DayWindow {
  return DAY_WINDOWS.some((window) => window.value === value);
}

function isSavedCursor(value: unknown): value is EventFeedCursor | null {
  if (value === null) return true;
  const cursor = value as Partial<EventFeedCursor> | undefined;
  return typeof cursor?.sortAt === "string" && typeof cursor.id === "string";
}

/** Snapshots saved before events carried their feed order have none. */
function isSavedEvents(value: unknown): value is CampusEvent[] {
  return (
    Array.isArray(value) &&
    value.every((event) => typeof (event as Partial<CampusEvent>)?.sortAt === "string")
  );
}

function isSavedCategory(value: unknown): value is CategoryValue {
  return CATEGORIES.some((category) => category.value === value);
}

/** Snapshots saved before the free food, deadline and host filters had none. */
function savedFacets(parsed: Partial<EventFeedFacets>): EventFeedFacets {
  return {
    freeFood: parsed.freeFood === true,
    deadlines: parsed.deadlines === true,
    hostGroup:
      typeof parsed.hostGroup === "string"
        ? coerceHostGroupParam(parsed.hostGroup)
        : NO_FEED_FACETS.hostGroup,
  };
}

function readSessionSnapshot() {
  const raw = readStorage(FEED_SESSION_KEY);
  if (!raw) return null;

  try {
    const parsed = JSON.parse(raw) as Partial<SavedEventFeedSnapshot> & {
      view?: unknown;
    };
    if (
      typeof parsed.path !== "string" ||
      typeof parsed.scrollY !== "number" ||
      typeof parsed.savedAt !== "number" ||
      !isSavedEvents(parsed.events) ||
      typeof parsed.hasMore !== "boolean" ||
      !isSavedCursor(parsed.cursor) ||
      (Object.prototype.hasOwnProperty.call(parsed, "view") &&
        parsed.view !== "list") ||
      !isSavedDayWindow(parsed.dayWindow) ||
      !isSavedCategory(parsed.category) ||
      typeof parsed.query !== "string" ||
      typeof parsed.loadedCount !== "number"
    ) {
      return null;
    }

    if (isExpired(parsed.savedAt)) {
      writeStorage(FEED_SESSION_KEY, null);
      if (memorySnapshot?.savedAt === parsed.savedAt) {
        memorySnapshot = null;
      }
      return null;
    }

    const { view: _view, ...snapshot } = parsed;
    return { ...snapshot, ...savedFacets(parsed) } as SavedEventFeedSnapshot;
  } catch {
    return null;
  }
}

function readSnapshot() {
  if (memorySnapshot && !isExpired(memorySnapshot.savedAt)) {
    if (memorySnapshot.path === currentPath()) {
      return memorySnapshot;
    }
  }

  const saved = readSessionSnapshot();
  if (!saved) return null;

  memorySnapshot = saved;
  return saved.path === currentPath() ? saved : null;
}

export function saveEventFeedSnapshot(snapshot: SavedEventFeedSnapshotInput, debounce = false) {
  if (typeof window === "undefined") return;

  memorySnapshot = {
    ...snapshot,
    savedAt: Date.now(),
  };

  if (debounce) persistWhenHidden();
  else persistSnapshot();
}

export type GetSavedEventFeedSnapshotOptions = {
  /**
   * When true, only returns a snapshot if return-scroll metadata exists for the
   * current path (user opened an event from the list). Prevents a stale session
   * snapshot from overriding a fresh /events visit.
   */
  requireReturnScroll?: boolean;
};

export type EventFeedRestoreState = {
  /** List snapshot to reapply when returning from event detail; null on a fresh visit. */
  snapshot: SavedEventFeedSnapshot | null;
  /** Return-scroll marker when the user opened an event from this list path. */
  returnScroll: SavedScrollPosition | null;
};

export function getSavedEventFeedSnapshot(
  options: GetSavedEventFeedSnapshotOptions = {}
): SavedEventFeedSnapshot | null {
  if (typeof window === "undefined") return null;

  const { requireReturnScroll = false } = options;
  if (requireReturnScroll) {
    const returnScroll = readSavedScrollPositionRaw();
    if (!returnScroll || returnScroll.path !== currentPath()) return null;
  }

  return readSnapshot();
}

/**
 * Session inputs for a one-shot mount restore in EventsBrowser.
 *
 * Snapshot and return-scroll are only paired when both apply to the current path,
 * so a saved list state does not restore on a fresh /events visit. Scroll-only
 * restore still flows through `returnScroll` inside `restoreSavedEventFeedSpot`.
 */
export function readEventFeedRestoreState(): EventFeedRestoreState {
  if (typeof window === "undefined") {
    return { snapshot: null, returnScroll: null };
  }

  const returnScroll = readSavedScrollPositionRaw();
  const returnScrollOnPath =
    returnScroll && returnScroll.path === currentPath() ? returnScroll : null;

  return {
    snapshot: returnScrollOnPath ? readSnapshot() : null,
    returnScroll: returnScrollOnPath,
  };
}

export function getSavedScrollPosition() {
  if (typeof window === "undefined") return null;
  return readSavedScrollPositionRaw();
}

export function getSavedReturnPath() {
  if (typeof window === "undefined") return null;

  const saved = readSavedScrollPositionRaw();
  if (!saved || saved.detailPath !== currentPath()) return null;

  return saved.path;
}

/**
 * Keep the origin on the detail's own history entry. Closing spends the session
 * marker, but Forward must be able to reinstate it before another refresh/back.
 * Preserve Next's router state when adding our metadata.
 */
export function syncEventFeedReturnHistory() {
  if (typeof window === "undefined") return;
  const saved = readSavedScrollPositionRaw();
  if (saved?.detailPath === currentPath()) {
    window.history.replaceState(
      { ...window.history.state, [RETURN_HISTORY_KEY]: saved },
      "",
      window.location.href
    );
    return;
  }

  const previous: unknown = window.history.state?.[RETURN_HISTORY_KEY];
  if (isSavedScrollPosition(previous) && previous.detailPath === currentPath()) {
    writeStorage(RETURN_SCROLL_KEY, JSON.stringify(previous));
  }
}

export function saveEventFeedReturn(
  detailPath: string,
  target?: SavedScrollPositionInput
) {
  if (typeof window === "undefined") return;

  const snapshot = readSnapshot();
  if (snapshot) {
    saveEventFeedSnapshot({
      ...snapshot,
      eventId: target?.eventId,
      eventTop: target?.eventTop,
    });
  }
  writeSavedScrollPosition(detailPath, {
    eventId: target?.eventId,
    eventTop: target?.eventTop,
    loadedCount: target?.loadedCount ?? snapshot?.loadedCount,
  });
}

export function clearEventFeedReturnState() {
  // Restore success only clears the return-scroll marker.
  // The feed snapshot is intentionally left to TTL-based expiry.
  clearSavedScrollPosition();
}
