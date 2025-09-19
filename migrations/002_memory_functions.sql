-- Additional SQL functions for maintenance workers

-- Function to find threads that need summarization
CREATE OR REPLACE FUNCTION find_threads_needing_summary(
  interaction_threshold INTEGER DEFAULT 20,
  token_threshold INTEGER DEFAULT 4000
)
RETURNS TABLE (
  thread_id UUID,
  user_id UUID,
  interaction_count BIGINT,
  total_tokens BIGINT,
  interaction_ids BIGINT[]
) AS $$
BEGIN
  RETURN QUERY
  WITH thread_stats AS (
    SELECT 
      i.thread_id,
      t.user_id,
      COUNT(i.id) as interaction_count,
      COALESCE(SUM(i.tokens_est), 0) as total_tokens,
      ARRAY_AGG(i.id ORDER BY i.created_at) as interaction_ids
    FROM interactions i
    JOIN threads t ON t.id = i.thread_id
    WHERE i.archived_at IS NULL  -- Only count non-archived interactions
    GROUP BY i.thread_id, t.user_id
  )
  SELECT 
    ts.thread_id,
    ts.user_id,
    ts.interaction_count,
    ts.total_tokens,
    ts.interaction_ids
  FROM thread_stats ts
  WHERE 
    ts.interaction_count > interaction_threshold 
    OR ts.total_tokens > token_threshold;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

-- Function to get similar memories for deduplication
CREATE OR REPLACE FUNCTION find_similar_memories(
  target_embedding vector(1536),
  user_id_param UUID,
  similarity_threshold FLOAT DEFAULT 0.9
)
RETURNS TABLE (
  id BIGINT,
  content TEXT,
  similarity FLOAT
) AS $$
BEGIN
  RETURN QUERY
  SELECT 
    pm.id,
    pm.content,
    1 - (pm.embedding <=> target_embedding) as similarity
  FROM personal_memory pm
  WHERE 
    pm.user_id = user_id_param
    AND (1 - (pm.embedding <=> target_embedding)) > similarity_threshold
  ORDER BY similarity DESC;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

-- Function to search page chunks by similarity
CREATE OR REPLACE FUNCTION search_page_chunks(
  query_embedding vector(1536),
  page_urls TEXT[] DEFAULT NULL,
  similarity_threshold FLOAT DEFAULT 0.55,
  max_results INTEGER DEFAULT 10
)
RETURNS TABLE (
  chunk_id BIGINT,
  page_id BIGINT,
  url TEXT,
  title TEXT,
  content TEXT,
  similarity FLOAT,
  chunk_index INTEGER
) AS $$
BEGIN
  RETURN QUERY
  SELECT 
    pc.id as chunk_id,
    pc.page_id,
    p.url,
    p.title,
    pc.content,
    1 - (pc.embedding <=> query_embedding) as similarity,
    pc.chunk_index
  FROM page_chunks pc
  JOIN pages p ON p.id = pc.page_id
  WHERE 
    (page_urls IS NULL OR p.url = ANY(page_urls))
    AND (1 - (pc.embedding <=> query_embedding)) > similarity_threshold
  ORDER BY similarity DESC
  LIMIT max_results;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

-- Function to search thread summaries by similarity
CREATE OR REPLACE FUNCTION search_thread_summaries(
  query_embedding vector(1536),
  thread_id_param UUID,
  similarity_threshold FLOAT DEFAULT 0.55,
  max_results INTEGER DEFAULT 5
)
RETURNS TABLE (
  summary_id BIGINT,
  thread_id UUID,
  summary TEXT,
  similarity FLOAT,
  created_at TIMESTAMPTZ
) AS $$
BEGIN
  RETURN QUERY
  SELECT 
    ts.id as summary_id,
    ts.thread_id,
    ts.summary,
    1 - (ts.embedding <=> query_embedding) as similarity,
    ts.created_at
  FROM thread_summaries ts
  WHERE 
    ts.thread_id = thread_id_param
    AND (1 - (ts.embedding <=> query_embedding)) > similarity_threshold
  ORDER BY similarity DESC, ts.created_at DESC
  LIMIT max_results;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

-- Function to search personal memory by similarity
CREATE OR REPLACE FUNCTION search_personal_memory(
  query_embedding vector(1536),
  user_id_param UUID,
  similarity_threshold FLOAT DEFAULT 0.7,
  max_results INTEGER DEFAULT 5
)
RETURNS TABLE (
  memory_id BIGINT,
  content TEXT,
  category TEXT,
  similarity FLOAT,
  last_seen TIMESTAMPTZ
) AS $$
BEGIN
  RETURN QUERY
  SELECT 
    pm.id as memory_id,
    pm.content,
    pm.category,
    1 - (pm.embedding <=> query_embedding) as similarity,
    pm.last_seen
  FROM personal_memory pm
  WHERE 
    pm.user_id = user_id_param
    AND (1 - (pm.embedding <=> query_embedding)) > similarity_threshold
  ORDER BY similarity DESC, pm.last_seen DESC
  LIMIT max_results;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;