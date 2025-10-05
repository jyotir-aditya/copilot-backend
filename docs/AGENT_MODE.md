# Agent Mode - Backend Implementation

## Overview

The Agent Mode extends the AI Browser backend with **personalized automation capabilities**. It leverages:

1. **Memory System**: User's stored preferences, facts, and website preferences
2. **User Preferences**: Structured profile data for form filling
3. **LLM Planning**: Context-aware task planning with Gemini/OpenAI
4. **Execution Tracking**: Analytics and monitoring

## Features

### ✅ Implemented

- ✅ **User Preferences Management** (`user_preferences` table)
  - Personal info (name, email, phone, address)
  - Work info (company, position, LinkedIn)
  - Coding preferences (languages, GitHub)
  - Website preferences (preferred sites for activities)
  - Agent behavior settings
- ✅ **Enhanced Personal Memory** (extended `personal_memory` table)
  - New memory types: `fact`, `preference`, `skill`, `code_snippet`, `travel_data`, `contact_info`, `website_preference`
  - Importance ratings (1-10)
  - Tags for organization
  - Expiration support
  - Related thread/URL tracking
- ✅ **Agent Execution Tracking** (`agent_executions` table)
  - Plan generation and storage
  - Step-by-step execution history
  - Context capture (browser, thread, user)
  - Analytics (duration, tokens, cost)
- ✅ **API Endpoints**

  - `GET/PATCH /api/agent/preferences` - Manage user preferences
  - `POST /api/agent/plan` - Generate personalized task plans
  - `PATCH /api/agent/execution/:id` - Update execution status
  - `GET /api/agent/analytics` - View execution analytics
  - `GET /api/agent/executions` - List execution history
  - `POST /api/memory/personal` - Create enhanced memories
  - `PATCH /api/memory/personal/:id` - Update memories
  - `POST /api/memory/search` - Semantic memory search

- ✅ **Semantic Memory Search**

  - Vector-based similarity search
  - Category and importance filtering
  - Automatic relevance ranking

- ✅ **LLM-Powered Planning**
  - Context aggregation (preferences + memories + thread)
  - Tool selection from available DOM tools
  - Personalized action generation
  - Confirmation requirements for sensitive actions

## Architecture

```
┌─────────────────────────────────────────────────────────────┐
│                    Chrome Extension                         │
│  - Sends task requests with browser context                │
│  - Executes generated plans                                 │
│  - Reports execution results                                │
└─────────────────┬───────────────────────────────────────────┘
                  │
                  ▼
┌─────────────────────────────────────────────────────────────┐
│                    Backend API (Hono)                       │
│                                                             │
│  ┌──────────────────────────────────────────────────────┐  │
│  │           Agent Service (agent.ts)                    │  │
│  │  - getUserPreferences()                               │  │
│  │  - searchRelevantMemories()                           │  │
│  │  - generateAgentPlan() [LLM]                          │  │
│  │  - updateAgentExecution()                             │  │
│  └──────────────────────────────────────────────────────┘  │
│                                                             │
│  ┌──────────────────────────────────────────────────────┐  │
│  │           Agent Routes (routes/agent.ts)              │  │
│  │  - POST /api/agent/plan                               │  │
│  │  - GET/PATCH /api/agent/preferences                   │  │
│  │  - PATCH /api/agent/execution/:id                     │  │
│  │  - GET /api/agent/analytics                           │  │
│  └──────────────────────────────────────────────────────┘  │
│                                                             │
└─────────────────┬───────────────────────────────────────────┘
                  │
                  ▼
┌─────────────────────────────────────────────────────────────┐
│                    Supabase (PostgreSQL)                    │
│                                                             │
│  - user_preferences (profile data)                          │
│  - personal_memory (enhanced with tags, importance)         │
│  - agent_executions (tracking + analytics)                  │
│  - threads, interactions (existing context)                 │
│                                                             │
│  Functions:                                                 │
│  - get_relevant_memories_for_task()                         │
│  - get_agent_analytics()                                    │
│  - get_most_used_memories()                                 │
└─────────────────────────────────────────────────────────────┘
```

## Database Schema

### New Tables

#### `user_preferences`

Stores structured user profile data for form filling and personalization.

```sql
CREATE TABLE user_preferences (
  id UUID PRIMARY KEY,
  user_id UUID UNIQUE REFERENCES users(id),
  full_name TEXT,
  email TEXT,
  phone TEXT,
  address JSONB,
  date_of_birth DATE,
  travel_preferences JSONB,
  work_info JSONB,
  coding_preferences JSONB,
  agent_preferences JSONB,
  website_preferences JSONB,
  created_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ
);
```

