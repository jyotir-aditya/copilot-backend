import { Hono } from "hono";
import { stream as honoStream } from "hono/streaming";
import type { CloudflareBindings } from "../types";
import { authJwt, AuthedVariables } from "../middleware/auth_jwt";
import {
  bumpTodayUsageKV,
  checkRequestCap,
  getTodayUsageKV,
  getUserPlan,
} from "../services/limits";
import { logEvent, logUsage } from "../services/logging";
import { createClient } from "@supabase/supabase-js";
import { buildPrompt, streamText } from "../services/gemini";
import { formatSSE, setSSEHeaders } from "../utils/sse";

// Core API group: health, profile, token-metered request endpoint
export const core = new Hono<{
  Bindings: CloudflareBindings;
  Variables: AuthedVariables;
}>();

// Health
core.get("/health", (c) => c.json({ status: "ok" }));

// Me - profile and usage today
// Return user profile, plan, and today's usage
core.get("/me", authJwt(), async (c) => {
  const userId = c.get("userId");
  const supa = createClient(
    c.env.SUPABASE_URL,
    c.env.SUPABASE_SERVICE_ROLE_KEY,
    {
      auth: { persistSession: false },
    }
  );
  const [{ data: user, error: uerr }, usage, plan] = await Promise.all([
    supa.from("users").select("id,email,plan").eq("id", userId).single(),
    getTodayUsageKV(c.env, userId),
    getUserPlan(c.env, userId),
  ]);
  if (uerr || !user) return c.json({ error: "User not found" }, 404);
  return c.json({ user, usage_today: usage, plan });
});

// Request - token-metered endpoint (AI call stub)
// Token-metered endpoint. Flow:
// 1) Auth via JWKS (authJwt)
// 2) Validate body
// 3) Estimate tokens in
// 4) Load plan + usage, enforce per-request and daily limits
// 5) Call AI (stub)
// 6) Log usage + event, bump KV
// 7) Return response
core.post("/request", authJwt(), async (c) => {
  const userId = c.get("userId");
  const body = await c.req.json().catch(() => ({}));
  const prompt: string = body?.prompt ?? "";
  if (!prompt || typeof prompt !== "string")
    return c.json(
      { error: "Invalid request format", code: "INVALID_REQUEST" },
      400
    );

  // Rough token estimate: ~4 chars/token; tweak as needed
  const estimatedIn = Math.max(1, Math.ceil(prompt.length / 4));

  // Load plan & usage
  const plan = await getUserPlan(c.env, userId);
  console.log("[/api/request] plan", plan);
  if (!checkRequestCap(plan, estimatedIn)) {
    await logEvent(c.env, userId, "limit_exceeded", {
      reason: "per_request_cap",
      estimatedIn,
    });
    return c.json(
      { error: "Max tokens per request exceeded", code: "RATE_LIMIT" },
      429
    );
  }

  const today = await getTodayUsageKV(c.env, userId);
  console.log("[/api/request] today usage before", today);
  if (today.tokens + estimatedIn > plan.daily_tokens) {
    if (today.requests >= plan.daily_requests) {
      await logEvent(c.env, userId, "limit_exceeded", {
        reason: "daily_requests",
        used: today.requests,
        cap: plan.daily_requests,
      });
      return c.json(
        { error: "Daily request limit exceeded", code: "RATE_LIMIT" },
        429
      );
    }
    await logEvent(c.env, userId, "limit_exceeded", {
      reason: "daily_tokens",
      used: today.tokens,
      requested: estimatedIn,
    });
    return c.json(
      { error: "Daily token limit exceeded", code: "RATE_LIMIT" },
      429
    );
  }

  // Call AI model (stub): echo transformation
  const responseText = `AI: ${prompt.slice(0, 200)}`;
  const tokensOut = Math.max(1, Math.ceil(responseText.length / 4));

  // Persist logs
  await Promise.all([
    logUsage(
      c.env,
      userId,
      "gemini",
      "gemini-1.5-flash",
      estimatedIn,
      tokensOut
    ),
    bumpTodayUsageKV(c.env, userId, {
      requests: 1,
      tokens: estimatedIn + tokensOut,
    }),
    logEvent(c.env, userId, "request", {
      tokens_in: estimatedIn,
      tokens_out: tokensOut,
      endpoint: "/api/request",
    }),
  ]);
  const todayAfter = await getTodayUsageKV(c.env, userId);
  console.log("[/api/request] today usage after", todayAfter);

  return c.json({
    message: responseText,
    success: true,
    metadata: { tokens_in: estimatedIn, tokens_out: tokensOut },
  });
});

