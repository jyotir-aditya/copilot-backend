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
