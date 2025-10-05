# Memory System Flow - Agent Mode Integration

## Complete Data Flow Diagram

```
┌─────────────────────────────────────────────────────────────────────┐
│                         USER INTERACTION                             │
└────────────────────┬────────────────────────────────────────────────┘
                     │
                     ▼
┌─────────────────────────────────────────────────────────────────────┐
│  USER INPUT                                                          │
│  "Remember, I prefer Netflix for watching movies"                   │
└────────────────────┬────────────────────────────────────────────────┘
                     │
                     ▼
┌─────────────────────────────────────────────────────────────────────┐
│  MEMORY EXTRACTION (memoryExtraction.ts)                            │
│                                                                      │
│  1. LLM extracts memory candidates                                  │
│  2. Heuristic validation                                            │
│  3. Canonicalization                                                │
│  4. ✨ NEW: Infer metadata                                          │
│     • memory_type: "website_preference"                             │
│     • importance: 8 (based on confidence)                           │
│     • tags: ["movies", "streaming", "netflix"]                      │
│     • related_url: "https://netflix.com"                            │
└────────────────────┬────────────────────────────────────────────────┘
                     │
                     ▼
┌─────────────────────────────────────────────────────────────────────┐
│  SAVE MEMORY (savePersonalMemory in memory.ts)                      │
│                                                                      │
│  savePersonalMemory(env, userId, content, category, {               │
│    memory_type: "website_preference",                               │
│    source: "user_input",                                            │
│    importance: 8,                                                   │
│    tags: ["movies", "streaming", "netflix"],                        │
│    related_url: "https://netflix.com",                              │
│    confidence: 0.95                                                 │
│  })                                                                 │
│                                                                      │
│  • Check similarity with existing memories (>0.9)                   │
│  • Update if exists, insert if new                                  │
│  • Generate embedding with Voyage AI                                │
└────────────────────┬────────────────────────────────────────────────┘
                     │
                     ▼
┌─────────────────────────────────────────────────────────────────────┐
│  DATABASE (personal_memory table)                                   │
│                                                                      │
│  id              │ uuid                                             │
│  user_id         │ uuid                                             │
│  content         │ "I prefer Netflix for watching movies"          │
│  category        │ "preference"                                     │
│  embedding       │ [0.123, -0.456, ...]                            │
│  ──────────────────────────────────────────────────────────────    │
│  ✨ NEW COLUMNS:                                                    │
│  memory_type     │ "website_preference"                            │
│  source          │ "user_input"                                     │
│  importance      │ 8                                                │
│  tags            │ ["movies", "streaming", "netflix"]              │
│  related_url     │ "https://netflix.com"                           │
│  confidence      │ 0.95                                             │
│  access_count    │ 0                                                │
│  last_accessed_at│ null                                             │
│  is_active       │ true                                             │
└────────────────────┬────────────────────────────────────────────────┘
                     │
                     │
                     │ (Later...)
                     │
                     ▼
┌─────────────────────────────────────────────────────────────────────┐
│  USER TASK (Agent Mode)                                             │
│  "Find a movie to watch"                                            │
└────────────────────┬────────────────────────────────────────────────┘
                     │
                     ▼
┌─────────────────────────────────────────────────────────────────────┐
│  AGENT PLAN GENERATION (agent.ts)                                   │
│                                                                      │
│  1. Generate embedding for task                                     │
│  2. Search relevant memories:                                       │
│     • Vector similarity (task <-> memory embeddings)                │
│     • Filter by memory_type: ["website_preference"]                 │
│     • Filter by importance >= 5                                     │
│     • Filter by tags if provided                                    │
│                                                                      │
│  3. Query database:                                                 │
│     SELECT * FROM get_relevant_memories_for_task(                   │
│       'user-id',                                                    │
│       [embedding],                                                  │
│       5,  -- limit                                                  │
│       0.7 -- similarity threshold                                   │
│     )                                                               │
│     WHERE memory_type = 'website_preference'                        │
│       AND importance >= 5                                           │
│       AND is_active = true                                          │
└────────────────────┬────────────────────────────────────────────────┘
                     │
                     ▼
┌─────────────────────────────────────────────────────────────────────┐
│  RETRIEVED MEMORIES                                                 │
│                                                                      │
│  [                                                                  │
│    {                                                                │
│      content: "I prefer Netflix for watching movies",              │
│      memory_type: "website_preference",                            │
│      importance: 8,                                                 │
│      tags: ["movies", "streaming", "netflix"],                     │
│      related_url: "https://netflix.com",                           │
│      similarity: 0.94                                               │
│    }                                                                │
│  ]                                                                  │
└────────────────────┬────────────────────────────────────────────────┘
                     │
                     ▼
┌─────────────────────────────────────────────────────────────────────┐
│  LLM PLAN GENERATION (Gemini/OpenAI)                                │
│                                                                      │
│  Prompt includes:                                                   │
│  • Task: "Find a movie to watch"                                    │
│  • User Preferences: { movies: "netflix.com" }                      │
│  • Relevant Memories:                                               │
│    - "I prefer Netflix for watching movies" (importance: 8)         │
│  • Browser Context: { current_url: "..." }                          │
│                                                                      │
│  LLM generates plan considering user's preference:                  │
│  Step 1: Navigate to netflix.com (user's preferred site)            │
│  Step 2: Browse movie categories                                    │
│  Step 3: Present recommendations                                    │
└────────────────────┬────────────────────────────────────────────────┘
                     │
                     ▼
┌─────────────────────────────────────────────────────────────────────┐
│  AGENT RESPONSE                                                     │
│                                                                      │
│  {                                                                  │
│    "plan": {                                                        │
│      "reasoning": "User prefers Netflix for movies (importance: 8)",│
│      "steps": [                                                     │
│        {                                                            │
│          "step": 1,                                                 │
│          "action": "Navigate to Netflix",                           │
│          "tool": "navigate",                                        │
│          "parameters": { "url": "https://netflix.com" },            │
│          "reasoning": "Using user's preferred movie website"        │
│        }                                                            │
│      ],                                                             │
│      "userContextUsed": [                                           │
│        "website_preferences.movies",                                │
│        "memory: I prefer Netflix for watching movies"               │
│      ]                                                              │
│    },                                                               │
│    "execution_id": "exec-123"                                       │
│  }                                                                  │
└────────────────────┬────────────────────────────────────────────────┘
                     │
                     ▼
┌─────────────────────────────────────────────────────────────────────┐
│  UPDATE MEMORY ANALYTICS                                            │
│                                                                      │
│  UPDATE personal_memory                                             │
│  SET access_count = access_count + 1,                               │
│      last_accessed_at = NOW()                                       │
│  WHERE content = 'I prefer Netflix for watching movies'             │
│                                                                      │
│  INSERT INTO agent_executions (...)                                 │
│  VALUES (                                                           │
│    execution_id: "exec-123",                                        │
│    task_description: "Find a movie to watch",                       │
│    memory_ids_used: ["mem-456"],                                    │
│    status: "completed",                                             │
│    ...                                                              │
│  )                                                                  │
└─────────────────────────────────────────────────────────────────────┘
```

