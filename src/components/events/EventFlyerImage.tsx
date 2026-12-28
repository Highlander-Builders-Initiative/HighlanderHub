"use client";

import Image from "next/image";
import { type CSSProperties, useState, useSyncExternalStore } from "react";
import {
  isOptimizableFlyerHost,
  storedFlyerPath,
} from "@/lib/events/flyer-hosts";

// The two files made of each flyer: one for cards and thumbnails, one for the
// marquee and the detail view (336px at most, so sharp at 2x). Vercel bills
// every width as its own transformation, 5,000 a month, and the image config's
// seven widths passed that. Both must be widths next.config.js lists.
const SMALL_FLYER_WIDTH = 384;
const LARGE_FLYER_WIDTH = 828;

function flyerLoader({ src, width }: { src: string; width: number }): string {
  const file = width <= SMALL_FLYER_WIDTH ? SMALL_FLYER_WIDTH : LARGE_FLYER_WIDTH;
  return `/_next/image?url=${encodeURIComponent(src)}&w=${file}&q=75`;
}

type EventFlyerImageProps = {
  src: string;
  alt: string;
  fill?: boolean;
  /** Intrinsic-size hints for non-fill images; CSS decides the rendered size. */
  width?: number;
  height?: number;
  sizes?: string;
  className?: string;
  style?: CSSProperties;
  priority?: boolean;
  /** Lazy by default: the browser decides when to fetch. Eager fetches now. */
  loading?: "eager" | "lazy";
  onLoad?: (img: HTMLImageElement) => void;
  onError?: () => void;
};

const subscribe = () => () => {};

// Flyers this session has shown, by source and rendered size (`sizes`, or the
// fixed width when there is none), which picks the optimized file. Showing one
// again finds it cached, so it skips the fade: a remount, like the overlay
// swapping its instant view for the server's, would otherwise blink.
const shownFlyers = new Set<string>();
// The feed's optimized thumbnail can paint immediately while a detail view
// downloads a larger variant, especially on high-density phone screens.
const loadedFlyers = new Map<string, string>();

/**
 * Whether this flyer fades in when it arrives, decided once at mount. Flyers
 * mounted in the browser (a client navigation, the next page of the feed,
 * the event overlay) stay hidden over their shimmering slot until loaded,
 * then fade in, so they never paint in strips. Flyers in the server's HTML
 * show as soon as they paint: hiding them until hydration would hold back
 * the page's largest image on JS.
 */
function useFadesIn(key: string) {
  const mountedInBrowser = useSyncExternalStore(
    subscribe,
    () => true,
    () => false
  );
  const [fadesIn] = useState(() => mountedInBrowser && !shownFlyers.has(key));
  return fadesIn;
}

/**
 * Optimizes flyers from allowlisted CDNs via next/image; serves arbitrary
 * user-supplied hosts through a plain <img> (CSP img-src allows any HTTPS).
 * Keeping the optimizer allowlist closed avoids an open server-side proxy.
 */
