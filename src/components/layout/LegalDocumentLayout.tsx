import type { ReactNode } from "react";
import { Masthead } from "@/components/layout/Masthead";
import { Footer } from "@/components/layout/Footer";

export function LegalDocumentLayout({
  kicker,
  title,
  revisedDate,
  children,
}: {
  kicker: string;
  title: string;
  revisedDate: string;
  children: ReactNode;
}) {
  return (
    <main className="brand-type min-h-screen bg-canvas text-ink">
      <Masthead />

      <article className="reading-column document">
        <header className="border-b border-ink/10 pb-6">
          <p className="text-sm text-muted">
            {kicker}
          </p>
          <h1 className="page-title mt-2">
            {title}
          </h1>
          <p className="mt-3 text-sm text-muted">
            Last revised: {revisedDate}
          </p>
        </header>

        {children}
      </article>

      <Footer />
    </main>
  );
}
