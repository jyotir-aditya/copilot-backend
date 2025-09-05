import { createClient } from "@supabase/supabase-js";
import type { CloudflareBindings } from "../types";

function supaAdmin(env: CloudflareBindings) {
  return createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, {
    auth: { persistSession: false },
  });
}

/**
 * Insert a usage log row. Only the backend (service role) writes to this table.
 */
export async function logUsage(
  env: CloudflareBindings,
  userId: string,
  provider: string,
  model: string,
  tokensIn: number,
  tokensOut: number
) {
  const supa = supaAdmin(env);
  await supa.from("usage_logs").insert({
    user_id: userId,
    provider,
    model,
    tokens_in: tokensIn,
    tokens_out: tokensOut,
  });
}

/**
 * Insert an analytics event row. Only the backend writes.
 */
export async function logEvent(
  env: CloudflareBindings,
  userId: string,
  eventType: string,
  metadata: Record<string, unknown> = {}
) {
  const supa = supaAdmin(env);
  await supa.from("events").insert({
    user_id: userId,
    event_type: eventType,
    metadata,
  });
}
