-- =============================================
-- Agent Mode: User Preferences & Agent Executions
-- =============================================

-- =========================
-- User Preferences Table
-- =========================
CREATE TABLE IF NOT EXISTS user_preferences (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  
  -- Personal information (for form filling)
  full_name TEXT,
  email TEXT,
  phone TEXT,
  address JSONB, -- { street, city, state, zip, country }
  date_of_birth DATE,
  
  -- Travel preferences
  travel_preferences JSONB, -- { preferred_airline, seat_preference, meal_preference, frequent_destinations }
  
  -- Work information
  work_info JSONB, -- { company, position, linkedin_url }
  
  -- Coding preferences
  coding_preferences JSONB, -- { preferred_languages, code_style, github_username }
  
  -- Agent behavior preferences
  agent_preferences JSONB, -- { auto_execute, confirm_sensitive, max_steps }
  
  -- Website preferences (new for personalized browsing)
  website_preferences JSONB, -- { movies: "netflix.com", shopping: "amazon.com", coding: "github.com" }
  
  -- Timestamps
  created_at TIMESTAMPTZ DEFAULT now(),
  updated_at TIMESTAMPTZ DEFAULT now()
);

-- Index for fast user lookups
CREATE INDEX idx_user_preferences_user_id ON user_preferences(user_id);

-- RLS Policies
ALTER TABLE user_preferences ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Users can view own preferences" ON user_preferences
  FOR SELECT USING (user_id IN (SELECT id FROM users WHERE id = auth.uid()));

CREATE POLICY "Users can insert own preferences" ON user_preferences
  FOR INSERT WITH CHECK (user_id IN (SELECT id FROM users WHERE id = auth.uid()));

CREATE POLICY "Users can update own preferences" ON user_preferences
  FOR UPDATE USING (user_id IN (SELECT id FROM users WHERE id = auth.uid()));

CREATE POLICY "Users can delete own preferences" ON user_preferences
  FOR DELETE USING (user_id IN (SELECT id FROM users WHERE id = auth.uid()));

-- =========================
-- Agent Executions Table
-- =========================
CREATE TABLE IF NOT EXISTS agent_executions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  thread_id TEXT REFERENCES threads(id) ON DELETE CASCADE,
  
  -- Execution details
  task TEXT NOT NULL,
  plan JSONB NOT NULL, -- The generated plan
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
  llm_model VARCHAR(100), -- e.g., 'gpt-4o-2024-08-06'
  llm_tokens_used INT,
  llm_cost NUMERIC(10,4),
  
  created_at TIMESTAMPTZ DEFAULT now(),
  
  -- Constraints
  CONSTRAINT valid_status CHECK (status IN ('planning', 'executing', 'completed', 'failed', 'cancelled'))
);

-- Indexes for performance
CREATE INDEX idx_agent_executions_user_id ON agent_executions(user_id);
CREATE INDEX idx_agent_executions_thread_id ON agent_executions(thread_id);
CREATE INDEX idx_agent_executions_status ON agent_executions(status);
CREATE INDEX idx_agent_executions_started_at ON agent_executions(started_at DESC);
CREATE INDEX idx_agent_executions_completed_at ON agent_executions(completed_at DESC) WHERE completed_at IS NOT NULL;

-- RLS Policies
ALTER TABLE agent_executions ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Users can view own executions" ON agent_executions
  FOR SELECT USING (user_id IN (SELECT id FROM users WHERE id = auth.uid()));

CREATE POLICY "Users can insert own executions" ON agent_executions
  FOR INSERT WITH CHECK (user_id IN (SELECT id FROM users WHERE id = auth.uid()));

CREATE POLICY "Users can update own executions" ON agent_executions
  FOR UPDATE USING (user_id IN (SELECT id FROM users WHERE id = auth.uid()));

