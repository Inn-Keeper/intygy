import { z } from "zod";
import type { ScanPayload } from "../../../shared/types";

const ViolationSchema = z.object({
  ruleId: z.string(),
  bestPractice: z.boolean().optional(),
  wcag: z.array(z.string()),
  impact: z.enum(["minor", "moderate", "serious", "critical"]).nullable(),
  description: z.string(),
  helpUrl: z.string(),
  route: z.string(),
  viewport: z.enum(["desktop", "mobile"]),
  nodes: z.array(z.object({ selector: z.string().min(1), html: z.string().optional() })).min(1),
});

// Zod accepts UTC times with optional seconds and arbitrary fractional precision.
// Compare fixed-width seconds and fractional digits without rounding to milliseconds.
function timeKey(timestamp: string): string {
  const [whole, fraction = ""] = timestamp.slice(0, -1).split(".");

  let end = fraction.length;

  while (end && fraction[end - 1] === "0") end--;

  return whole.padEnd(19, ":00") + fraction.slice(0, end);
}

export const ScanPayloadSchema: z.ZodType<ScanPayload> = z.object({
  version: z.union([z.literal(2), z.literal(3)]),
  submissionId: z.string().min(1).max(200),
  repo: z.string().regex(/^[^/]+\/[^/]+$/, 'expected "owner/name"'),
  sha: z.string().min(1),
  branch: z.string().optional(),
  prNumber: z.number().int().positive().optional(),
  ruleset: z.enum(["wcag22-aa", "wcag21-aa"]),
  routesScanned: z.array(z.string().startsWith("/")).min(1),
  viewports: z.array(z.enum(["desktop", "mobile"])).min(1),
  startedAt: z.string().datetime(),
  finishedAt: z.string().datetime(),
  violations: z.array(ViolationSchema),
  incomplete: z.array(ViolationSchema.pick({ ruleId: true, route: true, viewport: true })).optional(),
  blockBestPractices: z.boolean().optional(),
}).superRefine((payload, ctx) => {
  if (timeKey(payload.finishedAt) < timeKey(payload.startedAt)) {
    ctx.addIssue({ code: "custom", message: "finishedAt precedes startedAt" });
  }

  if (payload.version === 3 && !payload.incomplete) {
    ctx.addIssue({ code: "custom", message: "v3 requires incomplete checks" });
  }

  for (const v of [...payload.violations, ...(payload.incomplete ?? [])]) {
    if (!payload.routesScanned.includes(v.route) || !payload.viewports.includes(v.viewport)) {
      ctx.addIssue({ code: "custom", message: "violation lies outside scanned coverage" });
    }
  }
});
