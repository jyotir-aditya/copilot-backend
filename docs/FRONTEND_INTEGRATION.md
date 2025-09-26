# Frontend Integration Guide

## Changes Made to Backend

### ✅ **Thread ID Support**

- Backend now accepts your existing thread ID format: `thread_1757536073575_a8mm6jxrn`
- No changes needed to frontend thread ID generation
- Backend will auto-create threads when first message arrives

### ✅ **Database Schema Updates**

- `threads.id` changed from UUID to TEXT to support your format
- Added `archived` boolean field to interactions table
- All foreign key references updated accordingly

### ✅ **API Endpoints Working**

All endpoints now support your thread ID format:

#### **POST /api/query**

```javascript
{
  "query": "Your question here",
  "threadId": "thread_1757536073575_a8mm6jxrn", // Your format works!
  "model": "gemini-1.5-flash",
  "pages": [...]
}
```

#### **POST /api/query/stream**

Same format as above, returns SSE stream

#### **POST /api/threads/{threadId}/history**

```javascript
// URL: /api/threads/thread_1757536073575_a8mm6jxrn/history
// Body: {} (empty)
// Returns: { messages: [...] }
```

#### **POST /api/indexPage**

```javascript
{
  "url": "https://example.com",
  "data": "page content...",
  "hash": "content-hash"
}
```

## Frontend Checklist

### ✅ **No Changes Required For:**

- Thread ID generation (keep your current format)
- Authentication headers (Bearer tokens work)
- Request payloads (existing format supported)

### ⚠️ **Recommended Updates:**

#### **1. Update Base URL**

Make sure you're using the correct endpoints:

```javascript
const API_BASE = "https://your-backend.workers.dev/api";

// Correct endpoints:
POST ${API_BASE}/query                    // Main queries
POST ${API_BASE}/query/stream            // Streaming
POST ${API_BASE}/threads/{id}/history    // History
POST ${API_BASE}/indexPage              // Page indexing
```

#### **2. Handle New Response Fields**

```javascript
// Query response now includes threadId
const response = await fetch('/api/query', { ... });
const data = await response.json();

if (data.status === "success") {
  console.log("Response:", data.response);
  console.log("Thread ID:", data.threadId); // ← New field
}
```

#### **3. Handle Resync Protocol**

```javascript
if (data.status === "resync_required") {
  // Re-send pages that backend couldn't find
  console.log("Need to resync pages:", data.missingPages);
  // Re-index these pages and retry query
}
```

#### **4. Error Handling**

```javascript
// Handle rate limiting
if (response.status === 429) {
  const error = await response.json();
  console.log("Rate limited:", error.error);
}

// Handle validation errors
if (data.status === "error") {
  console.log("Error:", data.error);
}
```

## Database Migration Required

### **Run This SQL in Supabase:**

```sql
-- Enable extensions (if not already enabled)
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
CREATE EXTENSION IF NOT EXISTS vector;

-- Run the full migration
\i migrations/001_memory_rag_setup.sql
```

### **Environment Variables**

Add to your production environment:

```env
OPENAI_API_KEY=your_openai_api_key
```

## Testing Steps

### **1. Test Thread Creation**

```bash
curl -X POST https://your-backend.workers.dev/api/query \
  -H "Authorization: Bearer YOUR_JWT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "query": "Hello, this is a test",
    "threadId": "thread_1757536073575_testid"
  }'
```

### **2. Test Thread History**

```bash
curl -X POST https://your-backend.workers.dev/api/threads/thread_1757536073575_testid/history \
  -H "Authorization: Bearer YOUR_JWT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{}'
```

### **3. Test Streaming**

```bash
curl -X POST https://your-backend.workers.dev/api/query/stream \
  -H "Authorization: Bearer YOUR_JWT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "query": "Tell me about React hooks",
    "threadId": "thread_1757536073575_testid"
  }'
```

## Expected Behavior

### **✅ Working Flows:**

1. **New Chat**: Frontend sends new thread ID → Backend creates thread → Stores interaction → Returns response

2. **Continue Chat**: Frontend sends existing thread ID → Backend loads history → Uses context → Stores new interaction → Returns response

