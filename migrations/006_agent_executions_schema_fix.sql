-- Update agent_executions table to match actual schema
-- This migration aligns the table with the schema that was actually created

-- Drop old table if it exists with different schema
DROP TABLE IF EXISTS agent_executions CASCADE;

-- Create the correct agent_executions table
CREATE TABLE IF NOT EXISTS agent_executions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  thread_id TEXT REFERENCES threads(id) ON DELETE CASCADE,
  
  -- Execution details
  task TEXT NOT NULL,
  plan JSONB NOT NULL DEFAULT '{}'::jsonb, -- The generated plan
  status VARCHAR(50) NOT NULL DEFAULT 'planning', -- 'planning', 'executing', 'completed', 'failed', 'cancelled'
  
  -- Context at execution time
  browser_context JSONB, -- { url, title, tabId, pageType }
  thread_context JSONB, -- { messages_count, pages_count, selections_count }
  user_context JSONB, -- Relevant memories and preferences used
  
  -- Results
  steps_completed INT DEFAULT 0,
  steps_failed INT DEFAULT 0,
  execution_history JSONB[], -- Array of step results
  error_message TEXT,
  
  -- Timing
  started_at TIMESTAMPTZ DEFAULT now(),
  completed_at TIMESTAMPTZ,
  duration_ms INT,
  
  -- Metadata
  llm_model VARCHAR(100), -- e.g., 'gemini-2.0-flash-exp'
  llm_tokens_used INT,
  llm_cost NUMERIC(10,4),
  
  created_at TIMESTAMPTZ DEFAULT now(),
  
  -- Constraints
  CONSTRAINT valid_status CHECK (status IN ('planning', 'executing', 'completed', 'failed', 'cancelled'))
);

-- Indexes for performance
CREATE INDEX IF NOT EXISTS idx_agent_executions_user_id ON agent_executions(user_id);
CREATE INDEX IF NOT EXISTS idx_agent_executions_thread_id ON agent_executions(thread_id);
CREATE INDEX IF NOT EXISTS idx_agent_executions_status ON agent_executions(status);
CREATE INDEX IF NOT EXISTS idx_agent_executions_started_at ON agent_executions(started_at DESC);
CREATE INDEX IF NOT EXISTS idx_agent_executions_completed_at ON agent_executions(completed_at DESC) WHERE completed_at IS NOT NULL;

-- RLS Policies
ALTER TABLE agent_executions ENABLE ROW LEVEL SECURITY;

-- Drop existing policies if they exist
DROP POLICY IF EXISTS "Users can view own executions" ON agent_executions;
DROP POLICY IF EXISTS "Users can insert own executions" ON agent_executions;
DROP POLICY IF EXISTS "Users can update own executions" ON agent_executions;

-- Create new policies
CREATE POLICY "Users can view own executions" ON agent_executions
  FOR SELECT USING (auth.uid() = user_id);

CREATE POLICY "Users can insert own executions" ON agent_executions
  FOR INSERT WITH CHECK (auth.uid() = user_id);

CREATE POLICY "Users can update own executions" ON agent_executions
  FOR UPDATE USING (auth.uid() = user_id);

-- Comment on table
COMMENT ON TABLE agent_executions IS 'Tracks agent task executions with full lifecycle from planning to completion';
COMMENT ON COLUMN agent_executions.task IS 'The user task description';
COMMENT ON COLUMN agent_executions.plan IS 'The generated execution plan from LLM';
COMMENT ON COLUMN agent_executions.status IS 'Current execution status';
COMMENT ON COLUMN agent_executions.execution_history IS 'Array of step-by-step execution results';
COMMENT ON COLUMN agent_executions.duration_ms IS 'Total execution time in milliseconds';
COMMENT ON COLUMN agent_executions.llm_tokens_used IS 'Total tokens consumed for plan generation';
