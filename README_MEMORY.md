# Memory & RAG System Implementation

This implementation follows the specifications in `memory.prompt.md` and provides a complete memory and retrieval-augmented generation (RAG) system for the AI browser backend.

## Features Implemented

### Core API Endpoints

- ✅ `POST /api/query` - Main query path with context retrieval
- ✅ `POST /api/query/stream` - Streaming query with SSE
- ✅ `POST /api/indexPage` - Index page content for RAG
- ✅ `POST /api/threads/:threadId/history` - Get conversation history

### Memory & RAG Components

- ✅ **Vector Embeddings**: OpenAI text-embedding-3-small integration
- ✅ **Content Chunking**: Smart text chunking with overlap
- ✅ **Thread Management**: Conversation threads with auto-summarization
- ✅ **Personal Memory**: User preference and fact extraction
- ✅ **Context Retrieval**: Multi-source similarity search
- ✅ **Background Workers**: Summarization and cleanup tasks

### Database Schema

- ✅ **pgvector** extension with vector similarity search
- ✅ **RLS policies** for secure multi-tenant access
- ✅ **Optimized indexes** for vector and metadata queries
- ✅ **SQL functions** for complex retrieval operations

## Setup Instructions

### 1. Environment Variables

Add to your `.dev.vars`:

```env
# Existing variables
GEMINI_API_KEY=your_gemini_key
SUPABASE_URL=your_supabase_url
SUPABASE_ANON_KEY=your_anon_key
SUPABASE_SERVICE_ROLE_KEY=your_service_role_key
SUPABASE_JWT_SECRET=your_jwt_secret

# New required variable
OPENAI_API_KEY=your_openai_api_key
```

### 2. Database Setup

Run the migration scripts in order:

```sql
-- 1. Main schema setup
\i migrations/001_memory_rag_setup.sql

-- 2. Helper functions
\i migrations/002_memory_functions.sql
```

### 3. Install Dependencies

The system uses existing dependencies. Ensure you have:

- `@supabase/supabase-js` (existing)
- `zod` (existing)
- `hono` (existing)

### 4. Deploy

```bash
npm run deploy
```

## API Usage Examples

### Query with Pages

```javascript
POST /api/query
{
  "query": "How do I implement authentication?",
  "threadId": "optional-thread-id",
  "model": "gemini-1.5-flash",
  "pages": [
    {
      "url": "https://example.com/auth-guide",
      "data": "page content...",
      "hash": "sha256-hash",
      "embedded": false
    }
  ]
}
```

### Index Page Content

```javascript
POST /api/indexPage
{
  "url": "https://example.com/docs",
  "data": "full page content to index...",
  "hash": "sha256-hash-of-content"
}
```

### Get Thread History

```javascript
POST / api / threads / thread - uuid / history;
{
}
// Returns: { messages: [{ id, type, content, timestamp }] }
```

### Streaming Query

```javascript
POST /api/query/stream
{
  "query": "Explain React hooks",
  "threadId": "thread-uuid",
  "pages": [...]
}
// Returns: Server-Sent Events stream
```

## Architecture Overview

### Retrieval Strategy

1. **Query Embedding**: Generate vector for user query
2. **Multi-Source Retrieval**:
   - Recent thread interactions (last 3)
   - Relevant page chunks (top 6, >0.55 similarity)
   - Thread summaries (top 2, >0.55 similarity)
   - Personal memories (top 2, >0.7 similarity)
3. **Context Assembly**: Structured prompt with all sources
4. **LLM Generation**: Gemini with context-aware instructions

### Memory Types

#### 1. Interaction Memory (Short-term)

- Raw user/assistant messages
- Stored immediately per query
- Used for immediate context (last 3 turns)

#### 2. Thread Summaries (Medium-term)

- Auto-generated when >20 interactions or >4000 tokens
- Compressed conversation history
- Vector-searchable for cross-conversation insights

#### 3. Personal Memory (Long-term)

- Extracted user facts/preferences
- Auto-saved for high-confidence facts (>0.9)
- Categories: preference, fact, habit, note

#### 4. Page Chunks (Contextual RAG)

- Chunked and embedded page content
- 800-token chunks with 100-token overlap
- Deduplication by URL + content hash

### Background Workers

#### Summarization Worker

- Triggers: >20 interactions OR >4000 tokens
- Uses LLM to create thread summaries
- Extracts personal memory candidates
- Archives old interactions

#### Cleanup Worker

- Removes pages not accessed in 14 days
- Compacts personal memories (keeps top 5 per category)
- Runs maintenance on vector indexes

## Security & Privacy

### Authentication

- JWT-based auth with existing middleware
- Rate limiting per user plan
- Usage tracking in KV storage

### Data Protection

- Row Level Security (RLS) on all user data
- Personal memories encrypted per-user
- Automatic cleanup of old data

### Privacy Controls

- Users can view/delete personal memories
- Thread history can be cleared
- Opt-in/out for memory extraction

## Monitoring & Metrics

Track these metrics for system health:

- Queries per minute
- Embedding API calls per day
- Average context tokens per query
- Retrieval precision (similarity scores)
- Memory growth (pages/chunks count)
- Resync incidents (missing embeddings)

## Configuration

Default thresholds (adjustable):

```typescript
const config = {
  maxInteractions: 3, // Recent turns to include
  maxPageChunks: 6, // Page chunks per query
  maxThreadSummaries: 2, // Summaries per query
  maxPersonalMemories: 2, // Personal facts per query
  similarityThreshold: 0.55, // Page/summary similarity
  personalMemoryThreshold: 0.7, // Personal memory similarity
  chunkSize: 800, // Tokens per chunk
  overlap: 100, // Chunk overlap tokens
  summarizeAfter: 20, // Interactions before summary
  cleanupTTL: 14, // Days before page cleanup
};
```

## Error Handling

### Resync Protocol

If frontend claims a page is embedded but backend can't find it:

```json
{
  "status": "resync_required",
  "missingPages": ["https://example.com/missing"]
}
```

### Rate Limiting

Standard rate limit responses with existing middleware:

```json
{
  "error": "Daily request limit exceeded",
  "code": "RATE_LIMIT"
}
```

## Next Steps

1. **Test the endpoints** with sample data
2. **Run the database migrations** in your Supabase instance
3. **Configure monitoring** for the vector operations
4. **Tune similarity thresholds** based on your use case
5. **Set up background worker scheduling** (cron or Cloudflare Workers Cron)

The system is designed to be production-ready with proper error handling, security, and scalability considerations.
