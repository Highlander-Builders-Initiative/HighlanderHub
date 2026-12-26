import nextVitals from "eslint-config-next/core-web-vitals";
import design from "./eslint-rules/design.mjs";

// Sticky chrome that sits over scrolling content: the masthead, the /events
// filter strip and day headings (and their skeleton), the detail view's phone
// action bar, and the admin drawer's backdrop.
const GLASS_FILES = [
  "src/components/layout/Masthead.tsx",
  "src/components/events/EventsFeedColumn.tsx",
  "src/components/events/EventsBrowserSkeleton.tsx",
  "src/components/events/EventDetailView.tsx",
  "src/app/admin/AdminEventEditDrawer.tsx",
];

const eslintConfig = [
  ...nextVitals,
  { ignores: ["**/.venv/**", ".release-private/**", ".open-next/**", ".wrangler/**"] },
  {
    files: ["src/**/*.{ts,tsx}"],
    plugins: { design },
    rules: {
      "design/no-em-dash": "error",
      "design/no-gradient-text": "error",
      "design/no-side-stripe": "error",
      "design/no-spring-motion": "error",
      "design/glass-allowlist": ["error", { allow: GLASS_FILES }],
      // The back-to-top arrow grows its width in beside the search field.
      "design/no-layout-transition": [
        "error",
        { allow: ["src/components/events/EventsFeedColumn.tsx"] },
      ],
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["next/font", "next/font/*"],
              message:
                "Two faces only: Bricolage Grotesque (loaded in src/app/layout.tsx) and the device UI face. Retire one before adding a font.",
            },
          ],
        },
      ],
    },
  },
  {
    // The admin dashboard is a tool, not a brand surface.
    files: ["src/**/*.{ts,tsx}"],
    ignores: ["src/app/admin/**"],
    plugins: { design },
    rules: { "design/no-tracked-uppercase": "error" },
  },
  {
    files: ["src/app/layout.tsx"],
    rules: { "no-restricted-imports": "off" },
  },
];

export default eslintConfig;
