import { Hono } from "hono";
import { cors } from "hono/cors";
import { chat } from "./routes/chat";
import { memory } from "./routes/memory";
import replan from "./routes/replan";
import planV2 from "./routes/planV2";
import { intelligentAgent } from "./routes/intelligentAgent";
import { supabaseAuth } from "./middleware/auth";
import type { CloudflareBindings } from "./types";
import { core } from "./routes/core";
import { handleScheduled } from "./workers/scheduled";
import { runMaintenanceWorkers } from "./services/workers";

// Minimal ExecutionContext type to satisfy TS without additional deps
interface ExecutionContext {
  waitUntil(promise: Promise<any>): void;
  passThroughOnException(): void;
}

const app = new Hono<{
  Bindings: CloudflareBindings;
  Variables: { user: unknown };
}>();

// CORS for browser extension usage
app.use(
  "*",
  cors({
    origin: ["chrome-extension://*", "*"],
    allowHeaders: ["Content-Type", "Authorization"],
    allowMethods: ["POST", "GET", "OPTIONS", "PATCH", "DELETE"],
  })
);

app.get("/", (c) => c.text("AI Browser Backend is running v0.1.0"));

// Test endpoint to show embedding provider status
app.get("/api/embedding-status", (c) => {
  const hasVoyage = !!c.env.VOYAGE_API_KEY;
  const hasOpenAI = !!c.env.OPENAI_API_KEY;

  let provider = "none";
  let details = "No embedding provider configured";

  if (hasVoyage && c.env.VOYAGE_API_KEY) {
    provider = "voyage";
    details = `Voyage AI configured (key length: ${c.env.VOYAGE_API_KEY.length})`;
  } else if (hasOpenAI && c.env.OPENAI_API_KEY) {
    provider = "openai";
    details = `OpenAI configured (key length: ${c.env.OPENAI_API_KEY.length})`;
  }

  return c.json({
    status: "success",
    embedding_provider: provider,
    details,
    available_providers: {
      voyage: hasVoyage,
      openai: hasOpenAI,
    },
  });
});

// Protect legacy/compat chat endpoints with Supabase auth (server round-trip)
// New metered endpoints under /api/request use JWKS auth per-route
app.use("/api/chat/*", supabaseAuth);

// Chat routes
app.route("/api/chat", chat);

// Core routes
app.route("/api", core);

// Memory & RAG routes (with JWT auth middleware)
app.route("/api", memory);
// Intelligent agent routes (visual tools, verification, planning)
app.route("/api/agent", intelligentAgent);

// Self-healing replan route (with JWT auth middleware)
app.route("/api/agent/replan", replan);

// V2 Lightweight planning route (with JWT auth middleware) - separate path to avoid conflicts
app.route("/api/v2/agent/plan", planV2);

// Note: /api/agent/find-element is handled by intelligentAgent routes above
// The findElement.ts module is kept for reference but not actively used

// Local/dev manual maintenance trigger (NOT for production exposure)
app.post("/internal/maintenance/run", async (c) => {
  // Require a shared secret header to reduce accidental exposure
  const provided = c.req.header("x-maintenance-token");
  const expected = (c.env as any).MAINTENANCE_DEV_TOKEN;
  if (!expected || provided !== expected) {
    return c.json({ status: "error", error: "Unauthorized" }, 401);
  }
  const started = Date.now();
  try {
    await runMaintenanceWorkers(c.env);
    return c.json({
      status: "success",
      ms: Date.now() - started,
    });
  } catch (e) {
    return c.json(
      { status: "error", error: (e as any)?.message || "maintenance_failed" },
      500
    );
  }
});

// Combined export for Cloudflare Workers
export default {
  fetch(request: Request, env: CloudflareBindings, ctx: ExecutionContext) {
    return (app as any).fetch(request, env, ctx);
  },
  scheduled: handleScheduled,
};
