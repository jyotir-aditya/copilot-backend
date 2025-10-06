-- Migration: Add mode support to threads table
-- This allows distinguishing between "ask" (chat) and "agent" execution threads

-- Add mode column to threads table with default value 'ask'
ALTER TABLE threads 
ADD COLUMN IF NOT EXISTS mode VARCHAR(20) DEFAULT 'ask' 
CHECK (mode IN ('ask', 'agent'));

-- Create indexes for better query performance
CREATE INDEX IF NOT EXISTS idx_threads_mode ON threads(mode);
CREATE INDEX IF NOT EXISTS idx_threads_user_mode ON threads(user_id, mode);
CREATE INDEX IF NOT EXISTS idx_threads_user_mode_active ON threads(user_id, mode) 
  WHERE archived_at IS NULL;

-- Backfill existing threads
-- Mark threads starting with 'agent_' as agent mode
UPDATE threads 
SET mode = 'agent' 
WHERE id LIKE 'agent_%' AND (mode IS NULL OR mode != 'agent');

-- Ensure all other threads are marked as 'ask' mode
UPDATE threads 
SET mode = 'ask' 
WHERE mode IS NULL AND id NOT LIKE 'agent_%';

-- Add comment to document the column
COMMENT ON COLUMN threads.mode IS 'Thread mode: "ask" for chat conversations, "agent" for autonomous task executions';

-- Verify the migration
-- Uncomment to see the distribution of modes
-- SELECT mode, COUNT(*) as count FROM threads GROUP BY mode;
