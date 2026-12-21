import { createHash, randomUUID } from "node:crypto";
import type { Query } from "./db.js";
import { openBaselineFingerprints } from "./db.js";
import { fingerprint } from "./fingerprint.js";
import type { ScanPayload, IngestResponse, Violation } from "../../../shared/types";

export class IngestError extends Error {
  constructor(message: string, readonly status: 401 | 403 | 409) {
    super(message);
  }
}

export type VerifyRepository = (installationId: number, repo: string, pull?: { number: number; sha: string }) =>
  Promise<{ defaultBranch: string; headSha: string; upToDate?: boolean }>;

/** Called inside a single transaction. The project lock serializes all decisions. */
export async function ingest(query: Query, apiKey: string, payload: ScanPayload, baseUrl: string, verify: VerifyRepository) {
  const [project] = await query<{
    id: string; repo: string; installation_id: number | null; active: boolean; baseline_initialized: boolean;
  }>("select id, repo, installation_id, active, baseline_initialized from projects where api_key = $1 for update", [apiKey]);

  if (!project) throw new IngestError("unknown api key", 401);
  if (project.repo !== payload.repo) throw new IngestError("api key does not belong to this repository", 403);

  const [installation] = await query<{ active: boolean }>("select active from installations where id=$1", [project.installation_id]);

  if (!project.active || !installation?.active || !project.installation_id) {
    throw new IngestError("GitHub installation or repository access is inactive", 403);
  }

  const hash = createHash("sha256").update(JSON.stringify(payload)).digest("hex");
  const [previous] = await query<{ payload_hash: string; result: IngestResponse }>(
    "select payload_hash, result from scans where project_id=$1 and submission_id=$2", [project.id, payload.submissionId]
  );

  if (previous) {
    if (previous.payload_hash !== hash) throw new IngestError("submissionId already used for a different payload", 409);

    return { response: previous.result, newViolations: [], installationId: project.installation_id, projectId: project.id, replay: true };
  }

  // Read GitHub under the project lock so a queued older scan cannot use a stale
  // head snapshot to overwrite a newer accepted scan. GitHub failures roll back.
  const repository = await verify(project.installation_id, project.repo,
    payload.prNumber ? { number: payload.prNumber, sha: payload.sha } : undefined);
  const isDefault = !payload.prNumber && payload.branch === repository.defaultBranch;
  const stale = isDefault && payload.sha !== repository.headSha;

  if (stale && !project.baseline_initialized) throw new IngestError("first scan is stale; scan the current default-branch head", 409);

  const first = !project.baseline_initialized;
  const updateBaseline = isDefault && !stale;
  const incomplete = payload.version === 3 ? payload.incomplete : undefined;
  let gate: IngestResponse["gate"] = "recorded";
  let notice: string | undefined;

  if (payload.prNumber) {
    const [base] = await query<{ sha: string }>(
      `select sha from scans where project_id=$1 and baseline_updated and pr_number is null
       and branch=$2 and incomplete is not null order by created_at desc, id desc limit 1`,
      [project.id, repository.defaultBranch]
    );

    if (first && !base) {
      gate = "setup";
      notice = "Setup required: run the v3 Action on the current default branch. This PR is report-only.";
    } else if (base?.sha !== repository.headSha || !repository.upToDate) {
      gate = "retry";
      notice = base?.sha !== repository.headSha
        ? "Scan the current default-branch head, then rerun the PR check."
        : "Update the PR to include the current default branch and rerun on its latest head.";

      if (payload.version === 2) throw new IngestError(notice, 409);
    } else {
      gate = "evaluated";
    }
  } else if (!updateBaseline) {
    notice = stale ? "Stale default-branch scan recorded; baseline unchanged."
      : "Non-default-branch scan recorded; baseline unchanged.";
  } else if (!incomplete) {
    notice = "Upgrade to the v3 Action to enable conclusive coverage and resolutions.";
  }

  const scanId = randomUUID();
  const seen = new Map<string, Violation>();

  for (const violation of payload.violations) {
    for (const node of violation.nodes) {
      const element = { ...violation, nodes: [node] };

      seen.set(fingerprint(element), element);
    }
  }

  const verified = await query<{ fingerprint: string }>(
    "select fingerprint from baselines where project_id=$1 and resolved_at is null and verified_scan_id is not null",
    [project.id]
  );
  const baseline = new Set(verified.map((row) => row.fingerprint));
  const newViolations: Violation[] = [];

  await query(
    `insert into scans (id, project_id, sha, branch, pr_number, ruleset, routes, viewports,
      started_at, finished_at, submission_id, payload_hash, baseline_updated, incomplete, created_at)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,clock_timestamp())`,
    [scanId, project.id, payload.sha, payload.branch ?? null, payload.prNumber ?? null, payload.ruleset,
      JSON.stringify(payload.routesScanned), JSON.stringify(payload.viewports), payload.startedAt, payload.finishedAt,
      payload.submissionId, hash, updateBaseline, incomplete ? JSON.stringify(incomplete) : null]
  );

  for (const [fp, v] of seen) {
    // v2 sent only WCAG tags. Its 2.2 preset also included untagged best practices.
    const practice = v.bestPractice ?? (payload.ruleset === "wcag22-aa" && !v.wcag.length);
    const advisory = practice && !v.wcag.length && !payload.blockBestPractices;
    const classification = advisory ? "Advisory"
      : updateBaseline ? "Baseline"
      : gate !== "evaluated" ? "Not evaluated"
      : baseline.has(fp) ? "Existing" : "Blocking";

    if (classification === "Blocking") newViolations.push(v);

    await query(
      `insert into violations (id, scan_id, fingerprint, rule_id, wcag, impact, route, viewport, selector, description, help_url, gate_class)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      [randomUUID(), scanId, fp, v.ruleId, JSON.stringify(v.wcag), v.impact, v.route, v.viewport,
        v.nodes[0].selector, v.description, v.helpUrl, classification]
    );
  }

  if (updateBaseline) {
    for (const [fp, v] of seen) {
      const [old] = await query<{ resolved_at: Date | null }>(
        "select resolved_at from baselines where project_id=$1 and fingerprint=$2", [project.id, fp]
      );

      await query(
        `insert into baselines (project_id, fingerprint, route, viewport, ruleset, rule_id, selector, verified_scan_id)
         values ($1,$2,$3,$4,$5,$6,$7,$8) on conflict (project_id,fingerprint)
         do update set resolved_at=null, ruleset=excluded.ruleset,
           verified_scan_id=excluded.verified_scan_id`,
        [project.id, fp, v.route, v.viewport, payload.ruleset, v.ruleId, v.nodes[0].selector, scanId]
      );

      if (!old || old.resolved_at) {
        await query("insert into baseline_events(project_id,fingerprint,scan_id,kind) values($1,$2,$3,$4)",
          [project.id, fp, scanId, old ? "reopened" : "observed"]);
      }
    }

    if (!first && incomplete) {
      const cleared = await query<{ fingerprint: string }>(
        `update baselines set resolved_at=now() where project_id=$1 and resolved_at is null
         and verified_scan_id is not null
         and route = any($2::text[]) and viewport = any($3::text[]) and ruleset=$4
         and not (fingerprint = any($5::text[]))
         and not exists (
           select 1 from jsonb_to_recordset($6::jsonb) as check_result("ruleId" text, route text, viewport text)
           where check_result."ruleId"=baselines.rule_id and check_result.route=baselines.route
             and check_result.viewport=baselines.viewport
         ) returning fingerprint`,
        [project.id, payload.routesScanned, payload.viewports, payload.ruleset, [...seen.keys()], JSON.stringify(incomplete)]
      );

      for (const { fingerprint: fp } of cleared) {
        await query("insert into baseline_events(project_id,fingerprint,scan_id,kind) values($1,$2,$3,'resolved')", [project.id, fp, scanId]);
      }
    }

    await query("update projects set baseline_initialized=true where id=$1", [project.id]);
  }

  await query("update projects set default_branch=$2 where id=$1", [project.id, repository.defaultBranch]);

  const response: IngestResponse = {
    scanId,
    gate,
    notice,
    newCount: newViolations.length,
    baselineOpenCount: (await openBaselineFingerprints(project.id, query)).size,
    blocked: newViolations.length > 0,
    dashboardUrl: `${baseUrl}/p/${project.id}/scans/${scanId}`,
    baselineUpdated: updateBaseline,
  };

  await query("update scans set result=$2 where id=$1", [scanId, JSON.stringify(response)]);

  return { response, newViolations, installationId: project.installation_id, projectId: project.id, replay: false };
}
