-- Child issue tracking for L&O #2-style hub protocol
ALTER TABLE workstreams ADD COLUMN github_issue_ref TEXT;
ALTER TABLE workstreams ADD COLUMN github_issue_url TEXT;
