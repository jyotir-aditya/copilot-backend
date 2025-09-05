import { createClient } from "@supabase/supabase-js";
import type { Context, Next } from "hono";
import type { CloudflareBindings } from "../types";

// Verify Supabase JWT and attach user to context
export async function supabaseAuth(
  c: Context<{ Bindings: CloudflareBindings; Variables: { user: unknown } }>,
  next: Next
) {
  const authHeader = c.req.header("Authorization");
  if (!authHeader?.startsWith("Bearer ")) {
    return c.json(
      { error: "Authentication required", code: "UNAUTHORIZED" },
      401
    );
  }

  const token = authHeader.slice(7);
  try {
    const supabase = createClient(c.env.SUPABASE_URL, c.env.SUPABASE_ANON_KEY, {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
        detectSessionInUrl: false,
      },
    });

    const { data, error } = await supabase.auth.getUser(token);
    if (error || !data.user) {
      return c.json({ error: "Invalid token", code: "UNAUTHORIZED" }, 401);
    }

    c.set("user", data.user);
    await next();
  } catch (err) {
    return c.json(
      { error: "Authentication failed", code: "UNAUTHORIZED" },
      401
    );
  }
}
