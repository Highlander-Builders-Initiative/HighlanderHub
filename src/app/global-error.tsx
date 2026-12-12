"use client";

import { useEffect } from "react";

export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    console.error(error);
  }, [error]);

  return (
    <html lang="en">
      {/* This page replaces the root layout, so globals.css is not loaded:
          it carries its own light/dark palette, following the device. */}
      <style>{`
        :root {
          color-scheme: light dark;
          --ge-canvas: #fdfbf5;
          --ge-ink: #14253d;
          --ge-muted: #556171;
          --ge-action: #1d4691;
        }
        @media (prefers-color-scheme: dark) {
          :root {
            --ge-canvas: #151d2d;
            --ge-ink: #f5f4ee;
            --ge-muted: #b9c5da;
            --ge-action: #b0ccff;
          }
        }
      `}</style>
      <body
        style={{
          margin: 0,
          boxSizing: "border-box",
          minHeight: "100vh",
          padding: "56px 24px",
          fontFamily:
            "var(--font-display, system-ui), sans-serif",
          background: "var(--ge-canvas)",
          color: "var(--ge-ink)",
        }}
      >
        <main style={{ maxWidth: 720, margin: "0 auto" }}>
          <p
            style={{
              fontSize: 13,
              color: "var(--ge-muted)",
              margin: 0,
            }}
          >
            Highlander Hub
          </p>
          <h1
            style={{
              maxWidth: 620,
              fontSize: "clamp(2rem, 6vw, 3rem)",
              fontWeight: 700,
              lineHeight: 1.1,
              letterSpacing: "-0.04em",
              margin: "16px 0 0",
            }}
          >
            Campus events hit a snag.
          </h1>
          <p
            aria-live="polite"
            style={{
              maxWidth: 560,
              fontSize: 16,
              lineHeight: 1.6,
              color: "var(--ge-muted)",
              marginTop: 16,
            }}
          >
            {error.message || "Unknown error."}
          </p>
          <button
            type="button"
            onClick={reset}
            style={{
              marginTop: 32,
              minHeight: 48,
              padding: "12px 22px",
              borderRadius: 8,
              background: "var(--ge-action)",
              color: "var(--ge-canvas)",
              border: 0,
              fontFamily: "inherit",
              fontSize: 16,
              fontWeight: 600,
              cursor: "pointer",
            }}
          >
            Try again
          </button>
        </main>
      </body>
    </html>
  );
}
