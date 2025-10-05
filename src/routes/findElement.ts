/**
 * LLM-Based Element Finder
 *
 * Uses LLM to disambiguate element matches by understanding task context.
 * This is called when heuristic matcher has ambiguous results (similar scores).
 */

import { z } from "zod";
import { GoogleGenerativeAI } from "@google/generative-ai";

// ============= Schemas =============

const ElementSchema = z.object({
  index: z.number(),
  nodeId: z.number(),
  tag: z.string(),
  text: z.string(),
  ariaLabel: z.string().optional(),
  role: z.string().optional(),
  placeholder: z.string().optional(),
  visible: z.boolean(),
  context: z.string().optional(),
});

const FindElementRequestSchema = z.object({
  task: z
    .string()
    .describe("The overall task the user is trying to accomplish"),
  intent: z
    .string()
    .describe('The specific element to find (e.g., "first song result")'),
  currentUrl: z.string().describe("Current page URL for context"),
  history: z.array(z.string()).describe("Recent action history"),
  elements: z
    .array(ElementSchema)
    .describe("Top candidate elements from heuristic matcher"),
});

const FindElementResponseSchema = z.object({
  index: z.number().describe("Index in the provided elements array"),
  nodeId: z.number().describe("The nodeId to click"),
  confidence: z
    .enum(["high", "medium", "low"])
    .describe("Confidence in the match"),
  reasoning: z.string().describe("Brief explanation of the choice"),
});

type FindElementRequest = z.infer<typeof FindElementRequestSchema>;
type FindElementResponse = z.infer<typeof FindElementResponseSchema>;

// ============= Helper Functions =============

/**
 * Format elements list for LLM
 */
function formatElementsList(elements: z.infer<typeof ElementSchema>[]): string {
  return elements
    .map((el) => {
      const parts = [`[${el.index}]`, el.tag.toUpperCase()];

      if (el.text) parts.push(`"${el.text}"`);
      if (el.ariaLabel) parts.push(`aria-label="${el.ariaLabel}"`);
      if (el.placeholder) parts.push(`placeholder="${el.placeholder}"`);
      if (el.role) parts.push(`role="${el.role}"`);
      if (el.context) parts.push(`context: ${el.context}`);

      parts.push(el.visible ? "✓ visible" : "✗ hidden");

      return parts.filter(Boolean).join(" ");
    })
    .join("\n");
}

/**
 * Build system prompt for element finding
 */
function buildSystemPrompt(): string {
  return `You are an expert UI element finder for web automation.

Your job is to find the BEST element that matches the user's intent, considering:
1. The overall task the user is trying to accomplish
2. The current page context (URL)
3. The action history (what has been done so far)
4. Whether elements are navigation/filters vs actual content
5. Element visibility and context

CRITICAL RULES FOR DISAMBIGUATION:

1. **Content vs Navigation**
   - PREFER content elements (links with full titles, article content)
   - PENALIZE navigation elements (filter buttons, tabs, menu items)
   - Example: "Songs" button is a FILTER, not a song to play

2. **Task Intent Understanding**
   - For "play" tasks → Choose playable content (videos, songs, articles)
   - For "search" tasks → Choose search boxes or search results
   - For "navigate" tasks → Choose navigation links
   - For "filter" tasks → Choose filter buttons

3. **Element Characteristics**
   - Long descriptive text (>20 chars) usually means content
   - Short generic text (<10 chars) usually means navigation
   - aria-labels with "filter", "tab", "menu" → navigation
   - Links/buttons with full titles → content

4. **Page Context**
   - On search results pages → prefer result items over filters
   - On video/music sites → prefer media content over UI chrome
   - On forms → prefer input fields over submit buttons (unless asked to submit)

5. **Visibility**
   - STRONGLY prefer visible elements
   - Only choose hidden elements if explicitly asked

RESPONSE FORMAT:
Return JSON with:
{
  "index": <element index from the provided list>,
  "nodeId": <element nodeId>,
  "confidence": "high" | "medium" | "low",
  "reasoning": "<brief explanation in 1-2 sentences>"
}

Example reasoning:
- "Element [1] is the actual song link with full title, while [0] is just a filter button"
- "Element [2] matches the task intent to play content, not navigate"
- "Element [0] is most visible and directly advances the play task"`;
}

/**
 * Build user prompt for element finding
 */
function buildUserPrompt(request: FindElementRequest): string {
  const elementsList = formatElementsList(request.elements);

  return `TASK: ${request.task}
CURRENT URL: ${request.currentUrl}
ACTION HISTORY: ${
    request.history.length > 0 ? request.history.join(" → ") : "None"
  }

FIND ELEMENT MATCHING: "${request.intent}"

AVAILABLE ELEMENTS (${
    request.elements.length
  } candidates from heuristic matcher):
${elementsList}

Analyze the elements considering the full task context and return the best match.`;
}

// ============= Main Handler =============

