import * as core from "@actions/core";
import * as github from "@actions/github";
import { randomUUID } from "node:crypto";
import { loadConfig } from "./config";
import { ensureBrowser, resolveTarget } from "./target";
import { runScan } from "./scan";
import { submitScan } from "./report";
import type { ScanPayload } from "../../shared/types";

async function main(): Promise<void> {
  const apiKey = core.getInput("api-key", { required: true });
  const apiBase = core.getInput("api-base", { required: true });
  const configPath = core.getInput("config-path") || "intygy.yml";

  const config = loadConfig(configPath);
  const ctx = github.context;
  const sha = ctx.payload.pull_request?.head?.sha ?? ctx.sha;
  const prNumber = ctx.payload.pull_request?.number;
  const branch = (ctx.payload.pull_request?.head?.ref as string | undefined) ?? ctx.ref.replace("refs/heads/", "");

  ensureBrowser();
  const startedAt = new Date().toISOString();
  const target = await resolveTarget(config, sha);
  try {
    const { violations, incomplete } = await runScan(config, target.baseUrl);
    const payload: ScanPayload = {
      version: 3,
      incomplete,
      blockBestPractices: config.blockBestPractices,
      submissionId: randomUUID(),
      repo: `${ctx.repo.owner}/${ctx.repo.repo}`,
      sha,
      branch,
      prNumber,
      ruleset: config.ruleset,
      routesScanned: config.routes,
      viewports: config.viewports,
      startedAt,
      finishedAt: new Date().toISOString(),
      violations,
    };
    // Requested after scanning: the token is short-lived. Its audience is the API URL.
    const workflowToken = await core.getIDToken(apiBase.replace(/\/$/, "")).catch(() => {
      throw new Error("Could not get a GitHub OIDC token. Add `permissions: id-token: write` to the Intygy job.");
    });
    const result = await submitScan(apiBase, apiKey, workflowToken, payload);

    core.summary
      .addRaw(
        `## Intygy accessibility check\n\n` +
          (result.notice ? result.notice + "\n\n" : "") +
          `Blocking violations: **${result.newCount}** · Open tracked findings: **${result.baselineOpenCount}**\n\n` +
          `[View scan report](<${result.dashboardUrl}>)\n`
      );
    await core.summary.write();

    if (result.notice) core.warning(result.notice);

    if (result.gate === "retry") {
      core.setFailed(result.notice ?? "Update the PR and rerun the scan.");
    } else if (result.blocked) {
      core.setFailed(
        `${result.newCount} new accessibility violation(s) outside the baseline. See the scan report for fixes.`
      );
    } else if (result.gate !== "setup" && result.gate !== "recorded") {
      core.info(`No new blocking violations. Baseline open issues: ${result.baselineOpenCount}.`);
    }
  } finally {
    target.cleanup();
  }
}

main().catch((err) => core.setFailed(err instanceof Error ? err.message : String(err)));
