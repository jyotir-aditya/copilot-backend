-- Migration: add summary and outline to pages
ALTER TABLE pages ADD COLUMN IF NOT EXISTS summary TEXT; -- concise semantic summary (<= 300 words)
ALTER TABLE pages ADD COLUMN IF NOT EXISTS outline JSONB; -- hierarchical outline: [{level:int, heading:text, bullet_points:text[] }]

-- Optional index for faster presence filtering
CREATE INDEX IF NOT EXISTS idx_pages_summary_present ON pages((summary IS NOT NULL));