3. **Load History**: Frontend requests thread history → Backend returns all messages in chronological order

4. **Page Indexing**: Frontend sends page content → Backend chunks and embeds → Returns success

### **✅ Error Scenarios Handled:**

- Invalid thread ID format
- Missing authentication
- Rate limit exceeded
- Malformed requests
- Database connection issues

## Monitoring

The backend now logs:

- Thread creation/access
- Message storage
- Context retrieval performance
- Embedding API calls
- Rate limit hits

Check your Cloudflare Workers logs for these events.

---

**Summary**: Your frontend should work without changes! The backend now supports your thread ID format and auto-creates threads when needed. Just run the database migration and add the OpenAI API key.

## Error handling guide (frontend)

The backend now standardizes errors for both non‑streaming JSON and streaming SSE. Follow this to give clear UX and avoid saving bad content:

1. Non‑streaming `/api/query` errors (HTTP 4xx/5xx)

- JSON shape: `{ status: "error", code?: string, error: string, threadId?: string, provider?: string, model?: string, retryable?: boolean }`
- Known codes:
  - `RATE_LIMIT` → show "Daily limit reached". Offer upgrade or retry tomorrow.
  - `UPSTREAM_ERROR` → show "Model error, try again". Provide a retry button.
  - `EMPTY_RESPONSE` (HTTP 502) → show "No content from model". Offer retry/switch model.
- Frontend rules:
  - Do NOT append an assistant message when `status === "error"`.
  - Keep the user's message (already saved by backend).
  - Optionally render an inline error chip and a Retry action.

2. Streaming `/api/query/stream` SSE events

- Normal flow:
  - `threadId` → store it
  - optional `indexing_*` progress events
  - `metadata` → resolved model info
  - multiple `chunk` events
  - `done` with `{ usage, threadId }`
- Error flow:
  - Emits `error` event with `{ code, message, details? }`
  - Immediately followed by `done` with `{ error: true }`
- Frontend rules:
  - If an `error` event arrives, stop accumulating chunks and DO NOT create an assistant message.
  - Show a friendly error banner using `message` and map `code`:
    - `upstream_error` | `unknown` → "Model error, try again"
    - `rate_limit_exceeded` | `insufficient_quota` → "Limit reached"
    - `EMPTY_RESPONSE` → "No content from model"
  - When `done.error === true`, finalize the UI without saving assistant text.

3. Memory extraction safety on errors

- Backend never runs personal memory extraction when streaming errors occur or when the response is empty.
- Frontend should not call any memory endpoints based on a failed query response.

4. Recommended UI patterns

- Single place to render errors above the composer.
- Provide "Retry" and "Switch model" quick actions.
- Keep the user message in the thread for context; do not add an assistant bubble on errors.

5. Minimal SSE client skeleton

```ts
const es = new EventSource(url, { withCredentials: true });
let acc = "";
let failed = false;

es.addEventListener("chunk", (e) => {
  if (failed) return;
  const { text } = JSON.parse((e as MessageEvent).data);
  acc += text;
  // update streaming bubble UI
});

es.addEventListener("error", (e) => {
  failed = true;
  const payload = JSON.parse((e as MessageEvent).data);
  showError(mapCodeToMessage(payload.code, payload.message));
});

es.addEventListener("done", (e) => {
  const payload = JSON.parse((e as MessageEvent).data);
  if (payload.error) {
    // do not append assistant message
  } else {
    appendAssistant(acc);
  }
  es.close();
});
```

6. Mapping helper

```ts
function mapCodeToMessage(code?: string, fallback?: string) {
  switch (code) {
    case "RATE_LIMIT":
    case "rate_limit_exceeded":
      return "You’ve hit the rate limit. Please wait and try again.";
    case "insufficient_quota":
      return "Quota exhausted for this model. Try another model or later.";
    case "EMPTY_RESPONSE":
      return "The model returned no content. Please try again.";
    case "UPSTREAM_ERROR":
    case "upstream_error":
    default:
      return fallback || "Something went wrong while generating a response.";
  }
}
```
