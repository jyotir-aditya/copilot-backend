# Agent Execution Tracking - Database Schema Usage

## Overview

The `agent_executions` table is designed to track **full agent task executions**, not individual helper function calls like element selection.

## What Should Be Tracked in `agent_executions`

### ✅ SHOULD Track (Main Agent Flow)

These routes should log to `agent_executions`:

1. **`/api/agent/execution-plan`** (Main planning endpoint)

   - Task: "Book a flight from NYC to LAX"
   - Plan: Full multi-step plan
   - Status: planning → executing → completed/failed
   - execution_history: Array of all steps taken

2. **`/api/agent/replan`** (Self-healing replanning)

   - Should UPDATE existing execution record
   - Add error recovery steps to execution_history
   - Track steps_failed, error_message

3. **`/api/agent/verify`** (Task verification)
   - Could be tracked as part of execution_history
   - Or separate lightweight logging

### ❌ SHOULD NOT Track (Helper Functions)

These routes should NOT create agent_executions records:

1. **`/api/agent/find-element`** ← Current endpoint

   - Lightweight element selector
   - Called 5-10 times per task
   - Not a "task execution"
   - Use console logging instead

2. **`/api/agent/visual-click`** (Visual element finding)

   - Helper for finding clickable elements
   - Part of larger execution
   - Not tracked separately

3. **`/api/agent/visual-type`** (Visual input finding)
   - Helper for finding input fields
   - Part of larger execution
   - Not tracked separately

## Current Implementation Status

### ✅ Already Has Logging

- `/api/agent/find-element` - Console logging (comprehensive)
- All endpoints have request/response logging

### ⚠️ Needs Database Tracking

- `/api/agent/execution-plan` - Should create `agent_executions` record
- `/api/agent/replan` - Should update existing `agent_executions` record

### 📊 Recommended Logging Strategy

```typescript
// Main execution flow
POST /api/agent/execution-plan
├─ Create agent_executions record (status: 'planning')
├─ Generate plan
├─ Update status to 'executing'
├─ Execute steps:
│  ├─ Call /api/agent/find-element (no DB logging)
│  ├─ Call /api/agent/visual-click (no DB logging)
│  ├─ Call /api/agent/visual-type (no DB logging)
│  └─ Add step results to execution_history array
├─ Update status to 'completed' or 'failed'
└─ Set completed_at, duration_ms

// Error recovery flow
POST /api/agent/replan
├─ Find existing agent_executions record by thread_id
├─ Increment steps_failed
├─ Add recovery attempt to execution_history
├─ Update error_message
└─ Continue execution
```

## Example Database Records

### Good: Full Task Execution

```sql
INSERT INTO agent_executions (
  user_id,
  thread_id,
  task,
  plan,
  status,
  browser_context,
  execution_history,
  steps_completed,
  llm_model
) VALUES (
  'user-uuid',
  'thread-123',
  'Play "In Ankhon Ki Masti" on Spotify',
  '[{"action":"navigate","url":"https://open.spotify.com"},...]]',
  'executing',
  '{"url":"https://open.spotify.com","title":"Spotify"}',
  '[
    {"step":1,"action":"navigate","status":"success","duration_ms":2513},
    {"step":2,"action":"type","element_selected":"nodeId:1","status":"success","duration_ms":5319},
    {"step":3,"action":"click","element_selected":"nodeId:1","status":"success","duration_ms":2181}
  ]',
  3,
  'gemini-2.0-flash-exp'
);
```

### Bad: Individual Helper Call

```sql
-- DON'T DO THIS for /api/agent/find-element
INSERT INTO agent_executions (
  task: 'Find element matching "click play button"'
  -- This is too granular!
)
```

## Schema Analysis

### Current Schema is Correct ✅

The `agent_executions` table is well-designed for tracking:

- Task-level executions (e.g., "book flight", "play song")
- Multi-step plans
- Success/failure analytics
- LLM usage and costs

### No Changes Needed

The schema doesn't need updates because:

1. **execution_history JSONB[]** - Can store element selection details within steps
2. **browser_context JSONB** - Already captures page state
3. **user_context JSONB** - Can include element selection context if needed
4. **status** - Covers all execution states
5. **error_message** - Handles failures including element selection failures