-- =========================
-- Enhanced Personal Memory Table
-- =========================
-- Add new columns to existing personal_memory table
ALTER TABLE personal_memory 
  ADD COLUMN IF NOT EXISTS memory_type VARCHAR(50) CHECK (memory_type IN ('fact', 'preference', 'skill', 'code_snippet', 'travel_data', 'contact_info', 'website_preference')),
  ADD COLUMN IF NOT EXISTS source VARCHAR(100), -- 'user_input', 'conversation', 'page_interaction', 'form_data'
  ADD COLUMN IF NOT EXISTS confidence FLOAT DEFAULT 1.0,
  ADD COLUMN IF NOT EXISTS importance INT DEFAULT 5,
  ADD COLUMN IF NOT EXISTS related_thread_id TEXT REFERENCES threads(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS related_url TEXT,
  ADD COLUMN IF NOT EXISTS tags TEXT[],
  ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS version INT DEFAULT 1,
  ADD COLUMN IF NOT EXISTS replaced_by BIGINT REFERENCES personal_memory(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT now();

-- Add constraint for importance if column was added
DO $$ 
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint 
    WHERE conname = 'valid_importance'
  ) THEN
    ALTER TABLE personal_memory ADD CONSTRAINT valid_importance CHECK (importance >= 1 AND importance <= 10);
  END IF;
END $$;

-- Indexes for enhanced memory search
CREATE INDEX IF NOT EXISTS idx_personal_memory_type_category ON personal_memory(memory_type, category);
CREATE INDEX IF NOT EXISTS idx_personal_memory_tags ON personal_memory USING GIN(tags) WHERE tags IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_personal_memory_importance ON personal_memory(importance DESC);
CREATE INDEX IF NOT EXISTS idx_personal_memory_related_thread ON personal_memory(related_thread_id) WHERE related_thread_id IS NOT NULL;

-- =========================
-- Utility Functions for Agent Mode
-- =========================

-- Function to get user's relevant memories for a task
CREATE OR REPLACE FUNCTION get_relevant_memories_for_task(
  p_user_id UUID,
  query_embedding vector(1536),
  p_categories TEXT[] DEFAULT NULL,
  p_min_importance INT DEFAULT 3,
  similarity_threshold FLOAT DEFAULT 0.7,
  max_results INTEGER DEFAULT 15
)
RETURNS TABLE (
  memory_id BIGINT,
  content TEXT,
  memory_type VARCHAR,
  category TEXT,
  importance INT,
  tags TEXT[],
  similarity FLOAT,
  last_seen TIMESTAMPTZ
) AS $$
BEGIN
  RETURN QUERY
  SELECT 
    pm.id as memory_id,
    pm.content,
    pm.memory_type,
    pm.category,
    pm.importance,
    pm.tags,
    1 - (pm.embedding <=> query_embedding) as similarity,
    pm.last_seen
  FROM personal_memory pm
  WHERE 
    pm.user_id = p_user_id
    AND (p_categories IS NULL OR pm.category = ANY(p_categories))
    AND pm.importance >= p_min_importance
    AND (pm.expires_at IS NULL OR pm.expires_at > now())
    AND pm.replaced_by IS NULL
    AND (1 - (pm.embedding <=> query_embedding)) > similarity_threshold
  ORDER BY 
    pm.importance DESC,
    similarity DESC
  LIMIT max_results;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

-- Function to get agent execution analytics
CREATE OR REPLACE FUNCTION get_agent_analytics(
  p_user_id UUID,
  days_back INT DEFAULT 30
)
RETURNS TABLE (
  total_executions BIGINT,
  completed_executions BIGINT,
  failed_executions BIGINT,
  success_rate NUMERIC,
  avg_duration_ms NUMERIC,
  avg_steps NUMERIC,
  total_tokens_used BIGINT,
  total_cost NUMERIC
) AS $$
BEGIN
  RETURN QUERY
  SELECT 
    COUNT(*) as total_executions,
    COUNT(*) FILTER (WHERE status = 'completed') as completed_executions,
    COUNT(*) FILTER (WHERE status = 'failed') as failed_executions,
    ROUND(
      (COUNT(*) FILTER (WHERE status = 'completed')::NUMERIC / NULLIF(COUNT(*), 0) * 100), 
      2
    ) as success_rate,
    ROUND(AVG(duration_ms)::NUMERIC, 2) as avg_duration_ms,
    ROUND(AVG(steps_completed)::NUMERIC, 2) as avg_steps,
    SUM(llm_tokens_used) as total_tokens_used,
    SUM(llm_cost) as total_cost
  FROM agent_executions
  WHERE 
    user_id = p_user_id
    AND started_at > now() - (days_back || ' days')::INTERVAL;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

-- Function to get most used memories in agent executions
CREATE OR REPLACE FUNCTION get_most_used_memories(
  p_user_id UUID,
  days_back INT DEFAULT 30,
  max_results INT DEFAULT 10
)
RETURNS TABLE (
  memory_id BIGINT,
  content TEXT,
  category TEXT,
  usage_count BIGINT,
  success_rate NUMERIC
) AS $$
BEGIN
  RETURN QUERY
  WITH memory_usage AS (
    SELECT 
      (jsonb_array_elements_text(user_context->'memories_used'))::BIGINT as mem_id,
      status
    FROM agent_executions
    WHERE 
      user_id = p_user_id
      AND started_at > now() - (days_back || ' days')::INTERVAL
      AND user_context ? 'memories_used'
  )
  SELECT 
    pm.id as memory_id,
    pm.content,
    pm.category,
    COUNT(*) as usage_count,
    ROUND(
      (COUNT(*) FILTER (WHERE mu.status = 'completed')::NUMERIC / NULLIF(COUNT(*), 0) * 100), 
      2
    ) as success_rate
  FROM memory_usage mu
  JOIN personal_memory pm ON pm.id = mu.mem_id
  GROUP BY pm.id, pm.content, pm.category
  ORDER BY usage_count DESC
  LIMIT max_results;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

-- Function to cleanup expired memories
CREATE OR REPLACE FUNCTION cleanup_expired_memories()
RETURNS INTEGER AS $$
DECLARE
  deleted_count INTEGER;
BEGIN
  DELETE FROM personal_memory
  WHERE expires_at IS NOT NULL 
    AND expires_at < now();
  
  GET DIAGNOSTICS deleted_count = ROW_COUNT;
  RETURN deleted_count;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

-- =========================
-- Trigger for updating timestamps
-- =========================

-- Trigger function to update updated_at on user_preferences
CREATE OR REPLACE FUNCTION update_user_preferences_timestamp()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER user_preferences_updated
  BEFORE UPDATE ON user_preferences
  FOR EACH ROW
  EXECUTE FUNCTION update_user_preferences_timestamp();

-- Trigger function to update updated_at on personal_memory
CREATE OR REPLACE FUNCTION update_personal_memory_timestamp()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS personal_memory_updated ON personal_memory;
CREATE TRIGGER personal_memory_updated
  BEFORE UPDATE ON personal_memory
  FOR EACH ROW
  EXECUTE FUNCTION update_personal_memory_timestamp();

-- =========================
-- Comments for documentation
-- =========================

COMMENT ON TABLE user_preferences IS 'Stores user preferences for personalized agent behavior and form filling';
COMMENT ON TABLE agent_executions IS 'Tracks agent task executions with context, plan, and results for analytics';
COMMENT ON COLUMN personal_memory.memory_type IS 'Type of memory: fact, preference, skill, code_snippet, travel_data, contact_info, website_preference';
COMMENT ON COLUMN personal_memory.importance IS 'Importance rating 1-10, higher values prioritized in agent context';
COMMENT ON COLUMN user_preferences.website_preferences IS 'User preferred websites for specific activities (movies, shopping, etc)';
