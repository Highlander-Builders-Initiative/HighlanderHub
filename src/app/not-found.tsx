import type { Metadata } from "next";
import { NotFoundPage } from "@/components/ui/NotFoundPage";
import { SITE_NAME } from "@/lib/seo";

// Absolute: the root layout's title template skips its own not-found.
export const metadata: Metadata = {
  title: { absolute: `Page not found · ${SITE_NAME}` },
};

// Catches every unmatched URL. A missing /events/[id] has its own not-found
// sheet, so this copy stays general.
export default function NotFound() {
  return <NotFoundPage />;
}
