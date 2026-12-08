ALTER TABLE fork_test_reports DROP CONSTRAINT IF EXISTS fork_test_reports_verdict_check;
ALTER TABLE fork_test_reports ADD CONSTRAINT fork_test_reports_verdict_check CHECK (verdict IN ('pass', 'pending', 'fail', 'skipped'));
