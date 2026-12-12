import { AboutIntro } from "@/components/about/AboutIntro";
import { Footer } from "@/components/layout/Footer";
import { Masthead } from "@/components/layout/Masthead";

export function RouteLoadingPage() {
  return (
    <main className="brand-type min-h-screen bg-canvas text-ink" aria-busy="true">
      <Masthead />
      <article className="reading-column about-story">
        <AboutIntro>
          <div aria-hidden className="mt-6 h-72 skeleton rounded-2xl bg-highlander/[0.05]" />
        </AboutIntro>
        <div aria-hidden className="mt-10 h-6 w-56 skeleton rounded-full bg-ink/10" />
      </article>
      <Footer />
    </main>
  );
}
