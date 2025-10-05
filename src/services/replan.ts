import { createClient } from "@supabase/supabase-js";
import type { CloudflareBindings } from "../types";
import { generateText } from "./models";
import type { AgentExecution, AgentPlan } from "../types";
import { getUserPreferences, searchRelevantMemories } from "./agent";

const AVAILABLE_TOOLS = [
  {
    name: "navigate",
    description: "Navigate to a URL",
    parameters: { url: "string" },
  },
  {
    name: "click",
    description: "Click an element",
    parameters: {
      selector: "string",
      intent:
        "string (e.g., 'first video link', 'search button', 'login button')",
      waitForNavigation: "boolean?",
    },
  },
  {
    name: "type",
    description: "Type text into an input field",
    parameters: { selector: "string", text: "string", clearFirst: "boolean?" },
  },
  {
    name: "press_enter",
    description: "Press Enter key (use for form submission)",
    parameters: {},
  },
  {
    name: "wait",
    description: "Wait for a specified duration",
    parameters: { timeout: "number (seconds)" },
  },
  {
    name: "scroll",
    description: "Scroll the page",
    parameters: { direction: "up|down", amount: "number?" },
  },
  {
    name: "verify_url",
    description: "Verify the current URL matches expected pattern",
    parameters: { expectedPattern: "string", description: "string?" },
  },
  {
    name: "verify_page_content",
    description: "Verify expected content is present on page",
    parameters: { expectedText: "string", description: "string?" },
  },
  {
    name: "verify_element_exists",
    description: "Verify an element exists on the page",
    parameters: { selector: "string", description: "string?" },
  },
  {
    name: "get_browser_state",
    description: "Get current browser state (URL, title, etc.)",
    parameters: {},
  },
  {
    name: "done",
    description: "Mark task as complete",
    parameters: { summary: "string", success: "boolean" },
  },
];

function formatToolsForPrompt(): string {
  return AVAILABLE_TOOLS.map(
    (tool) =>
      `- ${tool.name}: ${tool.description}\n  Parameters: ${JSON.stringify(
        tool.parameters
      )}`
  ).join("\n");
}

/**
 * Match page elements to task intent with intelligent scoring
 */
function matchElementsToTask(
  task: string,
  elements: Array<{
    tag: string;
    text?: string;
    selector: string;
    attributes?: Record<string, string>;
    visible?: boolean;
  }>
): Array<{ element: any; score: number; reasons: string[] }> {
  const taskLower = task.toLowerCase();
  const taskWords = task.split(/\s+/).filter((w) => w.length > 2);

  // Analyze task intent
  const intents = {
    play: taskLower.includes("play") || taskLower.includes("watch"),
    pause: taskLower.includes("pause"),
    click: taskLower.includes("click"),
    search: taskLower.includes("search") || taskLower.includes("find"),
    song:
      taskLower.includes("song") ||
      taskLower.includes("track") ||
      taskLower.includes("music"),
    video:
      taskLower.includes("video") ||
      taskLower.includes("movie") ||
      taskLower.includes("film"),
    button: taskLower.includes("button"),
    link: taskLower.includes("link"),
    login: taskLower.includes("login") || taskLower.includes("sign in"),
  };

  const scored = elements
    .filter((el) => el.visible !== false)
    .map((el) => {
      let score = 0;
      const reasons: string[] = [];
      const textLower = (el.text || "").toLowerCase();
      const ariaLabel = (el.attributes?.["aria-label"] || "").toLowerCase();
      const allText = `${textLower} ${ariaLabel}`;

      // Score by tag + intent match
      if (intents.play && el.tag === "button") {
        if (textLower.includes("play") || ariaLabel.includes("play")) {
          score += 10;
          reasons.push("play button");
        }
      }

      if (intents.pause && el.tag === "button") {
        if (textLower.includes("pause") || ariaLabel.includes("pause")) {
          score += 10;
          reasons.push("pause button");
        }
      }

      if (intents.song && el.tag === "a") {
        if (
          el.attributes?.href?.includes("track") ||
          el.attributes?.href?.includes("song")
        ) {
          score += 8;
          reasons.push("song/track link");
        }
      }

      if (intents.video && el.tag === "a") {
        if (
          el.attributes?.href?.includes("watch") ||
          el.attributes?.href?.includes("video")
        ) {
          score += 8;
          reasons.push("video link");
        }
      }

      if (intents.search && (el.tag === "input" || el.tag === "button")) {
        if (textLower.includes("search") || ariaLabel.includes("search")) {
          score += 7;
          reasons.push("search element");
        }
      }

      if (intents.login && el.tag === "button") {
        if (
          textLower.includes("login") ||
          textLower.includes("sign in") ||
          ariaLabel.includes("login")
        ) {
          score += 9;
          reasons.push("login button");
        }
      }

      // Score by text content match (partial matches)
      for (const word of taskWords) {
        const wordLower = word.toLowerCase();
        if (wordLower.length > 2) {
          if (allText.includes(wordLower)) {
            score += 5;
            reasons.push(`matches "${word}"`);
          }
          // Check href and class attributes too
          const hrefLower = (el.attributes?.href || "").toLowerCase();
          const classLower = (el.attributes?.class || "").toLowerCase();
          if (hrefLower.includes(wordLower) || classLower.includes(wordLower)) {
            score += 3;
            reasons.push(`attr contains "${word}"`);
          }
        }
      }

      // Movie/film specific elements
      if (
        el.tag === "a" &&
        (el.attributes?.href?.includes("movie") ||
          el.attributes?.href?.includes("film") ||
          el.attributes?.class?.includes("film") ||
          el.attributes?.class?.includes("movie"))
      ) {
        score += 6;
        reasons.push("movie/film link");
      }

      // Play/watch buttons and divs
      if (
        (intents.play || taskLower.includes("watch")) &&
        (el.tag === "div" || el.tag === "button")
      ) {
        if (
          el.attributes?.class?.includes("watch") ||
          el.attributes?.class?.includes("play") ||
          textLower.includes("watch") ||
          textLower.includes("play")
        ) {
          score += 7;
          reasons.push("watch/play element");
        }
      }

      // Boost clickable elements slightly
      if (el.tag === "a" || el.tag === "button") {
        score += 1;
      }

      return { element: el, score, reasons };
    })
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score);

  return scored;
}

