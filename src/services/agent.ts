import { createClient } from "@supabase/supabase-js";
import type {
  CloudflareBindings,
  UserPreferences,
  PersonalMemory,
  AgentPlan,
  AgentExecution,
  BrowserContext,
} from "../types";
import { generateEmbedding } from "./embedding";
import { buildPrompt, generateText } from "./models";

// Available DOM tools for agent (matching your actual implementation)
const AVAILABLE_TOOLS = [
  // ===== NAVIGATION TOOLS =====
  {
    name: "navigate",
    description: "Navigate to a URL",
    parameters: { url: "string" },
  },
  {
    name: "go_back",
    description: "Navigate back in browser history",
    parameters: {},
  },
  {
    name: "scroll",
    description: "Scroll the page",
    parameters: { direction: "'up'|'down'|'top'|'bottom'", amount: "number?" },
  },

  // ===== INTERACTION TOOLS =====
  {
    name: "click",
    description:
      "Click on an element using CSS selector. ALWAYS include 'intent' parameter for dynamic elements to enable automatic fallback if selector fails.",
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
    parameters: { selector: "string", text: "string", clear: "boolean?" },
  },
  {
    name: "press_enter",
    description:
      "Press Enter key in a specific element or focused element. Use this instead of typing '\\n'.",
    parameters: {
      selector: "string (optional - element to focus before pressing Enter)",
    },
  },
  {
    name: "select",
    description: "Select an option from a dropdown",
    parameters: { selector: "string", value: "string" },
  },
  {
    name: "hover",
    description: "Hover over an element",
    parameters: { selector: "string" },
  },

  // ===== EXTRACTION TOOLS =====
  {
    name: "get_text",
    description: "Get text content from an element",
    parameters: { selector: "string" },
  },
  {
    name: "get_attribute",
    description: "Get attribute value from an element (e.g., href, src, class)",
    parameters: { selector: "string", attribute: "string" },
  },
  {
    name: "get_form_fields",
    description: "Get all form fields on the page",
    parameters: {},
  },
  {
    name: "capture_page_context",
    description:
      "Capture comprehensive page context including headings, links, and structure",
    parameters: { maxDepth: "number?" },
  },
  {
    name: "find_element_alternatives",
    description: "Find alternative selectors for an element based on intent",
    parameters: { intent: "string", currentSelector: "string?" },
  },

  // ===== VERIFICATION TOOLS (CRITICAL!) =====
  {
    name: "verify_url",
    description:
      "Verify that the current URL matches expected pattern. Use after navigation, clicks that navigate, or form submissions to confirm page changed correctly.",
    parameters: {
      expectedPattern:
        "string (URL pattern to check for, e.g., '/results', '/watch?v=')",
      exactMatch: "boolean (optional, default false - uses contains check)",
    },
  },
  {
    name: "verify_page_content",
    description:
      "Verify that page contains expected text content. Use after search, navigation, or any action that should load specific content.",
    parameters: {
      searchText: "string (primary text to search for in page)",
      mustIncludeAll:
        "string[] (optional - array of required texts that must all be present)",
    },
  },
  {
    name: "verify_element_exists",
    description:
      "Verify that element(s) exist on page with optional count check. Use before clicking dynamic elements to ensure they're loaded.",
    parameters: {
      selector: "string (CSS selector)",
      minCount:
        "number (optional, default 1 - minimum number of elements expected)",
    },
  },
  {
    name: "get_browser_state",
    description:
      "Get current browser state (URL, title, domain, path, search params, etc.). Use when you need to check current page context.",
    parameters: {
      includePageText:
        "boolean (optional, default false - include page text content)",
    },
  },

  // ===== UTILITY TOOLS =====
  {
    name: "wait",
    description:
      "Wait for a specified duration. Use for loading times, NOT for verification (use verify_* tools instead).",
    parameters: { timeout: "number (seconds, e.g., 2 for 2 seconds)" },
  },
  {
    name: "screenshot",
    description: "Take a screenshot of the page",
    parameters: { fullPage: "boolean?" },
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
 * Fetch relevant user preferences for agent planning
 */
export async function getUserPreferences(
  env: CloudflareBindings,
  userId: string
): Promise<UserPreferences | null> {
  const supabase = createClient(
    env.SUPABASE_URL,
    env.SUPABASE_SERVICE_ROLE_KEY,
    { auth: { persistSession: false } }
  );

  const { data, error } = await supabase
    .from("user_preferences")
    .select("*")
    .eq("user_id", userId)
    .single();

  if (error) {
    if (error.code === "PGRST116") {
      // No preferences found
      return null;
    }
    console.error("Error fetching user preferences:", error);
    throw error;
  }

  return data as UserPreferences;
}

/**
 * Update or create user preferences
 */
export async function upsertUserPreferences(
  env: CloudflareBindings,
  userId: string,
  preferences: Partial<UserPreferences>
): Promise<UserPreferences> {
  const supabase = createClient(
    env.SUPABASE_URL,
    env.SUPABASE_SERVICE_ROLE_KEY,
    { auth: { persistSession: false } }
  );

  const { data, error } = await supabase
    .from("user_preferences")
    .upsert(
      {
        user_id: userId,
        ...preferences,
        updated_at: new Date().toISOString(),
      },
      {
        onConflict: "user_id",
      }
    )
    .select()
    .single();

  if (error) {
    console.error("Error upserting user preferences:", error);
    throw error;
  }

  return data as UserPreferences;
}

/**
 * Search for relevant memories using semantic search
 */
export async function searchRelevantMemories(
  env: CloudflareBindings,
  userId: string,
  query: string,
  options: {
    categories?: string[];
    minImportance?: number;
    threshold?: number;
    limit?: number;
  } = {}
): Promise<PersonalMemory[]> {
  const supabase = createClient(
    env.SUPABASE_URL,
    env.SUPABASE_SERVICE_ROLE_KEY,
    { auth: { persistSession: false } }
  );

  // Generate embedding for the query
  const embeddingResponse = await generateEmbedding(env, query);

  // Call the database function for semantic search
  const { data, error } = await supabase.rpc("get_relevant_memories_for_task", {
    p_user_id: userId,
    query_embedding: JSON.stringify(embeddingResponse.embedding), // Convert array to JSON string
    p_categories: options.categories || null,
    p_min_importance: options.minImportance || 3,
    similarity_threshold: options.threshold || 0.7,
    max_results: options.limit || 15,
  });

  if (error) {
    console.error("Error searching memories:", error);
    throw error;
  }

  // Update last_seen timestamp for accessed memories
  if (data && data.length > 0) {
    const memoryIds = data.map((m: any) => m.memory_id);
    await supabase
      .from("personal_memory")
      .update({ last_seen: new Date().toISOString() })
      .in("id", memoryIds);
  }

  return data as PersonalMemory[];
}

/**
 * Get thread context summary for agent planning
 */
async function getThreadContextSummary(
  env: CloudflareBindings,
  threadId: string
): Promise<any> {
  const supabase = createClient(
    env.SUPABASE_URL,
    env.SUPABASE_SERVICE_ROLE_KEY,
    { auth: { persistSession: false } }
  );

  // Get recent interactions
  const { data: interactions } = await supabase
    .from("interactions")
    .select("role, content, created_at")
    .eq("thread_id", threadId)
    .order("created_at", { ascending: false })
    .limit(10);

  return {
    recentMessages: interactions || [],
    messages_count: interactions?.length || 0,
  };
}

/**
 * Format user profile for LLM prompt
 */
function formatUserProfile(
  preferences: UserPreferences | null,
  memories: PersonalMemory[]
): string {
  let profile = "USER PROFILE:\n";

  if (preferences) {
    if (preferences.full_name) profile += `Name: ${preferences.full_name}\n`;
    if (preferences.email) profile += `Email: ${preferences.email}\n`;
    if (preferences.phone) profile += `Phone: ${preferences.phone}\n`;

    if (preferences.work_info) {
      profile += "\nWork Information:\n";
      if (preferences.work_info.company)
        profile += `- Company: ${preferences.work_info.company}\n`;
      if (preferences.work_info.position)
        profile += `- Position: ${preferences.work_info.position}\n`;
      if (preferences.work_info.linkedin_url)
        profile += `- LinkedIn: ${preferences.work_info.linkedin_url}\n`;
    }

    if (preferences.coding_preferences) {
      profile += "\nCoding Preferences:\n";
      if (preferences.coding_preferences.preferred_languages)
        profile += `- Languages: ${preferences.coding_preferences.preferred_languages.join(
          ", "
        )}\n`;
      if (preferences.coding_preferences.github_username)
        profile += `- GitHub: ${preferences.coding_preferences.github_username}\n`;
    }

    if (
      preferences.website_preferences &&
      Object.keys(preferences.website_preferences).length > 0
    ) {
      profile += "\nPreferred Websites:\n";
      Object.entries(preferences.website_preferences).forEach(
        ([activity, site]) => {
          profile += `- ${activity}: ${site}\n`;
        }
      );
    }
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
 * Analyze page context and provide intelligent selector recommendations based on task intent
 */
function analyzePageContextForTask(
  task: string,
  pageContext?: {
    interactiveElements?: Array<{
      tag: string;
      text?: string;
      selector: string;
      attributes?: Record<string, string>;
      visible?: boolean;
    }>;
    headings?: string[];
    url?: string;
  }
): string {
  if (
    !pageContext ||
    !pageContext.interactiveElements ||
    pageContext.interactiveElements.length === 0
  ) {
    return "";
  }

  const taskLower = task.toLowerCase();
  const elements = pageContext.interactiveElements.filter(
    (el) => el.visible !== false
  );

  let recommendations =
    "\n🎯 INTELLIGENT SELECTOR RECOMMENDATIONS (Based on Task Analysis):\n\n";

  // Analyze task intent
  const intents = {
    play: taskLower.includes("play"),
    click: taskLower.includes("click"),
    search: taskLower.includes("search") || taskLower.includes("find"),
    song: taskLower.includes("song") || taskLower.includes("track"),
    video: taskLower.includes("video"),
    button: taskLower.includes("button"),
    link: taskLower.includes("link"),
  };

  // Extract key terms from task (song names, etc.)
  const taskWords = task.split(/\s+/).filter((w) => w.length > 2);

  // Find relevant elements
  const relevantElements: Array<{
    element: any;
    score: number;
    reason: string;
  }> = [];

  for (const el of elements) {
    let score = 0;
    const reasons: string[] = [];
    const textLower = (el.text || "").toLowerCase();
    const ariaLabel = (el.attributes?.["aria-label"] || "").toLowerCase();
    const allText = `${textLower} ${ariaLabel}`;

    // Score by tag relevance
    if (
      intents.play &&
      el.tag === "button" &&
      (textLower.includes("play") || ariaLabel.includes("play"))
    ) {
      score += 10;
      reasons.push("play button");
    }

    if (
      intents.song &&
      el.tag === "a" &&
      (el.attributes?.href?.includes("track") ||
        el.attributes?.href?.includes("song"))
    ) {
      score += 8;
      reasons.push("song/track link");
    }

    if (
      intents.video &&
      el.tag === "a" &&
      (el.attributes?.href?.includes("watch") ||
        el.attributes?.href?.includes("video"))
    ) {
      score += 8;
      reasons.push("video link");
    }

    if (
      intents.search &&
      el.tag === "input" &&
      (textLower.includes("search") || ariaLabel.includes("search"))
    ) {
      score += 7;
      reasons.push("search input");
    }

    // Score by text content match
    for (const word of taskWords) {
      const wordLower = word.toLowerCase();
      if (allText.includes(wordLower)) {
        score += 5;
        reasons.push(`matches "${word}"`);
      }
    }

    if (score > 0) {
      relevantElements.push({ element: el, score, reason: reasons.join(", ") });
    }
  }

  // Sort by score
  relevantElements.sort((a, b) => b.score - a.score);

  // Show top recommendations
  const topRecommendations = relevantElements.slice(0, 5);

  if (topRecommendations.length > 0) {
    recommendations +=
      "Based on your task, these elements are most relevant:\n\n";

    topRecommendations.forEach((rec, idx) => {
      const el = rec.element;
      const textInfo = el.text ? ` | Text: "${el.text.substring(0, 40)}"` : "";
      const attrInfo = el.attributes?.["aria-label"]
        ? ` | aria-label: "${el.attributes["aria-label"].substring(0, 40)}"`
        : "";

      recommendations += `${idx + 1}. ⭐ RECOMMENDED (score: ${rec.score}, ${
        rec.reason
      })\n`;
      recommendations += `   <${el.tag}> selector="${el.selector}"${textInfo}${attrInfo}\n`;
      recommendations += `   ✅ USE THIS SELECTOR: "${el.selector}"\n\n`;
    });

    recommendations +=
      "⚠️ CRITICAL: Use the selectors marked ⭐ RECOMMENDED above for best results!\n\n";

    // Add plan structure guidance
    recommendations += `
📋 REQUIRED PLAN STRUCTURE (When using pageContext selectors):

Your plan MUST include these steps:
1. Main action step - Use the ⭐ RECOMMENDED selector above
2. Wait step - {"tool": "wait", "parameters": {"timeout": 2}}
3. Verification step - Use verify_element_exists or verify_page_content
4. Done step - {"tool": "done", "parameters": {"summary": "Task completed", "success": true}}

❌ DO NOT return single-step plans!
❌ DO NOT skip verification!
❌ DO NOT skip the done step!

Example complete plan:
{
  "steps": [
    {
      "step": 1,
      "action": "Click on song using real selector",
      "tool": "click",
      "parameters": {
        "selector": "${
          topRecommendations[0]?.element.selector || "USE_SELECTOR_FROM_ABOVE"
        }",
        "intent": "song link"
      },
      "reasoning": "Using real selector from page context",
      "requiresConfirmation": false
    },
    {
      "step": 2,
      "action": "Wait for action to complete",
      "tool": "wait",
      "parameters": {"timeout": 2},
      "reasoning": "Allow time for page to respond"
    },
    {
      "step": 3,
      "action": "Verify action succeeded",
      "tool": "verify_page_content",
      "parameters": {"searchText": "${
        topRecommendations[0]?.element.text || "expected content"
      }"},
      "reasoning": "Confirm expected result"
    },
    {
      "step": 4,
      "action": "Mark task complete",
      "tool": "done",
      "parameters": {
        "summary": "Successfully completed task",
        "success": true
      },
      "reasoning": "Task completed successfully"
    }
  ]
}
`;
  }

  return recommendations;
}

/**
 * Generate a personalized agent plan using LLM
 */
export async function generateAgentPlan(
  env: CloudflareBindings,
  userId: string,
  request: {
    task: string;
    threadId?: string;
    maxSteps?: number;
    browserContext?: BrowserContext;
    model?: string;
  }
): Promise<{ execution: AgentExecution; plan: AgentPlan }> {
  const supabase = createClient(
    env.SUPABASE_URL,
    env.SUPABASE_SERVICE_ROLE_KEY,
    { auth: { persistSession: false } }
  );

  const startTime = Date.now();

  console.log("📋 Initial plan generation (no page context)");

  // 1. Validate thread_id if provided
  let validThreadId: string | null = null;
  if (request.threadId) {
    const { data: thread } = await supabase
      .from("threads")
      .select("id")
      .eq("id", request.threadId)
      .eq("user_id", userId)
      .single();

    if (thread) {
      validThreadId = request.threadId;
    } else {
      console.warn(`Thread ${request.threadId} not found, using null`);
    }
  }

  // 2. Fetch all user context in parallel (with error handling)
  const [preferences, memories, threadContext] = await Promise.all([
    getUserPreferences(env, userId).catch((err) => {
      console.warn("Failed to fetch preferences:", err);
      return null;
    }),
    searchRelevantMemories(env, userId, request.task, {
      limit: 15,
      threshold: 0.65,
    }).catch((err) => {
      console.warn(
        "Failed to search memories (vector dimension mismatch?):",
        err
      );
      return []; // Return empty array if memory search fails
    }),
    request.threadId
      ? getThreadContextSummary(env, request.threadId).catch((err) => {
          console.warn("Failed to fetch thread context:", err);
          return null;
        })
      : Promise.resolve(null),
  ]);

  // 2. Build comprehensive prompt for LLM
  const userProfile = formatUserProfile(preferences, memories);
  const toolsDescription = formatToolsForPrompt();

  const systemPrompt = `You are a personalized AI agent that creates detailed task execution plans for browser automation.

${userProfile}

${
  request.browserContext
    ? `CURRENT PAGE:\nURL: ${request.browserContext.url}\nTitle: ${request.browserContext.title}\n`
    : ""
}

${
  threadContext
    ? `CONVERSATION CONTEXT:\n${threadContext.recentMessages
        .slice(0, 5)
        .map((m: any) => `${m.role}: ${m.content.substring(0, 200)}`)
        .join("\n")}\n`
    : ""
}

AVAILABLE TOOLS:
${toolsDescription}

TASK: ${request.task}

Generate a step-by-step plan that:
1. Uses the user's personal information from their profile when needed
2. Leverages any relevant memories or preferences
3. Uses appropriate DOM interaction tools with VERIFICATION steps
4. Is efficient, clear, and well-structured
5. Includes confirmation before sensitive actions (form submissions, purchases, etc.)

CRITICAL VERIFICATION RULES (MUST FOLLOW):

1. 🚨 SELF-HEALING REQUIREMENT (MOST IMPORTANT):
   Self-healing triggers after 3 CONSECUTIVE failures. To enable this:
   - ALWAYS add 2-3 verification steps BEFORE critical actions
   - If a selector is wrong, multiple verification steps will fail consecutively
   - This triggers automatic page context capture and replanning with real selectors
   
   Example (enables self-healing):
   {"step": 5, "tool": "verify_element_exists", "parameters": {"selector": "[data-testid='results']"}}  ← Failure 1
   {"step": 6, "tool": "verify_element_exists", "parameters": {"selector": "a[href*='track']"}}  ← Failure 2
   {"step": 7, "tool": "click", "parameters": {"selector": "a[href*='track']"}}  ← Failure 3
   → Self-healing triggers! System captures real page structure and replans with actual selectors
   
   Counter-example (WON'T self-heal):
   {"step": 5, "tool": "click", "parameters": {"selector": "button"}}  ← Only 1 failure
   {"step": 6, "tool": "wait", "parameters": {"timeout": 2}}  ← Resets failure counter
   → Self-healing never triggers, task "completes" but didn't work

2. ✅ ALWAYS add verification steps after actions that change page state:
   - After navigate → use "verify_url" tool
   - After click that navigates → use "verify_url" tool
   - After form submission → use "verify_page_content" or "verify_url"
   - Before clicking dynamic elements → use "verify_element_exists" (CRITICAL for self-healing)

3. 🎯 For YouTube and similar Single Page Apps (SPAs):
   - After search: verify_url contains "/results"
   - After clicking video: verify_url contains "/watch?v="
   - Before clicking videos: verify_element_exists for video links
   - Prefer click with waitForNavigation over get_attribute + navigate

4. 🔄 Click tool automatic fallback (IMPORTANT):
   - ALWAYS include "intent" parameter when clicking dynamic elements
   - Intent examples: "first video link", "search button", "login button", "submit form"
   - Tool will automatically find alternatives if selector fails
   - Example: {"tool": "click", "parameters": {"selector": "a#video", "intent": "first video link"}}

5. 📋 Multi-step verification pattern (USE THIS):
   Action → Wait (2-3s) → Verify URL/Content → Verify Element Exists → Next Action

6. 🛡️ Verification tools available:
   - verify_url: Check current URL matches pattern (after navigation/redirects)
   - verify_page_content: Confirm expected text/content loaded (after search/submission)
   - verify_element_exists: Check elements exist before interacting (CRITICAL - enables self-healing)
   - get_browser_state: Get current page context (when unsure of state)

7. 🔍 For search workflows, ALWAYS follow this pattern:
   type → press_enter → wait → verify_url → verify_element_exists → verify_element_exists → click

8. ⚠️ NEVER proceed to next critical action without verifying previous action succeeded

9. 🎯 Use Simple, Semantic Selectors (More Reliable):
   - ❌ BAD: "div > div > div:nth-child(1) a" (too specific, fragile)
   - ✅ GOOD: "[data-testid='search-results'] a[href*='track']" (semantic, resilient)
   - Prefer: data-testid, aria-label, href patterns, role attributes
   - Avoid: deep nesting, nth-child, generated CSS classes

10. 🎬 YouTube Example Pattern (FOLLOW THIS EXACTLY):
   [
     {"step": 1, "tool": "navigate", "parameters": {"url": "https://youtube.com"}},
     {"step": 2, "tool": "wait", "parameters": {"timeout": 2}},
     {"step": 3, "tool": "verify_url", "parameters": {"expectedPattern": "youtube.com"}},
     {"step": 4, "tool": "type", "parameters": {"selector": "input#search", "text": "Bruno Mars"}},
     {"step": 5, "tool": "press_enter", "parameters": {"selector": "input#search"}},
     {"step": 6, "tool": "wait", "parameters": {"timeout": 2}},
     {"step": 7, "tool": "verify_url", "parameters": {"expectedPattern": "/results"}},
     {"step": 8, "tool": "verify_element_exists", "parameters": {"selector": "ytd-video-renderer"}},
     {"step": 9, "tool": "verify_element_exists", "parameters": {"selector": "ytd-video-renderer a[href*='/watch']"}},
     {"step": 10, "tool": "click", "parameters": {"selector": "ytd-video-renderer a[href*='/watch']", "intent": "first video", "waitForNavigation": true}},
     {"step": 11, "tool": "wait", "parameters": {"timeout": 2}},
     {"step": 12, "tool": "verify_url", "parameters": {"expectedPattern": "/watch?v="}}
   ]
   
   Key points:
   - Steps 8-10: If selectors wrong → 3 consecutive failures → self-healing triggers!
   - Use click with "waitForNavigation": true (not get_attribute + navigate)
   - Always verify_element_exists BEFORE clicking (enables self-healing)
   - Use timeout in seconds for wait tool
   - Include intent parameter for reliable fallback

11. 🎵 Spotify Example Pattern (With Self-Healing):
   [
     {"step": 1, "tool": "navigate", "parameters": {"url": "https://open.spotify.com/search"}},
     {"step": 2, "tool": "verify_url", "parameters": {"expectedPattern": "spotify.com"}},
     {"step": 3, "tool": "wait", "parameters": {"timeout": 1}},
     {"step": 4, "tool": "verify_element_exists", "parameters": {"selector": "input[data-testid='search-input']"}},
     {"step": 5, "tool": "type", "parameters": {"selector": "input[data-testid='search-input']", "text": "Kun Faya Kun"}},
     {"step": 6, "tool": "press_enter", "parameters": {"selector": "input[data-testid='search-input']"}},
     {"step": 7, "tool": "wait", "parameters": {"timeout": 2}},
     {"step": 8, "tool": "verify_element_exists", "parameters": {"selector": "[data-testid='search-results']"}},
     {"step": 9, "tool": "verify_element_exists", "parameters": {"selector": "[data-testid='search-results'] a[href*='track']"}},
     {"step": 10, "tool": "click", "parameters": {"selector": "[data-testid='search-results'] a[href*='track']", "intent": "first song result", "waitForNavigation": true}},
     {"step": 11, "tool": "verify_url", "parameters": {"expectedPattern": "/track/"}},
     {"step": 12, "tool": "wait", "parameters": {"timeout": 2}}
   ]
   
   Why this enables self-healing:
   - Steps 8-10: Multiple verification steps before click
   - If selectors are wrong → 3 consecutive failures detected
   - System captures real page with actual selectors
   - Backend receives actual DOM structure and replans
   - Success rate: 30% → 90%+

12. 🔗 Variable Substitution for Multi-Step Workflows (ADVANCED - Use Sparingly):
   PREFER: click with waitForNavigation (simpler, more reliable)
   ONLY USE when you must extract data for later use (not for navigation)
   
   When a step needs the result from a previous step, use template syntax: {{stepN.result.field}}
   
   Examples (only when necessary):
   - Step 5 gets text: {"tool": "get_text", "parameters": {"selector": "h1"}}
   - Step 6 uses it: {"tool": "verify_page_content", "parameters": {"searchText": "{{step5.result.text}}"}}
   
   Available result fields:
   - get_attribute returns: {value: "..."}
   - get_text returns: {text: "..."}
   - get_browser_state returns: {url: "...", title: "...", domain: "..."}
   
   IMPORTANT: For navigation, use click with waitForNavigation instead of get_attribute + navigate

13. ❌ WRONG vs ✅ CORRECT Examples:

   ❌ WRONG: Not enough verification (won't self-heal)
   {"step": 1, "tool": "navigate", "parameters": {"url": "https://spotify.com"}},
   {"step": 2, "tool": "click", "parameters": {"selector": "button"}}  ← Only 1 failure!
   {"step": 3, "tool": "wait", "parameters": {"timeout": 2}}  ← Resets counter
   
   ✅ CORRECT: Multiple verification steps (enables self-healing)
   {"step": 1, "tool": "navigate", "parameters": {"url": "https://spotify.com"}},
   {"step": 2, "tool": "verify_url", "parameters": {"expectedPattern": "spotify.com"}},
   {"step": 3, "tool": "verify_element_exists", "parameters": {"selector": "[data-testid='results']"}},
   {"step": 4, "tool": "verify_element_exists", "parameters": {"selector": "a[href*='track']"}},
   {"step": 5, "tool": "click", "parameters": {"selector": "a[href*='track']", "intent": "first song"}}
   → If selectors wrong: steps 3-5 fail → 3 failures → self-healing triggers! ✅

   ❌ WRONG: Using type with "\\n" to submit
   {"tool": "type", "parameters": {"text": "\\n"}}
   
   ✅ CORRECT: Use press_enter tool
   {"tool": "press_enter", "parameters": {"selector": "input[name='search_query']"}}

   ❌ WRONG: Using wait to "verify" URL changed
   {"tool": "wait", "parameters": {"timeout": 2}}
   
   ✅ CORRECT: Use verify_url after navigation
   {"tool": "verify_url", "parameters": {"expectedPattern": "/results"}}

   ❌ WRONG: Using get_text to check page loaded
   {"tool": "get_text", "parameters": {"selector": "body"}}
   
   ✅ CORRECT: Use verify_page_content
   {"tool": "verify_page_content", "parameters": {"searchText": "Bruno Mars"}}

   ❌ WRONG: Clicking without checking element exists
   {"tool": "click", "parameters": {"selector": "ytd-video-renderer a"}}
   
   ✅ CORRECT: Verify element exists first (enables self-healing)
   {"tool": "verify_element_exists", "parameters": {"selector": "ytd-video-renderer a[href*='/watch']", "minCount": 1}}
   {"tool": "click", "parameters": {"selector": "ytd-video-renderer a[href*='/watch']", "intent": "first video"}}

   ❌ WRONG: Click without intent parameter
   {"tool": "click", "parameters": {"selector": "#search-button"}}
   
   ✅ CORRECT: Always include intent for dynamic elements
   {"tool": "click", "parameters": {"selector": "#search-button", "intent": "search button"}}

   ❌ WRONG: Using get_attribute + navigate (complex, fragile)
   {"step": 8, "tool": "get_attribute", "parameters": {"selector": "a", "attribute": "href"}},
   {"step": 9, "tool": "navigate", "parameters": {"url": "{{step8.result.value}}"}}
   
   ✅ CORRECT: Use click with waitForNavigation (simple, reliable)
   {"step": 8, "tool": "click", "parameters": {"selector": "a", "intent": "link", "waitForNavigation": true}}

   ❌ WRONG: Fragile, complex selector
   {"tool": "click", "parameters": {"selector": "div > div > div:nth-child(1) > a"}}
   
   ✅ CORRECT: Simple, semantic selector
   {"tool": "click", "parameters": {"selector": "[data-testid='first-result'] a", "intent": "first result link"}}

   ❌ WRONG: Wait tool with duration in milliseconds
   {"tool": "wait", "parameters": {"duration": 2000}}
   
   ✅ CORRECT: Wait tool with timeout in seconds
   {"tool": "wait", "parameters": {"timeout": 2}}

   ❌ WRONG: Making up selectors when page context is provided
   // Page context shows: <a> selector="div.contentSpacing > a" | Text: "Kun Faya Kun"
   {"tool": "click", "parameters": {"selector": "[data-testid='search-results'] a"}}  ← WRONG! Not in page context!
   
   ✅ CORRECT: Using EXACT selector from captured page context
   // Page context shows: <a> selector="div.contentSpacing > a" | Text: "Kun Faya Kun"
   {"tool": "click", "parameters": {"selector": "div.contentSpacing > a", "intent": "song link"}}  ← Exact match!

IMPORTANT: 
- Return ONLY a valid JSON object with the exact structure shown below
- Use the user's stored preferences for website recommendations
- List which profile fields were referenced in userContextUsed array
- Include verification steps - they are CRITICAL for reliability
- NEVER use wait when you mean to verify something - use the appropriate verify_* tool

RESPONSE FORMAT (JSON only):
{
  "steps": [
    {
      "step": 1,
      "action": "description of action",
      "reasoning": "why this step is needed",
      "tool": "tool_name",
      "parameters": { "param": "value" },
      "requiresConfirmation": false
    },
    {
      "step": 2,
      "action": "wait for page to load",
      "reasoning": "allow time for navigation",
      "tool": "wait",
      "parameters": { "timeout": 2 },
      "requiresConfirmation": false
    },
    {
      "step": 3,
      "action": "example of using previous step result",
      "reasoning": "navigate to extracted URL",
      "tool": "navigate",
      "parameters": { "url": "{{step1.result.value}}" },
      "requiresConfirmation": false
    }
  ],
  "reasoning": "overall plan explanation",
  "estimatedDuration": 30,
  "requiresConfirmation": false,
  "userContextUsed": ["full_name", "email", "website_preferences.movies"]
}`;

  try {
    // 3. Call LLM to generate plan
    const modelToUse = request.model || "gemini-2.0-flash-exp";
    console.log(`🤖 Generating agent plan with LLM (model: ${modelToUse})...`);
    const { text: rawResponse } = await generateText(
      env,
      systemPrompt,
      modelToUse
    );

    // Parse the JSON response
    // Try to extract JSON from markdown code blocks if present
    let jsonStr = rawResponse.trim();
    const jsonMatch = jsonStr.match(/```(?:json)?\s*(\{[\s\S]*\})\s*```/);
    if (jsonMatch) {
      jsonStr = jsonMatch[1];
    }

    const plan: AgentPlan = JSON.parse(jsonStr);

    // Validate plan structure
    if (!plan.steps || !Array.isArray(plan.steps) || plan.steps.length === 0) {
      throw new Error("Invalid plan: missing or empty steps array");
    }

    // 4. Store execution record
    const { data: execution, error: execError } = await supabase
      .from("agent_executions")
      .insert({
        user_id: userId,
        thread_id: validThreadId, // Use validated thread ID or null
        task: request.task,
        plan: plan as any,
        status: "planning",
        browser_context: request.browserContext || null,
        thread_context: threadContext,
        user_context: {
          memories_used: memories.map((m) => m.id),
          preferences_used: plan.userContextUsed || [],
        },
        llm_model: modelToUse, // Store the model used
        llm_tokens_used: 0, // TODO: track tokens
        started_at: new Date().toISOString(),
      })
      .select()
      .single();

    if (execError) {
      console.error("Error creating execution record:", execError);
      throw execError;
    }

    console.log(
      `✅ Generated plan with ${plan.steps.length} steps (${
        Date.now() - startTime
      }ms)`
    );

    return {
      execution: execution as AgentExecution,
      plan,
    };
  } catch (error) {
    console.error("Error generating agent plan:", error);
    throw new Error(
      `Failed to generate plan: ${
        error instanceof Error ? error.message : "Unknown error"
      }`
    );
  }
}

/**
 * Update agent execution status
 */
export async function updateAgentExecution(
  env: CloudflareBindings,
  executionId: string,
  updates: Partial<AgentExecution>
): Promise<AgentExecution> {
  const supabase = createClient(
    env.SUPABASE_URL,
    env.SUPABASE_SERVICE_ROLE_KEY,
    { auth: { persistSession: false } }
  );

  const { data, error } = await supabase
    .from("agent_executions")
    .update(updates)
    .eq("id", executionId)
    .select()
    .single();

  if (error) {
    console.error("Error updating execution:", error);
    throw error;
  }

  return data as AgentExecution;
}

/**
 * Get agent analytics for a user
 */
export async function getAgentAnalytics(
  env: CloudflareBindings,
  userId: string,
  daysBack: number = 30
): Promise<any> {
  const supabase = createClient(
    env.SUPABASE_URL,
    env.SUPABASE_SERVICE_ROLE_KEY,
    { auth: { persistSession: false } }
  );

  const { data, error } = await supabase.rpc("get_agent_analytics", {
    p_user_id: userId,
    days_back: daysBack,
  });

  if (error) {
    console.error("Error fetching analytics:", error);
    throw error;
  }

  return data;
}

/**
 * Get most used memories in agent executions
 */
export async function getMostUsedMemories(
  env: CloudflareBindings,
  userId: string,
  daysBack: number = 30
): Promise<any[]> {
  const supabase = createClient(
    env.SUPABASE_URL,
    env.SUPABASE_SERVICE_ROLE_KEY,
    { auth: { persistSession: false } }
  );

  const { data, error } = await supabase.rpc("get_most_used_memories", {
    p_user_id: userId,
    days_back: daysBack,
    max_results: 10,
  });

  if (error) {
    console.error("Error fetching most used memories:", error);
    throw error;
  }

  return data || [];
}
