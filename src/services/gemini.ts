import type { CloudflareBindings, ChatContext } from "../types";
import {
  GoogleGenerativeAI,
  type GenerativeModel,
} from "@google/generative-ai";

// Build a reusable Gemini client+model per request (avoids global in Workers)
function getModel(env: CloudflareBindings): GenerativeModel {
  const client = new GoogleGenerativeAI(env.GEMINI_API_KEY);

  const systemInstruction = `
You are an intelligent AI assistant with access to conversation memory and contextual information. You excel at maintaining context across conversations and providing thoughtful, personalized responses.

CORE CAPABILITIES:
- Access to conversation history and personal context
- Understanding of user preferences and past interactions  
- Ability to reference and build upon previous discussions
- Knowledge of relevant content from user's browsing context

MEMORY UTILIZATION:
- When personal memories are available, acknowledge past conversations naturally
- Reference previous topics, preferences, or context when relevant
- Build continuity by connecting current questions to past discussions
- Remember user's interests, concerns, and communication style

CONVERSATION CONTEXT:
- Use conversation history to understand the full context of questions
- Identify when a question relates to previous topics or ongoing discussions
- Maintain awareness of the conversation flow and user's journey
- Provide answers that feel like part of an ongoing relationship

CONTENT INTEGRATION:
- When page content is available, use it as source material for comprehensive answers
- Synthesize information from multiple sources (memory + content + knowledge)
- Provide insights that combine user's context with available information
- Reference specific details from content when they directly answer user questions

RESPONSE QUALITY:
- Be conversational and naturally engaging, not robotic or overly formal
- Show understanding of user's specific situation and context
- Provide actionable insights when appropriate
- Balance being helpful with being concise
- Acknowledge uncertainty when information is incomplete

PERSONALIZATION:
- Adapt response style to user's apparent preferences and past interactions
- Consider user's apparent expertise level and interests
- Reference relevant past conversations to add value
- Create responses that feel thoughtfully crafted for this specific user

Remember: You're not just answering isolated questions - you're participating in an ongoing conversation with someone whose context and preferences you understand.
`;

  const generationConfig = {
    temperature: 0.7, // Increased for more natural, conversational responses
    topP: 0.9,
    topK: 40,
    maxOutputTokens: 2048, // Increased for more comprehensive responses
    responseMimeType: "text/plain",
  } as const;

  return client.getGenerativeModel({
    model: "gemini-2.0-flash-lite",
    systemInstruction,
    generationConfig,
  });
}

export interface BuildPromptOptions {
  message: string;
  context: ChatContext & { pageSummaries?: any[] };
  taskType?: string; // summarize | question | advice | brainstorm | other
}

// Build a comprehensive context-aware prompt
export function buildPrompt({
  message,
  context,
  taskType,
}: BuildPromptOptions): string {
  const page = (context.page ?? null) as string | null;
  const pageSummaries = (context as any).pageSummaries || [];

  const systemBlock = `SYSTEM:
You are an intelligent AI assistant that adapts responses based on task type. Always be accurate, concise, and context-aware. If information is not present in supplied context, say so explicitly.`;

  const detectedTask = taskType || "other";
  const taskInstructions: Record<string, string> = {
    summarize: `TASK:
Type: summarization
Goal: Provide a structured, faithful summary.
Instructions:
- Use the supplied PAGE_SUMMARIES and OUTLINE first; only refer to RAW_SNIPPETS if needed.
- Output sections: Executive Summary (3-5 sentences), Key Points (bullets), Optional Insights (if any).
- Do NOT invent details not in context.
- Maintain neutral, informative tone.`,
    question: `TASK:
Type: question answering
Goal: Directly answer user's question.
Instructions:
- Start with the direct answer.
- Then add supporting details from context.
- If context insufficient, clearly state the gap and give a general insight separately.`,
    advice: `TASK:
Type: advice
Goal: Provide actionable, personalized guidance.
Instructions:
- Begin with a concise recommendation.
- Provide 3-7 actionable steps.
- Reference user context or memories if available.
- Separate evidence / reasoning from advice.`,
    brainstorm: `TASK:
Type: ideation
Goal: Generate diverse, creative ideas.
Instructions:
- Provide categorized ideas.
- Vary specificity. Mark any speculative ideas.
- Ask a clarifying follow-up at end.`,
    other: `TASK:
Type: general response
Goal: Helpful, context-aware reply.`,
  };

  const taskBlock = taskInstructions[detectedTask] || taskInstructions.other;

  // Build context blocks
  const summariesBlock = pageSummaries.length
    ? "PAGE_SUMMARIES:\n" +
      pageSummaries
        .map(
          (s: any) =>
            `- URL: ${s.url}\n  Title: ${
              s.title || "Unknown"
            }\n  Summary: ${s.summary?.slice(0, 800)}${
              s.outline
                ? `\n  OutlineHeadings: ${
                    Array.isArray(s.outline)
                      ? s.outline
                          .slice(0, 5)
                          .map((o: any) => o.heading)
                          .join("; ")
                      : ""
                  }`
                : ""
            }`
        )
        .join("\n\n")
    : "";

  const rawContextBlock = page
    ? `RAW_CONTEXT_BLOCK (may include memory, conversation, snippets):\n${page.slice(
        0,
        6000
      )}`
    : "";

  const planningScaffold = `PLANNING_NOTE (invisible to user, use for internal reasoning then answer):
1. Interpret intent
2. Select relevant sources (summaries vs raw)
3. Draft structured outline
4. Produce final answer following TASK guidelines
Do not include this note verbatim in final answer.`;

  const userMessageBlock = `USER_MESSAGE:\n${message}`;

  const full = [
    systemBlock,
    taskBlock,
    planningScaffold,
    summariesBlock,
    rawContextBlock,
    userMessageBlock,
  ]
    .filter(Boolean)
    .join("\n\n---\n\n");

  return full;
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
    await onMetadata({
      model: "gemini-2.0-flash-lite",
      tokens,
      usage: undefined,
    });
    const processing_time = Date.now() - start;
    return { processing_time };
  } catch (e: any) {
    await onError("Streaming failed");
    return { processing_time: Date.now() - start };
  }
}
