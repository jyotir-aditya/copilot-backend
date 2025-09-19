import { Hono } from "hono";
import { stream as honoStream } from "hono/streaming";
import type { CloudflareBindings } from "../types";
import { authJwt, AuthedVariables } from "../middleware/auth_jwt";
import {
  bumpTodayUsageKV,
  checkRequestCap,
  getTodayUsageKV,
  getUserPlan,
} from "../services/limits";
import { logEvent, logUsage } from "../services/logging";
import { buildPrompt, streamText, generateText } from "../services/gemini";
import { formatSSE, setSSEHeaders } from "../utils/sse";
import {
  QueryPayloadSchema,
  IndexPagePayloadSchema,
  ThreadHistoryRequestSchema,
  ThreadHistoryResponseSchema,
} from "../schemas/memory";
import {
  createThread,
  getThread,
  getOrCreateThread,
  saveInteraction,
  getThreadHistory,
  indexPage,
  checkMissingPages,
  retrieveContext,
  savePersonalMemory,
  shouldSummarizeThread,
} from "../services/memory";
// Added lifecycle functions
import {
  listActiveThreads,
  archiveThread,
  restoreThread,
} from "../services/memory";
import { estimateTokens } from "../services/embedding";
import { detectTask } from "../services/taskDetection";

export const memory = new Hono<{
  Bindings: CloudflareBindings;
  Variables: AuthedVariables;
}>();

/**
 * POST /api/query - Main query path (non-streaming)
 * Verifies embedded flags, indexes pages lazily if needed, retrieves top-k contexts,
 * calls LLM, stores interactions, returns answer.
 */
