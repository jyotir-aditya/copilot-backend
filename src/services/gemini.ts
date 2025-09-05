import type { CloudflareBindings, ChatContext } from "../types";
import {
  GoogleGenerativeAI,
  type GenerativeModel,
} from "@google/generative-ai";

// Build a reusable Gemini client+model per request (avoids global in Workers)
function getModel(env: CloudflareBindings): GenerativeModel {
  const client = new GoogleGenerativeAI(env.GEMINI_API_KEY);
  // Use a stable, capable model. You can change to gemini-1.5-pro if needed.
  return client.getGenerativeModel({ model: "gemini-1.5-flash" });
}

export interface BuildPromptOptions {
  message: string;
  context: ChatContext;
}

export function buildPrompt({ message, context }: BuildPromptOptions): string {
  const parts: string[] = [];
  if (context.summary) parts.push(`Summary: ${context.summary}`);
  if (context.selection) parts.push(`Selection:\n${context.selection}`);
  if (context.page) parts.push(`Page: ${context.page}`);
  parts.push(`URL: ${context.url}`);
  parts.push(`Title: ${context.title}`);
  parts.push("\nUser question: " + message);
  return parts.join("\n");
}

export async function generateText(env: CloudflareBindings, prompt: string) {
  const model = getModel(env);
  const start = Date.now();
  const result = await model.generateContent({
    contents: [{ role: "user", parts: [{ text: prompt }] }],
  });
  const text = result.response.text();
  const processing_time = Date.now() - start;
  return { text, processing_time, model: "gemini-1.5-flash" };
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
    await onMetadata({ model: "gemini-1.5-flash", tokens, usage: undefined });
    const processing_time = Date.now() - start;
    return { processing_time };
  } catch (e: any) {
    await onError("Streaming failed");
    return { processing_time: Date.now() - start };
  }
}