export function EventFlyerImage({
  src,
  alt,
  fill = false,
  width,
  height,
  sizes,
  className,
  style,
  priority,
  loading: loadingAttr,
  onLoad,
  onError,
}: EventFlyerImageProps) {
  const shownKey = `${sizes ?? width ?? ""} ${src}`;
  const fadesIn = useFadesIn(shownKey);
  const [shownSrc, setShownSrc] = useState<string | null>(null);
  const [trackedSrc, setTrackedSrc] = useState(src);
  // The optimizer can refuse a flyer the host still serves (Vercel answers 402
  // once the plan's transformations run out), so retry the original once.
  const [optimizerFailedSrc, setOptimizerFailedSrc] = useState<string | null>(
    null
  );
  // Our flyer route can fail too (a 503 while storage is unreachable from
  // the server); the browser then tries storage itself, once.
  const [proxyFailedSrc, setProxyFailedSrc] = useState<string | null>(null);
  // Clear prior failure markers whenever `src` changes so returning to an
  // earlier source (`A -> B -> A`) gets a fresh retry sequence.
  if (trackedSrc !== src) {
    setTrackedSrc(src);
    if (optimizerFailedSrc !== null) setOptimizerFailedSrc(null);
    if (proxyFailedSrc !== null) setProxyFailedSrc(null);
  }
  const previewSrc = useSyncExternalStore(
    subscribe,
    () => loadedFlyers.get(src) ?? null,
    () => null
  );
  const loading = fadesIn && shownSrc !== src;
  const hidden = loading && !previewSrc;
  const imageStyle: CSSProperties | undefined = loading && previewSrc
    ? {
        ...style,
        backgroundImage: `url(${JSON.stringify(previewSrc)})`,
        backgroundSize: "contain",
        backgroundPosition: "center",
        backgroundRepeat: "no-repeat",
      }
    : style;
  const fadeClassName = `transition-opacity duration-300 ease-out-expo${
    hidden ? " opacity-0" : ""
  }`;
  const handleLoad = (img: HTMLImageElement) => {
    shownFlyers.add(shownKey);
    // Storage's own answer can't be cached (`private, no-cache`), so as a
    // preview it would download the original again next to the optimized file.
    const file = img.currentSrc || img.src;
    if (!storedFlyerPath(file)) loadedFlyers.set(src, file);
    setShownSrc(src);
    onLoad?.(img);
  };

  // React re-attaches an inline ref on every render, so report each loaded
  // source once, as next/image does.
  const reportLoad = (img: HTMLImageElement) => {
    if (reportedSrc.get(img) === img.currentSrc) return;
    reportedSrc.set(img, img.currentSrc);
    handleLoad(img);
  };

  if (isOptimizableFlyerHost(src) && optimizerFailedSrc !== src) {
    // Fixed small slots (cards, compact rows) map both 1x and 2x to the single
    // 384px variant; emitting a plain <img> avoids next/image's redundant
    // single-entry srcSet that duplicates the full encoded URL in HTML.
    if (!fill && !sizes && width !== undefined && width * 2 <= SMALL_FLYER_WIDTH) {
      const optimizedSrc = flyerLoader({ src, width });
      const failOptimizer = () => setOptimizerFailedSrc(src);
      return (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          ref={(img) => {
            if (!img?.complete) return;
            if (img.naturalWidth > 0) reportLoad(img);
            else failOptimizer();
          }}
          src={optimizedSrc}
          alt={alt}
          width={width}
          height={height}
          className={`${className ?? ""} ${fadeClassName}`.trim()}
          style={imageStyle}
          loading={priority ? "eager" : loadingAttr ?? "lazy"}
          decoding="async"
          onLoad={(event) => reportLoad(event.currentTarget)}
          onError={failOptimizer}
        />
      );
    }

    return (
      <Image
        loader={flyerLoader}
        src={src}
        alt={alt}
        fill={fill}
        width={fill ? undefined : width}
        height={fill ? undefined : height}
        sizes={sizes}
        className={`${className ?? ""} ${fadeClassName}`.trim()}
        style={imageStyle}
        priority={priority}
        loading={loadingAttr}
        onLoad={(event) => handleLoad(event.currentTarget)}
        onError={() => setOptimizerFailedSrc(src)}
      />
    );
  }

  // Storage answers `private, no-cache`, so a raw storage URL is re-sent from
  // Supabase on every view. Our flyer route serves the same bytes with a
  // year-long CDN cache, so a stored flyer the optimizer refused goes there,
  // and to storage only if the route fails as well.
  const storedPath = proxyFailedSrc === src ? null : storedFlyerPath(src);
  const plainSrc = storedPath ? `/api/v1/flyers/${storedPath}` : src;
  const handlePlainError = () => {
    if (storedPath) setProxyFailedSrc(src);
    else onError?.();
  };

  const imgClassName = `${fill ? "absolute inset-0 h-full w-full " : ""}${
    className ?? ""
  } ${fadeClassName}`.trim();

  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      // A server-rendered flyer can finish (or fail) before hydration, when
      // React's handlers are not listening yet; next/image covers this too.
      ref={(img) => {
        if (!img?.complete) return;
        if (img.naturalWidth > 0) reportLoad(img);
        else handlePlainError();
      }}
      src={plainSrc}
      alt={alt}
      width={fill ? undefined : width}
      height={fill ? undefined : height}
      className={imgClassName}
      style={imageStyle}
      loading={priority ? "eager" : loadingAttr ?? "lazy"}
      decoding="async"
      onLoad={(event) => reportLoad(event.currentTarget)}
      onError={handlePlainError}
    />
  );
}

const reportedSrc = new WeakMap<HTMLImageElement, string>();
