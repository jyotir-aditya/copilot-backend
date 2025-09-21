# Complete Memory & RAG System Integration Guide

## 🎯 Quick Start

The Memory & RAG system is fully implemented and includes:

- ✅ Complete backend with all endpoints
- ✅ Database schema with vector search
- ✅ Resync mechanism for missing embeddings
- ✅ JWT authentication and rate limiting
- ✅ Comprehensive error handling

## 📡 API Endpoints

### 1. **POST `/api/query`** - Main Query Endpoint

Process user queries with automatic context retrieval and page indexing.

**Request:**

```json
{
  "query": "Your question here",
  "threadId": "thread_123",
  "pages": [
    {
      "url": "https://example.com/page1",
      "data": "Full page content as string",
      "hash": "abc123",
      "embedded": false
    }
  ],
  "options": {
    "maxTokens": 4000,
    "temperature": 0.7
  }
}
```

**Success Response (Markdown Output):**

```json
{
  "status": "success",
  "response": "AI response with context (GitHub-Flavored Markdown)",
  "threadId": "thread_123",
  "format": "markdown",
  "usage": { "promptTokens": 1500, "responseTokens": 500 }
}
```

Field `format` indicates how to render `response`. Current value is always `markdown` (GFM). Clients that ignore it still see readable plaintext since Markdown degrades gracefully.

**Resync Required:**

```json
{
  "status": "resync_required",
  "message": "Found 2 missing pages out of 5 checked",
  "missingPages": ["https://example.com/page1"],
  "totalChecked": 5,
  "threadId": "thread_123"
}
```

### 2. **POST `/api/query/stream`** - Streaming Responses

Same request format as `/api/query`, returns Server-Sent Events stream. The server now emits a `format` event immediately after `threadId` so the client can choose a renderer (currently always `markdown`).

```javascript
const response = await fetch("/api/query/stream", {
  method: "POST",
  headers: {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
  },
  body: JSON.stringify(payload),
});

const reader = response.body?.getReader();
const decoder = new TextDecoder();

while (true) {
  const { done, value } = await reader.read();
  if (done) break;

  const chunk = decoder.decode(value);
  const lines = chunk.split("\n");

  for (const line of lines) {
    if (!line.startsWith("data: ")) continue;
    const payload = JSON.parse(line.slice(6));
    switch (payload.event) {
      case "threadId":
        currentThreadId = payload.data.threadId;
        break;
      case "format":
        renderMode = payload.data.format; // expect 'markdown'
        break;
      case "chunk":
        buffer += payload.data.text;
        scheduleRender(buffer, renderMode);
        break;
      case "metadata":
        // optional: provider/model info
        break;
      case "error":
        console.error("Stream error", payload.data);
        break;
      case "done":
        finalize(buffer, payload.data);
        break;
    }
  }
}
```

**Streaming Event Types**

| Event    | Payload Example                                                        | Description                      |
| -------- | ---------------------------------------------------------------------- | -------------------------------- |
| threadId | `{ "threadId": "thread_123" }`                                         | Sent first.                      |
| format   | `{ "format": "markdown" }`                                             | Declares rendering format (GFM). |
| metadata | `{ "model": "gemini:gemini-2.0-flash" }`                               | May repeat as provider resolves. |
| chunk    | `{ "text": "partial markdown" }`                                       | Append to buffer.                |
| error    | `{ "error": "message", "code": "STREAM_ERROR" }`                       | Non-fatal error info.            |
| done     | `{ "usage": { ... }, "threadId": "thread_123", "format": "markdown" }` | Terminal event.                  |

Client Strategy:

1. Default to plaintext until `format` arrives.
2. On `format: markdown`, switch to a Markdown renderer (sanitize HTML if enabled).
3. Debounce rendering (e.g. every 75–150ms) for smooth streaming.
4. On `done`, persist message and token usage.

### 3. **GET `/api/threads/{threadId}/history`** - Thread History

**Response:**

```json
{
  "status": "success",
  "threadId": "thread_123",
  "interactions": [
    {
      "id": "uuid",
      "role": "user",
      "content": "User message",
      "timestamp": "2024-01-01T12:00:00Z"
    }
  ]
}
```

### 4. **POST `/api/indexPage`** - Manual Page Indexing

