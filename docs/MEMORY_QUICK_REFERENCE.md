# Memory System Quick Reference

## 🚀 Quick Start

### Save a Memory with Agent Mode Metadata

```typescript
import { savePersonalMemory } from "./services/memory";

await savePersonalMemory(
  env,
  userId,
  "I prefer Netflix for watching movies",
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

### Search Memories for Agent Task

```typescript
import { searchRelevantMemories } from "./services/agent";

const memories = await searchRelevantMemories(
  env,
  userId,
  "help me watch a movie",
  {
    minImportance: 5,
    memoryTypes: ["website_preference", "preference"],
    limit: 5,
  }
);
```

### Generate Agent Plan

```typescript
import { generateAgentPlan } from "./services/agent";

const { plan, executionId } = await generateAgentPlan(env, {
  userId,
  task: "Find a movie to watch",
  browserContext: {
    currentUrl: "https://google.com",
  },
});
```

---

## 📊 Database Schema Reference

### New Columns in `personal_memory`

| Column              | Type      | Nullable | Default | Description                                             |
| ------------------- | --------- | -------- | ------- | ------------------------------------------------------- |
| `memory_type`       | enum      | Yes      | NULL    | Type: `website_preference`, `fact`, `skill`, etc.       |
| `source`            | varchar   | Yes      | NULL    | Origin: `user_input`, `conversation`, `browser_context` |
| `importance`        | integer   | Yes      | NULL    | Priority 1-10 (10 = critical)                           |
| `tags`              | text[]    | Yes      | NULL    | Keywords: `["movies", "netflix"]`                       |
| `related_thread_id` | uuid      | Yes      | NULL    | Link to conversation                                    |
| `related_url`       | varchar   | Yes      | NULL    | Website: `https://netflix.com`                          |
| `confidence`        | numeric   | Yes      | NULL    | Certainty 0.0-1.0                                       |
| `access_count`      | integer   | Yes      | 0       | Times used in agent plans                               |
| `last_accessed_at`  | timestamp | Yes      | NULL    | Last retrieval time                                     |
| `is_active`         | boolean   | Yes      | TRUE    | Soft delete flag                                        |

### Memory Types Enum

```sql
CREATE TYPE memory_type_enum AS ENUM (
  'fact',
  'preference',
  'skill',
  'code_snippet',
  'travel_data',
  'contact_info',
  'website_preference'
);
```

---

## 🔍 API Quick Reference

### Create Memory

```http
POST /api/memory/personal
Authorization: Bearer <jwt>
Content-Type: application/json

{
  "content": "I prefer Netflix for movies",
  "category": "preference",
  "memory_type": "website_preference",
  "importance": 8,
  "tags": ["movies", "streaming"],
  "related_url": "https://netflix.com"
}
```

### Search Memories

```http
POST /api/memory/search
Authorization: Bearer <jwt>
Content-Type: application/json

{
  "query": "movies streaming",
  "memory_types": ["website_preference"],
  "min_importance": 7,
  "tags": ["movies"],
  "limit": 5
}
```

### Update Memory

```http
PATCH /api/memory/personal/:id
Authorization: Bearer <jwt>
Content-Type: application/json

{
  "importance": 9,
  "tags": ["movies", "streaming", "entertainment"],
  "is_active": true
}
```

### Generate Agent Plan

```http
POST /api/agent/plan
Authorization: Bearer <jwt>
Content-Type: application/json

{
  "task": "Find a movie to watch",
  "browser_context": {
    "current_url": "https://google.com",
    "page_title": "Google"
  }
}
```

### Get Agent Analytics

```http
GET /api/agent/analytics?from=2024-01-01&to=2024-12-31
Authorization: Bearer <jwt>
```

---

## 🎯 Common Patterns

### Pattern 1: Extract and Save Website Preference

```typescript
// Detect website preference in user message
const message = "I prefer Netflix for watching movies";

if (/prefer .+ for .+/.test(message)) {
  const memoryType = /website|site|app|platform/i.test(message)
    ? "website_preference"
    : "preference";

  await savePersonalMemory(env, userId, message, "preference", {
    memory_type: memoryType,
    importance: 8,
    source: "user_input",
  });
}
```

### Pattern 2: Retrieve and Use in Agent Plan

```typescript
// 1. Search relevant memories
const memories = await searchRelevantMemories(env, userId, task, {
  memoryTypes: ["website_preference", "preference"],
  minImportance: 5,
});

// 2. Format for LLM prompt
const memoryContext = memories
  .map((m) => `- ${m.content} (importance: ${m.importance})`)
  .join("\n");

// 3. Generate plan with context
const prompt = `
Task: ${task}

