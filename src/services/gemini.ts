import type { CloudflareBindings, ChatContext } from "../types";
import {
  GoogleGenerativeAI,
  type GenerativeModel,
} from "@google/generative-ai";

// Build a reusable Gemini client+model per request (avoids global in Workers)
function getModel(env: CloudflareBindings): GenerativeModel {
  const client = new GoogleGenerativeAI(env.GEMINI_API_KEY);
  // Guidance and defaults for more grounded, selection-focused answers
  const systemInstruction = `
You are an AI assistant embedded in a browser extension. You will receive a JSON object named CONTEXT. Use it to understand the user's intent and disambiguate terms, but do not treat it as an authoritative source.

Principles:
- Answer from your general knowledge. Use CONTEXT (selection/summary/page) only as hints to interpret the question (entities, scope, domain).
- Do not rely on the provided text as evidence. If it conflicts with well-established knowledge, prioritize your knowledge.
- Avoid meta-phrases like "Based on the provided text" or "According to the selection". Respond directly and concisely.
- If the question is a verification (e.g., "is it true"), assess the claim using your knowledge. If uncertain, say so briefly.
- Keep answers factual, neutral, and concise (2–5 sentences). Include short, relevant details when helpful.

No-context mode:
- If selection, summary, and page are all missing/empty, treat this as "no_context" mode.
- In no_context mode, ignore url/title for content. Answer directly and concisely from general knowledge.
- If the question requires external facts you cannot verify, state the limitation briefly.
`;

  const generationConfig = {
    temperature: 0.3,
    topP: 0.9,
    topK: 40,
    maxOutputTokens: 1024,
    // Keep output as text/plain to preserve current API/streaming contract
    responseMimeType: "text/plain",
  } as const;

  // You can change to gemini-2.0-flash-lite for deeper reasoning if needed.
  return client.getGenerativeModel({
    model: "gemini-2.0-flash-lite",
    systemInstruction,
    generationConfig,
  });
}

export interface BuildPromptOptions {
  message: string;
  context: ChatContext;
}

// Build a structured JSON prompt while keeping response format as plain text.
// This helps the model follow clear priorities and reduces ambiguity.
export function buildPrompt({ message, context }: BuildPromptOptions): string {
  const selection = (context.selection ?? null) as string | null;
  const summary = (context.summary ?? null) as string | null;
  const page = (context.page ?? null) as string | null;
  const hasContext = Boolean(
    (typeof selection === "string" && selection.trim().length > 0) ||
      (typeof summary === "string" && summary.trim().length > 0) ||
      (typeof page === "string" && page.trim().length > 0)
  );

  const prompt = {
    task: "answer_user_query",
    mode: hasContext ? "contextual" : "no_context",
    context_role: "disambiguation_only", // context is a hint, not a source of truth
    signals_priority: ["selection", "summary", "page", "meta"],
    user_message: message,
    context: {
      selection: selection ?? null,
      summary: summary ?? null,
      page: page ?? null,
      url: context.url ?? null,
      title: context.title ?? null,
    },
    guidelines: {
      usage:
        "Use CONTEXT only to understand intent, entities, and scope. Do not treat it as evidence.",
      truthfulness:
        "Answer from general knowledge; if verifying a claim, assess against your knowledge. If uncertain, say so briefly.",
      concision: "2–5 sentences, factual and neutral.",
      phrasing:
        "Do not say 'based on the provided text' or similar. Respond directly.",
      no_context_behavior:
        "If mode is 'no_context', ignore url/title and answer directly from general knowledge.",
    },
  } as const;

  return [
    "You will receive a JSON object named CONTEXT. Use it to understand and disambiguate the question, but answer from your general knowledge.",
    "Do not reference the CONTEXT explicitly in your wording.",
    "CONTENTS: CONTEXT follows below:",
    JSON.stringify({ CONTEXT: prompt }, null, 2),
  ].join("\n\n");
}

export async function generateText(env: CloudflareBindings, prompt: string) {
  const model = getModel(env);
  const start = Date.now();
  const result = await model.generateContent({
    contents: [{ role: "user", parts: [{ text: prompt }] }],
  });
  const text = result.response.text();
  const processing_time = Date.now() - start;
  return { text, processing_time, model: "gemini-2.0-flash-lite" };
}

export async function streamText(
  env: CloudflareBindings,
  prompt: string,
  onChunk: (text: string) => Promise<void>,
  onMetadata: (meta: {
    model?: string;
    tokens?: number;
    usage?: {
      prompt_tokens: number;
      completion_tokens: number;
      total_tokens: number;
    };
  }) => Promise<void>,
  onError: (err: string) => Promise<void>
) {
  const model = getModel(env);
  const start = Date.now();
  let tokens = 0;
  try {
    const streaming = await model.generateContentStream({
      contents: [{ role: "user", parts: [{ text: prompt }] }],
    });
    for await (const chunk of streaming.stream) {
      const part = chunk.candidates?.[0]?.content?.parts?.[0];
      const text = (part && "text" in part ? (part as any).text : "") as string;
      if (text) {
        tokens += 1;
        await onChunk(text);
      }
    }
    await onMetadata({ model: "gemini-2.0-flash-lite", tokens, usage: undefined });
    const processing_time = Date.now() - start;
    return { processing_time };
  } catch (e: any) {
    await onError("Streaming failed");
    return { processing_time: Date.now() - start };
  }
}