/**
 * Format user profile for prompt
 */
function formatUserProfile(
  preferences: any,
  memories: Array<{ content: string; tags?: string[]; category?: string }>
): string {
  let profile = "";

  if (preferences) {
    profile += "USER PREFERENCES:\n";
    if (preferences.name) profile += `- Name: ${preferences.name}\n`;
    if (preferences.tone) profile += `- Tone: ${preferences.tone}\n`;
    if (preferences.language)
      profile += `- Language: ${preferences.language}\n`;
    if (preferences.timezone)
      profile += `- Timezone: ${preferences.timezone}\n`;
  }

  if (memories.length > 0) {
    profile += "\nRELEVANT MEMORIES:\n";
    memories.forEach((m) => {
      const tags = m.tags && m.tags.length > 0 ? ` [${m.tags.join(", ")}]` : "";
      profile += `- ${m.content}${tags} (${m.category || "general"})\n`;
    });
  }

  return profile;
}

/**
 * Generate recovery plan with real selectors from page context
 */
export async function generateRecoveryPlan(
  env: CloudflareBindings,
  userId: string,
  request: {
    task: string;
    errorHistory: {
      failedSteps: Array<{
        stepNumber: number;
        tool: string;
        parameters?: any;
        error: string;
      }>;
      consecutiveFailures: number;
      totalFailures?: number;
      lastError?: string;
    };
    browserContext: {
      url: string;
      title: string;
      domain?: string;
      path?: string;
    };
    pageContext: {
      interactiveElements: Array<{
        tag: string;
        text?: string;
        selector: string;
        attributes?: Record<string, string>;
        visible?: boolean;
      }>;
      headings?: any[];
      url?: string;
      summary?: {
        totalElements?: number;
        buttons?: number;
        inputs?: number;
        links?: number;
      };
    };
    threadId?: string;
    maxSteps?: number;
    model?: string;
  }
): Promise<{ execution: AgentExecution; plan: AgentPlan }> {
  const supabase = createClient(
    env.SUPABASE_URL,
    env.SUPABASE_SERVICE_ROLE_KEY,
    { auth: { persistSession: false } }
  );

  const startTime = Date.now();

  // Match elements to task
  const matchedElements = matchElementsToTask(
    request.task,
    request.pageContext.interactiveElements
  );

  console.log(`\n🎯 ELEMENT MATCHING RESULTS:`);
  console.log(
    `   Total elements: ${request.pageContext.interactiveElements.length}`
  );
  console.log(`   Matched elements: ${matchedElements.length}`);
  if (matchedElements.length > 0) {
    console.log(`\n   Top 3 Matches:`);
    matchedElements.slice(0, 3).forEach((match, idx) => {
      console.log(
        `   ${idx + 1}. Score: ${match.score} | ${match.element.tag} | "${
          match.element.text?.substring(0, 40) || "no text"
        }"`
      );
      console.log(`      Selector: ${match.element.selector}`);
      console.log(`      Reasons: ${match.reasons.join(", ")}`);
    });
  } else {
    console.warn(`   ⚠️ No elements matched task intent!`);
  }

  // Fetch user context
  const [preferences, memories] = await Promise.all([
    getUserPreferences(env, userId).catch((err) => {
      console.warn("Failed to fetch preferences:", err);
      return null;
    }),
    searchRelevantMemories(env, userId, request.task, {
      limit: 10,
      threshold: 0.65,
    }).catch((err) => {
      console.warn("Failed to search memories:", err);
      return [];
    }),
  ]);

  const userProfile = formatUserProfile(preferences, memories);
  const toolsDescription = formatToolsForPrompt();

  // Build system prompt focused on recovery
  const systemPrompt = `You are a RECOVERY PLANNER for a browser automation agent that encountered errors.

${userProfile}

🔄 RECOVERY MODE - SELF-HEALING ACTIVE

CURRENT SITUATION:
- Task: ${request.task}
- URL: ${request.browserContext.url}
- Page Title: ${request.browserContext.title}
- Consecutive Failures: ${request.errorHistory.consecutiveFailures}
- Total Failures: ${
    request.errorHistory.totalFailures ||
    request.errorHistory.consecutiveFailures
  }

FAILED STEPS (Learn from these errors):
${request.errorHistory.failedSteps
  .map(
    (step, idx) =>
      `${idx + 1}. Step ${step.stepNumber}: ${step.tool} failed
   Error: ${step.error}
   Parameters: ${JSON.stringify(step.parameters || {})}`
  )
  .join("\n")}

🎯 REAL PAGE ELEMENTS (Use these EXACT selectors):
The system has captured ${
    request.pageContext.interactiveElements.length
  } interactive elements from the actual page.

TOP RECOMMENDED ELEMENTS (matched to your task):
${matchedElements
  .slice(0, 5)
  .map((match, idx) => {
    const el = match.element;
    const textInfo = el.text ? ` | Text: "${el.text.substring(0, 50)}"` : "";
    const attrInfo = el.attributes?.["aria-label"]
      ? ` | aria-label: "${el.attributes["aria-label"].substring(0, 40)}"`
      : "";
    return `${idx + 1}. ⭐ SCORE: ${match.score} (${match.reasons.join(", ")})
   <${el.tag}> selector="${el.selector}"${textInfo}${attrInfo}
   ✅ USE THIS: "${el.selector}"`;
  })
  .join("\n\n")}

${
  matchedElements.length === 0
    ? `\n⚠️ WARNING: No elements matched task intent. Available elements:\n${request.pageContext.interactiveElements
        .slice(0, 10)
        .map(
          (el, idx) =>
            `${idx + 1}. <${el.tag}> "${el.selector}" | Text: "${
              el.text?.substring(0, 40) || "none"
            }"`
        )
        .join("\n")}`
    : ""
}

AVAILABLE TOOLS:
${toolsDescription}

🚨 CRITICAL RECOVERY RULES:

1. **USE REAL SELECTORS ONLY**: Choose from the "TOP RECOMMENDED ELEMENTS" list above
   - DO NOT make up selectors
   - DO NOT guess at selectors
   - DO NOT use generic selectors like "button" or "a"

2. **LEARN FROM FAILURES**: Analyze what went wrong in the failed steps
   - If selector not found → use different selector from list
   - If element not clickable → try different element
   - If navigation failed → use waitForNavigation: true

3. **COMPLETE PLAN STRUCTURE** (REQUIRED):
   - Step 1: Main action (click/type/etc) using ⭐ recommended selector
   - Step 2: Wait for action to complete (timeout: 2-3 seconds)
   - Step 3: Verification (verify_element_exists or verify_page_content)
   - Step 4: Done (summary + success: true)
   
   ❌ DO NOT return single-step plans!
   ❌ DO NOT skip verification!
   ❌ DO NOT skip wait steps!

4. **CONFIDENCE ASSESSMENT**:
   - High confidence (0.8-1.0): Exact selector match to task
   - Medium confidence (0.5-0.7): Partial match or fallback
   - Low confidence (<0.5): No good matches (report this!)

5. **VERIFICATION IS MANDATORY**:
   - Always verify action succeeded before marking done
   - Use verify_element_exists for new elements appearing
   - Use verify_page_content for text changes
   - Use verify_url for navigation changes

EXAMPLE RECOVERY PLAN:

{
  "steps": [
    {
      "step": 1,
      "action": "Click on '${
        matchedElements[0]?.element.text || "target element"
      }' using real selector",
      "tool": "click",
      "parameters": {
        "selector": "${
          matchedElements[0]?.element.selector || "USE_SELECTOR_FROM_ABOVE"
        }",
        "intent": "primary action",
        "waitForNavigation": false
      },
      "reasoning": "Using highest-scored element (score: ${
        matchedElements[0]?.score || 0
      }) from page context. Previous attempts failed due to incorrect selectors.",
      "requiresConfirmation": false
    },
    {
      "step": 2,
      "action": "Wait for action to complete",
      "tool": "wait",
      "parameters": {
        "timeout": 2
      },
      "reasoning": "Allow time for page to process the action",
      "requiresConfirmation": false
    },
    {
      "step": 3,
      "action": "Verify action succeeded",
      "tool": "verify_element_exists",
      "parameters": {
        "selector": "button[aria-label*='Pause']",
        "description": "Verify play started (pause button visible)"
      },
      "reasoning": "Confirm the click action had the intended effect",
      "requiresConfirmation": false
    },
    {
      "step": 4,
      "action": "Task complete",
      "tool": "done",
      "parameters": {
        "summary": "Successfully clicked '${
          matchedElements[0]?.element.text || "element"
        }' and verified action",
        "success": true
      },
      "reasoning": "All steps completed successfully",
      "requiresConfirmation": false
    }
  ],
  "reasoning": "Recovery plan using real selectors captured from page. High confidence due to exact selector match.",
  "userContextUsed": ["preferences", "memories"]
}

NOW GENERATE THE RECOVERY PLAN:
- Use ⭐ RECOMMENDED selectors from above
- Include all 4 required steps
- Explain your strategy in reasoning
- Return JSON only (no markdown code blocks)`;

  // Generate plan using AI
  const modelName = request.model || "gemini-2.0-flash-exp";

  console.log(`\n🤖 Generating recovery plan with ${modelName}...`);

  const { text: responseText } = await generateText(
    env,
    systemPrompt,
    modelName
  );

  // Parse the JSON response - extract from markdown if present
  let jsonStr = responseText.trim();
  const jsonMatch = jsonStr.match(/```(?:json)?\s*(\{[\s\S]*\})\s*```/);
  if (jsonMatch) {
    jsonStr = jsonMatch[1];
  }

  const planData = JSON.parse(jsonStr);

  // Validate plan has minimum steps
  if (planData.steps.length < 4) {
    console.warn(
      `⚠️ Plan only has ${planData.steps.length} steps, should have at least 4!`
    );
  }

  // Validate thread_id if provided
  let validThreadId: string | undefined = undefined;
  if (request.threadId) {
    const { data: thread } = await supabase
      .from("threads")
      .select("id")
      .eq("id", request.threadId)
      .eq("user_id", userId)
      .single();

    if (thread) {
      validThreadId = request.threadId;
    }
  }

  // Create execution record with proper UUID
  const executionId = crypto.randomUUID();

  const execution: AgentExecution = {
    id: executionId,
    user_id: userId,
    thread_id: validThreadId,
    status: "planning",
    task: request.task,
    plan: {
      steps: planData.steps,
      reasoning:
        planData.reasoning ||
        "Recovery plan using real selectors from page context",
      userContextUsed: planData.userContextUsed || [],
    },
    steps_completed: 0,
    steps_failed: 0,
    started_at: new Date().toISOString(),
    created_at: new Date().toISOString(),
    llm_model: modelName,
    browser_context: request.browserContext,
    user_context: {
      memories_used: memories.length > 0 ? memories.map((m) => m.id) : [],
      preferences_used: preferences ? ["user_preferences"] : [],
    },
    execution_history: [],
  };

  const { error: insertError } = await supabase
    .from("agent_executions")
    .insert(execution);

  if (insertError) {
    console.error("Failed to create execution:", insertError);
    throw new Error(`Failed to create execution: ${insertError.message}`);
  }

  const generationTime = Date.now() - startTime;

  const plan: AgentPlan & {
    replanStrategy?: string;
    confidenceLevel?: number;
    usedPageContext?: boolean;
    generationTimeMs?: number;
  } = {
    steps: planData.steps,
    reasoning:
      planData.reasoning ||
      "Recovery plan using real selectors from page context",
    userContextUsed: planData.userContextUsed || [],
    replanStrategy: planData.replanStrategy || "real_selectors_from_page",
    confidenceLevel: planData.confidenceLevel || 0.8,
    usedPageContext: true,
    generationTimeMs: generationTime,
  };

  console.log(`✅ Recovery plan generated in ${generationTime}ms`);
  console.log(`   Steps: ${plan.steps.length}`);
  console.log(`   Strategy: ${plan.replanStrategy}`);
  console.log(`   Confidence: ${plan.confidenceLevel}`);
  console.log(`   Used Page Context: ${plan.usedPageContext}`);

  return { execution, plan };
}