---

## Key Integration Points

### 1. **Memory Extraction → Database**

- **File:** `src/services/memoryExtraction.ts` (line 1361+)
- **Enhancement:** Automatically infer `memory_type`, `importance`, `tags`, `related_url`
- **Trigger:** After every chat interaction with memory signals

### 2. **Database → Agent Planning**

- **File:** `src/services/agent.ts`
- **Function:** `searchRelevantMemories()`
- **Enhancement:** Use `memory_type`, `importance` filters for better retrieval

### 3. **Agent Execution → Memory Analytics**

- **Tables:** `agent_executions` ↔ `personal_memory`
- **Enhancement:** Track which memories are most useful via `access_count`

---

## Memory Type Classification

```
┌─────────────────────┬──────────────────────────────────────────────┐
│ Memory Type         │ Auto-Detection Criteria                      │
├─────────────────────┼──────────────────────────────────────────────┤
│ website_preference  │ • Contains: website, site, app, platform    │
│                     │ • Mentions: netflix, amazon, youtube, etc.  │
│                     │ • Pattern: "prefer X for Y"                 │
├─────────────────────┼──────────────────────────────────────────────┤
│ preference          │ • Category: "preference"                     │
│                     │ • Keywords: like, love, enjoy, favorite     │
│                     │ • Not website-specific                       │
├─────────────────────┼──────────────────────────────────────────────┤
│ skill               │ • Keywords: know, expert, skilled           │
│                     │ • Tech mentions: programming languages      │
│                     │ • Pattern: "experienced with X"             │
├─────────────────────┼──────────────────────────────────────────────┤
│ code_snippet        │ • Keywords: code, function, class, API      │
│                     │ • Programming context                        │
├─────────────────────┼──────────────────────────────────────────────┤
│ fact                │ • Category: "fact"                           │
│                     │ • Statements about user (name, location)    │
│                     │ • Work/study information                     │
├─────────────────────┼──────────────────────────────────────────────┤
│ contact_info        │ • Email, phone, social media                │
├─────────────────────┼──────────────────────────────────────────────┤
│ travel_data         │ • Travel plans, destinations                │
└─────────────────────┴──────────────────────────────────────────────┘
```