**Request:**

```json
{
  "url": "https://example.com/page",
  "data": "Full page content",
  "hash": "content_hash_123"
}
```

### 5. **POST `/api/resync`** - Check Missing Pages

**Request:**

```json
{
  "threadId": "thread_123",
  "pages": [
    { "url": "https://example.com/page1", "hash": "abc123", "embedded": true }
  ]
}
```

### 6. **GET `/api/threads`** - List Active Threads

Returns non-archived threads (recent first).

**Response:**

```json
{
  "status": "success",
  "threads": [
    { "id": "thread_123", "title": "Thread 123", "archived_at": null }
  ]
}
```

### 7. **DELETE `/api/threads/{threadId}`** - Archive a Thread

Soft-deletes (archives) the thread. Archived threads are excluded from queries and history retrieval until restored.

**Response:**

```json
{
  "status": "success",
  "threadId": "thread_123",
  "archived": true,
  "already": false
}
```

If already archived:

```json
{
  "status": "success",
  "threadId": "thread_123",
  "archived": true,
  "already": true
}
```

### 8. **POST `/api/threads/{threadId}/restore`** - Restore Archived Thread

**Response:**

```json
{
  "status": "success",
  "threadId": "thread_123",
  "active": true,
  "restored": true
}
```

If it was not archived:

```json
{
  "status": "success",
  "threadId": "thread_123",
  "active": true,
  "restored": false
}
```

## 🧠 Intelligent Context & Task-Aware Generation (New)

### Overview

The system now performs structured task detection and uses hierarchical context assembly to improve answer quality and naturalness. It distinguishes between different user intents (summarize, question, advice, brainstorm) and builds specialized prompt blocks.

### Task Detection

A lightweight keyword+pattern classifier assigns one of:

- `summarize`
- `question`
- `advice`
- `brainstorm`
- `other`

Example detection logic (simplified):

```
"summarize this page" -> summarize
"what should I focus on" -> advice
"give me ideas for..." -> brainstorm
"why does this work?" -> question
```

### Page Summaries & Outline

On first indexing a page, the backend now:

1. Generates a **heuristic summary** (<= ~800 chars) from leading salient sentences.
2. Extracts a **structural outline** from heading-like lines and compact paragraph bullets.
3. Stores both in `pages.summary` (TEXT) and `pages.outline` (JSONB).

These are reused for future queries—reducing token usage and improving focus.

### Retrieval Pruning Improvements

When fetching page chunks:

- Up to 30 raw chunks are scored.
- A dynamic similarity threshold = `max(median*0.9, baseThreshold)` is applied.
- Top N (default 6) are retained.
- Logs include: fetched, medianSimilarity, dynamicThreshold, kept.

### Structured Prompt Blocks

Prompts are now composed of distinct blocks:

```
SYSTEM
TASK (task-specific instructions)
PLANNING_NOTE (internal reasoning scaffold)
PAGE_SUMMARIES (if available)
RAW_CONTEXT_BLOCK (memory + conversation + snippets)
USER_MESSAGE
```

The model is instructed not to echo planning content.

### Summarization Mode Behavior

For detected `summarize` tasks:

- Uses PAGE_SUMMARIES + OUTLINE first.
- Requests structured output: Executive Summary, Key Points, Optional Insights.
- Avoids hallucination by forbidding unsupported detail.

### Advice Mode Behavior

- Begins with primary recommendation.
- Provides actionable steps (3–7).
- Separates reasoning from recommendations.

### Brainstorm Mode Behavior

- Generates diverse, categorized ideas.
- Adds an optional clarifying question at the end to continue exploration.

### Logging Enhancements

New console logs (prefixed with emoji):

- `🧪 Task detection:` { task, confidence, signals }
- `🧩 Page summaries fetched:` { totalPages, withSummary }
- `🔎 Chunk pruning:` { fetched, medianSimilarity, dynamicThreshold, kept }

### Fallback Logic

If no summary exists (legacy pages):

- Heuristic summary + outline are generated on upgrade indexing pass.
- Summaries added retroactively when page is re-indexed.

### Integration Notes

No frontend changes required for basic usage. To expose task type client-side, you may optionally surface task detection results for analytics.

### Future Extension Ideas

