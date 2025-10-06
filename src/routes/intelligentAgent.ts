/**
 * Intelligent Agent Routes - Inspired by BrowserOS-agent
 *
 * Handles:
 * 1. Visual element finding (visual_click, visual_type)
 * 2. Task verification
 * 3. LLM-based element matching
 * 4. Execution planning
 */

import { Hono } from "hono";
import type { CloudflareBindings } from "../types";
import { authJwt, AuthedVariables } from "../middleware/auth_jwt";
import { getGeminiModel } from "../services/gemini";
import { z } from "zod";
import {
  getUserPlan,
  getTodayUsageKV,
  bumpTodayUsageKV,
} from "../services/limits";
import { logEvent, logUsage } from "../services/logging";
import { getOrCreateThread } from "../services/memory";
import { createClient } from "@supabase/supabase-js";

export const intelligentAgent = new Hono<{
  Bindings: CloudflareBindings;
  Variables: AuthedVariables;
}>();

// Helper function to estimate tokens (simple approximation)
function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

// Schemas
const VisualClickSchema = z.object({
  instruction: z.string(),
  screenshot: z.string(), // base64 data URL
  tabId: z.number(),
});

const VisualTypeSchema = z.object({
  instruction: z.string(),
  screenshot: z.string(),
  tabId: z.number(),
});

const FindElementSchema = z.object({
  description: z.string(),
  candidates: z.array(
    z.object({
      id: z.string(),
      tag: z.string(),
      text: z.string().optional(),
      attributes: z.record(z.string()).optional(),
    })
  ),
  context: z.string().optional(),
});

const VerificationSchema = z.object({
  task: z.string(),
  browserState: z.string(),
  executionHistory: z.string(),
});

const ExecutionPlanSchema = z.object({
  task: z.string(),
  browserState: z.string(),
  threadId: z.string().optional(), // Add threadId for tracking
  executionHistory: z.string().optional(),
  metrics: z
    .object({
      toolCalls: z.number(),
      errors: z.number(),
      errorRate: z.number(),
    })
    .optional(),
});

/**
 * POST /api/agent/visual-click - Find element coordinates using vision AI
 * Mirrors BrowserOS-agent's Moondream visual_click
 */
intelligentAgent.post("/visual-click", authJwt(), async (c) => {
  const userId = c.get("userId");
  const body = await c.req.json().catch(() => ({}));

  const parseResult = VisualClickSchema.safeParse(body);
  if (!parseResult.success) {
    return c.json(
      {
        success: false,
        error: "Invalid request",
        details: parseResult.error.issues,
      },
      400
    );
  }

  const { instruction, screenshot } = parseResult.data;

  try {
    const model = getGeminiModel(c.env, "gemini-2.0-flash-exp");

    const prompt = `You are a vision AI that finds UI elements in screenshots.

USER WANTS TO CLICK: "${instruction}"

Analyze the screenshot and identify the element that matches this description.
Return the pixel coordinates (x, y) where the element is located.

Consider:
- Visual appearance (color, shape, size)
- Text content (button labels, link text)
- Position (top, bottom, left, right, center)
- Context (in modal, in form, in navigation)

Return JSON:
{
  "found": boolean,
  "x": number (pixel x coordinate from left),
  "y": number (pixel y coordinate from top),
  "confidence": "high" | "medium" | "low",
  "reasoning": "brief explanation of what you found"
}`;

    const result = await model.generateContent([
      { text: prompt },
      {
        inlineData: {
          mimeType: "image/png",
          data: screenshot.split(",")[1], // Remove data:image/png;base64, prefix
        },
      },
    ]);

    const response = result.response;
    const text = response.text();

    // Parse JSON response
    const jsonMatch = text.match(/\{[\s\S]*\}/);
    if (!jsonMatch) {
      return c.json(
        { success: false, error: "Failed to parse vision AI response" },
        500
      );
    }

    const parsed = JSON.parse(jsonMatch[0]);

    if (!parsed.found) {
      return c.json(
        {
          success: false,
          error: `Element "${instruction}" not found in screenshot`,
          reasoning: parsed.reasoning,
        },
        404
      );
    }

    return c.json({
      success: true,
      coordinates: { x: parsed.x, y: parsed.y },
      confidence: parsed.confidence,
      reasoning: parsed.reasoning,
    });
  } catch (error: any) {
    console.error("Visual click error:", error);
    return c.json({ success: false, error: error.message }, 500);
  }
});

/**
 * POST /api/agent/visual-type - Find input field coordinates using vision AI
 */
