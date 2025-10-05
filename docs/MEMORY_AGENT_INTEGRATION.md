# Memory System & Agent Mode Integration

## Overview

The existing memory system has been **fully enhanced** to support Agent Mode. All new columns are backward-compatible, and the system intelligently handles both simple memories and rich agent mode metadata.

---

## 🔄 What Changed

### 1. Database Schema (`005_agent_mode.sql`)

Added **10 new columns** to `personal_memory` table:

| Column              | Type      | Purpose              | Example                                         |
| ------------------- | --------- | -------------------- | ----------------------------------------------- |
| `memory_type`       | enum      | Classify memory type | `website_preference`, `fact`, `skill`           |
| `source`            | varchar   | Track origin         | `user_input`, `conversation`, `browser_context` |
| `importance`        | integer   | Priority (1-10)      | `8` for critical preferences                    |
| `tags`              | text[]    | Keyword indexing     | `["movies", "streaming", "netflix"]`            |
| `related_thread_id` | uuid      | Link to conversation | Thread ID from chat                             |
| `related_url`       | varchar   | Website context      | `https://netflix.com`                           |
| `confidence`        | numeric   | Certainty (0-1)      | `0.95` for explicit statements                  |
| `access_count`      | integer   | Usage tracking       | Incremented on retrieval                        |
| `last_accessed_at`  | timestamp | Recency              | Updated when used in agent plan                 |
| `is_active`         | boolean   | Soft delete          | `false` to hide without deleting                |

**All columns are NULLABLE** - existing code continues working without changes.

---

## 🛠️ How Memory is Updated

### A. Enhanced `savePersonalMemory()` Function

**Location:** `src/services/memory.ts`

**Signature:**

```typescript
async function savePersonalMemory(
  env: CloudflareBindings,
  userId: string,
  content: string,
  category: string,
  options?: {
    memory_type?:
      | "fact"
      | "preference"
      | "skill"
      | "code_snippet"
      | "travel_data"
      | "contact_info"
      | "website_preference";
    source?: string;
    importance?: number;
    tags?: string[];
    related_thread_id?: string;
    related_url?: string;
    confidence?: number;
  }
);
```

**Backward Compatible:**

```typescript
// OLD WAY (still works)
await savePersonalMemory(env, userId, "I like pizza", "preference");

// NEW WAY (with agent mode metadata)
await savePersonalMemory(
  env,
  userId,
  "I prefer Netflix for movies",
  "preference",
  {
    memory_type: "website_preference",
    source: "user_input",
    importance: 8,
    tags: ["movies", "streaming", "netflix"],
    related_url: "https://netflix.com",
    confidence: 0.95,
  }
);
```

---

### B. Automatic Memory Extraction (`memoryExtraction.ts`)

When the system extracts memories from conversations, it now **automatically infers** agent mode metadata:

#### **Website Preference Detection**

```typescript
// User: "I prefer Netflix for watching movies"
// System automatically extracts:
{
  content: "I prefer Netflix for watching movies",
  category: "preference",
  memory_type: "website_preference",  // ✅ Auto-detected
  source: "user_input",
  importance: 9,                       // ✅ Based on confidence
  tags: ["movies", "streaming", "netflix"], // ✅ Auto-extracted
  related_url: "https://netflix.com",  // ✅ Auto-detected
  confidence: 0.95
}
```

#### **Technical Skill Detection**

```typescript
// User: "I'm experienced with React and TypeScript"
// System automatically extracts:
{
  content: "I'm experienced with React and TypeScript",
  category: "fact",
  memory_type: "skill",               // ✅ Auto-detected
  source: "conversation",
  importance: 8,
  tags: ["react", "typescript"],      // ✅ Auto-extracted
  confidence: 0.90
}
```

#### **Shopping Preference Detection**

```typescript
// User: "I always shop on Amazon for electronics"
// System automatically extracts:
{
  content: "I shop on Amazon for electronics",
  category: "preference",
  memory_type: "website_preference",
  source: "conversation",
  importance: 7,
  tags: ["shopping", "amazon"],       // ✅ Auto-extracted
  related_url: "https://amazon.com",  // ✅ Auto-detected
  confidence: 0.88
}
```

---

## 🤖 How Agent Mode Uses Memories

### 1. **Plan Generation** (`src/services/agent.ts`)

When generating task plans, the agent:

1. Searches relevant memories with importance filtering
2. Includes website preferences in context
3. Updates `access_count` and `last_accessed_at`

**Example:**

```typescript
// User task: "Find a movie to watch"
const memories = await searchRelevantMemories(env, userId, "watch movies", {
  minImportance: 5, // Only important preferences
  memoryTypes: ["website_preference", "preference"],
});

// Retrieved: "I prefer Netflix for watching movies" (importance: 8)
// Agent generates plan including Netflix as preferred platform
```

### 2. **Execution Tracking** (`agent_executions` table)

Every agent execution is logged with:

- Task description
- Retrieved memories used
- Status (pending/in_progress/completed/failed)
- Cost tracking

This enables:

- Analytics on most-used memories
- Personalization over time
- Success rate tracking per user

---

## 📊 Memory Intelligence Features

### A. Importance Scoring

Automatically calculated based on:

- **Confidence:** Higher confidence = higher importance
- **Category:** Preferences weighted higher than notes
- **Explicitness:** Direct statements ("I prefer X") scored higher

```typescript
// confidence: 0.95 → importance: 10
// confidence: 0.85 → importance: 9
// confidence: 0.75 → importance: 8
```

