# Intygy review checklist

Use this checklist alongside [AGENTS.md](AGENTS.md), which defines project invariants,
verification commands, changelog and delivery rules.

## Choose the highest applicable tier

- **Trivial** covers low-risk copy and documentation. Verify the observable result and links.
- **Normal** covers features and bug fixes. Ask an independent reviewer to check the diff against the intent, tests and affected callers.
- **High risk** covers new user flows, authentication, secrets, environment or workflow permissions, production dependencies, migrations, stored data changes, fingerprinting, baseline decisions and irreversible effects. Also trace failures, retries, concurrency and rollback with the reviewer.

Give the reviewer the requirements, diff and test results. Record findings, coverage gaps and the reviewer's verification of corrections. If a tool or reviewer is unavailable, document the gap and any equivalent checks performed.

## Check affected paths

- [ ] **Action and API contract** — Check both ends of `ScanPayload` and `IngestResponse`, including existing clients, malformed input and replay. Verify the committed Action bundle through its entry point when affected.
- [ ] **Scan coverage** — Exercise the configured routes, viewports and ruleset. Confirm failed login, redirects, HTTP errors and readiness failures cannot produce a clean scan for an untested page.
- [ ] **Trust boundaries** — Check project isolation, installation access, workflow identity and webhook verification where affected. Test missing, expired, altered and cross-project report links. Keep keys, tokens and signed links out of logs and review evidence.
- [ ] **Baseline and storage** — Verify setup PRs stay report-only, stale PRs require retry and only verified default-branch scans initialize the baseline or resolve conclusive coverage. Check advisory and blocking labels and links to prior observations. Check stale scans, reopening, simultaneous submissions and duplicate IDs. Exercise transaction rollback and post-commit comment failure. Test migrations against existing rows and preserve fingerprint history.
- [ ] **User flows** — Give a tester a goal and safe sample repository. Record completion, friction and blocked steps. Verify affected GitHub summaries, reports and evidence exports. Check keyboard access, focus, labels, contrast and narrow layouts for UI changes.
- [ ] **Dependencies** — Explain new production dependencies. Review lockfile changes, maintainers, release history, install scripts and advisories for affected versions.

## Verify and report

- [ ] Reproduce each behavioral defect when practical and verify the correction with a repeatable check.
- [ ] Run focused checks, then `pnpm test` and `pnpm typecheck`. With local Chrome, use `INTYGY_TEST_BROWSER_CHANNEL=chrome pnpm test` if Playwright Chromium is unavailable.
- [ ] For Action source, dependencies, metadata or shared types used by the Action, run `pnpm build:action` and inspect `packages/action/dist/index.js` and its diff.
- [ ] Identify how to roll back and what happens to data written during rollout. Verify safeguards for hard-to-reverse effects before declaring completion.
- [ ] Report tier, findings, changed files, commands, observed results, skipped checks and follow-up. Distinguish local tests from live Postgres, GitHub App, preview and hosted API checks.
- [ ] Follow the changelog and commit rules in [AGENTS.md](AGENTS.md). For PRs, report review evidence and recheck the latest revision after changes.
