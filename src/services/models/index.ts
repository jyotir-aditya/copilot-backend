import type { ChatContext, CloudflareBindings } from "../../types";
import { registerProvider, resolveProvider, listProviders } from "./base";
import { geminiAdapter } from "./providers/gemini";
import { openAIAdapter } from "./providers/openai";

// Register built-in providers immediately (module side-effect)
registerProvider(geminiAdapter);
registerProvider(openAIAdapter);

export { listProviders };

export interface BuildPromptOptions {
  message: string;
  context: ChatContext & { pageSummaries?: any[] };
  taskType?: string;
}

// Reusing prior prompt assembly (trimmed for multi-provider neutrality)
export function buildPrompt({
  message,
  context,
  taskType,
}: BuildPromptOptions): string {
  // Extract supplied contextual artifacts
  const page = (context.page ?? null) as string | null;
  const pageSummaries = (context as any).pageSummaries || [];

  // Detected task (from lightweight classifier); defaults to generic handling
  const detectedTask = taskType || "other";

  // Task specific supplements (kept intentionally short so base system prompt stays dominant)
  const taskInstructions: Record<string, string> = {
    summarize:
      "Goal: produce a faithful, well‑structured summary (sections + key bullets). Preserve factual nuance. Don't invent details.",
    question:
      "Goal: answer the question directly in the first sentence, then add supporting detail. If ambiguous, briefly state needed clarification and give best assumption.",
    advice:
      "Goal: give pragmatic, stepwise recommendations. Provide rationale + (if relevant) risks & alternatives.",
    brainstorm:
      "Goal: generate diverse, non‑redundant ideas grouped by theme. Conclude with 1 short clarifying question to refine direction.",
    other:
      "Goal: provide a helpful, context‑aware, precise response using both general knowledge and any relevant supplied material.",
  };

  // Build structured context blocks (each optional)
  const summariesBlock = pageSummaries.length
    ? [
        "CONTEXT.PAGE_SUMMARIES:",
        ...pageSummaries.map(
          (s: any, i: number) =>
            `#${i + 1}\nURL: ${s.url}\nTitle: ${
              s.title || "Unknown"
            }\nSummary: ${(s.summary || "").slice(0, 1000)}`
        ),
      ].join("\n\n")
    : "";

  const rawContextBlock = page
    ? `CONTEXT.RAW:\n${page.slice(0, 8000)}` // cap to avoid runaway token usage
    : "";

  // High level meta guidance (single source of truth for philosophy of answer)
  const systemPreamble = `SYSTEM:\nYou are an AI copilot.\n\nYour mandate:\n1. Use your broad internal knowledge to answer the user's request.\n2. Treat any provided context (page summaries, raw excerpts, memories, prior turns) as supplementary clues to disambiguate intent, enrich accuracy, surface specifics, or cite concrete facts.\n3. NEVER constrain your reasoning only to provided context if it is incomplete or irrelevant; gracefully fall back on general knowledge.\n4. If context conflicts with widely‑established facts, note the discrepancy and favor the most reliable interpretation (explain briefly).\n5. Be concise first, then optionally elaborate. Prefer clear structure (bullets / sections) when helpful.\n6. If you are uncertain, be transparent and (optionally) suggest what extra info would resolve ambiguity.\n7. Do not hallucinate citations. Only reference a URL or title if it appears in context.\n`;
  const markdownDirective = `OUTPUT_FORMAT (MANDATORY):\n- Always respond in GitHub-Flavored Markdown (GFM).\n- Use headings (\`#\`..\`####\`) judiciously for logical sections.\n- Prefer bullet lists for unordered items; numbered lists for sequences.\n- Use fenced code blocks with language tags for code (e.g. \`\`\`ts).\n- Tables allowed for compact comparisons (2–6 rows).\n- Avoid wrapping whole answer inside a single code block.\n- If user explicitly wants raw JSON/data, provide it in a fenced block plus a short explanation.\n- Finish with an optional **Key Takeaway** or **Next Steps** section when valuable.`;

  const taskBlock = `TASK_CLASSIFICATION: ${detectedTask}\n${taskInstructions[detectedTask]}`;

  const responseGuidance = `RESPONSE_STYLE_GUIDANCE:\n- Start with the direct answer or primary result.\n- Integrate relevant supplied context naturally (no forced quoting).\n- Only include information from context if it substantively improves precision or personalization.\n- If context appears irrelevant, optionally ignore it and proceed.\n- End with a concise next step or key takeaway when appropriate.`;

  const safetyReminders = `SAFETY & INTEGRITY:\n- Avoid fabricating statistics, URLs, or proprietary code.\n- Mark speculative reasoning with phrases like "It is likely" or "One plausible explanation".\n- No sensitive personal data synthesis.`;

  const userBlock = `USER_MESSAGE:\n${message}`;

  // Assemble final prompt with consistent separators; exclude empty blocks
  return [
    systemPreamble,
    markdownDirective,
    taskBlock,
    responseGuidance,
    safetyReminders,
    summariesBlock,
    rawContextBlock,
    userBlock,
    "INSTRUCTIONS_EXECUTION_ORDER:\n1) Understand intent 2) Identify task adjustments 3) Draft concise core answer 4) Enrich with relevant context 5) Add structure/steps if task warrants 6) Provide optional refinement suggestion if beneficial.",
  ]
    .filter(Boolean)
    .join("\n\n---\n\n");
}

export async function generateText(
  env: CloudflareBindings,
  prompt: string,
  modelSpec?: string,
  options?: Record<string, any>
) {
  const { adapter, model } = resolveProvider(modelSpec);
  console.log(`Using provider: ${adapter.name}, model: ${model}`);
  return adapter.generate(env, model, prompt, options);
}

export async function streamText(
  env: CloudflareBindings,
  prompt: string,
  onChunk: (text: string) => Promise<void>,
  onMetadata: (meta: any) => Promise<void>,
  onError: (err: string) => Promise<void>,
  modelSpec?: string,
  options?: Record<string, any>
) {
  const { adapter, model } = resolveProvider(modelSpec);
  return adapter.stream(
    env,
    model,
    prompt,
    onChunk,
    onMetadata,
    onError,
    options
  );
}
