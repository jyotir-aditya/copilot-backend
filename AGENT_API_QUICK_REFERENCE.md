# Agent Execution API - Quick Reference

## Endpoints

### 1. POST /api/agent/execution-plan

Generate execution plan with full tracking.

**Request**:

```json
{
  "task": "Play Kun Faya Kun on YouTube",
  "browserState": "On YouTube homepage...",
  "threadId": "agent_123_abc", // Optional
  "executionHistory": "Previous attempts...", // Optional
  "metrics": {
    // Optional
    "toolCalls": 5,
    "errors": 2,
    "errorRate": 40
  }
}
```

**Response**:

```json
{
  "success": true,
  "plan": {
    "userTask": "...",
    "stepByStepReasoning": "...",
    "actions": [...],
    "taskComplete": false
  },
  "executionId": "uuid",
  "threadId": "agent_123_abc",
  "tokensUsed": 1250
}
```

**Rate Limits**:

- ❌ 429 if daily_requests exceeded
- ❌ 429 if daily_tokens exceeded
- ❌ 429 if max_tokens_per_request exceeded

---

### 2. PUT /api/agent/execution/:executionId

Update execution status.

**Request**:

```json
{
  "status": "completed",
  "stepsCompleted": 5,
  "stepsFailed": 0,
  "errorMessage": "Optional error if failed"
}
```

**Response**:

```json
{
  "success": true
}
```

---

### 3. GET /api/agent/executions?threadId=...

Get execution history.

**Response**:

```json
{
  "success": true,
  "executions": [
    {
      "id": "uuid",
      "task": "Play song",
      "status": "completed",
      "plan": {...},
      "steps_completed": 5,
      "steps_failed": 0,
      "duration_ms": 12500,
      "llm_tokens_used": 1250,
      "started_at": "2024-01-01T00:00:00Z",
      "completed_at": "2024-01-01T00:00:12Z"
    }
  ]
}
```

---

## Status Lifecycle

```
planning → executing → completed
                    ↘ failed
                    ↘ cancelled
```

**Statuses**:

- `planning`: LLM is generating the plan
- `executing`: Frontend is executing actions
- `completed`: Task finished successfully
- `failed`: Task failed with error
- `cancelled`: User cancelled the task

---

## Database Schema

```sql
agent_executions (
  id: uuid PRIMARY KEY,
  user_id: uuid REFERENCES users,
  thread_id: text REFERENCES threads,
  task: text NOT NULL,
  plan: jsonb NOT NULL,
  status: varchar(50) DEFAULT 'planning',
  browser_context: jsonb,
  thread_context: jsonb,
  user_context: jsonb,
  steps_completed: int DEFAULT 0,
  steps_failed: int DEFAULT 0,
  execution_history: jsonb[],
  error_message: text,
  started_at: timestamptz DEFAULT now(),
  completed_at: timestamptz,
  duration_ms: int,
  llm_model: varchar(100),
  llm_tokens_used: int,
  llm_cost: numeric(10,4),
  created_at: timestamptz DEFAULT now()
)
```

---

## Frontend Flow

```typescript
// 1. Start execution
const { executionId, plan, threadId } = await startExecution(task);

// 2. Execute actions
let stepsCompleted = 0;
let stepsFailed = 0;
for (const action of plan.actions) {
  try {
    await executeAction(action);
    stepsCompleted++;
  } catch (error) {
    stepsFailed++;
  }
}

// 3. Update status
await updateExecution(executionId, {
  status: "completed",
  stepsCompleted,
  stepsFailed,
});

// 4. Display history
const { executions } = await getExecutions(threadId);
```

---

## Usage Limits

| Limit                  | Checked | Type                    |
| ---------------------- | ------- | ----------------------- |
| daily_requests         | ✅      | Daily API calls         |
| daily_tokens           | ✅      | Daily token consumption |
| max_tokens_per_request | ✅      | Per-request token cap   |

---

## Event Logs

| Event                            | When           |
| -------------------------------- | -------------- |
| `agent_limit_exceeded`           | Rate limit hit |
| `agent_execution_plan_generated` | Plan created   |
| `agent_execution_plan_failed`    | Error occurred |
| `agent_execution_updated`        | Status changed |

---

## Token Tracking

**Estimated at request time**:

```typescript
const promptTokens = estimateTokens(task + browserState);
const completionTokens = estimateTokens(llmResponse);
const totalTokens = promptTokens + completionTokens;
```

**Logged to**:

- `usage_logs` table (tokens_in, tokens_out)
- `usage_kv` (daily counter)
- events table (metadata.tokens)

---

## Error Codes

| Code          | HTTP | Meaning                 |
| ------------- | ---- | ----------------------- |
| `RATE_LIMIT`  | 429  | Daily requests exceeded |
| `TOKEN_LIMIT` | 429  | Token cap exceeded      |
| (none)        | 400  | Invalid request schema  |
| (none)        | 403  | Unauthorized access     |
| (none)        | 404  | Execution not found     |
| (none)        | 500  | Server error            |