memory.post("/query", authJwt(), async (c) => {
  const userId = c.get("userId");
  const body = await c.req.json().catch(() => ({}));

  // Validate request
  const parseResult = QueryPayloadSchema.safeParse(body);
  if (!parseResult.success) {
    console.log("Query validation failed:", parseResult.error);
    return c.json(
      {
        status: "error",
        error: "Invalid request format",
        details: parseResult.error.issues,
      },
      400
    );
  }

  const { query, threadId, model, pages } = parseResult.data;
  const promptTokens = estimateTokens(query);

  // Check usage limits
  const [plan, todayUsage] = await Promise.all([
    getUserPlan(c.env, userId),
    getTodayUsageKV(c.env, userId),
  ]);

  if (todayUsage.requests >= plan.daily_requests) {
    await logEvent(c.env, userId, "limit_exceeded", {
      reason: "daily_requests",
      requests: todayUsage.requests,
    });
    return c.json(
      { status: "error", error: "Daily request limit exceeded" },
      429
    );
  }

  if (!checkRequestCap(plan, promptTokens)) {
    await logEvent(c.env, userId, "limit_exceeded", {
      reason: "per_request_cap",
      promptTokens,
    });
    return c.json(
      { status: "error", error: "Max tokens per request exceeded" },
      429
    );
  }

  if (todayUsage.tokens + promptTokens > plan.daily_tokens) {
    await logEvent(c.env, userId, "limit_exceeded", {
      reason: "daily_tokens",
      used: todayUsage.tokens,
      requested: promptTokens,
    });
    return c.json(
      { status: "error", error: "Daily token limit exceeded" },
      429
    );
  }

  // Check for missing pages (resync protocol)
  if (pages && pages.length > 0) {
    const pagesWithHash = pages.filter((p) => p.embedded && p.hash);
    if (pagesWithHash.length > 0) {
      const missingResult = await checkMissingPages(c.env, pagesWithHash);
      if (missingResult.missingPages.length > 0) {
        await logEvent(c.env, userId, "resync_required", {
          totalChecked: missingResult.totalChecked,
          missingCount: missingResult.missingPages.length,
          threadId,
        });

        return c.json({
          status: "resync_required",
          message: `Found ${missingResult.missingPages.length} missing pages out of ${missingResult.totalChecked} checked`,
          missingPages: missingResult.missingPages,
          totalChecked: missingResult.totalChecked,
          threadId,
        });
      }
    }

    // Index pages that need indexing
    console.log("📄 Checking pages for indexing:", {
      totalPages: pages.length,
      pagesWithData: pages.filter((p) => p.data).length,
      pagesNotEmbedded: pages.filter((p) => !p.embedded).length,
      pagesAlreadyEmbedded: pages.filter((p) => p.embedded).length,
      pageDetails: pages.map((p) => ({
        url: p.url,
        hasData: !!p.data,
        dataLength: p.data?.length || 0,
        embedded: p.embedded,
        hash: p.hash,
        willProcess: !!(p.data && !p.embedded),
      })),
    });

    for (const page of pages) {
      if (page.data && !page.embedded) {
        console.log(
          `🔄 Indexing page: ${page.url} (${page.data.length} chars)`
        );

        // Preprocess content - handle JSON wrapped content
        let processedContent = page.data;
        try {
          // Check if content is JSON wrapped
          if (
            page.data.trim().startsWith("{") &&
            page.data.includes("textChunks")
          ) {
            const parsed = JSON.parse(page.data);
            if (parsed.textChunks && Array.isArray(parsed.textChunks)) {
              processedContent = parsed.textChunks.join(" ");
              console.log(
                `🔧 Extracted content from JSON wrapper: ${processedContent.length} chars`
              );
            }
          }
        } catch (e) {
          // If JSON parsing fails, use original content
          console.log("📝 Using original content (not JSON wrapped)");
        }

        try {
          await indexPage(c.env, {
            url: page.url,
            content: processedContent,
            hash: page.hash,
          });
          console.log(`✅ Successfully indexed page: ${page.url}`);
        } catch (error) {
          console.error(`❌ Failed to index page: ${page.url}`, error);
        }
      }
    }
  }

  // Get or create thread
  let currentThreadId = threadId;
  if (!currentThreadId) {
    // Generate a new thread ID if none provided
    const timestamp = Date.now();
    const randomStr = Math.random().toString(36).substring(2, 15);
    currentThreadId = `thread_${timestamp}_${randomStr}`;
  }

  // This will create the thread if it doesn't exist
  const thread = await getOrCreateThread(c.env, currentThreadId, userId);

  // Save user query
  await saveInteraction(c.env, {
    threadId: currentThreadId,
    role: "user",
    content: query,
    tokensEst: promptTokens,
  });

  // Retrieve context
  const context = await retrieveContext(c.env, {
    userId,
    query,
    threadId: currentThreadId,
    pageUrls: pages?.map((p) => p.url),
  });

  const taskDetection = detectTask(query);
  console.log("🧪 Task detection:", taskDetection);

  const contextText = buildContextPrompt(context);
  console.log("📝 Final context for AI:", {
    contextLength: contextText.length,
    contextPreview: contextText.substring(0, 200) + "...",
    query: query,
    hasPageChunks: context.pageChunks?.length || 0,
    hasInteractions: context.interactions?.length || 0,
    hasSummaries: context.threadSummaries?.length || 0,
  });

  const fullPrompt = buildPrompt({
    message: query,
    context: {
      selection: null,
      page: contextText,
      summary: null,
      url: "",
      title: "",
      pageSummaries: context.pageSummaries || [],
    } as any,
    taskType: taskDetection.task,
  });

  console.log("🤖 Final prompt for AI:", {
    promptLength: fullPrompt.length,
    promptPreview: fullPrompt.substring(0, 300) + "...",
  });

  // Call LLM
  let responseText = "";
  let completionTokens = 0;

  try {
    console.log("🤖 Calling Gemini with prompt...");
    const result = await generateText(c.env, fullPrompt);
    responseText = result.text;
    completionTokens = estimateTokens(responseText);

    console.log("✅ Gemini response received:", {
      responseLength: responseText.length,
      responsePreview: responseText.substring(0, 200) + "...",
      processingTime: result.processing_time,
      model: result.model,
      estimatedTokens: completionTokens,
    });

    // Save assistant response
    await saveInteraction(c.env, {
      threadId: currentThreadId,
      role: "assistant",
      content: responseText,
      tokensEst: completionTokens,
    });

    // Log usage and events
    await Promise.all([
      logUsage(
        c.env,
        userId,
        "gemini",
        model || "gemini-1.5-flash",
        promptTokens,
        completionTokens
      ),
      bumpTodayUsageKV(c.env, userId, {
        tokens: promptTokens + completionTokens,
        requests: 1,
      }),
      logEvent(c.env, userId, "query", {
        model: model || "gemini-1.5-flash",
        promptTokens,
        responseTokens: completionTokens,
        threadId: currentThreadId,
      }),
    ]);

    return c.json({
      status: "success",
      response: responseText,
      threadId: currentThreadId,
      usage: {
        promptTokens,
        responseTokens: completionTokens,
      },
    });
  } catch (error) {
    console.error("LLM generation error:", error);
    await logEvent(c.env, userId, "query_error", {
      error: error instanceof Error ? error.message : "Unknown error",
      threadId: currentThreadId,
    });

    return c.json(
      {
        status: "error",
        error: error instanceof Error ? error.message : "Unknown error",
      },
      500
    );
  }
});

