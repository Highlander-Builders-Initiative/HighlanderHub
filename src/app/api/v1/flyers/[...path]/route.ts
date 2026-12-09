import { ApiError, apiRoute } from "@/lib/api/v1";
import { FLYER_BUCKET_PATH } from "@/lib/events/flyer-hosts";

export const dynamic = "force-dynamic";

// A stored flyer's path carries its post and media ids and its bytes never
// change, so the CDN may keep one for a year. That is the point of this
// route: storage itself answers `cache-control: private, no-cache`, so every
// view of a storage URL is sent again from the origin.
const FLYER_CACHE_CONTROL = "public, max-age=86400, s-maxage=31536000, immutable";

const notFound = () => new ApiError(404, "not_found", "No flyer is stored at this path.");

/** Only ever the public flyer bucket: the host and prefix are fixed here. */
function storageUrl(path: string[]): URL {
  if (path.some((segment) => segment === "." || segment === "..")) throw notFound();
  const url = new URL(
    FLYER_BUCKET_PATH + path.map(encodeURIComponent).join("/"),
    process.env.NEXT_PUBLIC_SUPABASE_URL
  );
  if (!url.pathname.startsWith(FLYER_BUCKET_PATH)) throw notFound();
  return url;
}

export const GET = apiRoute(
  async (_request: Request, { params }: { params: Promise<{ path: string[] }> }) => {
    const { path } = await params;
    const stored = await fetch(storageUrl(path), { cache: "no-store" });
    const type = stored.headers.get("content-type") ?? "";
    if (!stored.ok || !type.startsWith("image/")) {
      // Not awaited: under `next dev` this cancel never settled, and the
      // request hung with it.
      void stored.body?.cancel().catch(() => {});
      throw notFound();
    }

    return new Response(stored.body, {
      headers: { "Content-Type": type, "Cache-Control": FLYER_CACHE_CONTROL },
    });
  }
);
