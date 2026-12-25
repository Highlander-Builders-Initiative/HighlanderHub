import type { MetadataRoute } from "next";
import { absoluteUrl } from "@/lib/seo";

export default function robots(): MetadataRoute.Robots {
  return {
    rules: [
      { userAgent: "*", allow: "/", disallow: "/admin" },
      // An SEO index that crawled 730 pages a day (2026-12-23), each a server
      // render. It honors a delay in seconds: at most 144 a day.
      { userAgent: "AhrefsBot", allow: "/", disallow: "/admin", crawlDelay: 600 },
    ],
    sitemap: absoluteUrl("/sitemap.xml"),
  };
}