// Helper: rough token estimation (~4 chars per token)
function estimateTokensFromChars(chars: number) {
  return Math.max(1, Math.ceil(chars / 4));
}

// Normalize request body between legacy ({ message, context }) and new ({ prompt }) shapes
function normalizePromptAndContext(body: any): {
  prompt: string;
  context: any;
} {
  const prompt =
    typeof body?.prompt === "string"
      ? body.prompt
      : typeof body?.message === "string"
      ? body.message
      : "";
  const ctx = body?.context ?? {
    selection: null,
    summary: null,
    page: null,
    url: "",
    title: "",
  };
  return { prompt, context: ctx };
}

// Streaming variant with SSE, enforcing the same limits and logging usage/events
core.post("/request/stream", authJwt(), async (c) => {
  const userId = c.get("userId");
  const raw = await c.req.json().catch(() => ({}));
  const { prompt, context } = normalizePromptAndContext(raw);
  if (!prompt)
    return c.json(
      { error: "Invalid request format", code: "INVALID_REQUEST" },
      400
    );

  // Pre-checks: plan + usage + per-request/daily caps (for prompt tokens)
  const plan = await getUserPlan(c.env, userId);
  console.log("[/api/request/stream] plan", plan);
  const todayUsage = await getTodayUsageKV(c.env, userId);
  console.log("[/api/request/stream] today usage before", todayUsage);
  const promptTokens = estimateTokensFromChars(prompt.length);
  if (todayUsage.requests >= plan.daily_requests) {
    await logEvent(c.env, userId, "limit_exceeded", {
      reason: "daily_requests",
      used: todayUsage.requests,
      cap: plan.daily_requests,
    });
    return c.json(
      { error: "Daily request limit exceeded", code: "RATE_LIMIT" },
      429
    );
  }
  if (!checkRequestCap(plan, promptTokens)) {
    await logEvent(c.env, userId, "limit_exceeded", {
      reason: "per_request_cap",
      promptTokens,
    });
    return c.json(
      { error: "Max tokens per request exceeded", code: "RATE_LIMIT" },
      429
    );
  }
  if (todayUsage.tokens + promptTokens > plan.daily_tokens) {
    await logEvent(c.env, userId, "limit_exceeded", {
      reason: "daily_tokens",
      used: todayUsage.tokens,
      requested: promptTokens,
    });
    return c.json(
      { error: "Daily token limit exceeded", code: "RATE_LIMIT" },
      429
    );
  }

  const built = buildPrompt({ message: prompt, context });
  const started = Date.now();
  return honoStream(c, async (s) => {
    setSSEHeaders(c);
    let outChars = 0;
    let chunkCount = 0;
    await streamText(
      c.env,
      built,
      async (text) => {
        outChars += text.length;
        chunkCount += 1;
        await s.write(formatSSE("chunk", { text }));
      },
      async (metadata) => {
        await s.write(formatSSE("metadata", metadata));
      },
      async (err) => {
        await s.write(formatSSE("error", { error: err, code: "STREAM_ERROR" }));
      }
    );
    const elapsed = Date.now() - started;
    const completionTokens = estimateTokensFromChars(outChars);
    // Log usage and events, bump KV
    await Promise.all([
      logUsage(
        c.env,
        userId,
        "gemini",
        "gemini-2.5-flash",
        promptTokens,
        completionTokens
      ),
      bumpTodayUsageKV(c.env, userId, {
        tokens: promptTokens + completionTokens,
        requests: 1,
      }),
      logEvent(c.env, userId, "request", {
        endpoint: "/api/request/stream",
        tokens_in: promptTokens,
        tokens_out: completionTokens,
        chunks: chunkCount,
        duration_ms: elapsed,
      }),
    ]);
    const after = await getTodayUsageKV(c.env, userId);
    console.log("[/api/request/stream] today usage after", after);
    await s.write(
      formatSSE("done", { success: true, processing_time: elapsed })
    );
  });
});
