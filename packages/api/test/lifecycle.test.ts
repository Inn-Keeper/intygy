import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { setup, violation } from "./helpers.js";

test("adding a failing element blocks while reordered existing elements do not", async (t) => {
  const { send } = await setup(t);
  const group = { ...violation(), nodes: [{ selector: ".a" }, { selector: ".b" }] };

  assert.equal((await send({ violations: [group] })).body.blocked, false);
  assert.equal((await send({ prNumber: 1, violations: [{ ...group, nodes: [...group.nodes].reverse() }] })).body.blocked, false);
  const added = await send({ prNumber: 1, violations: [{ ...group, nodes: [...group.nodes, { selector: ".c" }] }] });

  assert.equal(added.body.blocked, true);
  assert.equal(added.body.newCount, 1);
});

test("feature branches cannot accept debt and default branch fixes resolve it", async (t) => {
  const { send } = await setup(t);

  await send();
  await send({ branch: "feature", violations: [violation()] });
  assert.equal((await send({ prNumber: 1, violations: [violation()] })).body.blocked, true);
  assert.equal((await send({ violations: [violation()] })).body.baselineOpenCount, 1);
  assert.equal((await send()).body.baselineOpenCount, 0);
});

test("reduced route, viewport or ruleset coverage never resolves untested debt", async (t) => {
  const { send } = await setup(t);

  await send({ routesScanned: ["/", "/checkout"], viewports: ["desktop", "mobile"], violations: [
    violation(".checkout", "/checkout"), violation(".mobile", "/", "mobile"), violation(".desktop"),
  ] });
  assert.equal((await send({ ruleset: "wcag21-aa" })).body.baselineOpenCount, 3);
  assert.equal((await send()).body.baselineOpenCount, 2);
  assert.equal((await send({ routesScanned: ["/", "/checkout"], viewports: ["desktop", "mobile"] })).body.baselineOpenCount, 0);
});

test("a stale default branch scan cannot reopen fixed debt", async (t) => {
  const { send, state } = await setup(t);

  await send({ violations: [violation()] });
  state.headSha = "main-2";
  await send();
  const stale = await send({ sha: "main-1", violations: [violation()] });

  assert.equal(stale.body.baselineOpenCount, 0);
  assert.equal(stale.body.baselineUpdated, false);
});

test("retries return the first result and reject a different payload with the same ID", async (t) => {
  const { send, db } = await setup(t);
  const payload = { submissionId: "retry", prNumber: 1, violations: [violation()] };
  const first = await send(payload);
  const retry = await send(payload);

  assert.deepEqual(retry, first);
  assert.equal((await db.query("select count(*)::int as n from scans")).rows[0].n, 1);
  assert.equal((await send({ ...payload, violations: [] })).status, 409);
});

test("resolution and reopening retain every dated event", async (t) => {
  const { send, db } = await setup(t);

  await send({ violations: [violation()] });
  await send();
  await send({ violations: [violation()] });
  await send();
  const events = await db.query("select kind from baseline_events order by id");

  assert.deepEqual(events.rows.map((e: any) => e.kind), ["observed", "resolved", "reopened", "resolved"]);
});

test("real SQL failure rolls back the scan and its baseline writes", async (t) => {
  const { send, db } = await setup(t);

  await db.exec(`create function reject_baseline() returns trigger language plpgsql as $$
    begin raise exception 'test write failure'; end; $$;
    create trigger reject_baseline before insert on baselines for each row execute function reject_baseline();`);
  assert.equal((await send({ violations: [violation()] })).status, 500);
  assert.equal((await db.query("select count(*)::int as n from scans")).rows[0].n, 0);
  assert.equal((await db.query("select count(*)::int as n from violations")).rows[0].n, 0);
});

test("simultaneous PRs cannot initialize the baseline", async (t) => {
  const { send } = await setup(t);
  const results = await Promise.all([
    send({ prNumber: 1, violations: [violation(".a")] }),
    send({ prNumber: 2, violations: [violation(".b")] }),
  ]);

  for (const result of results) {
    assert.equal(result.body.gate, "setup");
    assert.equal(result.body.baselineUpdated, false);
    assert.equal(result.body.baselineOpenCount, 0);
  }

  assert.equal((await send({ branch: "feature", violations: [violation(".a")] })).body.baselineUpdated, false);
  assert.equal((await send()).body.baselineUpdated, true);
  assert.equal((await send({ prNumber: 3, violations: [violation(".a")] })).body.blocked, true);
});

