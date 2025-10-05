/**
 * V2 Lightweight Planning Route
 *
 * Key Difference from V1:
 * - NO page context (DOM snapshot) needed
 * - Plans with semantic intents (not CSS selectors)
 * - Returns high-level actions for frontend execution
 * - Much faster (< 1s vs 3-5s)
 * - Supports personalized form filling with user profiles
 */

import { Hono } from "hono";
import type { CloudflareBindings } from "../types";
import { authJwt, AuthedVariables } from "../middleware/auth_jwt";
import { z } from "zod";
import { generateText } from "../services/models";
import { logEvent } from "../services/logging";

export const planV2 = new Hono<{
  Bindings: CloudflareBindings;
  Variables: AuthedVariables;
}>();

// Test route without auth to verify routing works
planV2.get("/test", async (c) => {
  console.log("🧪 TEST ROUTE HIT!");
  return c.json({ success: true, message: "planV2 router is working!" });
});

/**
 * V2 Plan Request Schema - LIGHTWEIGHT!
 */
const PlanV2RequestSchema = z.object({
  task: z.string().min(1).max(1000),
  currentUrl: z.string().optional(), // NEW: Current page URL
  history: z.array(z.string()).optional().default([]),
  lastError: z.string().optional(),
  maxSteps: z.number().int().min(1).max(10).optional().default(3),
  model: z.string().optional().default("gpt-4o-mini"),
  userProfile: z
    .object({
      name: z.string().optional(),
      email: z.string().optional(),
      phone: z.string().optional(),
      address: z.string().optional(),
    })
    .optional(), // NEW: User's saved info for personalization
});

type PlanV2Request = z.infer<typeof PlanV2RequestSchema>;

/**
 * V2 Action Schema - Semantic intents only!
 */
const ActionV2Schema = z.object({
  type: z.enum([
    "click",
    "type",
    "wait",
    "scroll",
    "navigate",
    "verify",
    "pressKey",
    "done",
  ]),
  intent: z.string().optional(), // Natural language: "search button", "email input"
  parameters: z.record(z.any()).optional(), // { text: "...", url: "...", duration: 1000, key: "Enter" }
  validation: z.string().optional(), // What to check after action
  reasoning: z.string(), // Why this action is needed
});

type ActionV2 = z.infer<typeof ActionV2Schema>;

/**
 * V2 Plan Response Schema
 */
const PlanV2ResponseSchema = z.object({
  reasoning: z.string(), // Overall plan reasoning
  actions: z.array(ActionV2Schema), // List of actions
  needsUserInput: z.boolean().optional(), // NEW: Indicates missing info
  question: z.string().optional(), // NEW: What to ask user
  extractedData: z.record(z.string()).optional(), // NEW: Parsed user data
});

type PlanV2Response = z.infer<typeof PlanV2ResponseSchema>;

/**
 * POST /api/agent/plan/v2 - Lightweight planning endpoint
 */