#### `agent_executions`

Tracks agent task executions with full context and results.

```sql
CREATE TABLE agent_executions (
  id UUID PRIMARY KEY,
  user_id UUID REFERENCES users(id),
  thread_id TEXT REFERENCES threads(id),
  task TEXT NOT NULL,
  plan JSONB NOT NULL,
  status VARCHAR(50),
  browser_context JSONB,
  thread_context JSONB,
  user_context JSONB,
  steps_completed INT,
  steps_failed INT,
  execution_history JSONB[],
  error_message TEXT,
  started_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  duration_ms INT,
  llm_model VARCHAR(100),
  llm_tokens_used INT,
  llm_cost NUMERIC(10,4),
  created_at TIMESTAMPTZ
);
```

#### Enhanced `personal_memory`

Extended existing table with new columns for agent mode.

```sql
ALTER TABLE personal_memory ADD COLUMN
  memory_type VARCHAR(50),
  source VARCHAR(100),
  confidence FLOAT,
  importance INT,
  related_thread_id TEXT,
  related_url TEXT,
  tags TEXT[],
  expires_at TIMESTAMPTZ,
  version INT,
  replaced_by BIGINT,
  updated_at TIMESTAMPTZ;
```

### Database Functions

- **`get_relevant_memories_for_task()`**: Semantic search with importance filtering
- **`get_agent_analytics()`**: Compute success rates, avg duration, costs
- **`get_most_used_memories()`**: Identify frequently used memories
- **`cleanup_expired_memories()`**: Remove expired memories

## API Reference

### Preferences Management

#### `GET /api/agent/preferences`

Get user's preferences.

**Response:**

```json
{
  "success": true,
  "preferences": {
    "full_name": "John Doe",
    "email": "john@example.com",
    "website_preferences": {
      "movies": "netflix.com",
      "shopping": "amazon.com"
    }
  }
}
```

#### `PATCH /api/agent/preferences`

Update user preferences (partial updates supported).

**Request:**

```json
{
  "full_name": "John Doe",
  "website_preferences": {
    "movies": "netflix.com"
  }
}
```

### Agent Planning

#### `POST /api/agent/plan`

Generate a personalized task plan.

**Request:**

```json
{
  "task": "Fill out the job application form",
  "threadId": "thread_123",
  "maxSteps": 15,
  "browserContext": {
    "url": "https://jobs.example.com/apply",
    "title": "Apply - Software Engineer"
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
        "action": "Fill name field with 'John Doe'",
        "reasoning": "Using stored name from preferences",
        "tool": "type",
        "parameters": {
          "selector": "input[name='name']",
          "text": "John Doe",
          "clear": true
        },
        "requiresConfirmation": false
      }
    ],
    "reasoning": "Using John's profile data to fill the form",
    "estimatedDuration": 45,
    "userContextUsed": ["full_name", "email", "work_info.linkedin_url"]
  }
}
```

#### `PATCH /api/agent/execution/:id`

Update execution status and results.

**Request:**

```json
{
  "status": "completed",
  "steps_completed": 5,
  "duration_ms": 42000,
  "completed_at": "2025-10-02T12:05:00Z"
}
```

### Enhanced Memory

#### `POST /api/memory/personal`

Create a new memory with enhanced metadata.

**Request:**

```json
{
  "content": "I prefer Netflix for watching movies",
  "memory_type": "website_preference",
  "category": "entertainment",
  "importance": 8,
  "tags": ["movies", "streaming"],
  "source": "user_input"
}
```

#### `POST /api/memory/search`

Semantic search across memories.

**Request:**

```json
{
  "query": "Where do I watch movies?",
  "limit": 5,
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
        "content": "I prefer Netflix for watching movies",
        "memory_type": "website_preference",
        "category": "entertainment",
        "importance": 8,
        "tags": ["movies", "streaming"]
      },
      "similarity": 0.92
    }
  ]
}
```

### Analytics

#### `GET /api/agent/analytics?days_back=30`

Get execution analytics.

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

## Usage Examples

### Example 1: Task Planning with Website Preferences

**User Preference:**

```json
{
  "website_preferences": {
    "movies": "netflix.com",
    "shopping": "amazon.com",
    "coding": "github.com"
  }
}
```

**User Request:** "Help me watch a movie"

**Generated Plan:**

```json
{
  "steps": [
    {
      "step": 1,
      "action": "Navigate to Netflix (user's preferred movie site)",
      "tool": "navigate",
      "parameters": { "url": "https://netflix.com" }
    },
    {
      "step": 2,
      "action": "Wait for page load",
      "tool": "wait",
      "parameters": { "timeout": 3000 }
    }
  ],
  "userContextUsed": ["website_preferences.movies"]
}
```