- LLM-generated refined summaries replacing heuristic ones asynchronously.
- Multi-pass reasoning (plan → answer) with hidden tool invocation.
- User feedback loop tagging answers as: generic / hallucinated / helpful.

## 🔄 Resync Flow Implementation

### The Problem

Frontend may have cached page embeddings that are missing or stale in the backend.

### The Solution

```javascript
async function queryWithResyncHandling(queryData) {
  let response = await fetch("/api/query", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${jwt_token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(queryData),
  });

  let result = await response.json();

  // Handle resync requirement
  if (result.status === "resync_required") {
    console.log(`Re-indexing ${result.missingPages.length} missing pages`);

    // Get fresh content for missing pages
    const freshContent = await Promise.all(
      result.missingPages.map((url) => fetchPageContent(url))
    );

    // Update query with fresh content
    const updatedQuery = {
      ...queryData,
      pages: queryData.pages.map((page) => {
        const missingIndex = result.missingPages.indexOf(page.url);
        if (missingIndex >= 0) {
          return {
            ...page,
            data: freshContent[missingIndex],
            embedded: false, // Mark for re-indexing
          };
        }
        return page;
      }),
    };

    // Retry with fresh content
    response = await fetch("/api/query", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${jwt_token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(updatedQuery),
    });

    result = await response.json();
  }

  return result;
}
```

### Proactive Resync Check

```javascript
async function checkPageSync(pages) {
  const response = await fetch("/api/resync", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${jwt_token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      threadId: currentThreadId,
      pages: pages.map((p) => ({
        url: p.url,
        hash: p.hash,
        embedded: true,
      })),
    }),
  });

  const result = await response.json();
  return result.missingPages || [];
}
```

## 🔐 Authentication

All endpoints require JWT authentication:

```javascript
headers: {
  'Authorization': 'Bearer YOUR_JWT_TOKEN',
  'Content-Type': 'application/json'
}
```

## 📊 Token Management

Monitor usage to stay within limits:

```javascript
const result = await response.json();
if (result.usage) {
  console.log(
    `Used ${result.usage.promptTokens} prompt + ${result.usage.responseTokens} response tokens`
  );
  updateTokenUsage(result.usage);
}
```

## 🚨 Error Handling

```javascript
async function handleApiCall(url, payload) {
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${jwt_token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    });

    if (!response.ok) {
      const error = await response.json();

      switch (response.status) {
        case 401:
          throw new Error("Authentication failed - check JWT token");
        case 429:
          throw new Error(`Rate limited: ${error.error}`);
        case 400:
          throw new Error(`Validation error: ${error.error}`);
        default:
          throw new Error(`Server error: ${error.error}`);
      }
    }

    const result = await response.json();

    if (result.status === "error") {
      throw new Error(result.error);
    }

    return result;
  } catch (error) {
    console.error("API call failed:", error);
    throw error;
  }
}
```

## 🏗️ Database Setup

Run this SQL in your Supabase instance:

```sql
-- Enable required extensions
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
CREATE EXTENSION IF NOT EXISTS vector;

-- Run the migration file
\i migrations/001_memory_rag_setup.sql
```

## 🌍 Environment Variables

Set these in your Cloudflare Workers environment:

```env
# Database
SUPABASE_URL=https://your-project.supabase.co
SUPABASE_SERVICE_ROLE_KEY=your_service_role_key

# Authentication
JWT_SECRET=your_jwt_secret

# AI Models
GEMINI_API_KEY=your_gemini_api_key

# Embedding Providers (Choose one or both)
# The system automatically selects: Voyage AI > OpenAI

# Option 1: Voyage AI (Recommended - better performance)
VOYAGE_API_KEY=your_voyage_api_key

# Option 2: OpenAI (Fallback)
OPENAI_API_KEY=your_openai_api_key
```

### Embedding Provider Priority

The system automatically chooses the best available embedding provider:

1. **🚢 Voyage AI** (if `VOYAGE_API_KEY` is set)

   - Model: `voyage-large-2`
   - Better performance and cost efficiency
   - Higher quality embeddings

2. **🤖 OpenAI** (if `OPENAI_API_KEY` is set)
   - Model: `text-embedding-3-small`
   - Reliable fallback option
   - Widely supported

The system will log which provider is being used and show API key status in the console.

## 📈 Best Practices