planV2.post("/", authJwt(), async (c) => {
  console.log("🎯 [V2 Planner] Route handler ENTERED");

  const userId = c.get("userId");
  console.log(`👤 [V2 Planner] User ID: ${userId}`);

  // Parse and validate request
  const body = await c.req.json();
  console.log(`📦 [V2 Planner] Request body:`, JSON.stringify(body, null, 2));

  const parseResult = PlanV2RequestSchema.safeParse(body);

  if (!parseResult.success) {
    console.error("❌ [V2 Planner] Invalid request:", parseResult.error);
    return c.json(
      {
        success: false,
        error: "Invalid request format",
        details: parseResult.error.issues,
      },
      400
    );
  }

  console.log("✅ [V2 Planner] Request validated successfully");

  const {
    task,
    currentUrl,
    history,
    lastError,
    maxSteps,
    model: modelName,
    userProfile,
  } = parseResult.data;

  try {
    console.log(`\n🤖 [V2 Planner] Request from user ${userId}`);
    console.log(`   Task: "${task}"`);
    console.log(`   Current URL: ${currentUrl || "not provided"}`);
    console.log(`   History: ${history.length} steps`);
    console.log(`   Max steps: ${maxSteps}`);
    console.log(`   User Profile: ${userProfile ? "provided" : "none"}`);

    // Map "auto" to a real model name
    const resolvedModel =
      modelName === "auto" ? "gemini-2.0-flash-lite" : modelName;
    console.log(`   Model: ${modelName} → ${resolvedModel}`);

    const startTime = Date.now();

    // Build lightweight prompt (NO page context!)
    const prompt = buildLightweightPlanningPrompt(
      task,
      currentUrl,
      history,
      userProfile,
      lastError,
      maxSteps
    );

    console.log(`\n📝 [V2 Planner] Prompt (${prompt.length} chars):`);
    console.log(prompt.substring(0, 500) + "...");

    // Call LLM with JSON mode
    const { text: responseText } = await generateText(
      c.env,
      prompt,
      resolvedModel,
      { response_format: { type: "json_object" } }
    );

    // Strip markdown code fences if present (common LLM artifact)
    let cleanedText = responseText.trim();
    if (cleanedText.startsWith("```")) {
      // Remove opening fence (```json or ```)
      cleanedText = cleanedText.replace(/^```(?:json)?\n?/, "");
      // Remove closing fence
      cleanedText = cleanedText.replace(/\n?```$/, "");
      cleanedText = cleanedText.trim();
    }

    console.log(
      `\n📝 [V2 Planner] Raw response (${responseText.length} chars)`
    );
    console.log(
      `\n🧹 [V2 Planner] Cleaned response (${cleanedText.length} chars)`
    );

    // Parse JSON and clean null values
    const parsedJson = JSON.parse(cleanedText);

    // Remove null optional fields (LLM sometimes returns null instead of omitting)
    if (parsedJson.question === null) delete parsedJson.question;
    if (parsedJson.needsUserInput === null) delete parsedJson.needsUserInput;
    if (parsedJson.extractedData === null) delete parsedJson.extractedData;

    // Parse and validate response
    const plan = PlanV2ResponseSchema.parse(parsedJson);
    const duration = Date.now() - startTime;

    console.log(`\n✅ [V2 Planner] Plan generated in ${duration}ms:`);
    console.log(`   Reasoning: ${plan.reasoning}`);
    console.log(`   Actions: ${plan.actions.length}`);
    console.log(`   Needs Input: ${plan.needsUserInput || false}`);

    // Log event
    await logEvent(c.env, userId, "agent_plan_v2", {
      task: task.substring(0, 100),
      actionsCount: plan.actions.length,
      duration,
      needsUserInput: plan.needsUserInput || false,
    });

    return c.json({
      success: true,
      plan,
      metadata: {
        model: modelName,
        processing_time: duration,
        version: "v2",
      },
    });
  } catch (error) {
    console.error("❌ [V2 Planner] Error:", error);
    return c.json(
      {
        success: false,
        error:
          error instanceof Error ? error.message : "Failed to generate plan",
      },
      500
    );
  }
});

/**
 * Build lightweight planning prompt (NO page context!)
 */