intelligentAgent.post("/visual-type", authJwt(), async (c) => {
  const userId = c.get("userId");
  const body = await c.req.json().catch(() => ({}));

  const parseResult = VisualTypeSchema.safeParse(body);
  if (!parseResult.success) {
    return c.json(
      {
        success: false,
        error: "Invalid request",
        details: parseResult.error.issues,
      },
      400
    );
  }

  const { instruction, screenshot } = parseResult.data;

  try {
    const model = getGeminiModel(c.env, "gemini-2.0-flash-exp");

    const prompt = `You are a vision AI that finds input fields in screenshots.

USER WANTS TO TYPE INTO: "${instruction}"

Analyze the screenshot and identify the input field that matches this description.
Return the pixel coordinates (x, y) where the field is located (center of the field).

Look for:
- Text input boxes
- Textareas
- Search boxes
- Email/password fields
- Any editable fields

Return JSON:
{
  "found": boolean,
  "x": number (center x coordinate),
  "y": number (center y coordinate),
  "confidence": "high" | "medium" | "low",
  "reasoning": "brief explanation"
}`;

    const result = await model.generateContent([
      { text: prompt },
      {
        inlineData: {
          mimeType: "image/png",
          data: screenshot.split(",")[1],
        },
      },
    ]);

    const response = result.response;
    const text = response.text();

    const jsonMatch = text.match(/\{[\s\S]*\}/);
    if (!jsonMatch) {
      return c.json(
        { success: false, error: "Failed to parse vision AI response" },
        500
      );
    }

    const parsed = JSON.parse(jsonMatch[0]);

    if (!parsed.found) {
      return c.json(
        {
          success: false,
          error: `Input field "${instruction}" not found in screenshot`,
          reasoning: parsed.reasoning,
        },
        404
      );
    }

    return c.json({
      success: true,
      coordinates: { x: parsed.x, y: parsed.y },
      confidence: parsed.confidence,
      reasoning: parsed.reasoning,
    });
  } catch (error: any) {
    console.error("Visual type error:", error);
    return c.json({ success: false, error: error.message }, 500);
  }
});

/**
 * POST /api/agent/find-element - Use LLM to find best matching element from candidates
 */
intelligentAgent.post("/find-element", authJwt(), async (c) => {
  const requestId = crypto.randomUUID().slice(0, 8);
  console.log(`🔍 [FindElement:${requestId}] === REQUEST START ===`);
  console.log(`   URL: ${c.req.url}`);
  console.log(`   Method: ${c.req.method}`);
  console.log(`   Path: ${c.req.path}`);

  const userId = c.get("userId");
  console.log(`   UserId: ${userId}`);

  const body = await c.req.json().catch((err) => {
    console.error(`❌ [FindElement:${requestId}] Failed to parse JSON:`, err);
    return {};
  });

  console.log(`🔍 [FindElement:${requestId}] Body keys:`, Object.keys(body));
  console.log(
    `🔍 [FindElement:${requestId}] Body preview:`,
    JSON.stringify(body, null, 2).slice(0, 500)
  );

  const parseResult = FindElementSchema.safeParse(body);
  if (!parseResult.success) {
    console.error(
      `❌ [FindElement:${requestId}] Schema validation failed:`,
      parseResult.error.issues
    );
    return c.json(
      {
        success: false,
        error: "Invalid request",
        details: parseResult.error.issues,
        request_id: requestId,
      },
      400
    );
  }

  const { description, candidates, context } = parseResult.data;
  console.log(`🔍 [FindElement:${requestId}] Description: "${description}"`);
  console.log(`🔍 [FindElement:${requestId}] Context: "${context || "none"}"`);
  console.log(
    `🔍 [FindElement:${requestId}] Candidates count: ${candidates.length}`
  );
  console.log(
    `🔍 [FindElement:${requestId}] Candidates:`,
    JSON.stringify(
      candidates.map((c) => ({
        id: c.id,
        tag: c.tag,
        text: c.text?.slice(0, 30),
        attributes: Object.keys(c.attributes || {}),
      })),
      null,
      2
    )
  );

  try {
    console.log(`🔍 [FindElement:${requestId}] Initializing Gemini model...`);
    const model = getGeminiModel(c.env, "gemini-2.0-flash-exp");

    // Build rich semantic prompt using V2 fields with search result support
    const prompt = `You are an expert element selector helping automate web interactions.

USER INTENT: "${description}"
${context ? `\nPAGE CONTEXT: ${context}` : ""}

AVAILABLE ELEMENTS:
${candidates
  .map((c, i) => {
    const attrs = c.attributes || {};
    let desc = `${i + 1}. ${c.tag.toUpperCase()} (id: ${c.id})`;

    // 🎯 Search result indicator (CRITICAL for search pages)
    if (attrs.semanticRole === "searchResult") {
      desc += ` [SEARCH RESULT #${attrs.resultIndex}]`;
    }

    // Title/text content
    if (c.text && c.text.length > 0) {
      const textPreview = c.text.slice(0, 100);
      desc += `\n   Title: "${textPreview}"`;
    }

    // Domain (for search results)
    if (attrs.domainHost) {
      desc += `\n   Domain: ${attrs.domainHost}`;
    }

    // Label (forms) - only if different from text
    if (
      attrs.associatedLabel &&
      attrs.associatedLabel !== c.text &&
      attrs.associatedLabel.trim()
    ) {
      desc += `\n   Label: "${attrs.associatedLabel}"`;
    }

    // Type info (forms)
    if (attrs.type) {
      desc += `\n   Type: ${attrs.type}`;
      if (attrs.required === "true" || attrs.required === "required") {
        desc += " (required)";
      }
    }

    // Validation hints
    if (attrs.validationHints) {
      desc += `\n   Validation: ${attrs.validationHints}`;
    }

    // Context/snippet (nearby text)
    if (attrs.nearbyText) {
      const snippet = attrs.nearbyText.slice(0, 150);
      desc += `\n   Context: ${snippet}`;
    }

    // Aria label (only if different from associatedLabel)
    if (attrs["aria-label"] && attrs["aria-label"] !== attrs.associatedLabel) {
      desc += `\n   Aria: "${attrs["aria-label"]}"`;
    }

    // Placeholder
    if (attrs.placeholder) {
      desc += `\n   Placeholder: "${attrs.placeholder}"`;
    }

    // Link URL (only if domainHost not already shown)
    if (attrs.href && !attrs.domainHost) {
      const urlPreview = attrs.href.slice(0, 80);
      desc += `\n   Link: ${urlPreview}`;
    }

    // Role (for semantic context)
    if (attrs.role && attrs.semanticRole !== "searchResult") {
      desc += `\n   Role: ${attrs.role}`;
    }

    return desc;
  })
  .join("\n\n")}