export async function POST(request: Request, env: any): Promise<Response> {
  const requestId = crypto.randomUUID().slice(0, 8);
  console.log(`🔍 [FindElement:${requestId}] === REQUEST START ===`);
  console.log(`   URL: ${request.url}`);
  console.log(`   Method: ${request.method}`);
  console.log(`   Headers:`, Object.fromEntries(request.headers.entries()));

  try {
    // Parse and validate request
    console.log(`🔍 [FindElement:${requestId}] Parsing request body...`);
    const body = await request.json();
    console.log(
      `🔍 [FindElement:${requestId}] Raw body keys:`,
      body && typeof body === "object" ? Object.keys(body) : "invalid"
    );
    console.log(
      `🔍 [FindElement:${requestId}] Body preview:`,
      JSON.stringify(body, null, 2).slice(0, 500)
    );

    console.log(`🔍 [FindElement:${requestId}] Validating schema...`);
    const data = FindElementRequestSchema.parse(body);

    console.log(
      `🤖 [FindElement:${requestId}] LLM matcher called for intent: "${data.intent}"`
    );
    console.log(`   Task: ${data.task}`);
    console.log(`   URL: ${data.currentUrl}`);
    console.log(`   Candidates: ${data.elements.length}`);
    console.log(
      `   Elements received:`,
      JSON.stringify(
        data.elements.map((el) => ({
          index: el.index,
          nodeId: el.nodeId,
          tag: el.tag,
          text: el.text?.slice(0, 50),
          visible: el.visible,
        })),
        null,
        2
      )
    );

    // Validate we have candidates
    if (data.elements.length === 0) {
      console.error(
        `❌ [FindElement:${requestId}] No elements provided in request`
      );
      return Response.json(
        {
          success: false,
          error: "No elements provided",
        },
        { status: 400 }
      );
    }

    // Build prompts
    console.log(`🔍 [FindElement:${requestId}] Building prompts...`);
    const systemPrompt = buildSystemPrompt();
    const userPrompt = buildUserPrompt(data);
    console.log(
      `🔍 [FindElement:${requestId}] System prompt length: ${systemPrompt.length}`
    );
    console.log(
      `🔍 [FindElement:${requestId}] User prompt length: ${userPrompt.length}`
    );

    // Initialize Gemini
    console.log(`🔍 [FindElement:${requestId}] Initializing Gemini...`);
    const genAI = new GoogleGenerativeAI(env.GEMINI_API_KEY);
    const model = genAI.getGenerativeModel({
      model: "gemini-2.0-flash-lite",
      generationConfig: {
        temperature: 0.1, // Low temperature for consistent results
        responseMimeType: "application/json",
        responseSchema: {
          type: "OBJECT" as any,
          properties: {
            index: {
              type: "NUMBER" as any,
              description: "Index in the provided elements array",
            },
            nodeId: {
              type: "NUMBER" as any,
              description: "The nodeId to click",
            },
            confidence: {
              type: "STRING" as any,
              enum: ["high", "medium", "low"],
              description: "Confidence in the match",
            },
            reasoning: {
              type: "STRING" as any,
              description: "Brief explanation of the choice",
            },
          },
          required: ["index", "nodeId", "confidence", "reasoning"],
        },
      },
    });

    // Call LLM
    console.log(`🔍 [FindElement:${requestId}] Calling Gemini LLM...`);
    const startTime = Date.now();
    const result = await model.generateContent([
      systemPrompt,
      "I understand. I will analyze elements and find the best match considering the full task context, prioritizing content over navigation.",
      userPrompt,
    ]);
    const duration = Date.now() - startTime;
    console.log(
      `🔍 [FindElement:${requestId}] LLM call completed in ${duration}ms`
    );

    // Parse response
    const responseText = result.response.text();
    console.log(
      `🔍 [FindElement:${requestId}] LLM response (${duration}ms):`,
      responseText
    );

    const llmResponse = JSON.parse(responseText);
    console.log(
      `🔍 [FindElement:${requestId}] Parsed LLM response:`,
      llmResponse
    );
    const validated = FindElementResponseSchema.parse(llmResponse);
    console.log(`🔍 [FindElement:${requestId}] Validated response:`, validated);

    // Validate index is in range
    if (validated.index < 0 || validated.index >= data.elements.length) {
      console.error(
        `❌ [FindElement:${requestId}] Invalid index ${
          validated.index
        } (must be 0-${data.elements.length - 1})`
      );
      return Response.json(
        {
          success: false,
          error: `Invalid index ${validated.index}`,
        },
        { status: 400 }
      );
    }

    // Verify nodeId matches
    const selectedElement = data.elements[validated.index];
    console.log(
      `🔍 [FindElement:${requestId}] Selected element:`,
      selectedElement
    );

    if (selectedElement.nodeId !== validated.nodeId) {
      console.warn(
        `⚠️  [FindElement:${requestId}] NodeId mismatch: LLM returned ${validated.nodeId} but element has ${selectedElement.nodeId}`
      );
      // Fix the nodeId to match the actual element
      validated.nodeId = selectedElement.nodeId;
    }

    console.log(
      `✅ [FindElement:${requestId}] Match: [${validated.index}] nodeId=${validated.nodeId} confidence=${validated.confidence}`
    );
    console.log(
      `💭 [FindElement:${requestId}] Reasoning: ${validated.reasoning}`
    );
    console.log(`🔍 [FindElement:${requestId}] === REQUEST END (SUCCESS) ===`);

    return Response.json({
      success: true,
      match: validated,
      metadata: {
        duration_ms: duration,
        candidates_count: data.elements.length,
        request_id: requestId,
      },
    });
  } catch (error) {
    console.error(`❌ [FindElement:${requestId}] === ERROR OCCURRED ===`);
    console.error(
      `❌ [FindElement:${requestId}] Error type:`,
      error?.constructor?.name
    );
    console.error(
      `❌ [FindElement:${requestId}] Error message:`,
      error instanceof Error ? error.message : String(error)
    );
    console.error(
      `❌ [FindElement:${requestId}] Error stack:`,
      error instanceof Error ? error.stack : "No stack trace"
    );

    if (error instanceof z.ZodError) {
      console.error(
        `❌ [FindElement:${requestId}] Zod validation errors:`,
        JSON.stringify(error.errors, null, 2)
      );
      return Response.json(
        {
          success: false,
          error: "Invalid request format",
          details: error.errors,
          request_id: requestId,
        },
        { status: 400 }
      );
    }

    return Response.json(
      {
        success: false,
        error: error instanceof Error ? error.message : "Unknown error",
        request_id: requestId,
      },
      { status: 500 }
    );
  }
}
