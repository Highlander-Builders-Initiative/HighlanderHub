const isDev = process.env.NODE_ENV !== "production";

// Supabase origin drives connect-src (storage reads) and
// the storage remotePattern. Derived from the same env the client uses so a
// staging/preview project can't make CSP lie while the client talks elsewhere.
if (!process.env.NEXT_PUBLIC_SUPABASE_URL) {
  throw new Error(
    "Missing NEXT_PUBLIC_SUPABASE_URL. Add it to .env.local or your hosting environment."
  );
}
const supabaseUrl = new URL(process.env.NEXT_PUBLIC_SUPABASE_URL);
const SUPABASE_ORIGIN = supabaseUrl.origin;

// next/image optimizer allowlist. Kept tight on purpose: the optimizer fetches
// these URLs server-side, so an open list is an SSRF/abuse vector. Flyer policy
// allows arbitrary HTTPS hosts to *render* (see CSP img-src below); arbitrary
// hosts are served via plain <img> client-side instead of through the optimizer.
const imageRemotePatterns = [
  { protocol: "https", hostname: "*.cdninstagram.com" },
  {
    protocol: "https",
    hostname: supabaseUrl.hostname,
    pathname: "/storage/v1/object/public/event-flyers/**",
  },
];

const csp = [
  `default-src 'self'`,
  `base-uri 'self'`,
  `object-src 'none'`,
  `frame-ancestors 'none'`,
  `form-action 'self'`,
  `font-src 'self'`,
  `style-src 'self' 'unsafe-inline'`,
  // Flyers come from arbitrary user-supplied hosts; allow any HTTPS image.
  // Referrer-Policy below limits the referer leak to cross-origin requests.
  `img-src 'self' data: blob: https:`,
  // Next's app runtime still emits inline bootstrap scripts here. A nonce-based
  // CSP would be a larger framework-wide change, so keep this tradeoff explicit.
  // 'unsafe-eval' is only needed by the dev/HMR runtime.
  `script-src 'self' 'unsafe-inline' https://va.vercel-scripts.com${
    isDev ? " 'unsafe-eval'" : ""
  }`,
  `connect-src 'self' ${SUPABASE_ORIGIN} https://vitals.vercel-insights.com${
    isDev ? " ws:" : ""
  }`,
  // Don't force https upgrades on http://localhost during development.
  ...(isDev ? [] : ["upgrade-insecure-requests"]),
].join("; ");

const securityHeaders = [
  {
    key: "Content-Security-Policy",
    value: csp,
  },
  ...(isDev
    ? []
    : [
        {
          key: "Strict-Transport-Security",
          value: "max-age=63072000; includeSubDomains; preload",
        },
      ]),
  {
    key: "X-Content-Type-Options",
    value: "nosniff",
  },
  {
    key: "Referrer-Policy",
    value: "strict-origin-when-cross-origin",
  },
  {
    key: "Permissions-Policy",
    value: "camera=(), microphone=(), geolocation=(), interest-cohort=()",
  },
];

/** @type {import('next').NextConfig} */
const nextConfig = {
  // AGENTS.md is ours; don't let `next dev` write its own block into it.
  agentRules: false,
  reactStrictMode: true,
  // A leftover ~/package-lock.json makes Next infer the home folder as the
  // workspace root. Chunk URLs then include Documents/GitHub/HighlanderHub
  // and HMR fails with ChunkLoadError. Pin the project directory instead.
  turbopack: {
    root: __dirname,
  },
  async headers() {
    return [
      {
        source: "/:path*",
        headers: securityHeaders,
      },
      {
        // The public API (/developers) is read by other sites' pages and
        // apps. Set here rather than in each route so a preflight, a 404 and
        // a crash carry them too; without them a browser reports every
        // failure as a CORS error.
        source: "/api/v1/:path*",
        headers: [
          { key: "Access-Control-Allow-Origin", value: "*" },
          { key: "Access-Control-Allow-Methods", value: "GET, HEAD, OPTIONS" },
          { key: "Access-Control-Allow-Headers", value: "*" },
          { key: "Access-Control-Max-Age", value: "86400" },
          { key: "Cross-Origin-Resource-Policy", value: "cross-origin" },
        ],
      },
      {
        // Public files default to max-age=0, so every reload revalidated each
        // club picture before painting it. The pipeline rewrites them in place
        // (no hash in the name), so cache for a day and refresh in the
        // background rather than marking them immutable.
        source: "/club-avatars/:file*",
        headers: [
          {
            key: "Cache-Control",
            value: "public, max-age=86400, stale-while-revalidate=604800",
          },
        ],
      },
      {
        // Versioned SVG sprites (-vN.svg): change the filename when updating.
        source: "/icons/:file*",
        headers: [
          {
            key: "Cache-Control",
            value: "public, max-age=31536000, immutable",
          },
        ],
      },
    ];
  },
  images: {
    remotePatterns: imageRemotePatterns,
    // 75 is the default for flyers. 90 is for the hero skyline, whose flat
    // facets and smooth sky band visibly at 75.
    qualities: [75, 90],
    // Next's default ladder has 15 widths, and every width a browser asks for
    // is a separate Vercel transformation and a separate CDN cache entry. Seven
    // shared widths mean fewer transformations per flyer (with 828 covering 3x
    // mobile detail flyers without overshooting), and phones, tablets and
    // desktops at different DPRs land on the same cached variants.
    imageSizes: [96, 256, 384],
    deviceSizes: [640, 828, 1200, 1920],
    // Supabase serves flyers with `cache-control: no-cache`, so the optimized
    // copies fell back to the 4-hour default and every expiry spent another
    // Vercel transformation. Flyer paths never change (they carry the post id),
    // so a long TTL is safe; a replaced public/ image needs a new filename.
    minimumCacheTTL: 2678400, // 31 days
  },
};

module.exports = nextConfig;