---

## Importance Scoring Logic

```typescript
function calculateImportance(candidate: ExtractionCandidate): number {
  // Base importance from confidence (0.8 → 8, 0.95 → 10)
  let importance = Math.max(
    5,
    Math.min(10, Math.round(candidate.confidence * 10))
  );

  // Boost website preferences
  if (candidate.memory_type === "website_preference") {
    importance = Math.min(10, importance + 1);
  }

  // Boost explicit user statements
  if (candidate.sourceMatched) {
    // User said "remember this"
    importance = Math.min(10, importance + 1);
  }

  // Boost high-confidence extractions
  if (candidate.confidence >= 0.9) {
    importance = Math.min(10, importance + 1);
  }

  return importance;
}
```

---

## Tag Extraction Examples

```typescript
Input: "I prefer Netflix for watching movies"
Tags: ["movies", "streaming", "netflix"]
      └─────┬──────┘ └───┬────┘  └───┬───┘
         Category     Activity    Brand

Input: "I'm experienced with React and TypeScript"
Tags: ["react", "typescript"]
      └──┬──┘ └─────┬──────┘
      Tech     Tech

Input: "I shop on Amazon for electronics"
Tags: ["shopping", "amazon"]
      └───┬────┘ └───┬──┘
     Activity   Brand
```

---

## Database Functions

### 1. `get_relevant_memories_for_task()`

- **Purpose:** Retrieve memories relevant to agent task
- **Filters:** Vector similarity + importance + memory_type + is_active
- **Returns:** Ranked memories with similarity scores

### 2. `get_most_used_memories()`

- **Purpose:** Analytics - which memories are used most
- **Orders by:** access_count DESC, last_accessed_at DESC
- **Use case:** Identify key user preferences

### 3. `get_agent_analytics()`

- **Purpose:** Agent performance metrics
- **Returns:** Success rate, avg cost, memory usage stats
- **Use case:** Dashboard analytics

---

## API Flow Example

### Store Preference

```bash
POST /api/chat
{
  "messages": [
    {"role": "user", "content": "Remember, I prefer Netflix for movies"}
  ]
}

# Response: Chat response
# Side effect: Memory saved with metadata
```

### Query Memories

```bash
POST /api/memory/search
{
  "query": "movies streaming",
  "memory_types": ["website_preference"],
  "min_importance": 7
}

# Response:
{
  "results": [
    {
      "content": "I prefer Netflix for watching movies",
      "memory_type": "website_preference",
      "importance": 8,
      "tags": ["movies", "streaming", "netflix"],
      "similarity": 0.94
    }
  ]
}
```

### Generate Plan

```bash
POST /api/agent/plan
{
  "task": "Find a movie to watch"
}

# Response:
{
  "plan": {
    "steps": [
      {
        "action": "Navigate to Netflix",
        "url": "https://netflix.com",
        "reasoning": "User prefers Netflix (importance: 8)"
      }
    ]
  }
}
```

---

## Backward Compatibility

### Old Code (Still Works)

```typescript
// Without metadata
await savePersonalMemory(env, userId, "I like pizza", "preference");

// Stored as:
{
  content: "I like pizza",
  category: "preference",
  memory_type: null,        // ← Nullable
  importance: null,         // ← Nullable
  tags: null,               // ← Nullable
  // ... other columns null
}
```

### New Code (Enhanced)

```typescript
// With metadata
await savePersonalMemory(env, userId, "I prefer Netflix for movies", "preference", {
  memory_type: "website_preference",
  importance: 8,
  tags: ["movies", "streaming"]
});

// Stored as:
{
  content: "I prefer Netflix for movies",
  category: "preference",
  memory_type: "website_preference",  // ← Populated
  importance: 8,                       // ← Populated
  tags: ["movies", "streaming"],      // ← Populated
  // ...
}
```

Both work correctly! The system is fully backward compatible.
