# Threads API with Mode Support - Request/Response Format

## Overview

Updated threads API to support `mode` field for distinguishing between "ask" (chat) and "agent" execution threads.

---

## Database Schema Update

### Add `mode` column to threads table:

```sql
-- Add mode column to threads table
ALTER TABLE threads ADD COLUMN IF NOT EXISTS mode VARCHAR(20) DEFAULT 'ask' CHECK (mode IN ('ask', 'agent'));

-- Create index for faster filtering
CREATE INDEX IF NOT EXISTS idx_threads_mode ON threads(mode);
CREATE INDEX IF NOT EXISTS idx_threads_user_mode ON threads(user_id, mode);
```

---

## API Endpoints

### 1. GET /api/threads

Get all active threads for the user.

#### Request

```http
GET /api/threads
Authorization: Bearer <jwt_token>
```

#### Query Parameters (Optional)

```typescript
{
  mode?: "ask" | "agent"  // Filter by mode (optional)
  limit?: number          // Max threads to return (default: 100)
}
```

#### Response

```json
{
  "status": "success",
  "threads": [
    {
      "id": "agent_1759742753172_3zl19rohd",
      "user_id": "e3756b88-b99e-4aaf-aad2-c6bbeadd6161",
      "title": "Play Kun Faya Kun on YouTube",
      "mode": "agent",
      "created_at": "2025-10-06T10:30:00Z",
      "last_active_at": "2025-10-06T10:35:00Z",
      "archived_at": null
    },
    {
      "id": "thread_1759668711289_w936y7mh2",
      "user_id": "e3756b88-b99e-4aaf-aad2-c6bbeadd6161",
      "title": "How to learn TypeScript?",
      "mode": "ask",
      "created_at": "2025-10-06T08:15:00Z",
      "last_active_at": "2025-10-06T08:20:00Z",
      "archived_at": null
    }
  ]
}
```

#### TypeScript Type

```typescript
interface ThreadsResponse {
  status: "success";
  threads: Array<{
    id: string;
    user_id: string;
    title?: string;
    mode: "ask" | "agent";
    created_at: string;
    last_active_at: string;
    archived_at: string | null;
  }>;
}
```

---

### 2. GET /api/threads (with mode filter)

#### Request - Filter Agent Threads Only

```http
GET /api/threads?mode=agent
Authorization: Bearer <jwt_token>
```

#### Response

```json
{
  "status": "success",
  "threads": [
    {
      "id": "agent_1759742753172_3zl19rohd",
      "user_id": "e3756b88-b99e-4aaf-aad2-c6bbeadd6161",
      "title": "Play Kun Faya Kun on YouTube",
      "mode": "agent",
      "created_at": "2025-10-06T10:30:00Z",
      "last_active_at": "2025-10-06T10:35:00Z",
      "archived_at": null
    }
  ]
}
```

#### Request - Filter Ask Threads Only

```http
GET /api/threads?mode=ask
Authorization: Bearer <jwt_token>
```

#### Response

```json
{
  "status": "success",
  "threads": [
    {
      "id": "thread_1759668711289_w936y7mh2",
      "user_id": "e3756b88-b99e-4aaf-aad2-c6bbeadd6161",
      "title": "How to learn TypeScript?",
      "mode": "ask",
      "created_at": "2025-10-06T08:15:00Z",
      "last_active_at": "2025-10-06T08:20:00Z",
      "archived_at": null
    }
  ]
}
```

---

### 3. GET /api/threads/:threadId/history

Get thread history with interactions or agent executions based on mode.

#### Request

```http
GET /api/threads/agent_1759742753172_3zl19rohd/history
Authorization: Bearer <jwt_token>
```

#### Response - Agent Mode Thread