SELECTION STRATEGY:

1. **Exact Intent Match** (confidence: HIGH)
   - Search: "first result" → [SEARCH RESULT #1], "second result" → [SEARCH RESULT #2]
   - Forms: "fill name" → Label contains "Name", "enter email" → Label/Type contains "email"
   - Actions: "click play" → Aria/Text contains "play", "submit form" → Type: submit

2. **Semantic Match** (confidence: MEDIUM)
   - User says "search for X" but points to input with placeholder "What do you want to play?"
   - User says "play song" but element shows "Play: Southpaw by Eminem" (contains play + context)
   - Label/Context provides strong hints even if not exact word match

3. **Fuzzy/Fallback Match** (confidence: LOW)
   - Best guess when no strong semantic signal
   - Use Context field to break ties
   - Consider element type (button vs input vs link)

PRIORITIZATION:
✅ DO match: [SEARCH RESULT #N] markers, Labels, Aria attributes, specific Text, Context hints
❌ DON'T match: Generic buttons ("Search", "Filter"), Metadata ("About this result"), Empty elements

EDGE CASES:
- "Play button" on Spotify may show artist/song name → Match if Context contains play-related info
- "First link" on Google → Ignore search box, match [SEARCH RESULT #1]
- "Email field" on form → Match Label "Email" over Label "Email address" (both valid)

Return ONLY valid JSON (no markdown, no explanation outside JSON):
{
  "found": boolean,
  "elementId": string,
  "confidence": "high" | "medium" | "low",
  "reasoning": "1-2 sentence explanation"
}`;

    console.log(
      `🔍 [FindElement:${requestId}] Prompt length: ${prompt.length} chars`
    );
    console.log(`🔍 [FindElement:${requestId}] Calling Gemini LLM...`);
    const startTime = Date.now();
    const result = await model.generateContent(prompt);
    const duration = Date.now() - startTime;
    console.log(
      `🔍 [FindElement:${requestId}] LLM call completed in ${duration}ms`
    );

    const response = result.response;
    const text = response.text();
    console.log(`🔍 [FindElement:${requestId}] LLM response text:`, text);

    const jsonMatch = text.match(/\{[\s\S]*\}/);
    if (!jsonMatch) {
      console.error(
        `❌ [FindElement:${requestId}] Failed to extract JSON from LLM response`
      );
      return c.json(
        {
          success: false,
          error: "Failed to parse LLM response",
          request_id: requestId,
        },
        500
      );
    }

    console.log(`🔍 [FindElement:${requestId}] Extracted JSON:`, jsonMatch[0]);
    const parsed = JSON.parse(jsonMatch[0]);
    console.log(`🔍 [FindElement:${requestId}] Parsed result:`, parsed);

    if (!parsed.found) {
      console.log(`⚠️  [FindElement:${requestId}] No matching element found`);
      return c.json(
        {
          success: false,
          error: `No matching element found for "${description}"`,
          reasoning: parsed.reasoning,
          request_id: requestId,
        },
        404
      );
    }

    console.log(
      `✅ [FindElement:${requestId}] Match found: elementId=${parsed.elementId}, confidence=${parsed.confidence}`
    );
    console.log(`💭 [FindElement:${requestId}] Reasoning: ${parsed.reasoning}`);
    console.log(`🔍 [FindElement:${requestId}] === REQUEST END (SUCCESS) ===`);

    return c.json({
      success: true,
      elementId: parsed.elementId,
      confidence: parsed.confidence,
      reasoning: parsed.reasoning,
      request_id: requestId,
    });
  } catch (error: any) {
    console.error(`❌ [FindElement:${requestId}] === ERROR OCCURRED ===`);
    console.error(
      `❌ [FindElement:${requestId}] Error type:`,
      error?.constructor?.name
    );
    console.error(
      `❌ [FindElement:${requestId}] Error message:`,
      error?.message
    );
    console.error(`❌ [FindElement:${requestId}] Error stack:`, error?.stack);
    return c.json(
      { success: false, error: error.message, request_id: requestId },
      500
    );
  }
});

/**
 * POST /api/agent/verify - Verify if task is complete using LLM
 * Mirrors BrowserOS-agent's ValidatorTool
 */
intelligentAgent.post("/verify", authJwt(), async (c) => {
  const userId = c.get("userId");
  const body = await c.req.json().catch(() => ({}));

  const parseResult = VerificationSchema.safeParse(body);
  if (!parseResult.success) {
    return c.json(
      {
        success: false,
        error: "Invalid request",
        details: parseResult.error.issues,
      },
      400
    );
  }

  const { task, browserState, executionHistory } = parseResult.data;

  try {
    const model = getGeminiModel(c.env, "gemini-2.0-flash-exp");

    const prompt = `You are a task completion validator. Determine if the task is complete.

USER TASK: "${task}"

EXECUTION HISTORY:
${executionHistory}

CURRENT BROWSER STATE:
${browserState}

Analyze whether the user's task has been successfully completed based on:
1. Task objective vs current page state
2. Success indicators (messages, confirmations, URL changes)
3. Expected outcomes vs actual outcomes
4. Execution history (what was attempted)

Return JSON:
{
  "isComplete": boolean,
  "confidence": "high" | "medium" | "low",
  "reasoning": "detailed explanation of why task is/isn't complete",
  "suggestions": ["suggestion 1", "suggestion 2"] (only if incomplete)
}`;

    const result = await model.generateContent(prompt);
    const response = result.response;
    const text = response.text();

    const jsonMatch = text.match(/\{[\s\S]*\}/);
    if (!jsonMatch) {
      return c.json(
        { success: false, error: "Failed to parse LLM response" },
        500
      );
    }

    const parsed = JSON.parse(jsonMatch[0]);

    return c.json({
      success: true,
      isComplete: parsed.isComplete,
      confidence: parsed.confidence,
      reasoning: parsed.reasoning,
      suggestions: parsed.suggestions || [],
    });
  } catch (error: any) {
    console.error("Verification error:", error);
    return c.json({ success: false, error: error.message }, 500);
  }
});

/**
 * POST /api/agent/execution-plan - Generate execution plan using LLM
 * agent's planner with full tracking
 */
intelligentAgent.post("/execution-plan", authJwt(), async (c) => {
  const userId = c.get("userId");
  const body = await c.req.json().catch(() => ({}));

  const parseResult = ExecutionPlanSchema.safeParse(body);
  if (!parseResult.success) {
    return c.json(
      {
        success: false,
        error: "Invalid request",
        details: parseResult.error.issues,
      },
      400
    );
  }

  const { task, browserState, threadId, executionHistory, metrics } =
    parseResult.data;
  const requestStart = Date.now();

  // Estimate tokens for the request
  const promptTokens = estimateTokens(
    task + browserState + (executionHistory || "")
  );

  // Check usage limits (similar to memory.ts)
  const [plan, todayUsage] = await Promise.all([
    getUserPlan(c.env, userId),
    getTodayUsageKV(c.env, userId),
  ]);

  if (todayUsage.requests >= plan.daily_requests) {
    await logEvent(c.env, userId, "agent_limit_exceeded", {
      reason: "daily_requests",
      requests: todayUsage.requests,
    });
    return c.json(
      {
        success: false,
        error: "Daily request limit exceeded",
        code: "RATE_LIMIT",
      },
      429
    );
  }

  // Get or create thread
  let currentThreadId = threadId;
  if (!currentThreadId) {
    const timestamp = Date.now();
    const randomStr = Math.random().toString(36).substring(2, 15);
    currentThreadId = `agent_${timestamp}_${randomStr}`;
  }

  // Create thread if doesn't exist with task as title and mode="agent"
  // Truncate task to 100 chars for thread title
  const threadTitle = task.length > 100 ? task.substring(0, 97) + "..." : task;
  await getOrCreateThread(c.env, currentThreadId, userId, threadTitle, "agent");

  // Create agent execution record
  const executionId = crypto.randomUUID();
  const supabase = createClient(
    c.env.SUPABASE_URL,
    c.env.SUPABASE_SERVICE_ROLE_KEY,
    { auth: { persistSession: false } }
  );

  try {
    const model = getGeminiModel(c.env, "gemini-2.0-flash-exp");

    let metricsSection = "";
    if (metrics) {
      metricsSection = `
EXECUTION METRICS:
- Tool calls: ${metrics.toolCalls}
- Errors: ${metrics.errors}
- Error rate: ${metrics.errorRate.toFixed(1)}%
${
  metrics.errorRate > 30
    ? "\n⚠️ HIGH ERROR RATE - Current approach is failing! Try different strategy."
    : ""
}
`;
    }

    const prompt = `You are an execution planner. Create a step-by-step plan to complete the task.

USER TASK: "${task}"

${executionHistory ? `EXECUTION HISTORY:\n${executionHistory}\n` : ""}
${metricsSection}

CURRENT BROWSER STATE:
${browserState}

AVAILABLE ACTION TYPES:
1. navigate - Navigate to URL
   Parameters: { url: "https://example.com" }
   
2. type - Type text into an element (PREFERRED - use this for all text input)
   Parameters: { text: "search query", target: "description of input field" }
   NOTE: This uses DOM-based element matching. Always try this FIRST.
   
3. click - Click an element (PREFERRED - use this for all clicks)
   Parameters: { target: "specific description of element to click" }
   NOTE: Be SPECIFIC about what to click:
   - For playing songs/videos: Click the PLAY BUTTON, not the title link
   - Example: "play button for Kun Faya Kun song" NOT "Kun Faya Kun"
   - For navigation: Click the link/button
   - Mention artist names for disambiguation
   This uses DOM-based element matching. Always try this FIRST.
   - Example: "play button for Kun Faya Kun song" NOT "Kun Faya Kun"
   - For navigation: Click the link/button
   - Mention artist names for disambiguation
   
4. pressKey - Press keyboard key
   Parameters: { key: "Enter" | "Tab" | "Escape" | "Backspace" }
   IMPORTANT FOR SEARCH: After typing in a search box:
   - FIRST try pressing Enter to submit
   - If Enter doesn't navigate or show results, try clicking search icon/button
   - Look for magnifying glass icon, "search" button, or submit button near the input
   Use Enter for: search forms, login forms, any text input that needs submission.
   
5. wait - Wait for page to load
   Parameters: { duration: 2 }  (in SECONDS, not milliseconds)
   Use after actions that trigger page changes or dynamic content loading.
   For search: Wait 3 seconds to see if page navigates or results load.
   If still on same page after wait, search might need a button click instead.
   
6. verifyNavigation - Verify page loaded (ALWAYS use after navigate)
   Parameters: { expectedUrl: "expected URL pattern" }
   
7. verifyElementExists - Wait for element to appear (use after click/type)
   Parameters: { description: "element to wait for", timeout: 5000 }  (timeout in milliseconds)
   
8. checkTaskCompletion - Check if task goal is achieved (use before done)
   Parameters: { taskGoal: "what should be happening now" }
   
9. done - Mark task as complete (ONLY after checkTaskCompletion confirms success)
   Parameters: { result: "summary of what was accomplished" }
   
10. fillForm - Automatically fill all form fields with smart dummy data (USE FOR FORMS)
    Parameters: { submit: boolean }  (set submit: true to also click submit after filling)
    WHEN TO USE: For filling registration forms, login forms, surveys, contact forms, etc.
    This is MUCH more efficient than typing each field individually.
    The module automatically:
    - Detects all input fields (text, email, phone, password, etc.)
    - Generates appropriate dummy data based on field type
    - Fills fields sequentially with proper delays
    - Optionally submits the form
    Example: Instead of 5 type actions, use 1 fillForm action
   
11. visual_click - Click element using visual AI (FALLBACK ONLY - use when DOM click fails)
    Parameters: { description: "visual description of element" }
    WARNING: Only use if regular click fails. Requires screenshot permissions.
   
12. visual_type - Type into element using visual AI (FALLBACK ONLY - use when DOM type fails)
    Parameters: { text: "text to type", description: "visual description of input" }
    WARNING: Only use if regular type fails. Requires screenshot permissions.

ACTION SELECTION PRIORITY:
1. ALWAYS prefer DOM-based actions (click, type) over visual actions
2. Only use visual_click/visual_type if DOM actions repeatedly fail
3. Visual actions are slower and less reliable - use as last resort

IMPORTANT - ALWAYS OBSERVE AFTER ACTIONS:
- After navigate → verifyNavigation + wait
- After click → verifyElementExists (wait for expected result) OR wait
- Before done → checkTaskCompletion

CRITICAL - TASK COMPLETION:
- ALWAYS call checkTaskCompletion before done to verify task is complete
- If checkTaskCompletion succeeds, IMMEDIATELY call done action in the SAME plan
- NEVER create a plan with just checkTaskCompletion - always include done after it
- Example pattern: [...actions..., checkTaskCompletion, done]

Create a plan with 1-5 actions. Return STRUCTURED actions with proper parameters.

EXAMPLES:

For "play bruno mars song on youtube":
{
  "stepByStepReasoning": "1. Navigate to YouTube, 2. Wait for page load, 3. Search for Bruno Mars, 4. Wait for results, 5. Click first Bruno Mars video, 6. Verify video is playing",
  "actions": [
    {
      "type": "navigate",
      "intent": "Open YouTube",
      "parameters": { "url": "https://www.youtube.com" }
    },
    {
      "type": "wait",
      "intent": "Wait for YouTube to load",
      "parameters": { "duration": 2 }
    },
    {
      "type": "type",
      "intent": "Search for Bruno Mars",
      "parameters": { "text": "bruno mars", "target": "search box" }
    },
    {
      "type": "pressKey",
      "intent": "Submit search",
      "parameters": { "key": "Enter" }
    },
    {
      "type": "wait",
      "intent": "Wait for search results",
      "parameters": { "duration": 2 }
    },
    {
      "type": "click",
      "intent": "Click first Bruno Mars video",
      "parameters": { "target": "first video link with Bruno Mars in the title" }
    },
    {
      "type": "wait",
      "intent": "Wait for video page to load",
      "parameters": { "duration": 3 }
    },
    {
      "type": "checkTaskCompletion",
      "intent": "Verify video is playing",
      "parameters": { "taskGoal": "Bruno Mars video should be playing on screen" }
    },
    {
      "type": "done",
      "intent": "Task complete",
      "parameters": { "result": "Successfully playing Bruno Mars video on YouTube" }
    }
  ],
  "taskComplete": false
}

For "play bruno mars songs on spotify":
{
  "stepByStepReasoning": "1. Navigate to Spotify, 2. Search for Bruno Mars, 3. Click first song to play, 4. Verify song is playing, 5. Mark task complete",
  "actions": [
    {
      "type": "navigate",
      "intent": "Open Spotify website",
      "parameters": { "url": "https://open.spotify.com" }
    },
    {
      "type": "wait",
      "intent": "Wait for Spotify to load",
      "parameters": { "duration": 2 }
    },
    {
      "type": "type",
      "intent": "Search for Bruno Mars",
      "parameters": { "text": "bruno mars", "target": "search box" }
    },
    {
      "type": "pressKey",
      "intent": "Submit search",
      "parameters": { "key": "Enter" }
    },
    {
      "type": "wait",
      "intent": "Wait for search results",
      "parameters": { "duration": 2 }
    },
    {
      "type": "click",
      "intent": "Click play button for first Bruno Mars song",
      "parameters": { "target": "play button for first Bruno Mars song in search results" }
    },
    {
      "type": "wait",
      "intent": "Wait for song page to load",
      "parameters": { "duration": 2 }
    },
    {
      "type": "checkTaskCompletion",
      "intent": "Verify song is playing",
      "parameters": { "taskGoal": "Bruno Mars song should be playing on Spotify" }
    },
    {
      "type": "done",
      "intent": "Task complete",
      "parameters": { "result": "Successfully playing Bruno Mars song on Spotify" }
    }
  ],
  "taskComplete": false
}

For "search for AI jobs on LinkedIn":
{
  "stepByStepReasoning": "1. Navigate to LinkedIn, 2. Type in search box, 3. Press Enter",
  "actions": [
    {
      "type": "navigate",
      "intent": "Open LinkedIn",
      "parameters": { "url": "https://www.linkedin.com/jobs" }
    },
    {
      "type": "type",
      "intent": "Search for AI Engineer",
      "parameters": { "text": "AI Engineer", "target": "job search box" }
    },
    {
      "type": "pressKey",
      "intent": "Submit search",
      "parameters": { "key": "Enter" }
    }
  ],
  "taskComplete": false
}

For "search for Kung Fu Panda on yflix.to":
{
  "stepByStepReasoning": "1. Type movie name in search box, 2. Press Enter to submit search, 3. Wait longer (3s) for results to load or page to navigate, 4. If still on homepage, try clicking search icon/button instead, 5. Wait for results, 6. Click on matching movie",
  "actions": [
    {
      "type": "type",
      "intent": "Type movie name in search box",
      "parameters": { "text": "kung fu panda", "target": "search box" }
    },
    {
      "type": "pressKey",
      "intent": "Press Enter to submit search",
      "parameters": { "key": "Enter" }
    },
    {
      "type": "wait",
      "intent": "Wait for search to process",
      "parameters": { "duration": 3 }
    },
    {
      "type": "verifyElementExists",
      "intent": "Check if search results loaded",
      "parameters": { "description": "movie listings or search results with kung fu panda", "timeout": 3000 }
    },
    {
      "type": "click",
      "intent": "Click on Kung Fu Panda movie result",
      "parameters": { "target": "kung fu panda movie link or title" }
    }
  ],
  "taskComplete": false
}

For "fill out the contact form":
{
  "stepByStepReasoning": "1. Use fillForm module to automatically fill all fields with dummy data, 2. Submit the form, 3. Verify submission successful",
  "actions": [
    {
      "type": "fillForm",
      "intent": "Fill all form fields with dummy data and submit",
      "parameters": { "submit": true }
    },
    {
      "type": "wait",
      "intent": "Wait for form submission",
      "parameters": { "duration": 2 }
    },
    {
      "type": "checkTaskCompletion",
      "intent": "Verify form was submitted",
      "parameters": { "taskGoal": "Form submission confirmation should be visible" }
    },
    {
      "type": "done",
      "intent": "Task complete",
      "parameters": { "result": "Successfully filled and submitted contact form" }
    }
  ],
  "taskComplete": false
}

Return JSON:
{
  "userTask": "restated task",
  "executionHistory": "brief summary of what's been tried",
  "latestBrowserState": "current page summary",
  "stepByStepReasoning": "your analysis",
  "actions": [
    {
      "type": "action_type",
      "intent": "what this action does",
      "parameters": { "param1": "value1" }
    }
  ],
  "taskComplete": boolean,
  "finalAnswer": "complete answer if task done, empty otherwise"
}`;

    // Insert agent execution record (status: planning)
    const { error: insertError } = await supabase
      .from("agent_executions")
      .insert({
        id: executionId,
        user_id: userId,
        thread_id: currentThreadId,
        task: task,
        plan: {}, // Empty plan initially
        status: "planning",
        llm_model: "gemini-2.0-flash-exp",
        started_at: new Date().toISOString(),
      });

    if (insertError) {
      console.error("Failed to insert agent execution:", insertError);
      await logEvent(c.env, userId, "agent_execution_insert_failed", {
        error: insertError.message,
      });
    }

    const result = await model.generateContent(prompt);
    const response = result.response;
    const text = response.text();

    // Calculate tokens
    const completionTokens = estimateTokens(text);
    const totalTokens = promptTokens + completionTokens;

    // Check per-request cap
    if (totalTokens > plan.max_tokens_per_request) {
      await logEvent(c.env, userId, "agent_limit_exceeded", {
        reason: "max_tokens_per_request",
        tokens: totalTokens,
        cap: plan.max_tokens_per_request,
      });

      // Update execution record as failed
      await supabase
        .from("agent_executions")
        .update({
          status: "failed",
          error_message: "Token limit exceeded",
          updated_at: new Date().toISOString(),
        })
        .eq("id", executionId);

      return c.json(
        {
          success: false,
          error: "Request token limit exceeded",
          code: "TOKEN_LIMIT",
        },
        429
      );
    }

    const jsonMatch = text.match(/\{[\s\S]*\}/);
    if (!jsonMatch) {
      // Update execution as failed
      await supabase
        .from("agent_executions")
        .update({
          status: "failed",
          error_message: "Failed to parse LLM response",
          updated_at: new Date().toISOString(),
        })
        .eq("id", executionId);

      return c.json(
        { success: false, error: "Failed to parse LLM response" },
        500
      );
    }

    const parsed = JSON.parse(jsonMatch[0]);

    // Update execution with plan and token usage
    await supabase
      .from("agent_executions")
      .update({
        status: "executing",
        plan: parsed,
        llm_tokens_used: totalTokens,
      })
      .eq("id", executionId);

    // Bump usage counters
    await bumpTodayUsageKV(c.env, userId, {
      requests: 1,
      tokens: totalTokens,
    });

    // Log usage
    await logUsage(
      c.env,
      userId,
      "google",
      "gemini-2.0-flash-exp",
      promptTokens,
      completionTokens
    );

    await logEvent(c.env, userId, "agent_execution_plan_generated", {
      execution_id: executionId,
      thread_id: currentThreadId,
      task: task.substring(0, 100), // Log first 100 chars
      actions_count: parsed.actions?.length || 0,
      tokens: totalTokens,
      latency_ms: Date.now() - requestStart,
    });

    return c.json({
      success: true,
      plan: parsed,
      executionId,
      threadId: currentThreadId,
      tokensUsed: totalTokens,
    });
  } catch (error: any) {
    console.error("Execution plan error:", error);

    // Update execution as failed
    await supabase
      .from("agent_executions")
      .update({
        status: "failed",
        error_message: error.message,
        updated_at: new Date().toISOString(),
      })
      .eq("id", executionId);

    await logEvent(c.env, userId, "agent_execution_plan_failed", {
      execution_id: executionId,
      error: error.message,
    });

    return c.json({ success: false, error: error.message }, 500);
  }
});

/**
 * POST /api/agent/execute-tools - Execute tools with LLM tool calling
 * Handles tool execution for the executor agent
 */
intelligentAgent.post("/execute-tools", authJwt(), async (c) => {
  const userId = c.get("userId");
  const body = await c.req.json().catch(() => ({}));

  const ExecuteToolsSchema = z.object({
    systemPrompt: z.string(),
    userPrompt: z.string(),
    tools: z.array(z.any()),
    maxToolCalls: z.number().optional().default(10),
  });

  const parseResult = ExecuteToolsSchema.safeParse(body);
  if (!parseResult.success) {
    return c.json(
      {
        success: false,
        error: "Invalid request",
        details: parseResult.error.issues,
      },
      400
    );
  }

  const { systemPrompt, userPrompt, tools, maxToolCalls } = parseResult.data;

  try {
    const model = getGeminiModel(c.env, "gemini-2.0-flash-exp");

    // Convert tools to Gemini function calling format
    const functionDeclarations = tools.map((tool: any) => ({
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    }));

    const result = await model.generateContent({
      contents: [
        { role: "user", parts: [{ text: systemPrompt + "\n\n" + userPrompt }] },
      ],
      tools: [{ functionDeclarations }],
      toolConfig: {
        functionCallingConfig: {
          mode: "ANY" as any,
        },
      },
    });

    const response = result.response;
    const functionCalls = response.functionCalls();

    if (!functionCalls || functionCalls.length === 0) {
      // No tool calls, just return text response
      return c.json({
        success: true,
        toolCalls: [],
        textResponse: response.text(),
      });
    }

    // Format tool calls for frontend
    const toolCalls = functionCalls.slice(0, maxToolCalls).map((fc: any) => ({
      name: fc.name,
      params: fc.args,
    }));

    return c.json({
      success: true,
      toolCalls,
      textResponse: response.text() || "",
    });
  } catch (error: any) {
    console.error("Execute tools error:", error);
    return c.json({ success: false, error: error.message }, 500);
  }
});

/**
 * PUT /api/agent/execution/:executionId - Update execution status and results
 * Called when agent completes, fails, or updates progress
 */
intelligentAgent.put("/execution/:executionId", authJwt(), async (c) => {
  const userId = c.get("userId");
  const executionId = c.req.param("executionId");
  const body = await c.req.json().catch(() => ({}));

  const UpdateExecutionSchema = z.object({
    status: z.enum([
      "planning",
      "executing",
      "completed",
      "failed",
      "cancelled",
    ]),
    errorMessage: z.string().optional(),
    stepsCompleted: z.number().optional(),
    stepsFailed: z.number().optional(),
  });

  const parseResult = UpdateExecutionSchema.safeParse(body);
  if (!parseResult.success) {
    return c.json(
      {
        success: false,
        error: "Invalid request",
        details: parseResult.error.issues,
      },
      400
    );
  }

  const { status, errorMessage, stepsCompleted, stepsFailed } =
    parseResult.data;

  try {
    const supabase = createClient(
      c.env.SUPABASE_URL,
      c.env.SUPABASE_SERVICE_ROLE_KEY,
      { auth: { persistSession: false } }
    );

    // Verify execution belongs to user
    const { data: execution, error: fetchError } = await supabase
      .from("agent_executions")
      .select("user_id")
      .eq("id", executionId)
      .single();

    if (fetchError || !execution) {
      return c.json({ success: false, error: "Execution not found" }, 404);
    }

    if (execution.user_id !== userId) {
      return c.json({ success: false, error: "Unauthorized" }, 403);
    }

    // Update execution
    const updateData: any = {
      status,
    };

    if (errorMessage) updateData.error_message = errorMessage;
    if (stepsCompleted !== undefined)
      updateData.steps_completed = stepsCompleted;
    if (stepsFailed !== undefined) updateData.steps_failed = stepsFailed;

    if (
      status === "completed" ||
      status === "failed" ||
      status === "cancelled"
    ) {
      updateData.completed_at = new Date().toISOString();
      // Calculate duration if started_at exists
      const { data: execution } = await supabase
        .from("agent_executions")
        .select("started_at")
        .eq("id", executionId)
        .single();

      if (execution?.started_at) {
        const startTime = new Date(execution.started_at).getTime();
        const endTime = new Date().getTime();
        updateData.duration_ms = endTime - startTime;
      }
    }

    const { error: updateError } = await supabase
      .from("agent_executions")
      .update(updateData)
      .eq("id", executionId);

    if (updateError) {
      console.error("Failed to update execution:", updateError);
      return c.json(
        { success: false, error: "Failed to update execution" },
        500
      );
    }

    await logEvent(c.env, userId, "agent_execution_updated", {
      execution_id: executionId,
      status,
      steps_completed: stepsCompleted,
    });

    return c.json({ success: true });
  } catch (error: any) {
    console.error("Update execution error:", error);
    return c.json({ success: false, error: error.message }, 500);
  }
});

/**
 * GET /api/agent/executions - Get execution history for a thread
 */
intelligentAgent.get("/executions", authJwt(), async (c) => {
  const userId = c.get("userId");
  const threadId = c.req.query("threadId");

  if (!threadId) {
    return c.json({ success: false, error: "threadId is required" }, 400);
  }

  try {
    const supabase = createClient(
      c.env.SUPABASE_URL,
      c.env.SUPABASE_SERVICE_ROLE_KEY,
      { auth: { persistSession: false } }
    );

    const { data: executions, error } = await supabase
      .from("agent_executions")
      .select("*")
      .eq("user_id", userId)
      .eq("thread_id", threadId)
      .order("created_at", { ascending: true });

    if (error) {
      console.error("Failed to fetch executions:", error);
      return c.json(
        { success: false, error: "Failed to fetch executions" },
        500
      );
    }

    return c.json({
      success: true,
      executions: executions || [],
    });
  } catch (error: any) {
    console.error("Fetch executions error:", error);
    return c.json({ success: false, error: error.message }, 500);
  }
});