## Implementation Recommendations

### 1. Keep `/api/agent/find-element` Lightweight

```typescript
// Current implementation is correct - console logging only
console.log(`🔍 [FindElement:${requestId}] === REQUEST START ===`);
console.log(`✅ [FindElement:${requestId}] Match found: elementId=${id}`);
// NO database insert for agent_executions
```

### 2. Add Tracking to Main Execution Route

```typescript
// In /api/agent/execution-plan (or wherever main flow starts)
const executionId = crypto.randomUUID();

// Start tracking
await c.env.DB.prepare(
  `
  INSERT INTO agent_executions (
    id, user_id, thread_id, task, plan, status, 
    browser_context, started_at, llm_model
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
`
)
  .bind(
    executionId,
    userId,
    threadId,
    task,
    JSON.stringify(plan),
    "executing",
    JSON.stringify(browserContext),
    new Date().toISOString(),
    "gemini-2.0-flash-exp"
  )
  .run();

// Execute steps...
const stepResults = [];
for (const step of plan) {
  const result = await executeStep(step);
  stepResults.push(result);

  // Update progress
  await c.env.DB.prepare(
    `
    UPDATE agent_executions 
    SET execution_history = ?,
        steps_completed = ?
    WHERE id = ?
  `
  )
    .bind(JSON.stringify(stepResults), stepResults.length, executionId)
    .run();
}

// Complete
await c.env.DB.prepare(
  `
  UPDATE agent_executions 
  SET status = ?,
      completed_at = ?,
      duration_ms = ?
  WHERE id = ?
`
)
  .bind(
    "completed",
    new Date().toISOString(),
    Date.now() - startTime,
    executionId
  )
  .run();
```

### 3. Element Selection in execution_history

```typescript
// Store element selection results as part of step execution
{
  "step": 2,
  "action": "click",
  "intent": "Click play button for 'in ankhon ki masti' song",
  "element_selection": {
    "candidates_count": 5,
    "selected_element_id": "1",
    "confidence": "high",
    "llm_reasoning": "Element 1 is the main search input...",
    "duration_ms": 1220
  },
  "execution_result": {
    "status": "success",
    "duration_ms": 2181
  }
}
```

## Analytics Queries

With proper tracking, you can answer:

### Task Success Rate

```sql
SELECT
  task,
  COUNT(*) as total,
  COUNT(*) FILTER (WHERE status = 'completed') as success,
  ROUND(
    COUNT(*) FILTER (WHERE status = 'completed')::NUMERIC / COUNT(*) * 100,
    2
  ) as success_rate
FROM agent_executions
WHERE user_id = 'user-uuid'
  AND started_at > now() - interval '30 days'
GROUP BY task
ORDER BY total DESC;
```

### Element Selection Performance

```sql
-- Extract from execution_history
SELECT
  jsonb_array_elements(execution_history)->>'intent' as intent,
  jsonb_array_elements(execution_history)->'element_selection'->>'confidence' as confidence,
  AVG((jsonb_array_elements(execution_history)->'element_selection'->>'duration_ms')::INT) as avg_duration
FROM agent_executions
WHERE started_at > now() - interval '7 days'
GROUP BY 1, 2;
```

### Most Problematic Steps

```sql
SELECT
  jsonb_array_elements(execution_history)->>'action' as action,
  COUNT(*) FILTER (
    WHERE jsonb_array_elements(execution_history)->'execution_result'->>'status' = 'failed'
  ) as failures
FROM agent_executions
WHERE started_at > now() - interval '30 days'
GROUP BY 1
ORDER BY failures DESC;
```

## Summary

✅ **No schema changes needed** - Current design is correct

✅ **Keep `/api/agent/find-element` lightweight** - Console logging only

⚠️ **Add tracking to main execution routes** - `/api/agent/execution-plan`, `/api/agent/replan`

📊 **Store element selection details in execution_history** - As part of step execution, not separate records

🎯 **Focus analytics on task-level metrics** - Success rate, duration, steps, not individual helper calls