### Model Selection & Providers

You can specify which LLM provider/model to use per request using the `model` field or `?model=` query parameter (chat routes). Format:

`provider:modelName`

Examples:

```json
{ "model": "gemini:gemini-2.0-flash-lite" }
{ "model": "openai:gpt-4o-mini" }
```

If you omit the provider prefix, it defaults to `gemini`.

Streaming:

- Gemini: native streaming
- OpenAI: SSE streaming implemented
- Other providers can be added by registering a new adapter in `services/models/providers`.

To add a provider:

1. Create `services/models/providers/<name>.ts` exporting a `ProviderAdapter`.
2. Register it in `services/models/index.ts` (or dynamically via `registerProvider`).
3. Implement both `generate` and (optionally) `stream` methods.

List of built-in providers (static): gemini, openai.

### 1. **Thread Management**

- Use consistent thread ID format
- Threads auto-created on first use
- Store thread IDs for conversation continuity
- Use archive instead of hard delete for safe removal
- Archived threads can be restored within retention window (default 30 days)
- Purge task permanently removes archived threads after retention
- First meaningful user message automatically replaces placeholder title (e.g. "Thread xyz") with a concise title derived from that message (up to ~80 chars)

### 2. **Page Content**

- Send `embedded: false` only with fresh content
- Use content hashes for change detection
- Let backend handle chunking and embedding

### 3. **Performance**

- Batch multiple pages in single requests
- Use streaming for long responses
- Cache embeddings locally when possible

### 4. **Error Recovery**

- Always handle `resync_required` responses
- Implement exponential backoff for retries
- Monitor token usage to avoid limits

## 🧪 Testing

### Test Query Processing

```bash
curl -X POST "https://your-backend.workers.dev/api/query" \
  -H "Authorization: Bearer YOUR_JWT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "query": "What is the main topic?",
    "threadId": "test_thread_123",
    "pages": [
      {
        "url": "https://example.com",
        "data": "This is a test page about artificial intelligence.",
        "hash": "test_hash_123",
        "embedded": false
      }
    ]
  }'
```

### Test Thread History

```bash
curl -X GET "https://your-backend.workers.dev/api/threads/test_thread_123/history" \
  -H "Authorization: Bearer YOUR_JWT_TOKEN"
```

### Test Resync Check

```bash
curl -X POST "https://your-backend.workers.dev/api/resync" \
  -H "Authorization: Bearer YOUR_JWT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "threadId": "test_thread_123",
    "pages": [
      {
        "url": "https://example.com",
        "hash": "test_hash_123",
        "embedded": true
      }
    ]
  }'
```

### Test Archive / Restore

```bash
# Archive
curl -X DELETE "https://your-backend.workers.dev/api/threads/test_thread_123" \
  -H "Authorization: Bearer YOUR_JWT_TOKEN"

# Restore
curl -X POST "https://your-backend.workers.dev/api/threads/test_thread_123/restore" \
  -H "Authorization: Bearer YOUR_JWT_TOKEN"

# List active
curl -X GET "https://your-backend.workers.dev/api/threads" \
  -H "Authorization: Bearer YOUR_JWT_TOKEN"
```

## 🗂️ Thread Lifecycle

State machine:

`active` → (archive) → `archived` → (purge after retention) → `deleted`
`archived` → (restore) → `active`

### Archive

- Sets `archived_at` timestamp on `threads` row
- Thread excluded from: query, streaming, history retrieval
- If no summaries exist, creates heuristic summary of last interactions for future reference

### Restore

- Clears `archived_at`

## ⏱️ Background Workers & Maintenance

The backend uses a Cloudflare Cron Trigger (configured in `wrangler.jsonc`) to run periodic maintenance. Current schedule: `*/15 * * * *` (every 15 minutes).

### Tasks Per Run

Each scheduled invocation calls the orchestrator `runMaintenanceWorkers`:

| Phase     | Purpose                                                                               | Default | Flag to Disable       |
| --------- | ------------------------------------------------------------------------------------- | ------- | --------------------- |
| Cleanup   | Remove stale page + chunk records older than 14 days                                  | Enabled | `DISABLE_CLEANUP=1`   |
| Summaries | Summarize threads exceeding interaction or token thresholds (20 msgs OR >4000 tokens) | Enabled | `DISABLE_SUMMARIES=1` |
| Purge     | Permanently delete archived threads older than 30 days                                | Enabled | `DISABLE_PURGE=1`     |

