```txt
npm install
npm run dev
```

# AI Browser Backend (Hono + Cloudflare Workers)

Advanced backend for AI chat with memory system, RAG capabilities, and **agent mode** for personalized browser automation.

## Features

- 🤖 **Agent Mode** - Personalized task automation with LLM planning
- 💾 **Memory System** - Store and retrieve user preferences, facts, and context
- 🔍 **RAG (Retrieval Augmented Generation)** - Semantic search across pages and memories
- 🔐 **Supabase Auth** - JWT-based authentication
- 🧠 **Multiple LLM Support** - Gemini, OpenAI, and more
- 📊 **Analytics** - Track agent executions and memory usage
- ⚡ **Cloudflare Workers** - Serverless, edge-deployed

## Quick Start

```bash
npm install
npm run dev
```

## Core Endpoints

### Chat

- `POST /api/chat` — JSON response
- `POST /api/chat/stream` — SSE streaming

### Memory & RAG

- `POST /api/query` — Query with memory and page context
- `POST /api/query/stream` — Streaming query
- `GET /api/memory/personal` — List memories
- `POST /api/memory/search` — Semantic memory search
- `POST /api/memory/extract` — Extract memories from text

### Agent Mode 🤖

- `GET/PATCH /api/agent/preferences` — Manage user preferences
- `POST /api/agent/plan` — Generate personalized task plans
- `PATCH /api/agent/execution/:id` — Update execution status
- `GET /api/agent/analytics` — View execution analytics
- `GET /api/agent/executions` — List execution history

### Threads

- `GET /api/threads` — List user threads
- `DELETE /api/threads/:id` — Archive thread
- `POST /api/threads/:id/restore` — Restore archived thread

Auth: `Authorization: Bearer <supabase_access_token>`

## Agent Mode Overview

Agent Mode enables personalized browser automation by leveraging:

1. **User Preferences** - Store profile data, work info, website preferences
2. **Memory System** - Remember user's facts, preferences, and habits
3. **LLM Planning** - Generate context-aware task plans
4. **Execution Tracking** - Monitor success rates, costs, and performance

### Example: "Help me watch a movie"

With stored preference `website_preferences.movies = "netflix.com"`:

```typescript
const result = await fetch('/api/agent/plan', {
  method: 'POST',
  body: JSON.stringify({
    task: 'Help me watch a movie'
  })
});

// Returns:
{
  "plan": {
    "steps": [
      {
        "step": 1,
        "action": "Navigate to Netflix (user's preferred site)",
        "tool": "navigate",
        "parameters": { "url": "https://netflix.com" }
      }
    ],
    "userContextUsed": ["website_preferences.movies"]
  }
}
```

### Documentation

- 📘 **[Agent Mode Guide](docs/AGENT_MODE.md)** - Complete backend implementation
- 🔗 **[Memory Integration](docs/MEMORY_AGENT_INTEGRATION.md)** - How memory system works with agent mode
- 🎨 **[Frontend Integration](docs/AGENT_FRONTEND_INTEGRATION.md)** - UI examples and code
- 📚 **[API Reference](docs/AGENT_API_REFERENCE.md)** - Endpoint documentation
- 📝 **[Summary](docs/AGENT_SUMMARY.md)** - Quick overview

## Environment variables

Required bindings (available on `c.env`):

- `SUPABASE_URL`
- `SUPABASE_ANON_KEY`
- `GEMINI_API_KEY`

### Local development

1. Copy `.dev.vars.example` to `.dev.vars` and fill values:

```
cp .dev.vars.example .dev.vars
# then edit .dev.vars
```

Wrangler automatically loads `.dev.vars` for `npm run dev`.

### Production / Cloudflare

Set vars on your Worker (via Dashboard -> Settings -> Variables) or using Wrangler:

```
wrangler secret put SUPABASE_URL
wrangler secret put SUPABASE_ANON_KEY
wrangler secret put GEMINI_API_KEY
```

## Dev

```
npm i
npm run dev
```

## Test SSE (optional)

```
curl -N -X POST http://localhost:8787/api/chat/stream \
	-H "Content-Type: application/json" \
	-H "Authorization: Bearer <token>" \
	-d '{
		"message": "Hello",
		"context": {"url": "https://example.com", "title": "Test"},
		"user": {"id": "u", "email": "e"},
		"timestamp": "2025-09-05T10:30:00.000Z",
		"stream": true
	}'
```

    ## Test JSON (non-stream)

    ```
    curl -X POST http://localhost:8787/api/chat \
    	-H "Content-Type: application/json" \
    	-H "Authorization: Bearer <token>" \
    	-d '{
    		"message": "Explain this code",
    		"context": {"url": "https://example.com", "title": "Test"},
    		"user": {"id": "u", "email": "e"},
    		"timestamp": "2025-09-05T10:30:00.000Z"
    	}'
    ```

```txt
npm run deploy
```

[For generating/synchronizing types based on your Worker configuration run](https://developers.cloudflare.com/workers/wrangler/commands/#types):

```txt
npm run cf-typegen
```

Pass the `CloudflareBindings` as generics when instantiation `Hono`:

```ts
// src/index.ts
const app = new Hono<{ Bindings: CloudflareBindings }>();
```