/**
 * POST /api/query/stream - Streaming query path
 * Same logic as non-streaming but returns SSE chunks
 */
memory.post("/query/stream", authJwt(), async (c) => {
  const userId = c.get("userId");
  const body = await c.req.json().catch(() => ({}));

  // Validate request
  const parseResult = QueryPayloadSchema.safeParse(body);
  if (!parseResult.success) {
    console.log("Streaming query validation failed:", parseResult.error);
    return c.json(
      {
        status: "error",
        error: "Invalid request format",
        details: parseResult.error.issues,
      },
      400
    );
  }

  const { query, threadId, model, pages } = parseResult.data;
  const promptTokens = estimateTokens(query);

  // Check usage limits
  const [plan, todayUsage] = await Promise.all([
    getUserPlan(c.env, userId),
    getTodayUsageKV(c.env, userId),
  ]);

  if (todayUsage.requests >= plan.daily_requests) {
    await logEvent(c.env, userId, "limit_exceeded", {
      reason: "daily_requests",
      requests: todayUsage.requests,
    });
    return c.json(
      { error: "Daily request limit exceeded", code: "RATE_LIMIT" },
      429
    );
  }

  if (!checkRequestCap(plan, promptTokens)) {
    await logEvent(c.env, userId, "limit_exceeded", {
      reason: "per_request_cap",
      promptTokens,
    });
    return c.json(
      { error: "Max tokens per request exceeded", code: "RATE_LIMIT" },
      429
    );
  }

  if (todayUsage.tokens + promptTokens > plan.daily_tokens) {
    await logEvent(c.env, userId, "limit_exceeded", {
      reason: "daily_tokens",
      used: todayUsage.tokens,
      requested: promptTokens,
    });
    return c.json(
      { error: "Daily token limit exceeded", code: "RATE_LIMIT" },
      429
    );
  }

  // Check for missing pages
  if (pages && pages.length > 0) {
    const pagesWithHash = pages.filter((p) => p.embedded && p.hash);
    if (pagesWithHash.length > 0) {
      const missingResult = await checkMissingPages(c.env, pagesWithHash);
      if (missingResult.missingPages.length > 0) {
        return c.json({
          status: "resync_required",
          missingPages: missingResult.missingPages,
          totalChecked: missingResult.totalChecked,
          threadId,
        });
      }
    }

    // Index pages that need indexing (same as non-streaming route)
    for (const page of pages) {
      if (page.data && !page.embedded) {
        console.log(
          `🔄 Indexing page (streaming): ${page.url} (${page.data.length} chars)`
        );

        // Preprocess content - handle JSON wrapped content
        let processedContent = page.data;
        try {
          // Check if content is JSON wrapped
          if (
            page.data.trim().startsWith("{") &&
            page.data.includes("textChunks")
          ) {
            const parsed = JSON.parse(page.data);
            if (parsed.textChunks && Array.isArray(parsed.textChunks)) {
              processedContent = parsed.textChunks.join(" ");
              console.log(
                `🔧 Extracted content from JSON wrapper (streaming): ${processedContent.length} chars`
              );
            }
          }
        } catch (e) {
          // If JSON parsing fails, use original content
          console.log(
            "📝 Using original content (not JSON wrapped, streaming)"
          );
        }

        try {
          await indexPage(c.env, {
            url: page.url,
            content: processedContent,
            hash: page.hash,
          });
          console.log(`✅ Successfully indexed page (streaming): ${page.url}`);
        } catch (error) {
          console.error(
            `❌ Failed to index page (streaming): ${page.url}`,
            error
          );
        }
      }
    }
  }

  // Get or create thread
  let currentThreadId = threadId;
  if (!currentThreadId) {
    // Generate a new thread ID if none provided
    const timestamp = Date.now();
    const randomStr = Math.random().toString(36).substring(2, 15);
    currentThreadId = `thread_${timestamp}_${randomStr}`;
  }

  // This will create the thread if it doesn't exist
  const thread = await getOrCreateThread(c.env, currentThreadId, userId);

  // Save user query
  await saveInteraction(c.env, {
    threadId: currentThreadId,
    role: "user",
    content: query,
    tokensEst: promptTokens,
  });

  // Retrieve context
  const context = await retrieveContext(c.env, {
    userId,
    query,
    threadId: currentThreadId,
    pageUrls: pages?.map((p) => p.url),
  });
  const taskDetection = detectTask(query);
  console.log("🧪 Task detection (stream):", taskDetection);
  const contextText = buildContextPrompt(context);
  console.log("📝 Final context for AI (streaming):", {
    contextLength: contextText.length,
    contextPreview: contextText.substring(0, 200) + "...",
    query: query,
    hasPageChunks: context.pageChunks?.length || 0,
    hasInteractions: context.interactions?.length || 0,
    hasSummaries: context.threadSummaries?.length || 0,
  });

  const fullPrompt = buildPrompt({
    message: query,
    context: {
      selection: null,
      page: contextText,
      summary: null,
      url: "",
      title: "",
      pageSummaries: context.pageSummaries || [],
    } as any,
    taskType: taskDetection.task,
  });

  console.log("🤖 Final prompt for AI (streaming):", JSON.stringify({
    promptLength: fullPrompt.length,
    promptPreview: fullPrompt.substring(0, 300) + "...",
  }));

  const started = Date.now();
  return honoStream(c, async (s) => {
    setSSEHeaders(c);
    let outChars = 0;
    let chunkCount = 0;
    let responseContent = "";

    await s.write(formatSSE("threadId", { threadId: currentThreadId }));

    await streamText(
      c.env,
      fullPrompt,
      async (text) => {
        outChars += text.length;
        chunkCount += 1;
        responseContent += text;
        await s.write(formatSSE("chunk", { text }));
      },
      async (metadata) => {
        await s.write(formatSSE("metadata", metadata));
      },
      async (err) => {
        await s.write(formatSSE("error", { error: err, code: "STREAM_ERROR" }));
      }
    );

    const elapsed = Date.now() - started;
    const completionTokens = estimateTokens(responseContent);

    console.log("✅ Streaming response completed:", {
      responseLength: responseContent.length,
      responsePreview: responseContent.substring(0, 200) + "...",
      chunkCount,
      outChars,
      processingTime: elapsed,
      estimatedTokens: completionTokens,
    });

    // Save assistant response
    await saveInteraction(c.env, {
      threadId: currentThreadId,
      role: "assistant",
      content: responseContent,
      tokensEst: completionTokens,
    });

    // Log usage and events
    await Promise.all([
      logUsage(
        c.env,
        userId,
        "gemini",
        model || "gemini-1.5-flash",
        promptTokens,
        completionTokens
      ),
      bumpTodayUsageKV(c.env, userId, {
        tokens: promptTokens + completionTokens,
        requests: 1,
      }),
      logEvent(c.env, userId, "query_stream", {
        model: model || "gemini-1.5-flash",
        promptTokens,
        responseTokens: completionTokens,
        threadId: currentThreadId,
        chunkCount,
        elapsed,
      }),
    ]);

    await s.write(
      formatSSE("done", {
        usage: { promptTokens, responseTokens: completionTokens },
        threadId: currentThreadId,
      })
    );
  });
});