User Preferences:
${memoryContext}

Generate a plan...
`;
```

### Pattern 3: Update Access Analytics

```typescript
// After using memory in agent plan
await env.DB.prepare(
  `
  UPDATE personal_memory
  SET access_count = access_count + 1,
      last_accessed_at = NOW()
  WHERE id = ANY($1)
`
)
  .bind(memoryIdsUsed)
  .run();
```

### Pattern 4: Infer Metadata from Content

```typescript
function inferMemoryMetadata(content: string) {
  const lower = content.toLowerCase();

  // Memory type
  let memoryType = "fact";
  if (/prefer|like|love|favorite/.test(lower)) {
    memoryType = /website|site|app|netflix|amazon|youtube/.test(lower)
      ? "website_preference"
      : "preference";
  } else if (/code|function|class|API/.test(lower)) {
    memoryType = "code_snippet";
  } else if (/know|expert|skilled/.test(lower)) {
    memoryType = "skill";
  }

  // Tags
  const tags = [];
  const techKeywords = ["javascript", "react", "python", "nodejs"];
  const prefKeywords = ["movies", "shopping", "music", "travel"];

  [...techKeywords, ...prefKeywords].forEach((keyword) => {
    if (new RegExp(`\\b${keyword}\\b`, "i").test(lower)) {
      tags.push(keyword);
    }
  });

  // URL
  let relatedUrl;
  const urlMatch = lower.match(/\b(netflix|amazon|youtube|github)\b/);
  if (urlMatch) {
    relatedUrl = `https://${urlMatch[0]}.com`;
  }

  return { memoryType, tags, relatedUrl };
}
```

---

## 🔧 Useful SQL Queries

### Get Top 10 Most Used Memories

```sql
SELECT content, memory_type, importance, access_count, last_accessed_at
FROM personal_memory
WHERE user_id = 'user-id'
  AND is_active = true
ORDER BY access_count DESC, importance DESC
LIMIT 10;
```

### Get Website Preferences

```sql
SELECT content, tags, related_url, importance
FROM personal_memory
WHERE user_id = 'user-id'
  AND memory_type = 'website_preference'
  AND is_active = true
ORDER BY importance DESC, access_count DESC;
```

### Get Memories by Tag

```sql
SELECT content, memory_type, importance, tags
FROM personal_memory
WHERE user_id = 'user-id'
  AND 'movies' = ANY(tags)
  AND is_active = true
ORDER BY importance DESC;
```

### Agent Execution Success Rate

```sql
SELECT
  COUNT(*) as total_executions,
  SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) as successful,
  ROUND(100.0 * SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) / COUNT(*), 2) as success_rate,
  AVG(cost)::numeric(10,4) as avg_cost
FROM agent_executions
WHERE user_id = 'user-id'
  AND created_at >= NOW() - INTERVAL '30 days';
```

### Most Valuable Memories (used in successful executions)

```sql
SELECT
  pm.content,
  pm.memory_type,
  pm.importance,
  pm.access_count,
  COUNT(ae.id) as used_in_successful_executions
FROM personal_memory pm
JOIN agent_executions ae ON pm.id = ANY(ae.memory_ids_used)
WHERE pm.user_id = 'user-id'
  AND ae.status = 'completed'
  AND pm.is_active = true
GROUP BY pm.id
ORDER BY used_in_successful_executions DESC, pm.importance DESC
LIMIT 10;
```

---

## ⚡ Performance Tips

### 1. Use Importance Filters

```typescript
// ❌ Retrieves all memories (slow)
const memories = await searchRelevantMemories(env, userId, task);

// ✅ Only important ones (fast)
const memories = await searchRelevantMemories(env, userId, task, {
  minImportance: 6, // Only 6+ importance
});
```

### 2. Limit Results

```typescript
// ❌ Returns many results (token-heavy)
const memories = await searchRelevantMemories(env, userId, task, {
  limit: 50,
});

// ✅ Top 5 most relevant (efficient)
const memories = await searchRelevantMemories(env, userId, task, {
  limit: 5,
});
```

### 3. Filter by Memory Type

```typescript
// ❌ All memory types
const memories = await searchRelevantMemories(env, userId, task);

// ✅ Only website preferences
const memories = await searchRelevantMemories(env, userId, task, {
  memoryTypes: ["website_preference"],
});
```

### 4. Cache Frequently Used Memories

```typescript
// Cache user's top preferences in KV
const cacheKey = `mem:prefs:${userId}`;
let preferences = await env.KV.get(cacheKey, "json");

