import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

test("Dependabot branches create no Vercel deployment", () => {
  // The Hobby plan allows 100 deployments a day, and a build that the ignore
  // step cancels still counts, so production stopped deploying after a batch
  // of Dependabot PRs. App CI builds and tests those branches instead.
  const config = JSON.parse(readFileSync(new URL("../vercel.json", import.meta.url), "utf8"));
  assert.equal(
    config.git?.deploymentEnabled?.["dependabot/**"],
    false,
    'keep "dependabot/**": false under git.deploymentEnabled in vercel.json'
  );
});