/**
 * POST /api/threads/{threadId}/history - Get thread history
 */
memory.post("/threads/:threadId/history", authJwt(), async (c) => {
  const userId = c.get("userId");
  const threadId = c.req.param("threadId");

  // Validate request body (optional - the threadId comes from URL param)
  const body = await c.req.json().catch(() => ({}));

  if (!threadId) {
    return c.json({ status: "error", error: "Thread ID required" }, 400);
  }

  try {
    const interactions = await getThreadHistory(c.env, threadId, userId);

    const formattedMessages = interactions.map((interaction) => ({
      id: interaction.id,
      role: interaction.role,
      content: interaction.content,
      timestamp: interaction.created_at,
    }));

    return c.json({
      status: "success",
      threadId,
      interactions: formattedMessages,
    });
  } catch (error) {
    console.error("Failed to get thread history:", error);
    await logEvent(c.env, userId, "thread_history_error", {
      error: error instanceof Error ? error.message : "Unknown error",
      threadId,
    });

    return c.json(
      {
        status: "error",
        error: error instanceof Error ? error.message : "Unknown error",
      },
      500
    );
  }
});

// GET /api/threads - list active (non-archived) threads
memory.get("/threads", authJwt(), async (c) => {
  const userId = c.get("userId");
  try {
    const threads = await listActiveThreads(c.env, userId, 100);
    return c.json({ status: "success", threads });
  } catch (error) {
    console.log("Error listing active threads:", error);
    return c.json(
      {
        status: "error",
        error: error instanceof Error ? error.message : "Unknown error",
      },
      400
    );
  }
});

