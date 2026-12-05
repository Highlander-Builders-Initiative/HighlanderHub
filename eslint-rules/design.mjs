// The design system's mechanical rules. Each one checks the Tailwind class
// strings and copy in src/, so a violation fails `npm run lint` with the
// reason attached.

const stringsOf = (node) => {
  if (node.type === "Literal" && typeof node.value === "string") return node.value;
  if (node.type === "TemplateElement") return node.value.cooked ?? node.value.raw;
  if (node.type === "JSXText") return node.value;
  return null;
};

// One rule per pattern over every string, template chunk and JSX text.
const textRule = ({ description, test, message, allowOption = false }) => ({
  meta: {
    type: "problem",
    docs: { description },
    messages: { banned: message },
    schema: allowOption
      ? [{ type: "object", properties: { allow: { type: "array", items: { type: "string" } } } }]
      : [],
  },
  create(context) {
    const allow = allowOption ? context.options[0]?.allow ?? [] : [];
    const file = context.filename.replaceAll("\\", "/");
    if (allow.some((suffix) => file.endsWith(suffix))) return {};
    const check = (node) => {
      const text = stringsOf(node);
      if (text !== null && test(text)) context.report({ node, messageId: "banned" });
    };
    return { Literal: check, TemplateElement: check, JSXText: check };
  },
});

const classTokens = (text) => text.split(/\s+/).map((token) => token.split(":").pop());

const design = {
  rules: {
    "no-em-dash": textRule({
      description: "UI copy uses commas, colons, semicolons, periods or parentheses, not em dashes",
      test: (text) => text.includes("—"),
      message:
        "No em dashes in UI copy. Use a comma, colon, semicolon, period or parentheses.",
    }),
    "no-gradient-text": textRule({
      description: "Emphasis is weight, size and color, never gradient text",
      test: (text) => classTokens(text).includes("bg-clip-text"),
      message: "Gradient text (bg-clip-text) is a generic-SaaS reflex. Emphasize with weight or size.",
    }),
    "no-tracked-uppercase": textRule({
      description: "Labels are sentence case at normal tracking",
      test: (text) => {
        const tokens = classTokens(text);
        return (
          tokens.includes("uppercase") &&
          tokens.some((token) => /^tracking-(?:\[|wide)/.test(token))
        );
      },
      message:
        "Tracked-out uppercase labels are banned on public pages. Use a sentence-case, 13px, text-muted label.",
    }),
    "no-side-stripe": textRule({
      description: "No colored side stripes: left/right borders stay hairline",
      test: (text) => classTokens(text).some((token) => /^border-[lrse]-(?:[2-9]|\[)/.test(token)),
      message:
        "Side borders thicker than 1px read as a colored accent stripe. Category color goes in the pill wash.",
    }),
    "glass-allowlist": textRule({
      description: "Backdrop blur is reserved for sticky chrome over scrolling content",
      test: (text) => classTokens(text).some((token) => /^backdrop-blur(?!-none)/.test(token)),
      message:
        "Glass (backdrop-blur) is only for sticky chrome over scrolling content. Use a solid canvas or surface fill. If this really is sticky chrome, add the file to the glass allowlist in eslint.config.mjs.",
      allowOption: true,
    }),
    "no-layout-transition": textRule({
      description: "Animate transform and opacity, not layout properties",
      test: (text) =>
        classTokens(text).some((token) =>
          /^transition-\[[^\]]*\b(?:width|height|top|left|right|bottom|padding|margin)\b/.test(token)
        ),
      message:
        "Transition transform and opacity, not layout properties (width, height, top, left, padding, margin).",
      allowOption: true,
    }),
    "no-spring-motion": {
      meta: {
        type: "problem",
        docs: { description: "Motion decelerates; no spring, bounce or elastic" },
        messages: {
          banned: "Motion eases out only (ease-out-expo or ease-drawer). No spring, bounce or overshoot.",
        },
        schema: [],
      },
      create(context) {
        return {
          Property(node) {
            const key = node.key.type === "Identifier" ? node.key.name : node.key.value;
            if (key === "type" && node.value.type === "Literal" && node.value.value === "spring") {
              context.report({ node, messageId: "banned" });
            }
            if (key === "bounce") context.report({ node, messageId: "banned" });
          },
          Literal(node) {
            if (typeof node.value === "string" && classTokens(node.value).includes("animate-bounce")) {
              context.report({ node, messageId: "banned" });
            }
          },
        };
      },
    },
  },
};

export default design;
