# Agent Mode API Reference

Quick reference for all agent mode endpoints.

## Base URL

```
https://your-backend.com/api/agent
```

## Authentication

All endpoints require JWT authentication:

```
Authorization: Bearer YOUR_JWT_TOKEN
```

---

## Preferences

### Get User Preferences

```http
GET /api/agent/preferences
```

**Response:**

```json
{
  "success": true,
  "preferences": {
    "id": "uuid",
    "user_id": "uuid",
    "full_name": "John Doe",
    "email": "john@example.com",
    "phone": "+1-555-0123",
    "website_preferences": {
      "movies": "netflix.com",
      "shopping": "amazon.com"
    },
    "work_info": {
      "company": "Acme Corp",
      "position": "Software Engineer"
    }
  }
}
```

### Update User Preferences

```http
PATCH /api/agent/preferences
Content-Type: application/json

{
  "full_name": "John Doe",
  "website_preferences": {
    "movies": "netflix.com"
  }
}
```

**Response:**

```json
{
  "success": true,
  "preferences": { ... }
}
```

---

## Agent Planning

### Generate Task Plan

```http
POST /api/agent/plan
Content-Type: application/json

{
  "task": "Help me watch a movie",
  "threadId": "thread_123",
  "maxSteps": 15,
  "browserContext": {
    "url": "https://google.com",
    "title": "Google",
    "tabId": 123
  }
}
```

**Response:**

```json
{
  "success": true,
  "execution_id": "exec-uuid",
  "plan": {
    "steps": [
      {
        "step": 1,
        "action": "Navigate to Netflix",
        "reasoning": "Using user's preferred movie site",
        "tool": "navigate",
        "parameters": {
          "url": "https://netflix.com"
        },
        "requiresConfirmation": false
      }
    ],
    "reasoning": "User prefers Netflix for movies",
    "estimatedDuration": 30,
    "requiresConfirmation": false,
    "userContextUsed": ["website_preferences.movies"]
  }
}
```

---

## Execution Tracking

### Update Execution Status

```http
PATCH /api/agent/execution/{execution_id}
Content-Type: application/json

{
  "status": "completed",
  "steps_completed": 5,
  "steps_failed": 0,
  "duration_ms": 42000,
  "completed_at": "2025-10-02T12:05:00Z",
  "execution_history": [
    {
      "step": 1,
      "result": { "success": true },
      "durationMs": 8400
    }
  ]
}
```

**Status values:** `planning`, `executing`, `completed`, `failed`, `cancelled`

### Get Execution Details

```http
GET /api/agent/execution/{execution_id}
```

### List User Executions

```http
GET /api/agent/executions?limit=20&status=completed
```

**Query Parameters:**

- `limit` (default: 20, max: 100)
- `status` (optional filter)

---

## Analytics

### Get Agent Analytics

```http
GET /api/agent/analytics?days_back=30
```

**Response:**

```json
{
  "success": true,
  "analytics": {
    "total_executions": 15,
    "completed_executions": 12,
    "failed_executions": 3,
    "success_rate": 80.0,
    "avg_duration_ms": 38500,
    "avg_steps": 6.5,
    "total_tokens_used": 45000,
    "total_cost": 0.3
  },
  "most_used_memories": [
    {
      "memory_id": "123",
      "content": "My email is john@example.com",
      "category": "contact_info",
      "usage_count": 8,
      "success_rate": 100.0
    }
  ]
}
```

---

## Enhanced Memory

### Create Memory

```http
POST /api/memory/personal
Content-Type: application/json

{
  "content": "I prefer Netflix for watching movies",
  "memory_type": "website_preference",
  "category": "entertainment",
  "importance": 8,
  "tags": ["movies", "streaming"],
  "source": "user_input",
  "related_url": "https://netflix.com"
}
```

**Memory Types:**

- `fact` - General facts
- `preference` - User preferences
- `skill` - User skills
- `code_snippet` - Code snippets
- `travel_data` - Travel information
- `contact_info` - Contact details
- `website_preference` - Preferred websites

**Response:**

```json
{
  "status": "success",
  "memory": {
    "id": "123",
    "content": "I prefer Netflix for watching movies",
    "memory_type": "website_preference",
    "importance": 8,
    "created_at": "2025-10-02T12:00:00Z"
  }
}
```

### Update Memory

```http
PATCH /api/memory/personal/{memory_id}
Content-Type: application/json

{
  "content": "Updated content",
  "importance": 9,
  "tags": ["new", "tags"]
}
```

### Search Memories

