-- Enable required extensions
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
CREATE EXTENSION IF NOT EXISTS vector;

-- =========================
-- Users table (if not exists)
-- =========================
CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email TEXT UNIQUE NOT NULL,
  plan TEXT DEFAULT 'free',
  created_at timestamptz DEFAULT now(),
  updated_at timestamptz DEFAULT now()
);

-- =========================
-- Plans table (if not exists)
-- =========================
CREATE TABLE IF NOT EXISTS plans (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  daily_requests INT NOT NULL DEFAULT 100,
  daily_tokens INT NOT NULL DEFAULT 50000,
  max_tokens_per_request INT NOT NULL DEFAULT 4000,
  price_monthly NUMERIC(10,2) DEFAULT 0,
  created_at timestamptz DEFAULT now()
);

-- Insert default plans
INSERT INTO plans (id, name, daily_requests, daily_tokens, max_tokens_per_request, price_monthly) 
VALUES 
  ('free', 'Free Plan', 100, 50000, 4000, 0),
  ('pro', 'Pro Plan', 1000, 500000, 8000, 19.99),
  ('enterprise', 'Enterprise Plan', 10000, 2000000, 16000, 99.99)
ON CONFLICT (id) DO UPDATE SET
  name = EXCLUDED.name,
  daily_requests = EXCLUDED.daily_requests,
  daily_tokens = EXCLUDED.daily_tokens,
  max_tokens_per_request = EXCLUDED.max_tokens_per_request,
  price_monthly = EXCLUDED.price_monthly;

-- =========================
-- Threads
-- =========================
CREATE TABLE threads (
  id TEXT PRIMARY KEY, -- Use string ID to support frontend format
  user_id UUID REFERENCES users(id) ON DELETE CASCADE,
  title TEXT,
  created_at timestamptz DEFAULT now(),
  last_active_at timestamptz DEFAULT now()
);

-- =========================
-- Interactions (messages)
-- =========================
CREATE TABLE interactions (
  id BIGSERIAL PRIMARY KEY,
  thread_id TEXT REFERENCES threads(id) ON DELETE CASCADE,
  role TEXT CHECK (role IN ('user','assistant','system')) NOT NULL,
  content TEXT NOT NULL,
  tokens_est INT, -- estimated token count
  archived BOOLEAN DEFAULT FALSE,
  created_at timestamptz DEFAULT now()
);

-- =========================
-- Thread Summaries
-- =========================
CREATE TABLE thread_summaries (
  id BIGSERIAL PRIMARY KEY,
  thread_id TEXT REFERENCES threads(id) ON DELETE CASCADE,
  summary TEXT NOT NULL,
  embedding vector(1536),
  created_at timestamptz DEFAULT now()
);

-- =========================
-- Pages (dedup by url + hash)
-- =========================
CREATE TABLE pages (
  id BIGSERIAL PRIMARY KEY,
  url TEXT NOT NULL,
  hash TEXT NOT NULL, -- SHA-256 of normalized text
  title TEXT,
  last_verified timestamptz DEFAULT now(),
  created_at timestamptz DEFAULT now(),
  UNIQUE(url, hash)
);

-- =========================
-- Page Chunks
-- =========================
CREATE TABLE page_chunks (
  id BIGSERIAL PRIMARY KEY,
  page_id BIGINT REFERENCES pages(id) ON DELETE CASCADE,
  chunk_index INT NOT NULL,
  content TEXT NOT NULL,
  start_offset INT,
  end_offset INT,
  xpath TEXT,
  embedding vector(1536) NOT NULL,
  created_at timestamptz DEFAULT now(),
  UNIQUE(page_id, chunk_index)
);

-- =========================
-- Personal Memory
-- =========================
CREATE TABLE personal_memory (
  id BIGSERIAL PRIMARY KEY,
  user_id UUID REFERENCES users(id) ON DELETE CASCADE,
  content TEXT NOT NULL,
  category TEXT CHECK (category IN ('preference','fact','habit','note')),
  embedding vector(1536),
  first_seen timestamptz DEFAULT now(),
  last_seen timestamptz DEFAULT now()
);

-- =========================
-- Queries (audit + analytics)
-- =========================
CREATE TABLE queries (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  thread_id TEXT REFERENCES threads(id) ON DELETE SET NULL,
  model TEXT,
  query TEXT NOT NULL,
  response TEXT,
  tokens_in INT,
  tokens_out INT,
  cost NUMERIC(10,4),
  created_at timestamptz DEFAULT now()
);

-- =========================
-- Models (registry, optional)
-- =========================
CREATE TABLE models (
  id TEXT PRIMARY KEY, -- e.g. "gpt-4o", "embedding-gemma-2"
  type TEXT CHECK (type IN ('chat','embedding')),
  provider TEXT,       -- openai, google, local
  context_window INT,
  cost_per_1k_in NUMERIC(10,4),
  cost_per_1k_out NUMERIC(10,4),
  created_at timestamptz DEFAULT now()
);

