import { Hono } from "hono";
import { cors } from "hono/cors";
import { chat } from "./routes/chat";
import { memory } from "./routes/memory";
import { supabaseAuth } from "./middleware/auth";
import type { CloudflareBindings } from "./types";
import { core } from "./routes/core";

// App with typed bindings for Cloudflare env vars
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
    allowMethods: ["POST", "GET", "OPTIONS"],
  })
);

app.get("/", (c) => c.text("AI Browser Backend is running"));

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

export default app;
