import { Hono } from "hono";
import { stream as honoStream } from "hono/streaming";
import { ChatRequestSchema } from "../schemas/chat";
import type { CloudflareBindings } from "../types";
import { buildPrompt, generateText, streamText } from "../services/models";
import { formatSSE, setSSEHeaders } from "../utils/sse";

export const chat = new Hono<{
  Bindings: CloudflareBindings;
  Variables: { user: unknown };
}>();

// POST /api/chat - standard JSON response
chat.post("/", async (c) => {
  try {
    const body = await c.req.json();
    const parsed = ChatRequestSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        { error: "Invalid request format", code: "INVALID_REQUEST" },
        400
      );
    }

    const { message, context } = parsed.data;
    const prompt = buildPrompt({ message, context });
    const start = Date.now();
    const modelSpec = c.req.query("model") || undefined;
    const { text, processing_time, model } = await generateText(
      c.env,
      prompt,
      modelSpec
    );

    return c.json({
      message: text,
      success: true,
      metadata: { model, processing_time },
    });
  } catch (e) {
    return c.json(
      { error: "Internal server error", code: "INTERNAL_ERROR" },
      500
    );
  }
});

// POST /api/chat/stream - SSE streaming
chat.post("/stream", async (c) => {
  try {
    const body = await c.req.json();
    const parsed = ChatRequestSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        { error: "Invalid request format", code: "INVALID_REQUEST" },
        400
      );
    }
    const { message, context } = parsed.data;
    const prompt = buildPrompt({ message, context });

    return honoStream(c, async (stream) => {
      setSSEHeaders(c);
      const modelSpec = c.req.query("model") || undefined;
      const { processing_time } = await streamText(
        c.env,
        prompt,
        async (text) => {
          await stream.write(formatSSE("chunk", { text }));
        },
        async (metadata) => {
          await stream.write(formatSSE("metadata", metadata));
        },
        async (err) => {
          await stream.write(
            formatSSE("error", { error: err, code: "STREAM_ERROR" })
          );
        },
        modelSpec
      );
      await stream.write(formatSSE("done", { success: true, processing_time }));
    });
  } catch (e) {
    return c.json(
      { error: "Internal server error", code: "INTERNAL_ERROR" },
      500
    );
  }
});