// DELETE /api/threads/:threadId - archive a thread
memory.delete("/threads/:threadId", authJwt(), async (c) => {
  const userId = c.get("userId");
  const threadId = c.req.param("threadId");
  try {
    const result = await archiveThread(c.env, threadId, userId);
    await logEvent(c.env, userId, "thread_archived", {
      threadId,
      already: result.already,
    });
    return c.json({
      status: "success",
      threadId: result.threadId,
      archived: true,
      already: result.already,
    });
  } catch (error) {
    await logEvent(c.env, userId, "thread_archive_error", {
      threadId,
      error: error instanceof Error ? error.message : "Unknown error",
    });
    return c.json(
      {
        status: "error",
        error: error instanceof Error ? error.message : "Unknown error",
      },
      400
    );
  }
});

// POST /api/threads/:threadId/restore - restore archived thread
memory.post("/threads/:threadId/restore", authJwt(), async (c) => {
  const userId = c.get("userId");
  const threadId = c.req.param("threadId");
  try {
    const result = await restoreThread(c.env, threadId, userId);
    await logEvent(c.env, userId, "thread_restored", {
      threadId,
      restored: result.restored,
    });
    return c.json({
      status: "success",
      threadId: result.threadId,
      active: true,
      restored: result.restored,
    });
  } catch (error) {
    await logEvent(c.env, userId, "thread_restore_error", {
      threadId,
      error: error instanceof Error ? error.message : "Unknown error",
    });
    return c.json(
      {
        status: "error",
        error: error instanceof Error ? error.message : "Unknown error",
      },
      400
    );
  }
});

/**
 * POST /api/indexPage - Manual page indexing
 */
memory.post("/indexPage", authJwt(), async (c) => {
  const userId = c.get("userId");
  const body = await c.req.json().catch(() => ({}));

  // Validate request
  const parseResult = IndexPagePayloadSchema.safeParse(body);
  if (!parseResult.success) {
    return c.json(
      {
        status: "error",
        error: "Invalid request format",
        details: parseResult.error.issues,
      },
      400
    );
  }

  const { url, data, hash } = parseResult.data;

  try {
    const result = await indexPage(c.env, {
      url,
      content: data,
      hash,
    });

    await logEvent(c.env, userId, "page_indexed", {
      url,
      pageId: result.pageId,
      chunksCount: result.chunksCount,
    });

    return c.json({
      status: "success",
      message: "Page indexed successfully",
      pageId: result.pageId,
      chunksCreated: result.chunksCount,
    });
  } catch (error) {
    console.error("Failed to index page:", error);
    await logEvent(c.env, userId, "page_index_error", {
      error: error instanceof Error ? error.message : "Unknown error",
      url,
    });

    return c.json(
      {
        status: "error",
        error: error instanceof Error ? error.message : "Unknown error",
      },
      500
    );
  }
});