```http
POST /api/memory/search
Content-Type: application/json

{
  "query": "Where do I watch movies?",
  "limit": 10,
  "threshold": 0.7,
  "categories": ["entertainment"],
  "min_importance": 5
}
```

**Response:**

```json
{
  "status": "success",
  "results": [
    {
      "memory": {
        "id": "123",
        "content": "I prefer Netflix for movies",
        "memory_type": "website_preference",
        "category": "entertainment",
        "importance": 8,
        "tags": ["movies"]
      },
      "similarity": 0.92
    }
  ]
}
```

### List Memories

```http
GET /api/memory/personal?category=entertainment&limit=30
```

### Delete Memory

```http
DELETE /api/memory/personal/{memory_id}
```

---

## Error Responses

All endpoints may return errors in this format:

```json
{
  "success": false,
  "error": "Error message",
  "details": [] // Optional validation details
}
```

**Common Status Codes:**

- `200` - Success
- `400` - Bad request (validation error)
- `401` - Unauthorized (invalid/missing JWT)
- `404` - Not found
- `429` - Rate limit exceeded
- `500` - Server error

---

## Rate Limits

Agent mode respects existing rate limits:

- Free: 100 requests/day
- Pro: 1000 requests/day
- Enterprise: 10000 requests/day

Plan generation counts as 1 request.

---

## Webhook Events (Future)

Future support for webhooks on:

- `agent.plan.generated`
- `agent.execution.completed`
- `agent.execution.failed`
- `preferences.updated`
- `memory.created`

---

## SDK Examples

### JavaScript/TypeScript

```typescript
class AgentClient {
  constructor(private baseUrl: string, private jwt: string) {}

  async generatePlan(task: string, context?: any) {
    const res = await fetch(`${this.baseUrl}/api/agent/plan`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.jwt}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ task, browserContext: context }),
    });
    return res.json();
  }

  async updateExecution(id: string, updates: any) {
    const res = await fetch(`${this.baseUrl}/api/agent/execution/${id}`, {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${this.jwt}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(updates),
    });
    return res.json();
  }
}

// Usage
const client = new AgentClient("https://your-backend.com", jwt);
const result = await client.generatePlan("Help me watch a movie");
```

### Python

```python
import requests

class AgentClient:
    def __init__(self, base_url: str, jwt: str):
        self.base_url = base_url
        self.headers = {
            'Authorization': f'Bearer {jwt}',
            'Content-Type': 'application/json'
        }

    def generate_plan(self, task: str, context=None):
        return requests.post(
            f'{self.base_url}/api/agent/plan',
            headers=self.headers,
            json={'task': task, 'browserContext': context}
        ).json()

    def update_execution(self, exec_id: str, updates: dict):
        return requests.patch(
            f'{self.base_url}/api/agent/execution/{exec_id}',
            headers=self.headers,
            json=updates
        ).json()

# Usage
client = AgentClient('https://your-backend.com', jwt)
result = client.generate_plan('Help me watch a movie')
```

---

## Testing with cURL

```bash
# Set your JWT
export JWT="your-jwt-token"
export API="https://your-backend.com"

# Get preferences
curl -H "Authorization: Bearer $JWT" \
  $API/api/agent/preferences

# Update preferences
curl -X PATCH -H "Authorization: Bearer $JWT" \
  -H "Content-Type: application/json" \
  -d '{"website_preferences":{"movies":"netflix.com"}}' \
  $API/api/agent/preferences

# Generate plan
curl -X POST -H "Authorization: Bearer $JWT" \
  -H "Content-Type: application/json" \
  -d '{"task":"Help me watch a movie"}' \
  $API/api/agent/plan

# Search memories
curl -X POST -H "Authorization: Bearer $JWT" \
  -H "Content-Type: application/json" \
  -d '{"query":"movies","limit":5}' \
  $API/api/memory/search

# Get analytics
curl -H "Authorization: Bearer $JWT" \
  "$API/api/agent/analytics?days_back=7"
```

---

## Best Practices

1. **Always provide browser context** for better plan generation
2. **Update execution status** after each step for accurate tracking
3. **Use importance ratings** (8-10) for critical preferences
4. **Add tags** to memories for better organization
5. **Search before creating** to avoid duplicate memories
6. **Monitor analytics** to identify improvement opportunities
7. **Handle errors** and update execution with error messages

---

## Support

For issues or questions:

- Check logs in Supabase Dashboard
- Review `docs/AGENT_MODE.md` for detailed documentation
- See `docs/AGENT_FRONTEND_INTEGRATION.md` for integration examples
