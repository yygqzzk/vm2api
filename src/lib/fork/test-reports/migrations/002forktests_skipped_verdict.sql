CREATE TABLE fork_test_reports_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  vm_id TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('scheduled', 'manual')),
  model TEXT NOT NULL,
  verdict TEXT NOT NULL CHECK (verdict IN ('pass', 'pending', 'fail', 'skipped')),
  started_at TEXT NOT NULL,
  record_json TEXT NOT NULL CHECK (json_valid(record_json))
);
INSERT INTO fork_test_reports_new (id, vm_id, source, model, verdict, started_at, record_json)
SELECT id, vm_id, source, model, verdict, started_at, record_json FROM fork_test_reports;
DROP TABLE fork_test_reports;
ALTER TABLE fork_test_reports_new RENAME TO fork_test_reports;
CREATE INDEX fork_test_reports_vm_recent ON fork_test_reports (vm_id, started_at DESC, id DESC);
CREATE INDEX fork_test_reports_recent ON fork_test_reports (started_at DESC, id DESC);
CREATE INDEX fork_test_reports_verdict_recent ON fork_test_reports (verdict, started_at DESC, id DESC);
