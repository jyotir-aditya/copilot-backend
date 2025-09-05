```txt
npm install
npm run dev
```

# AI Browser Backend (Hono + Cloudflare Workers)

Clean Hono backend for AI chat with Supabase auth and Google Gemini.

## Endpoints

- POST `/api/chat` — JSON response
- POST `/api/chat/stream` — SSE streaming

Auth: `Authorization: Bearer <supabase_access_token>`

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
