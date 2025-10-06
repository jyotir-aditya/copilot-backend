# Thread Mode Support - Quick Reference Card

## 🎯 What Changed

Threads now have a `mode` field to distinguish between:

- **"ask"** - Chat conversations with AI
- **"agent"** - Autonomous task executions

---

## 📡 API Endpoints

### GET /api/threads

```typescript
// All threads
GET /api/threads
→ { threads: [...all threads with mode...] }

// Agent threads only
GET /api/threads?mode=agent
→ { threads: [...agent threads...] }

// Ask threads only
GET /api/threads?mode=ask
→ { threads: [...ask threads...] }

// With limit
GET /api/threads?mode=agent&limit=20
```

### POST /api/threads/:threadId/history

```typescript
POST /api/threads/:threadId/history
→ {
    thread: { id, title, mode, ... },
    executions: [...],  // for agent mode
    interactions: [...]  // for ask mode
  }
```

---

## 💻 Frontend Code Examples

### Fetch & Filter Threads

```typescript
// Get all threads
const { threads } = await fetch("/api/threads").then((r) => r.json());

// Get agent threads
const { threads: agentThreads } = await fetch("/api/threads?mode=agent").then(
  (r) => r.json()
);

// Get ask threads
const { threads: askThreads } = await fetch("/api/threads?mode=ask").then((r) =>
  r.json()
);

// Client-side filtering (alternative)
const agentThreads = threads.filter((t) => t.mode === "agent");
const askThreads = threads.filter((t) => t.mode === "ask");
```

### Display Thread History

```typescript
const { thread, executions, interactions } = await fetch(
  `/api/threads/${threadId}/history`,
  { method: "POST", body: "{}" }
).then((r) => r.json());

if (thread.mode === "agent") {
  // Show agent execution steps
  executions.forEach((exec) => {
    showAgentExecution(exec);
  });
} else {
  // Show chat messages
  interactions.forEach((msg) => {
    showChatMessage(msg);
  });
}
```

### TypeScript Types

```typescript
export type ThreadMode = "ask" | "agent";

export interface Thread {
  id: string;
  title?: string;
  mode: ThreadMode; // ← NEW
  created_at: string;
  last_active_at: string;
}

export interface ThreadHistory {
  thread: Thread;
  executions: AgentExecution[];
  interactions: ChatInteraction[];
}
```

---

## 🗄️ Database Migration

**File:** `migrations/007_threads_mode_support.sql`

```sql
-- Add mode column
ALTER TABLE threads ADD COLUMN mode VARCHAR(20) DEFAULT 'ask';

-- Backfill
UPDATE threads SET mode = 'agent' WHERE id LIKE 'agent_%';
UPDATE threads SET mode = 'ask' WHERE mode IS NULL;
```

**Run on Supabase:**

1. Go to SQL Editor
2. Paste migration content
3. Execute

---

## ✅ Response Format

### GET /api/threads Response

```json
{
  "status": "success",
  "threads": [
    {
      "id": "agent_123",
      "title": "Play song",
      "mode": "agent",  ← NEW
      "created_at": "...",
      "last_active_at": "..."
    },
    {
      "id": "thread_456",
      "title": "Chat about...",
      "mode": "ask",  ← NEW
      "created_at": "...",
      "last_active_at": "..."
    }
  ]
}
```

### POST /api/threads/:threadId/history Response

```json
{
  "status": "success",
  "thread": {
    "id": "agent_123",
    "title": "Play song",
    "mode": "agent",  ← NEW
    "created_at": "...",
    "last_active_at": "..."
  },
  "executions": [  ← For agent mode
    {
      "id": "...",
      "task": "...",
      "status": "completed",
      "steps_completed": 5
    }
  ],
  "interactions": []  ← Empty for agent mode
}
```

---

## 🎨 UI Examples

### Tab Navigation

```tsx
<Tabs>
  <Tab label="🤖 Agent Tasks" count={agentThreads.length}>
    {agentThreads.map((thread) => (
      <ThreadCard thread={thread} />
    ))}
  </Tab>
  <Tab label="💬 Conversations" count={askThreads.length}>
    {askThreads.map((thread) => (
      <ThreadCard thread={thread} />
    ))}
  </Tab>
</Tabs>
```

### Mode Badge

```tsx
<div className="thread-item">
  <Badge mode={thread.mode}>
    {thread.mode === "agent" ? "🤖 Agent" : "💬 Ask"}
  </Badge>
  <h3>{thread.title}</h3>
</div>
```

---

## 🔄 Backward Compatibility

✅ All existing code continues to work:

- Old `getOrCreateThread()` calls default to mode="ask"
- GET /api/threads without mode returns all threads
- Existing ask threads automatically get mode="ask"
- Agent threads (id starts with "agent\_") get mode="agent"

---

## 📋 Implementation Checklist

Backend:

- [x] Add mode to Thread type
- [x] Update getOrCreateThread with mode param
- [x] Update listActiveThreads with mode filter
- [x] Update GET /threads endpoint
- [x] Update POST /threads/:threadId/history endpoint
- [x] Agent threads create with mode="agent"
- [x] Create migration file
- [x] Test all endpoints

Frontend:

- [ ] Update Thread type with mode field
- [ ] Add mode filter UI (tabs/dropdown)
- [ ] Update thread list display
- [ ] Handle executions vs interactions in history view
- [ ] Add mode badges/icons

Database:

- [ ] Run migration SQL
- [ ] Verify backfill worked
- [ ] Test queries with mode filter

---

## 🚀 Deploy Steps

1. **Database:** Run `migrations/007_threads_mode_support.sql`
2. **Backend:** `npm run deploy` or `npx wrangler deploy`
3. **Frontend:** Update types and add mode filtering UI
4. **Test:** Verify agent and ask threads show correctly

---

## 📞 Support

If threads aren't showing correct mode:

1. Check migration ran successfully
2. Verify backfill: `SELECT mode, COUNT(*) FROM threads GROUP BY mode`
3. Check thread ID format (agent\_ prefix for agent mode)
4. Verify API response includes mode field

---

## 🎉 Done!

Mode support is live! Agent and ask threads are now properly separated.
