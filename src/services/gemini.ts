export { buildPrompt, generateText, streamText } from "./models";
export * from "./models";

// Re-export getGeminiModel for direct access
export { getGeminiModel } from "./models/providers/gemini";