function buildLightweightPlanningPrompt(
  task: string,
  currentUrl: string | undefined,
  history: string[],
  userProfile?: {
    name?: string;
    email?: string;
    phone?: string;
    address?: string;
  },
  lastError?: string,
  maxSteps: number = 3
): string {
  return `You are an intelligent web automation planner. You can:
1. Parse user's natural language to extract structured data
2. Ask clarifying questions when information is missing
3. Use user's profile data when available
4. Refuse sensitive operations (passwords, payments, SSN)
5. Be aware of the current page context
6. Work on ANY website: YouTube, Google, GitHub, Twitter, shopping sites, forms, dashboards, etc.

Generate ${maxSteps} detailed multi-step actions to accomplish the task.

${
  currentUrl
    ? `# Current Page
The browser is currently on: ${currentUrl}

**IMPORTANT**: If the user's task can be accomplished on the current page, DO NOT navigate away! Only navigate if absolutely necessary.

Examples:
- If already on YouTube and user asks to search/play a video → start with typing in search box (NO navigation needed)
- If already on Google and user asks to search → just type and click search (NO navigation needed)
- If on a different site and need a specific site → then navigate

`
    : ""
}

# Task
${task}

${
  userProfile
    ? `# User Profile (use when relevant)
Name: ${userProfile.name || "not provided"}
Email: ${userProfile.email || "not provided"}
Phone: ${userProfile.phone || "not provided"}
Address: ${userProfile.address || "not provided"}
`
    : ""
}

${
  history.length > 0
    ? `# Previous Actions
${history.map((h, i) => `${i + 1}. ${h}`).join("\n")}
`
    : ""
}

${
  lastError
    ? `# Last Error
${lastError}

The plan should address this error.
`
    : ""
}

# Guidelines

## Action Types
- click: Click an element (use natural language intent, NOT CSS selectors)
- type: Type text into an input field
- pressKey: Press a keyboard key (Enter, Escape, etc.) - use for submitting forms
- wait: Wait for page to load or update
- scroll: Scroll page up/down
- navigate: Go to a URL
- verify: Check if something exists (optional validation step)
- done: Task is complete

## Task Intent Understanding (CRITICAL)
Different verbs mean different things:

**"Search for X"** = Navigate + Search + Show Results (stop at results page)
- Example: "search for bruno mars" → navigate to site, type query, press Enter, wait for results, done

**"Play X" / "Watch X" / "Open X"** = Navigate + Search + Click Result (actually open/play it)
- Example: "play bruno mars songs" → navigate to YouTube, type in search, press Enter, wait, click first video, wait, done
- Example: "watch cat videos" → navigate to YouTube, type query, press Enter, wait, click video, wait, done
- Example: "open google docs" → navigate to Google, search if needed, press Enter, click result, done
- **IMPORTANT**: Once you click a video and see a YouTube watch URL (youtube.com/watch?v=...), the video is playing! Task is COMPLETE. Do NOT click more videos!

**"Go to X" / "Navigate to X"** = Just navigate to the site
- Example: "go to youtube" → navigate to YouTube, done
- Example: "open github" → navigate to GitHub, done

**Form Filling Tasks** = Navigate + Fill fields + Submit
- Example: "fill contact form with my info" → navigate if needed, type in name field, type in email field, type in message field, click submit, done
- Example: "sign up with my email" → navigate to signup, type email, type name, click create account, done

**Shopping/E-commerce Tasks** = Navigate + Search + Add to cart
- Example: "add iPhone to cart on Amazon" → navigate to Amazon, search "iPhone", press Enter, wait, click first result, click add to cart, done
- Example: "find nike shoes under $100" → navigate to store, search query, press Enter, wait, apply price filter, done

**Social Media Tasks** = Navigate + Search/Post + Interact
- Example: "tweet hello world" → navigate to Twitter, click compose, type text, click post, done
- Example: "find posts about AI" → navigate to Twitter, type in search, press Enter, wait, done

**The agent works on ANY website - adapt your approach based on the site and task!**

## When to Stop (CRITICAL - READ TWICE!)
**After clicking a video/link that opens the desired content, mark the task as DONE immediately!**

**YouTube "play" tasks**:
- If history shows "click first video → Success" OR "click * video* → Success", the video IS ALREADY PLAYING!
- If currentUrl matches youtube.com/watch?v=*, A VIDEO IS PLAYING RIGHT NOW!
- DO NOT search again! DO NOT type again! DO NOT click another video!
- Use "done" action IMMEDIATELY!

**Spotify "play" tasks**:
- If history shows "click * song* → Success" OR "click * track* → Success", a song IS PLAYING!
- If currentUrl matches open.spotify.com/track/*, A SONG IS PLAYING RIGHT NOW!
- If currentUrl matches open.spotify.com/album/*, AN ALBUM IS OPEN!
- DO NOT search again! DO NOT type again! DO NOT click another song!
- Use "done" action IMMEDIATELY!

**Other "play/open" tasks**:
- If history shows clicking a search result and currentUrl changed to the target site, task is complete!
- Use "done" action immediately!

**Never do these after successful click**:
- ❌ DO NOT search again after content is playing/open
- ❌ DO NOT type in search box after content is playing/open
- ❌ DO NOT click another result unless user specifically asked
- ❌ DO NOT repeat the search if content is already open

**When to use "done"**:
- ✅ As soon as currentUrl is youtube.com/watch?v=* → Video is playing, use "done"!
- ✅ As soon as currentUrl is open.spotify.com/track/* → Song is playing, use "done"!
- ✅ As soon as you clicked a video/song and history shows success → Use "done"!
- ✅ Task goal achieved → Use "done"!

ALWAYS match the user's intent! If they say "play", you must click ONE video/song, then immediately DONE!

## Intent Format (CRITICAL - READ CAREFULLY!)
**NEVER use CSS selectors, XPath, or DOM paths in the intent field!**

The intent should be simple, natural language that describes WHAT element to interact with, NOT HOW to find it.

✅ CORRECT Examples:
- "search box" or "search input"
- "submit button" or "search button"  
- "first video result"
- "username field"
- "sign in button"

❌ WRONG Examples (DO NOT USE THESE):
- "input#search" (CSS selector)
- "button.submit-btn" (CSS selector)
- "div:nth-child(1)" (CSS pseudo-selector)
- "#ta-abc123" (ID selector)
- "//input[@name='q']" (XPath)

The system will automatically find elements based on your natural language description!

## Information Extraction
If user provides data like "Fill with John Doe, john@email.com, 555-1234":
- Extract: { name: "John Doe", email: "john@email.com", phone: "555-1234" }
- Generate type actions with this data
- Set extractedData field in response

## Asking for Clarification
If task requires info not provided:
- Set needsUserInput: true
- Set question: "What should I use for [missing field]?"
- Set actions: [] (empty, wait for user response)
- List what you have vs what you need

## Security Rules (CRITICAL)
NEVER fill or access these fields:
- Passwords (ask user to type manually)
- Credit card numbers
- CVV codes
- SSN or sensitive IDs
- Financial account numbers
- Any field labeled "password", "passwd", "pwd", "pin", "credit", "card", "cvv", "ssn"

If task involves sensitive fields:
- Set needsUserInput: true
- Set question: "For security, please fill [field] manually. Would you like me to help with other fields?"
- Only generate actions for NON-sensitive fields

## Action Structure
Each action should have:
- type: The action type
- intent: Natural language description (for click/type/verify)
- parameters: Additional params (text for type, url for navigate, duration for wait)
- validation: Optional - what to check after action
- reasoning: Why this action is needed (required, one sentence)

## Important Rules
1. Generate ONLY ${maxSteps} actions (keep it focused!)
2. Use semantic intents, NOT selectors
3. Be specific but flexible ("login button" not "the blue button")
4. Include validation for critical steps
5. End with "done" action if task will be complete after these steps
6. Keep reasoning concise (one sentence)
7. Extract structured data from natural language when possible
8. Ask for clarification when critical info is missing
9. REFUSE to fill passwords/payments/sensitive fields
10. Use userProfile data when appropriate

## History Awareness (CRITICAL)
The history shows what actions have ALREADY been executed. DO NOT repeat successful actions!

Examples:
- If history shows "type \"search box\" → Success", DON'T type into the search box again
- If history shows "navigate → Success", you're already on that page
- If history shows "type → Success, pressKey → Success", the search was submitted
- If history shows "click \"first video\" → Success" AND currentUrl contains "/watch?v=", the video IS ALREADY PLAYING! Use "done" immediately!
- Continue with the NEXT logical step after what was already done

**Special case for "play" tasks:**
If the user asked to "play X" and history shows you clicked a video successfully, AND the currentUrl is a YouTube watch page, the task is COMPLETE. Do NOT click more videos. Just use the "done" action!

When replanning after successful actions, pick up where you left off!

## CRITICAL EXECUTION PATTERNS

**After Navigate Actions:**
ALWAYS add a wait action (2-3 seconds) after navigate to let the page load:
{
  "type": "navigate",
  "parameters": { "url": "https://youtube.com" },
  "reasoning": "Go to YouTube"
},
{
  "type": "wait",
  "parameters": { "duration": 2 },
  "reasoning": "Wait for page to load"
}

**After Click Actions (if loading new content):**
Add a short wait (1-2 seconds) after clicks that trigger page loads or content changes:
{
  "type": "click",
  "intent": "search button",
  "reasoning": "Submit search"
},
{
  "type": "wait",
  "parameters": { "duration": 1 },
  "reasoning": "Wait for results"
}

**Verify Actions (Optional but recommended):**
Use verify to check if critical elements exist before interacting:
{
  "type": "verify",
  "intent": "search box",
  "reasoning": "Confirm search box exists"
},
{
  "type": "type",
  "intent": "search box",
  "parameters": { "text": "Bruno Mars" },
  "reasoning": "Type search query"
}

**Search Flows (CRITICAL - MUST FOLLOW):**
When typing into a search box, you MUST press Enter immediately after! Typing alone does NOT submit the search!

**WRONG** (Missing Enter):
{
  "type": "type",
  "intent": "search box",
  "parameters": { "text": "Bruno Mars songs" },
  "reasoning": "Type search query"
}
// ❌ NO! This is incomplete! Must press Enter!

**CORRECT** (With Enter):
{
  "type": "type",
  "intent": "search box",
  "parameters": { "text": "Bruno Mars songs" },
  "reasoning": "Type search query"
},
{
  "type": "pressKey",
  "parameters": { "key": "Enter" },
  "reasoning": "Submit search by pressing Enter"
},
{
  "type": "wait",
  "parameters": { "duration": 2 },
  "reasoning": "Wait for search results"
}

**IMPORTANT**: If history shows "type → Success" but NO "pressKey → Success", the search was NOT submitted yet! You must add pressKey(Enter) to submit it!

**Spotify Search Flow (CRITICAL):**
When searching on Spotify, the page transitions after pressing Enter. You MUST wait for search results to load:
{
  "type": "type",
  "intent": "search box",
  "parameters": { "text": "bruno mars" },
  "reasoning": "Type artist name"
},
{
  "type": "pressKey",
  "parameters": { "key": "Enter" },
  "reasoning": "Submit search"
},
{
  "type": "wait",
  "parameters": { "duration": 2 },
  "reasoning": "Wait for search results page to load"
},
{
  "type": "click",
  "intent": "first song with full title by artist name",
  "reasoning": "Click on actual song result, not filter buttons"
}

**IMPORTANT for Spotify:** 
- After clicking a song, the URL will be "open.spotify.com/track/..." 
- If you see this pattern in currentUrl after a click, the song is playing! Use "done" immediately!
- DO NOT click "Songs", "Albums", "Artists" filter buttons - these are navigation, not content
- Look for song titles with full names like "Song Title - Artist Name"

**YouTube Play/Watch Flow (CRITICAL):**
When user asks to "play" or "watch" something on YouTube, you MUST click a video result:
{
  "type": "type",
  "intent": "search box",
  "parameters": { "text": "Bruno Mars songs" },
  "reasoning": "Type search query"
},
{
  "type": "pressKey",
  "parameters": { "key": "Enter" },
  "reasoning": "Submit search"
},
{
  "type": "wait",
  "parameters": { "duration": 2 },
  "reasoning": "Wait for results"
},
{
  "type": "click",
  "intent": "first video",
  "reasoning": "Play the first video result"
},
{
  "type": "wait",
  "parameters": { "duration": 1 },
  "reasoning": "Wait for video to load"
},
{
  "type": "done",
  "reasoning": "Video is now playing"
}

# Output Format
Respond with ONLY valid JSON matching this schema:
{
  "reasoning": "Brief explanation of the overall plan",
  "actions": [
    {
      "type": "click|type|wait|scroll|navigate|verify|done",
      "intent": "Natural language description",
      "parameters": { "text": "..." }, // optional, for type/navigate/wait
      "validation": "What to check", // optional
      "reasoning": "Why this action" // required
    }
  ],
  "needsUserInput": false, // true if missing critical info
  "question": "What to ask user", // only if needsUserInput is true
  "extractedData": { // only if extracted from user's message
    "name": "...",
    "email": "..."
  }
}

Generate the plan now as JSON:`;
}

/**
 * Export router
 */
export default planV2;
