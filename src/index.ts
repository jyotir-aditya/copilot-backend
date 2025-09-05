import { Hono } from "hono";
import { cors } from "hono/cors";
import { chat } from "./routes/chat";
import { supabaseAuth } from "./middleware/auth";
import type { CloudflareBindings } from "./types";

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

// Protect API with Supabase auth
app.use("/api/*", supabaseAuth);

// Chat routes
app.route("/api/chat", chat);

export default app;