### Example 2: Form Filling with Profile Data

**User Preferences:**

```json
{
  "full_name": "John Doe",
  "email": "john@example.com",
  "phone": "+1-555-0123",
  "work_info": {
    "company": "Acme Corp",
    "position": "Software Engineer",
    "linkedin_url": "linkedin.com/in/johndoe"
  }
}
```

**User Request:** "Fill out this job application"

**Generated Plan:**

```json
{
  "steps": [
    {
      "step": 1,
      "action": "Fill name field",
      "tool": "type",
      "parameters": {
        "selector": "input[name='name']",
        "text": "John Doe"
      }
    },
    {
      "step": 2,
      "action": "Fill email field",
      "tool": "type",
      "parameters": {
        "selector": "input[type='email']",
        "text": "john@example.com"
      }
    },
    {
      "step": 3,
      "action": "Fill LinkedIn URL",
      "tool": "type",
      "parameters": {
        "selector": "input[name='linkedin']",
        "text": "https://linkedin.com/in/johndoe"
      }
    }
  ],
  "userContextUsed": ["full_name", "email", "work_info.linkedin_url"]
}
```

## Migration

Run the migration to set up agent mode:

```bash
# Apply the migration in Supabase SQL Editor
# Run: migrations/005_agent_mode.sql
```

The migration:

- Creates `user_preferences` table
- Creates `agent_executions` table
- Enhances `personal_memory` table
- Adds utility functions
- Sets up RLS policies

## Configuration

No additional environment variables needed. Uses existing:

- `SUPABASE_URL`
- `SUPABASE_SERVICE_ROLE_KEY`
- `OPENAI_API_KEY` or `GEMINI_API_KEY`

## Cost Estimation

### Storage

- **Preferences**: ~5KB per user
- **Executions**: ~10KB per execution
- **Enhanced Memories**: ~7KB per memory

### LLM Usage

- **Plan Generation**: ~2000 input + 500 output tokens = ~$0.02 per plan
- **Monthly**: 100 plans/user = **$2/user/month**

## Security

- ✅ Row Level Security (RLS) on all tables
- ✅ User ID validation via JWT auth
- ✅ Sensitive data encryption at rest (handled by Supabase)
- ✅ Audit logging via existing `logEvent()`
- ✅ No storage of credentials or passwords

## Testing

### Test User Preferences

```bash
# Create preferences
curl -X PATCH http://localhost:8787/api/agent/preferences \
  -H "Authorization: Bearer $JWT" \
  -H "Content-Type: application/json" \
  -d '{
    "full_name": "Test User",
    "website_preferences": {
      "movies": "netflix.com"
    }
  }'
```

### Test Plan Generation

```bash
curl -X POST http://localhost:8787/api/agent/plan \
  -H "Authorization: Bearer $JWT" \
  -H "Content-Type: application/json" \
  -d '{
    "task": "Help me watch a movie",
    "browserContext": {
      "url": "https://google.com",
      "title": "Google"
    }
  }'
```

## Next Steps

### Frontend Integration

1. **Preferences UI**: Settings page for managing profile
2. **Agent Panel**: UI to trigger tasks and view plans
3. **Execution Monitor**: Real-time step tracking
4. **Memory Manager**: Enhanced memory CRUD interface

### Backend Enhancements

1. **Streaming Plans**: Stream plan generation for real-time feedback
2. **Plan Templates**: Pre-built plans for common tasks
3. **Memory Auto-capture**: Extract preferences from form interactions
4. **Smart Suggestions**: Proactive task recommendations

### Advanced Features

1. **Multi-step Reasoning**: Chain multiple agent executions
2. **Error Recovery**: Automatic retry with plan adjustment
3. **Learning**: Improve plans based on execution success
4. **Context Awareness**: Use page screenshots for better planning

## Troubleshooting

### Issue: Plan generation fails

- Check LLM API key is configured
- Verify user has preferences or memories set
- Check logs for JSON parsing errors

### Issue: Memories not found

- Ensure embeddings are generated (requires embedding API)
- Check similarity threshold (lower to 0.6 for more results)
- Verify memory importance >= threshold

### Issue: RLS policy errors

- Ensure JWT includes correct user_id claim
- Check auth middleware is applied to routes
- Verify Supabase JWT secret matches

## Contributing

When adding new agent features:

1. Update schemas in `schemas/agent.ts`
2. Add service functions in `services/agent.ts`
3. Create routes in `routes/agent.ts`
4. Update this README
5. Add migration if schema changes needed

## License

Same as main project.