/**
 * Helper function to build enhanced context prompt with better memory organization
 */
function buildContextPrompt(context: any): string {
  let contextText = "";
  let sections = [];

  // 1. Personal memories - highest priority for personalization
  if (context.personalMemories && context.personalMemories.length > 0) {
    let personalSection = "Personal Context & Memories:\n";
    context.personalMemories.forEach((memory: any) => {
      personalSection += `• ${memory.content}\n`;
    });
    sections.push(personalSection);
  }

  // 2. Conversation summary - for longer-term context
  if (context.threadSummaries && context.threadSummaries.length > 0) {
    let summarySection = "Previous Conversation Summary:\n";
    context.threadSummaries.forEach((summary: any) => {
      summarySection += `${summary.summary}\n`;
    });
    sections.push(summarySection);
  }

  // 3. Recent conversation history - for immediate context
  if (context.interactions && context.interactions.length > 0) {
    let conversationSection = "Recent Messages:\n";

    // Show last 6 interactions for better context
    const recentInteractions = context.interactions.slice(-6);
    recentInteractions.forEach((interaction: any, index: number) => {
      const timestamp = interaction.timestamp
        ? new Date(interaction.timestamp).toLocaleTimeString([], {
            hour: "2-digit",
            minute: "2-digit",
          })
        : "Just now";
      conversationSection += `${interaction.role} (${timestamp}): ${interaction.content}\n`;
    });
    sections.push(conversationSection);
  }

  // 4. Page content - for current reference material
  if (context.pageChunks && context.pageChunks.length > 0) {
    let contentSection = "Relevant Content from Current Page:\n";

    // Group chunks by page and show most relevant first
    const pageGroups = context.pageChunks.reduce((groups: any, chunk: any) => {
      const url = chunk.page?.url || "Unknown Source";
      if (!groups[url]) groups[url] = [];
      groups[url].push(chunk);
      return groups;
    }, {});

    Object.entries(pageGroups).forEach(([url, chunks]: [string, any]) => {
      contentSection += `\nFrom: ${url}\n`;
      chunks.slice(0, 3).forEach((chunk: any, index: number) => {
        // Limit to top 3 chunks per page
        contentSection += `${chunk.content}\n\n`;
      });
    });

    sections.push(contentSection);
  }

  // Combine all sections with clear separators
  contextText = sections.join("\n" + "=".repeat(50) + "\n\n");

  // Add context metadata for AI understanding
  if (sections.length > 0) {
    const metadata = `
CONTEXT METADATA:
- Personal memories: ${context.personalMemories?.length || 0} items
- Conversation history: ${context.interactions?.length || 0} messages  
- Content chunks: ${context.pageChunks?.length || 0} sections
- Thread summaries: ${context.threadSummaries?.length || 0} summaries

`;
    contextText = metadata + contextText;
  }

  return contextText;
}

/**
 * POST /api/resync - Check for missing pages and return list for re-indexing
 * Used when frontend needs to verify which pages need re-embedding
 */
memory.post("/resync", authJwt(), async (c) => {
  const userId = c.get("userId");

  try {
    const body = await c.req.json();
    const parsed = QueryPayloadSchema.parse(body);
    const { pages, threadId } = parsed;

    if (!pages || pages.length === 0) {
      return c.json({
        status: "success",
        message: "No pages to check",
        missingPages: [],
        totalChecked: 0,
        threadId,
      });
    }

    const missingResult = await checkMissingPages(c.env, pages);

    await logEvent(c.env, userId, "resync_check", {
      totalChecked: missingResult.totalChecked,
      missingCount: missingResult.missingPages.length,
      threadId,
    });

    return c.json({
      status: "success",
      message: `Checked ${missingResult.totalChecked} pages, found ${missingResult.missingPages.length} missing`,
      missingPages: missingResult.missingPages,
      totalChecked: missingResult.totalChecked,
      threadId,
    });
  } catch (error) {
    console.error("Resync check error:", error);
    await logEvent(c.env, userId, "resync_error", {
      error: error instanceof Error ? error.message : "Unknown error",
    });

    return c.json(
      {
        status: "error",
        error: error instanceof Error ? error.message : "Unknown error",
      },
      500
    );
  }
});
