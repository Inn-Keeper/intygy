-- Apply after 001 with ingestion paused. NULL means the old scanner supplied no coverage evidence.
BEGIN;
ALTER TABLE scans ADD COLUMN IF NOT EXISTS incomplete jsonb;
ALTER TABLE violations ADD COLUMN IF NOT EXISTS gate_class text
  CHECK (gate_class IN ('Blocking','Advisory','Existing','Baseline','Not evaluated'));
ALTER TABLE baselines ADD COLUMN IF NOT EXISTS verified_scan_id uuid REFERENCES scans(id);
CREATE INDEX IF NOT EXISTS violations_history_idx ON violations(fingerprint, scan_id);
-- Only a positive observation on the default branch can grandfather existing debt.
-- Historical PR seeds stay visible but cannot exempt a future regression.
UPDATE baselines b SET verified_scan_id = (
  SELECT s.id FROM violations v JOIN scans s ON s.id=v.scan_id
  JOIN projects p ON p.id=s.project_id
  WHERE s.project_id=b.project_id AND v.fingerprint=b.fingerprint AND s.baseline_updated
    AND s.pr_number IS NULL AND s.branch=p.default_branch
    AND NOT EXISTS (
      SELECT 1 FROM baseline_events e JOIN scans closed ON closed.id=e.scan_id
      WHERE e.project_id=b.project_id AND e.fingerprint=b.fingerprint
        AND e.kind='resolved' AND closed.created_at >= s.created_at
    )
  ORDER BY s.created_at DESC,s.id DESC LIMIT 1
) WHERE b.resolved_at IS NULL AND b.verified_scan_id IS NULL
  AND NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version='002-gate-evidence');
INSERT INTO schema_migrations VALUES ('002-gate-evidence') ON CONFLICT DO NOTHING;
COMMIT;