```json
{
  "status": "success",
  "thread": {
    "id": "agent_1759742753172_3zl19rohd",
    "title": "Play Kun Faya Kun on YouTube",
    "mode": "agent",
    "created_at": "2025-10-06T10:30:00Z",
    "last_active_at": "2025-10-06T10:35:00Z"
  },
  "executions": [
    {
      "id": "d6d71d65-0a90-457b-becc-c7005757b29a",
      "task": "Play Kun Faya Kun on YouTube",
      "plan": {
        "actions": [
          {
            "type": "type",
            "intent": "Search for song",
            "parameters": { "text": "kun faya kun", "target": "search box" }
          }
        ]
      },
      "status": "completed",
      "steps_completed": 5,
      "steps_failed": 0,
      "duration_ms": 12500,
      "llm_tokens_used": 1250,
      "started_at": "2025-10-06T10:30:00Z",
      "completed_at": "2025-10-06T10:30:12Z"
    }
  ],
  "interactions": []
}
```

#### Response - Ask Mode Thread

```json
{
  "status": "success",
  "thread": {
    "id": "thread_1759668711289_w936y7mh2",
    "title": "How to learn TypeScript?",
    "mode": "ask",
    "created_at": "2025-10-06T08:15:00Z",
    "last_active_at": "2025-10-06T08:20:00Z"
  },
  "executions": [],
  "interactions": [
    {
      "id": "int_123",
      "role": "user",
      "content": "How to learn TypeScript?",
      "created_at": "2025-10-06T08:15:00Z"
    },
    {
      "id": "int_124",
      "role": "assistant",
      "content": "Here are the best ways to learn TypeScript...",
      "created_at": "2025-10-06T08:15:05Z"
    }
  ]
}
```

#### TypeScript Type

```typescript
interface ThreadHistoryResponse {
  status: "success";
  thread: {
    id: string;
    title?: string;
    mode: "ask" | "agent";
    created_at: string;
    last_active_at: string;
  };
  executions: Array<{
    id: string;
    task: string;
    plan: any;
    status: string;
    steps_completed: number;
    steps_failed: number;
    duration_ms: number;
    llm_tokens_used: number;
    started_at: string;
    completed_at: string;
  }>;
  interactions: Array<{
    id: string;
    role: "user" | "assistant" | "system";
    content: string;
    created_at: string;
  }>;
}
```

---

### 4. POST /api/agent/execution-plan

Create agent execution (automatically creates thread with mode="agent").

#### Request

```json
{
  "task": "Play Kun Faya Kun on YouTube",
  "browserState": "On YouTube homepage...",
  "threadId": null
}
```

#### Response

```json
{
  "success": true,
  "plan": {
    "actions": [...]
  },
  "executionId": "d6d71d65-0a90-457b-becc-c7005757b29a",
  "threadId": "agent_1759742753172_3zl19rohd",
  "tokensUsed": 1250
}
```

**Note**: Thread created with `mode="agent"` automatically.

---

### 5. POST /api/memory/query/stream

Create chat interaction (automatically creates thread with mode="ask").

#### Request

```json
{
  "query": "How to learn TypeScript?",
  "threadId": null
}
```

#### Response

```
(SSE stream)
```

**Note**: Thread created with `mode="ask"` automatically.

---

## Frontend Integration Guide

### 1. Fetch All Threads

```typescript
const response = await fetch("/api/threads", {
  headers: { Authorization: `Bearer ${token}` },
});
const { threads } = await response.json();

// Group by mode
const agentThreads = threads.filter((t) => t.mode === "agent");
const askThreads = threads.filter((t) => t.mode === "ask");
```

### 2. Fetch Agent Threads Only

```typescript
const response = await fetch("/api/threads?mode=agent", {
  headers: { Authorization: `Bearer ${token}` },
});
const { threads: agentThreads } = await response.json();
```

### 3. Fetch Ask Threads Only

```typescript
const response = await fetch("/api/threads?mode=ask", {
  headers: { Authorization: `Bearer ${token}` },
});
const { threads: askThreads } = await response.json();
```