if (!preferences) {
  preferences = await env.DB.prepare(
    `
    SELECT content, memory_type, importance, tags
    FROM personal_memory
    WHERE user_id = $1
      AND memory_type = 'website_preference'
      AND importance >= 7
      AND is_active = true
    ORDER BY importance DESC
    LIMIT 10
  `
  )
    .bind(userId)
    .all();

  await env.KV.put(cacheKey, JSON.stringify(preferences), {
    expirationTtl: 3600, // 1 hour
  });
}
```

---

## 🐛 Debugging

### Enable Debug Logs

```bash
# In wrangler.jsonc
{
  "vars": {
    "MEMORY_EXTRACTION_DEBUG": "true"
  }
}
```

### Check Memory Extraction

```typescript
console.log("mem.extract", {
  userId,
  candidates: candidates.length,
  saved: saved,
  recentMessages: recentUserMessages.slice(-2),
});
```

### Validate Memory Metadata

```typescript
const memory = await env.DB.prepare(
  `
  SELECT * FROM personal_memory WHERE id = $1
`
)
  .bind(memoryId)
  .first();

console.log("mem.metadata", {
  id: memory.id,
  memory_type: memory.memory_type,
  importance: memory.importance,
  tags: memory.tags,
  access_count: memory.access_count,
});
```

### Test Agent Plan Generation

```bash
curl -X POST http://localhost:8787/api/agent/plan \
  -H "Authorization: Bearer <jwt>" \
  -H "Content-Type: application/json" \
  -d '{
    "task": "Find a movie to watch",
    "browser_context": {
      "current_url": "https://google.com"
    }
  }' | jq
```

---

## 📚 Related Files

| File                               | Purpose                                             |
| ---------------------------------- | --------------------------------------------------- |
| `src/services/memory.ts`           | Core memory functions (savePersonalMemory, etc.)    |
| `src/services/memoryExtraction.ts` | LLM-based memory extraction with metadata inference |
| `src/services/agent.ts`            | Agent planning with memory retrieval                |
| `src/routes/memory.ts`             | Memory API endpoints                                |
| `src/routes/agent.ts`              | Agent API endpoints                                 |
| `migrations/005_agent_mode.sql`    | Database schema for agent mode                      |
| `src/types.ts`                     | TypeScript types for memories and agent plans       |
| `src/schemas/agent.ts`             | Zod validation schemas                              |

---

## 🎓 Learning Path

1. **Start:** Read `docs/MEMORY_AGENT_INTEGRATION.md` for overview
2. **Schema:** Review `migrations/005_agent_mode.sql` for database structure
3. **Code:** Study `src/services/memory.ts` → `savePersonalMemory()` function
4. **Extraction:** Examine `src/services/memoryExtraction.ts` → metadata inference
5. **Agent:** Explore `src/services/agent.ts` → plan generation
6. **API:** Test endpoints with curl or Postman
7. **Flow:** Follow `docs/MEMORY_FLOW_DIAGRAM.md` for complete data flow

---

## ✅ Checklist: Add New Memory Type

- [ ] Add to `memory_type_enum` in migration
- [ ] Update TypeScript type in `src/types.ts`
- [ ] Add detection logic in `memoryExtraction.ts`
- [ ] Update validation schema in `src/schemas/agent.ts`
- [ ] Test extraction with sample messages
- [ ] Test agent retrieval with filters
- [ ] Update documentation

---

## 🆘 Troubleshooting

### Memory Not Saving

**Check:**

1. Is extraction enabled? (`GEMINI_API_KEY` set?)
2. Daily cap reached? (check `mem:cap:${userId}:${date}` in KV)
3. Content passes heuristics? (length, first-person, etc.)
4. Similar memory already exists? (similarity > 0.9)

### Agent Not Using Memory

**Check:**

1. Memory `is_active = true`?
2. Importance >= filter threshold?
3. Memory type included in search?
4. Vector similarity sufficient? (> 0.7)
5. Embedding generated correctly?

### Metadata Not Populating

**Check:**

1. Using enhanced `savePersonalMemory()` with options?
2. Detection keywords present in content?
3. Tags array properly formatted?
4. URL pattern matching correctly?

---

## 📞 Support

- **Documentation:** `docs/MEMORY_AGENT_INTEGRATION.md`
- **Flow Diagram:** `docs/MEMORY_FLOW_DIAGRAM.md`
- **API Reference:** `docs/AGENT_API_REFERENCE.md`
- **Backend Guide:** `docs/AGENT_MODE.md`