-- Insert default models
INSERT INTO models (id, type, provider, context_window, cost_per_1k_in, cost_per_1k_out)
VALUES 
  ('gemini-1.5-flash', 'chat', 'google', 1000000, 0.075, 0.30),
  ('gpt-4o', 'chat', 'openai', 128000, 2.50, 10.00),
  ('text-embedding-3-small', 'embedding', 'openai', 8192, 0.02, 0.02)
ON CONFLICT (id) DO UPDATE SET
  type = EXCLUDED.type,
  provider = EXCLUDED.provider,
  context_window = EXCLUDED.context_window,
  cost_per_1k_in = EXCLUDED.cost_per_1k_in,
  cost_per_1k_out = EXCLUDED.cost_per_1k_out;

-- =========================
-- User Settings (optional personalization)
-- =========================
CREATE TABLE user_settings (
  user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  default_model TEXT REFERENCES models(id),
  theme TEXT DEFAULT 'light',
  language TEXT DEFAULT 'en',
  created_at timestamptz DEFAULT now()
);

-- =========================
-- Indexes
-- =========================
-- Fast dedup lookup
CREATE INDEX IF NOT EXISTS idx_pages_url_hash ON pages(url, hash);

-- Vector indexes
CREATE INDEX IF NOT EXISTS idx_page_chunks_embedding 
  ON page_chunks USING ivfflat (embedding vector_cosine_ops) WITH (lists = 100);

CREATE INDEX IF NOT EXISTS idx_personal_embedding 
  ON personal_memory USING ivfflat (embedding vector_cosine_ops) WITH (lists = 50);

CREATE INDEX IF NOT EXISTS idx_thread_summaries_embedding 
  ON thread_summaries USING ivfflat (embedding vector_cosine_ops) WITH (lists = 50);

-- Quick access indexes
CREATE INDEX IF NOT EXISTS idx_interactions_thread ON interactions(thread_id, created_at);
CREATE INDEX IF NOT EXISTS idx_interactions_thread_active ON interactions(thread_id, archived, created_at);
CREATE INDEX IF NOT EXISTS idx_queries_user ON queries(user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_threads_user ON threads(user_id, last_active_at);
CREATE INDEX IF NOT EXISTS idx_page_chunks_page ON page_chunks(page_id, chunk_index);
CREATE INDEX IF NOT EXISTS idx_personal_memory_user ON personal_memory(user_id, last_seen);

-- =========================
-- Row Level Security (RLS)
-- =========================
ALTER TABLE threads ENABLE ROW LEVEL SECURITY;
ALTER TABLE interactions ENABLE ROW LEVEL SECURITY;
ALTER TABLE thread_summaries ENABLE ROW LEVEL SECURITY;
ALTER TABLE personal_memory ENABLE ROW LEVEL SECURITY;
ALTER TABLE queries ENABLE ROW LEVEL SECURITY;
ALTER TABLE user_settings ENABLE ROW LEVEL SECURITY;

-- RLS Policies
CREATE POLICY "Users can access their own threads" ON threads
  FOR ALL USING (auth.uid() = user_id);

CREATE POLICY "Users can access interactions from their threads" ON interactions
  FOR ALL USING (
    EXISTS (
      SELECT 1 FROM threads 
      WHERE threads.id = interactions.thread_id 
      AND threads.user_id = auth.uid()
    )
  );

CREATE POLICY "Users can access summaries from their threads" ON thread_summaries
  FOR ALL USING (
    EXISTS (
      SELECT 1 FROM threads 
      WHERE threads.id = thread_summaries.thread_id 
      AND threads.user_id = auth.uid()
    )
  );

CREATE POLICY "Users can access their own personal memory" ON personal_memory
  FOR ALL USING (auth.uid() = user_id);

CREATE POLICY "Users can access their own queries" ON queries
  FOR ALL USING (auth.uid() = user_id);

CREATE POLICY "Users can access their own settings" ON user_settings
  FOR ALL USING (auth.uid() = user_id);

-- Public read access for pages and page_chunks (content discovery)
-- But no write access without proper service role
CREATE POLICY "Public read access to pages" ON pages
  FOR SELECT USING (true);

CREATE POLICY "Public read access to page chunks" ON page_chunks
  FOR SELECT USING (true);

-- =========================
-- Functions
-- =========================

-- Function to update last_active_at on threads
CREATE OR REPLACE FUNCTION update_thread_activity()
RETURNS TRIGGER AS $$
BEGIN
  UPDATE threads 
  SET last_active_at = now()
  WHERE id = NEW.thread_id;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- Trigger to auto-update thread activity
DROP TRIGGER IF EXISTS trigger_update_thread_activity ON interactions;
CREATE TRIGGER trigger_update_thread_activity
  AFTER INSERT ON interactions
  FOR EACH ROW
  EXECUTE FUNCTION update_thread_activity();

-- Function to calculate cosine similarity
CREATE OR REPLACE FUNCTION cosine_similarity(a vector, b vector)
RETURNS float AS $$
BEGIN
  RETURN (a <=> b);
END;
$$ LANGUAGE plpgsql;