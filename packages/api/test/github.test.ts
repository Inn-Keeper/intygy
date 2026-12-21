import { test } from "node:test";
import assert from "node:assert/strict";
import { getApp, verifyRepository } from "../src/lib/github.js";

test("PR verification compares the live default head to the submitted PR head", async (t) => {
  process.env.GITHUB_APP_ID = "1";
  process.env.GITHUB_APP_PRIVATE_KEY_B64 = Buffer.from("fixture").toString("base64");
  process.env.GITHUB_WEBHOOK_SECRET = "fixture";

  let status = "ahead";
  const pr = { head: { sha: "candidate" }, base: { ref: "main", sha: "base" } };
  const repos = {
    get: async () => ({ data: { default_branch: "main" } }),
    getBranch: async () => ({ data: { commit: { sha: "base" } } }),
    compareCommitsWithBasehead: async ({ basehead }: { basehead: string }) => {
      assert.equal(basehead, "base...candidate");
      return { data: { status } };
    },
  };
  const pulls = { get: async () => ({ data: pr }) };

  t.mock.method(getApp(), "getInstallationOctokit", async () => ({ rest: { repos, pulls } }));

  const verify = () => verifyRepository(1, "acme/shop", { number: 7, sha: "candidate" });

  assert.equal((await verify()).upToDate, true);
  status = "diverged";
  assert.equal((await verify()).upToDate, false);
  status = "identical";
  assert.equal((await verify()).upToDate, true);
  pr.base.ref = "release";
  assert.equal((await verify()).upToDate, false);
  pr.base.ref = "main";
  pr.head.sha = "newer";
  assert.equal((await verify()).upToDate, false);
});