### B. Tag Extraction

Automatically detects and tags:

- **Tech keywords:** javascript, python, react, nextjs, etc.
- **Preference keywords:** movies, shopping, music, food, sports, travel
- **Brands/Services:** netflix, amazon, youtube, github, etc.

### C. URL Detection

Automatically extracts related URLs from:

- Explicit mentions: "on Netflix" → `https://netflix.com`
- Context: "shopping on Amazon" → `https://amazon.com`

---

## 🔍 New API Endpoints

### 1. **Create Memory with Metadata**

```bash
POST /api/memory/personal
Authorization: Bearer <jwt>

{
  "content": "I prefer Netflix for watching movies",
  "category": "preference",
  "memory_type": "website_preference",
  "importance": 8,
  "tags": ["movies", "streaming"],
  "related_url": "https://netflix.com",
  "confidence": 0.95
}
```

### 2. **Update Memory**

```bash
PATCH /api/memory/personal/:id
Authorization: Bearer <jwt>

{
  "importance": 9,
  "tags": ["movies", "streaming", "entertainment"],
  "is_active": true
}
```

### 3. **Search with Filters**

```bash
POST /api/memory/search
Authorization: Bearer <jwt>

{
  "query": "movies streaming",
  "memory_types": ["website_preference", "preference"],
  "min_importance": 7,
  "tags": ["movies"],
  "limit": 5
}
```

---

## 🚀 Migration Path

### Step 1: Run Database Migration

```sql
-- Run in Supabase SQL Editor
\i migrations/005_agent_mode.sql
```

### Step 2: Deploy Updated Code

All code changes are **backward compatible**. Deploy without breaking existing functionality.

### Step 3: Test Memory Extraction

```bash
# Send test message with preference
curl -X POST http://localhost:8787/api/chat \
  -H "Authorization: Bearer <jwt>" \
  -H "Content-Type: application/json" \
  -d '{
    "messages": [
      {"role": "user", "content": "Remember, I prefer Netflix for movies"}
    ]
  }'

# Check memory was saved with metadata
curl -X POST http://localhost:8787/api/memory/search \
  -H "Authorization: Bearer <jwt>" \
  -H "Content-Type: application/json" \
  -d '{
    "query": "netflix movies",
    "memory_types": ["website_preference"]
  }'
```

### Step 4: Test Agent Mode

```bash
# Generate agent plan
curl -X POST http://localhost:8787/api/agent/plan \
  -H "Authorization: Bearer <jwt>" \
  -H "Content-Type: application/json" \
  -d '{
    "task": "Find a good movie to watch tonight",
    "browser_context": {
      "current_url": "https://google.com"
    }
  }'

# Response will include Netflix preference in context
```

---

## 📈 Analytics Queries

### Most Used Memories

```sql
SELECT * FROM get_most_used_memories(
  'user-id-here',
  10  -- top 10
);
```

### Agent Performance

```sql
SELECT * FROM get_agent_analytics(
  'user-id-here',
  '2024-01-01'::timestamp,
  '2024-12-31'::timestamp
);
```

### Website Preferences by User

```sql
SELECT content, importance, tags, access_count
FROM personal_memory
WHERE user_id = 'user-id'
  AND memory_type = 'website_preference'
  AND is_active = true
ORDER BY importance DESC, access_count DESC;
```

---

## 🎯 Key Benefits

1. **Personalization:** Agent knows user's preferred websites/services
2. **Intelligence:** Automatic metadata extraction from conversations
3. **Analytics:** Track which memories are most useful
4. **Backward Compatible:** Existing code continues working
5. **Gradual Enhancement:** Can add metadata incrementally

---

## 🔧 Developer Notes

### Adding New Memory Types

To add a new memory type (e.g., `payment_preference`):

1. **Update enum in migration:**

```sql
ALTER TYPE memory_type_enum ADD VALUE IF NOT EXISTS 'payment_preference';
```

2. **Update TypeScript types:**

```typescript
// src/types.ts
export type MemoryType =
  | "fact"
  | "preference"
  | "website_preference"
  | "payment_preference"; // ✅ Add here
// ...
```

3. **Update extraction logic:**

```typescript
// src/services/memoryExtraction.ts
if (/\bpay|payment|card|bank\b/i.test(contentLower)) {
  memoryType = "payment_preference";
}
```

### Customizing Importance Scoring

```typescript
// In memoryExtraction.ts
const importance = Math.max(
  5, // Minimum importance
  Math.min(10, Math.round((cand.confidence || 0.8) * 10))
);

// Custom boost for website preferences
if (memoryType === "website_preference") {
  importance = Math.min(10, importance + 1);
}
```

---

## 📚 Related Documentation

- **[AGENT_MODE.md](./AGENT_MODE.md)** - Complete agent mode backend guide
- **[AGENT_API_REFERENCE.md](./AGENT_API_REFERENCE.md)** - API endpoint reference
- **[AGENT_FRONTEND_INTEGRATION.md](./AGENT_FRONTEND_INTEGRATION.md)** - Frontend examples
- **[../README.md](../README.md)** - Main backend README

---

## ✅ Summary

✅ **Memory system fully updated** for agent mode  
✅ **Backward compatible** - existing code works unchanged  
✅ **Automatic metadata extraction** from conversations  
✅ **Rich personalization** with website preferences, importance, tags  
✅ **Analytics ready** with access tracking and usage stats  
✅ **Production ready** with comprehensive error handling and logging