### 4. Display Thread History

```typescript
const response = await fetch(`/api/threads/${threadId}/history`, {
  headers: { Authorization: `Bearer ${token}` },
});
const { thread, executions, interactions } = await response.json();

if (thread.mode === "agent") {
  // Display agent executions
  executions.forEach((exec) => {
    console.log(`Task: ${exec.task}`);
    console.log(`Status: ${exec.status}`);
    console.log(`Duration: ${exec.duration_ms}ms`);
  });
} else {
  // Display chat interactions
  interactions.forEach((msg) => {
    console.log(`${msg.role}: ${msg.content}`);
  });
}
```

### 5. TypeScript Types for Frontend

```typescript
export type ThreadMode = "ask" | "agent";

export interface Thread {
  id: string;
  user_id: string;
  title?: string;
  mode: ThreadMode;
  created_at: string;
  last_active_at: string;
  archived_at: string | null;
}

export interface AgentExecution {
  id: string;
  task: string;
  plan: any;
  status: "planning" | "executing" | "completed" | "failed" | "cancelled";
  steps_completed: number;
  steps_failed: number;
  duration_ms: number;
  llm_tokens_used: number;
  started_at: string;
  completed_at: string;
  error_message?: string;
}

export interface ChatInteraction {
  id: string;
  role: "user" | "assistant" | "system";
  content: string;
  created_at: string;
}

export interface ThreadHistory {
  thread: Thread;
  executions: AgentExecution[];
  interactions: ChatInteraction[];
}
```

---

## UI Examples

### Thread List with Mode Badges

```typescript
{
  threads.map((thread) => (
    <div key={thread.id} className="thread-item">
      <span className={`badge badge-${thread.mode}`}>
        {thread.mode === "agent" ? "🤖 Agent" : "💬 Ask"}
      </span>
      <h3>{thread.title}</h3>
      <p>{new Date(thread.last_active_at).toLocaleString()}</p>
    </div>
  ));
}
```

### Separate Tabs

```typescript
<Tabs>
  <Tab label="Agent Tasks">
    {agentThreads.map((thread) => (
      <ThreadItem thread={thread} />
    ))}
  </Tab>
  <Tab label="Chat History">
    {askThreads.map((thread) => (
      <ThreadItem thread={thread} />
    ))}
  </Tab>
</Tabs>
```

---

## Migration Required

### Step 1: Add `mode` column to threads table

```sql
ALTER TABLE threads ADD COLUMN IF NOT EXISTS mode VARCHAR(20) DEFAULT 'ask' CHECK (mode IN ('ask', 'agent'));
CREATE INDEX IF NOT EXISTS idx_threads_mode ON threads(mode);
```

### Step 2: Backfill existing threads

```sql
-- Mark agent threads (threads starting with 'agent_')
UPDATE threads SET mode = 'agent' WHERE id LIKE 'agent_%';

-- All others are ask mode (already 'ask' by default)
UPDATE threads SET mode = 'ask' WHERE mode IS NULL OR mode = 'ask';
```

---

## Summary

### What Changed:

1. ✅ Threads now have a `mode` field ("ask" | "agent")
2. ✅ GET /api/threads returns mode in response
3. ✅ GET /api/threads?mode=agent filters agent threads
4. ✅ GET /api/threads/:threadId/history returns executions for agent threads, interactions for ask threads
5. ✅ Thread creation automatically sets correct mode

### Frontend Tasks:

1. Update Thread type to include `mode: "ask" | "agent"`
2. Update thread list to display mode badge/filter
3. Update thread history view to handle both executions and interactions
4. Optional: Add mode filter dropdown/tabs

### Backend Tasks:

1. Run migration to add `mode` column
2. Update Thread interface in types.ts
3. Update getOrCreateThread to accept mode parameter
4. Update listActiveThreads to support mode filtering
5. Update thread history endpoint to return executions or interactions based on mode