### Batch Control

Summarization processes up to `MAINT_BATCH_SIZE` threads per run (default 5, max 10). Set an env var:

```env
MAINT_BATCH_SIZE=3
```

### Logging Conventions

Structured console logs (prefix icons):

| Log                                | Meaning                               |
| ---------------------------------- | ------------------------------------- |
| `⏰ maintenance.start`             | Cron run begins (shows flags, runId). |
| `🧹 maintenance.cleanup_done`      | Page/chunk cleanup finished (ms).     |
| `🧠 maintenance.summaries_found`   | Threads queued for summarization.     |
| `📝 maintenance.thread_summarized` | Individual thread summarized (ms).    |
| `🗑️  maintenance.purge_result`     | Purge counts for archived threads.    |
| `✅ maintenance.all_done`          | Successful completion.                |
| `maintenance.*_error`              | Error details per phase.              |

### Environment Flags (Feature Toggles)

Add to Cloudflare environment (dashboard or `wrangler secret put`):

```env
DISABLE_CLEANUP=1       # Skip stale page cleanup
DISABLE_SUMMARIES=1     # Skip thread summarization phase
DISABLE_PURGE=1         # Skip archived thread purge
MAINT_BATCH_SIZE=8      # Summarize up to 8 threads per run
```

All flags are optional; absence = feature enabled.

### Local Testing

You can simulate a cron run locally:

```bash
wrangler dev --test-scheduled
```

Or manually craft a scheduled event (in a Node script hitting your Worker dev endpoint if exposing a test hook). Simpler: temporarily expose a diagnostic HTTP route that calls `runMaintenanceWorkers(env)`—remove before production.

### When Summaries Trigger

The DB function `find_threads_needing_summary` (called via RPC) returns candidates where either:

- Interaction count > 20, or
- Estimated token total > 4000

Summaries help shrink future context retrieval and enable purging archived interactions later.

### Operational Guidance

| Scenario                     | Action                                                               |
| ---------------------------- | -------------------------------------------------------------------- |
| High write load              | Lower `MAINT_BATCH_SIZE` to reduce per-run time.                     |
| Large backlog of old threads | Temporarily increase cron frequency (e.g. every 5 mins) then revert. |
| Debugging missed summaries   | Enable logs + set `MAINT_BATCH_SIZE=1` for isolation.                |
| Storage pressure from pages  | Reduce page TTL days in `cleanupOldPages` call (currently 14).       |

### Future Enhancements (Ideas)

- Adaptive scheduling (skip cleanup if no stale pages last 2 runs)
- Rate-based summarization (prioritize longest threads first)
- Metrics export (counts → analytics store)
- Dead-letter queue for failed summarizations

---

- Thread usable immediately

### Purge

- Background worker calls `purgeArchivedThreads(retentionDays=30)`
- Deletes permanently any thread with `archived_at < now - retentionDays`
- (Optional future enhancement: cascade delete related summaries/ interactions if desired)

### Rationale

- Soft deletion prevents accidental data loss
- Heuristic archive summary preserves conversational gist while enabling interaction cleanup later

### Client Recommendations

- Do not show archived threads in primary UI list (API already filters)
- Provide "Recently archived" view if needed by storing last lists client-side or adding a dedicated endpoint (future)
- Handle error message `"Thread is archived. Restore before using."` by prompting user to restore

### Extension Ideas

- Add `/api/threads?include=archived` filter
- Add `PATCH /api/threads/{id}` to rename/archive in one call
- Add cascade option to purge related embeddings

## 🎉 You're Ready!

The complete Memory & RAG system is implemented and ready for production use. The backend handles:

- ✅ **Context Retrieval**: Vector similarity search across indexed pages
- ✅ **Automatic Indexing**: Pages embedded during queries
- ✅ **Thread Management**: Conversation history and continuity
- ✅ **Resync Protocol**: Handle missing/stale embeddings gracefully
- ✅ **Rate Limiting**: Token usage tracking and limits
- ✅ **Error Handling**: Comprehensive error responses and logging

Start integrating with confidence! 🚀