test("a comment failure cannot undo a committed scan or hide its report", async (t) => {
  const { send, db, state } = await setup(t);

  state.commentFails = true;
  await send();
  const result = await send({ prNumber: 1, violations: [violation()] });

  assert.equal(result.status, 200);
  assert.equal(result.body.blocked, true);
  assert.equal((await db.query("select count(*)::int as n from scans")).rows[0].n, 2);
});

test("scans are bound to the workflow run GitHub attests", async (t) => {
  const { send } = await setup(t);

  assert.equal((await send()).status, 200);
  assert.equal((await send({}, null)).status, 401);
  assert.equal((await send({}, { repo: "mallory/shop" })).status, 403);
  assert.equal((await send({}, { sha: "other" })).status, 403);
  assert.equal((await send({}, { ref: "refs/heads/feature" })).status, 403);
  assert.equal((await send({ prNumber: 7 }, { ref: "refs/pull/8/merge" })).status, 403);

  // A pull-request run holding the key cannot pose as a default-branch scan and accept debt.
  const forged = await send({ violations: [violation(".debt")] }, { ref: "refs/pull/7/merge" });

  assert.equal(forged.status, 403);
  assert.equal((await send({ prNumber: 7, sha: "pr-head", violations: [violation(".debt")] })).body.blocked, true);
});

test("a PR needs both the current base scan and an up-to-date head", async (t) => {
  const { send, state, comments } = await setup(t);
  const pr = { prNumber: 4, sha: "old-head", violations: [violation()] };

  await send({ violations: [violation()] });
  state.headSha = "main-2";
  assert.equal((await send(pr)).body.gate, "retry");
  await send();
  state.upToDate = false;

  const stale = await send(pr);

  assert.equal(stale.body.gate, "retry");
  assert.equal(stale.body.newCount, 0);
  assert.equal(stale.body.blocked, false);
  assert.equal(comments(), 0);
  state.upToDate = true;
  assert.equal((await send({ ...pr, sha: "updated" })).body.blocked, true);
});

test("incomplete rules protect matching findings through legacy submissions until conclusive coverage", async (t) => {
  const { send, db } = await setup(t);
  const incomplete = [{ ruleId: "button-name", route: "/", viewport: "desktop" }];

  await send({ violations: [violation(), { ...violation(".img"), ruleId: "image-alt" }] });
  assert.equal((await send({ incomplete: undefined })).status, 400);
  assert.equal((await send({ incomplete, routesScanned: ["/other"] })).status, 400);
  assert.equal((await send({ incomplete })).body.baselineOpenCount, 1);
  assert.equal((await send({ version: 2, incomplete: undefined })).body.baselineOpenCount, 1);
  assert.equal((await db.query("select count(*)::int as n from baseline_events where kind='resolved'")).rows[0].n, 1);
  assert.equal((await send()).body.baselineOpenCount, 0);
});

test("upgrading a protected project never grants a setup pass or loses verified debt", async (t) => {
  const { send, db } = await setup(t);
  const legacy = { version: 2, incomplete: undefined };
  const pr = { prNumber: 2, violations: [violation()] };

  await send({ ...legacy, violations: pr.violations });
  await db.exec(`delete from schema_migrations where version='002-gate-evidence';
    alter table baselines drop column verified_scan_id;`);
  await db.exec(readFileSync("db/migrations/002-gate-evidence.sql", "utf8"));

  assert.equal((await send({ ...legacy, ...pr })).status, 409);
  assert.equal((await send(pr)).body.gate, "retry");
  await send({ incomplete: [{ ruleId: "button-name", route: "/", viewport: "desktop" }] });

  const result = await send(pr);

  assert.equal(result.body.gate, "evaluated");
  assert.equal(result.body.blocked, false);
});
