import { GoogleGenerativeAI } from "@google/generative-ai";
import type { CloudflareBindings } from "../../../types";
import { ProviderAdapter } from "../base";

const GEMINI_DEFAULT_MODEL = "gemini-2.0-flash-lite";

export function getGeminiModel(env: CloudflareBindings, model: string) {
  const client = new GoogleGenerativeAI(env.GEMINI_API_KEY);
  const systemInstruction = `You are an intelligent AI assistant leveraging provided structured context.`;
  const generationConfig = {
    temperature: 0.7,
    topP: 0.9,
    topK: 40,
    maxOutputTokens: 2048,
    responseMimeType: "text/plain",
  } as const;
  console.log(`Using Gemini model: ${model}`);
  return client.getGenerativeModel({
    model: model || GEMINI_DEFAULT_MODEL,
    systemInstruction,
    generationConfig,
  });
}

export const geminiAdapter: ProviderAdapter = {
  name: "gemini",
  supportsStreaming: true,
  async generate(env, model, prompt) {
    const m = getGeminiModel(env, model || GEMINI_DEFAULT_MODEL);
    const start = Date.now();
    const result = await m.generateContent({
      contents: [{ role: "user", parts: [{ text: prompt }] }],
    });
    const text = result.response.text();
    return { text, processing_time: Date.now() - start, model };
  },
  async stream(env, model, prompt, onChunk, onMetadata, onError) {
    const m = getGeminiModel(env, model || GEMINI_DEFAULT_MODEL);
    const start = Date.now();
    let tokens = 0;
    try {
      const streaming = await m.generateContentStream({
        contents: [{ role: "user", parts: [{ text: prompt }] }],
      });
      for await (const chunk of streaming.stream) {
        const part = chunk.candidates?.[0]?.content?.parts?.[0];
        const text = (
          part && "text" in part ? (part as any).text : ""
        ) as string;
        if (text) {
          tokens += 1;
          await onChunk(text);
        }
      }
      await onMetadata({ model, tokens });
      return { processing_time: Date.now() - start };
    } catch (e: any) {
      await onError(e.message || "Streaming failed");
      return { processing_time: Date.now() - start };
    }
  },
  async listModels() {
    // Static list placeholder; could call an endpoint if available
    return ["gemini-2.0-flash-lite", "gemini-1.5-flash", "gemini-1.5-pro"];
  },
};
