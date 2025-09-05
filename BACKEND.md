# AI Backend (Hono + Cloudflare Workers + Supabase)

This document explains how the backend works end-to-end: authentication, limits, usage logging, and endpoints. It maps routes to functions and shows the request flow.

## Overview

- Platform: Cloudflare Workers (Wrangler)
- Framework: Hono
- Auth: Supabase JWT (validated via JWKS using `jose`)
- DB: Supabase (service role key for server-side writes)
- Quotas: Cloudflare KV for fast per-day counters
- AI: Gemini (service layer already wired; `/api/request` currently stubs)

## Environment

Add these in `.dev.vars` for local dev, and as Worker secrets/vars in production:

- `SUPABASE_URL` — https://<project-ref>.supabase.co
- `SUPABASE_ANON_KEY` — Public anon key
- `SUPABASE_SERVICE_ROLE_KEY` — Service role key (server only)
- `GEMINI_API_KEY` — Gemini API key

KV binding in `wrangler.jsonc`:

```jsonc
{
  "kv_namespaces": [{ "binding": "USAGE_KV", "id": "dev-usage-kv" }]
}
```

## Key Files

- `src/index.ts`

  - Wires CORS, auth, and routes.
  - Routes mounted:
    - `/api` → `src/routes/core.ts`
    - `/api/chat` → `src/routes/chat.ts` (Gemini chat, already implemented)

- `src/middleware/auth_jwt.ts`

  - `authJwt()` validates JWT via Supabase JWKS (`/auth/v1/keys`), sets `c.get("userId")`.

- `src/services/limits.ts`

  - `getUserPlan(env, userId)` → fetch plan from `public.users` and `public.plans`.
  - `getTodayUsageKV(env, userId)` / `bumpTodayUsageKV(env, userId, delta)` → KV usage counters (`kv:usage:<user_id>:<date>`).
  - `checkRequestCap(plan, reqTokens)` → enforce per-request token limit.

- `src/services/logging.ts`

  - `logUsage(env, userId, provider, model, tokensIn, tokensOut)` → insert `public.usage_logs`.
  - `logEvent(env, userId, eventType, metadata)` → insert `public.events`.

- `src/routes/core.ts`
  - `GET /api/health` → health check.
  - `GET /api/me` (auth) → returns `{ user, usage_today, plan }`.
  - `POST /api/request` (auth):
    1. Auth via JWKS.
    2. Validate body `{ prompt: string }`.
    3. Estimate tokens_in (~4 chars/token).
    4. Load plan + KV usage; enforce per-request cap and daily token quota.
    5. Call AI (currently stub) → get `responseText` + tokens_out.
    6. `logUsage` + `logEvent("request", ...)` + `bumpTodayUsageKV`.
    7. Return `{ message, success, metadata }`.

## Request Flow (POST /api/request)

1. Hono receives request at `/api/request`.
2. `authJwt()` checks `Authorization: Bearer <token>`:
   - Verifies signature via JWKS (`/auth/v1/keys`) and issuer.
   - On success, sets `userId` context variable.
3. Parse and validate JSON body `{ prompt }`.
4. Estimate tokens_in and check limits:
   - `getUserPlan` → `public.users.plan` → `public.plans`.
   - `getTodayUsageKV` → `{ requests, tokens }`.
   - `checkRequestCap` and compare with `daily_tokens`.
5. Call AI (stub for now), compute tokens_out.
6. Persist side effects:
   - `logUsage` → `public.usage_logs`.
   - `bumpTodayUsageKV` → KV daily counters.
   - `logEvent("request")` → `public.events`.
7. Return JSON `{ message, success, metadata }`.

## Events

- Frontend can also send events like `signup`, `login`, `upgrade` through a future endpoint; backend will insert into `public.events` using the service role key.
- Limit blocking will log `limit_exceeded` automatically in current flow.

## Notes

- Keep the service role key server-side only; never expose it to clients.
- RLS: Only backend inserts into `usage_logs` and `events`. Users can read their own rows if you expose read endpoints.
- Token estimation is approximate; swap in a tokenizer for your model when needed.

## Next Steps

- Replace AI stub in `/api/request` with real Gemini call and measured token accounting.
- Add payments webhook to update `users.plan`.
- Add org-level pooling by changing KV keys to include `org_id`.
