CREATE TABLE IF NOT EXISTS download_count (
  entry_id TEXT NOT NULL,
  translation TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (entry_id, translation)
);
