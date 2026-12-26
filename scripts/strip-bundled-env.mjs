// The Cloudflare adapter copies every value in the local .env files into the
// server bundle, pipeline tokens included. The site does not need them there:
// NEXT_PUBLIC_ values are already compiled in, and secrets are set on the
// Worker (`npx wrangler secret put NAME`; locally, .dev.vars).
import { accessSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const file = fileURLToPath(new URL("../.open-next/cloudflare/next-env.mjs", import.meta.url));
accessSync(file); // An adapter update that moves the file must not pass quietly.
writeFileSync(file, "export const production = {};\nexport const development = {};\nexport const test = {};\n");
