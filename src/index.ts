import { Hono } from "hono";
import { cors } from "hono/cors";
import { chat } from "./routes/chat";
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

// Protect legacy/compat chat endpoints with Supabase auth (server round-trip)
// New metered endpoints under /api/request use JWKS auth per-route
app.use("/api/chat/*", supabaseAuth);

// Chat routes
app.route("/api/chat", chat);

// Core routes
app.route("/api", core);

export default app;
