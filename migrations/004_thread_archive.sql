-- Add soft delete support for threads
ALTER TABLE threads ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS idx_threads_archived_at ON threads(archived_at);

-- Optional: partial index to accelerate active queries
CREATE INDEX IF NOT EXISTS idx_threads_active ON threads(archived_at) WHERE archived_at IS NULL;
