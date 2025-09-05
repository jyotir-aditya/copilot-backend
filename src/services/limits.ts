import { createClient } from "@supabase/supabase-js";
import type { CloudflareBindings } from "../types";

export type PlanInfo = {
  id: string;
  daily_requests: number;
  daily_tokens: number;
  max_tokens_per_request: number;
};

/**
 * Load the user's current plan from Supabase using the service role key.
 * This respects RLS for reads and centralizes plan lookups.
 */
export async function getUserPlan(
  env: CloudflareBindings,
  userId: string
): Promise<PlanInfo> {
  if (!env.SUPABASE_URL) {
    console.error("[limits.getUserPlan] missing SUPABASE_URL env var");
    throw new Error("Server misconfigured: SUPABASE_URL is missing");
  }
  if (!env.SUPABASE_SERVICE_ROLE_KEY) {
    console.error(
      "[limits.getUserPlan] missing SUPABASE_SERVICE_ROLE_KEY env var"
    );
    throw new Error(
      "Server misconfigured: SUPABASE_SERVICE_ROLE_KEY is missing"
    );
  }
  const supa = createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, {
    auth: { persistSession: false },
  });
  const { data: userRow, error: uerr } = await supa
    .from("users")
    .select("plan")
    .eq("id", userId)
    .single();
  if (uerr || !userRow) throw new Error("User not found");

  const planId = userRow.plan ?? "free";
  const { data: plan, error: perr } = await supa
    .from("plans")
    .select("id,daily_requests,daily_tokens,max_tokens_per_request")
    .eq("id", planId)
    .single();
  if (perr || !plan) throw new Error("Plan not found");
  const coerced: PlanInfo = {
    id: (plan as any).id,
    daily_requests: Number((plan as any).daily_requests) || 0,
    daily_tokens: Number((plan as any).daily_tokens) || 0,
    max_tokens_per_request: Number((plan as any).max_tokens_per_request) || 0,
  };
  return coerced;
}

/**
 * Read today's usage counters from KV.
 * Key format: kv:usage:<user_id>:<YYYY-MM-DD>
 */
export async function getTodayUsageKV(env: CloudflareBindings, userId: string) {
  const kv = env.USAGE_KV || env.KV;
  if (!kv) {
    console.warn(
      "[limits.getTodayUsageKV] No KV binding found (USAGE_KV or KV). Returning zeros."
    );
    return { requests: 0, tokens: 0 };
  }
  const today = new Date().toISOString().slice(0, 10);
  const key = `kv:usage:${userId}:${today}`;
  try {
    const raw = await kv.get(key);
    console.log("[limits.getTodayUsageKV] read", { key, found: Boolean(raw) });
    if (!raw) return { requests: 0, tokens: 0 };
    return JSON.parse(raw) as { requests: number; tokens: number };
  } catch (e) {
    console.warn("[limits.getTodayUsageKV] read/parse error, returning zeros", {
      key,
      error: String(e),
    });
    return { requests: 0, tokens: 0 };
  }
}

/**
 * Atomically bump today's counters in KV. We accept a delta for requests/tokens
 * and store the object back with a 2-day TTL.
 */
export async function bumpTodayUsageKV(
  env: CloudflareBindings,
  userId: string,
  delta: { requests?: number; tokens?: number }
) {
  const kv = env.USAGE_KV || env.KV;
  if (!kv) {
    console.warn(
      "[limits.bumpTodayUsageKV] No KV binding found (USAGE_KV or KV). Skipping write."
    );
    return;
  }
  const today = new Date().toISOString().slice(0, 10);
  const key = `kv:usage:${userId}:${today}`;
  const current = await getTodayUsageKV(env, userId);
  const next = {
    requests: current.requests + (delta.requests ?? 0),
    tokens: current.tokens + (delta.tokens ?? 0),
  };
  // Set TTL to ~2 days to allow day boundary slop
  await kv.put(key, JSON.stringify(next), { expirationTtl: 172800 });
  console.log("[limits.bumpTodayUsageKV] write", {
    key,
    next,
    expirationTtl: 172800,
  });
}

/** Check per-request token ceiling from plan. */
export function checkRequestCap(plan: PlanInfo, reqTokens: number): boolean {
  return reqTokens <= plan.max_tokens_per_request;
}
