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
import { savePersonalMemory } from "../services/memory";
import { generateEmbedding } from "../services/embedding";
import { logEvent, logUsage } from "../services/logging";
import { buildPrompt, streamText, generateText } from "../services/models";
import { parseModelSpec } from "../services/models/base";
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
  isPageContentCurrent,
  shouldSkipIndexing,
  filterPagesNeedingIndexing,
  retrieveContext,
  shouldSummarizeThread,
  detectStubContent,
} from "../services/memory";
// Added lifecycle functions
import {
  listActiveThreads,
  archiveThread,
  restoreThread,
} from "../services/memory";
import { estimateTokens } from "../services/embedding";
import { detectTask } from "../services/taskDetection";
import { extractInlinePersonalMemories } from "../services/memoryExtraction";
import { createClient } from "@supabase/supabase-js";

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
  // Parse requested model spec early for logging (may fallback to defaults later)
  const requestedSpec = parseModelSpec(model);
  const requestStart = Date.now();
  const autoRequested =
    requestedSpec.provider === "auto" || requestedSpec.model === "auto";
  console.log("🧾 Model request received", {
    rawModelParam: model,
    requestedProvider: requestedSpec.provider,
    requestedModel: requestedSpec.model,
    autoRequested,
  });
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
      {
        status: "error",
        error: "Daily request limit exceeded",
        code: "RATE_LIMIT",
      },
      429
    );
  }

  if (!checkRequestCap(plan, promptTokens)) {
    await logEvent(c.env, userId, "limit_exceeded", {
      reason: "per_request_cap",
      promptTokens,
    });
    return c.json(
      {
        status: "error",
        error: "Max tokens per request exceeded",
        code: "RATE_LIMIT",
      },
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
      {
        status: "error",
        error: "Daily token limit exceeded",
        code: "RATE_LIMIT",
      },
      429
    );
  }

  // Initialize indexing metrics
  let indexingMetrics = {
    pagesSubmitted: 0,
    pagesIndexed: 0,
    embeddingsSaved: 0,
    costOptimization: true,
    reasons: {} as Record<string, number>,
  };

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

    // Quick early exit for pages that definitely don't need indexing
    const pagesNeedingWork = pages.filter((p) => p.data && !p.embedded);
    if (pagesNeedingWork.length === 0) {
      console.log("⚡ All pages already embedded, skipping indexing entirely");
      indexingMetrics = {
        pagesSubmitted: pages.length,
        pagesIndexed: 0,
        embeddingsSaved: 0,
        costOptimization: true,
        reasons: { all_embedded: pages.length },
      };
    } else {
      // Index pages that need indexing (with cost optimization)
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

      // Use batch filtering to determine which pages actually need indexing
      const pagesToIndex = await filterPagesNeedingIndexing(c.env, pages);

      console.log("🔍 Indexing analysis:", {
        totalPages: pages.length,
        needIndexing: pagesToIndex.length,
        skipped:
          pages.length -
          pagesToIndex.filter(
            (p) =>
              pages.find((page) => page.url === p.url)?.data &&
              !pages.find((page) => page.url === p.url)?.embedded
          ).length,
        reasons: pagesToIndex.reduce((acc, p) => {
          acc[p.reason] = (acc[p.reason] || 0) + 1;
          return acc;
        }, {} as Record<string, number>),
      });

      // Store indexing metrics for analytics
      indexingMetrics = {
        pagesSubmitted: pages?.length || 0,
        pagesIndexed: pagesToIndex?.length || 0,
        embeddingsSaved: (pages?.length || 0) - (pagesToIndex?.length || 0),
        costOptimization: true,
        reasons: pagesToIndex.reduce((acc, p) => {
          acc[p.reason] = (acc[p.reason] || 0) + 1;
          return acc;
        }, {} as Record<string, number>),
      };

      // Index only pages that actually need it
      for (const pageToIndex of pagesToIndex) {
        const page = pages.find((p) => p.url === pageToIndex.url);
        if (!page?.data) continue;

        // Detect stub BEFORE any skip so we can force reindex or block bad content
        const stubAnalysis = detectStubContent(page.data || "");
        if (stubAnalysis.isStub) {
          console.log(
            "🚫 Detected stub/placeholder content – blocking indexing",
            {
              url: page.url,
              signals: stubAnalysis.signals,
            }
          );
          try {
            await logEvent(c.env, userId, "stub_blocked", {
              url: page.url,
              signals: stubAnalysis.signals,
              phase: "query",
            });
          } catch (_) {}
          // Record reason in metrics
          indexingMetrics.reasons["stub_blocked"] =
            (indexingMetrics.reasons["stub_blocked"] || 0) + 1;
          // Skip indexing this round; frontend should later resend real content.
          continue;
        }

        // Additional check to skip if content is unchanged (extra safety)
        const skipCheck = await shouldSkipIndexing(c.env, page.url, page.hash);
        if (
          skipCheck.skip &&
          pageToIndex.reason !== "replace_stub" &&
          pageToIndex.reason !== "upgrade_truncated"
        ) {
          console.log(
            `⏭️ Skipping ${page.url} - ${skipCheck.reason} (hash: ${page.hash})`
          );
          continue;
        }
        if (
          skipCheck.skip &&
          (pageToIndex.reason === "replace_stub" ||
            pageToIndex.reason === "upgrade_truncated")
        ) {
          console.log(
            "♻️ Forcing reindex despite hash match due to heuristic",
            {
              url: page.url,
              forcedReason: pageToIndex.reason,
            }
          );
          try {
            await logEvent(c.env, userId, "forced_reindex", {
              url: page.url,
              reason: pageToIndex.reason,
              phase: "query",
            });
          } catch (_) {}
          indexingMetrics.reasons[pageToIndex.reason] =
            (indexingMetrics.reasons[pageToIndex.reason] || 0) + 1;
        }

        console.log(
          `🔄 Indexing page: ${page.url} (${page.data.length} chars, reason: ${pageToIndex.reason})`
        ); // Preprocess content - handle JSON wrapped content
        let processedContent = page.data;
        try {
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
    } // Close the else block for pages needing work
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

  // Retrieve context (personal memories now only added post-response via LLM extraction pipeline)
  const context = await retrieveContext(c.env, {
    userId,
    query,
    threadId: currentThreadId,
    pageUrls: pages?.map((p) => p.url),
    maxPersonalMemories: 3,
    personalMemoryThreshold: 0.6,
  });

  const taskDetection = detectTask(query);
  console.log("🧪 Task detection:", taskDetection);

  let contextText = buildContextPrompt(context);
  // Fallback: if no usable page chunks returned but request included fresh page data not embedded yet
  if (
    (!context.pageChunks || context.pageChunks.length === 0) &&
    pages?.some((p) => p.data && !p.embedded)
  ) {
    const rawSupplement = pages
      .filter(
        (p) => typeof p.data === "string" && p.data.length > 0 && !p.embedded
      )
      .map(
        (p) =>
          `URL: ${p.url}\nCONTENT:\n${(p.data as string).substring(0, 4000)}`
      )
      .join("\n\n---\n\n");
    if (rawSupplement.length > 0) {
      console.log("🩹 Injecting raw page content fallback into context", {
        pagesInjected: pages.filter((p) => p.data && !p.embedded).length,
      });
      contextText += `\n\nRaw Page Fallback (unindexed yet):\n${rawSupplement}`;
    }
  }
  console.log("📝 Final context for AI:", {
    contextLength: contextText.length,
    contextPreview: contextText.substring(0, 200) + "...",
    query: query,
    hasPageChunks: context.pageChunks?.length || 0,
    hasInteractions: context.interactions?.length || 0,
    hasSummaries: context.threadSummaries?.length || 0,
    personalMemoriesCount: context.personalMemories?.length || 0,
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
    console.log("🤖 Generating response", {
      phase: "before_generate",
      requestedProvider: requestedSpec.provider,
      requestedModel: requestedSpec.model,
      rawModelParam: model,
    });
    const result = await generateText(c.env, fullPrompt, model);
    // If adapter returns a bare model name (no provider prefix), keep original requested provider
    const rawResolvedModel = result.model || model || "";
    let resolvedSpec = parseModelSpec(rawResolvedModel);
    if (!rawResolvedModel.includes(":")) {
      // preserve requested provider when returned model lacks provider prefix
      resolvedSpec = {
        provider: requestedSpec.provider,
        model: resolvedSpec.model,
      };
    }
    responseText = result.text;
    completionTokens = estimateTokens(responseText);

    const latencyMs = Date.now() - requestStart;
    console.log("✅ Generation completed", {
      responseLength: responseText.length,
      responsePreview: responseText.substring(0, 200) + "...",
      processingTime: result.processing_time,
      latencyMs,
      provider: resolvedSpec.provider,
      model: resolvedSpec.model,
      resolvedModelRaw: result.model,
      estimatedTokens: completionTokens,
      autoResolution: autoRequested
        ? {
            requestedRaw: model,
            finalProvider: resolvedSpec.provider,
            finalModel: resolvedSpec.model,
          }
        : undefined,
    });

    // Guard: if model returned empty response, do not save interaction; return structured error
    if (!responseText || responseText.trim().length === 0) {
      await logEvent(c.env, userId, "empty_assistant_response", {
        provider: resolvedSpec.provider,
        model: resolvedSpec.model,
        threadId: currentThreadId,
      });
      return c.json(
        {
          status: "error",
          code: "EMPTY_RESPONSE",
          error:
            "The model returned no content. Please try again or switch model.",
          threadId: currentThreadId,
          provider: resolvedSpec.provider,
          model: resolvedSpec.model,
        },
        502
      );
    }

    // Save assistant response
    await saveInteraction(c.env, {
      threadId: currentThreadId,
      role: "assistant",
      content: responseText,
      tokensEst: completionTokens,
    });
    // Optional per-request debug override via header
    if (c.req.header("x-memory-debug") === "1") {
      (c.env as any).MEMORY_EXTRACTION_DEBUG = "1";
    }
    // Schedule inline personal memory extraction using execution context so worker stays alive
    try {
      const recentForExtraction = await getThreadHistory(
        c.env,
        currentThreadId,
        userId,
        12
      );
      c.executionCtx.waitUntil(
        extractInlinePersonalMemories(
          c.env,
          userId,
          currentThreadId,
          recentForExtraction
        )
      );
      console.log("▶ scheduledInlineExtraction:queued", {
        userId,
        threadId: currentThreadId,
        interactionsForExtraction: recentForExtraction.length,
        mode: "non-stream",
      });
    } catch (e) {
      console.warn("Inline memory extraction scheduling failed", e);
    }

    // Log usage and events
    await Promise.all([
      logUsage(
        c.env,
        userId,
        resolvedSpec.provider,
        resolvedSpec.model,
        promptTokens,
        completionTokens
      ),
      bumpTodayUsageKV(c.env, userId, {
        tokens: promptTokens + completionTokens,
        requests: 1,
      }),
      logEvent(c.env, userId, "query", {
        provider: resolvedSpec.provider,
        model: resolvedSpec.model,
        requestedProvider: requestedSpec.provider,
        requestedModel: requestedSpec.model,
        rawModelParam: model,
        promptTokens,
        responseTokens: completionTokens,
        threadId: currentThreadId,
        latencyMs,
        autoRequested,
        indexing: indexingMetrics,
      }),
    ]);

    return c.json({
      status: "success",
      response: responseText,
      threadId: currentThreadId,
      format: "markdown",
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
      requestedProvider: requestedSpec.provider,
      requestedModel: requestedSpec.model,
      rawModelParam: model,
      autoRequested,
    });

    const message =
      (error && (error as any).message) ||
      (typeof error === "string" ? error : "Unknown error");
    const code = (error && (error as any).code) || "UPSTREAM_ERROR";
    return c.json(
      {
        status: "error",
        code,
        error: message,
        threadId: currentThreadId,
        provider: requestedSpec.provider,
        model: requestedSpec.model,
        retryable:
          code === "insufficient_quota" ||
          code === "rate_limit_exceeded" ||
          code === "UPSTREAM_ERROR",
      },
      502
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
  console.log("Parsed data", JSON.stringify(parseResult));

  const { query, threadId, model, pages } = parseResult.data;
  const requestedSpec = parseModelSpec(model);
  const autoRequestedStream =
    requestedSpec.provider === "auto" || requestedSpec.model === "auto";
  // console.log("🧾 (stream) Model request received", {
  //   rawModelParam: model,
  //   requestedProvider: requestedSpec.provider,
  //   requestedModel: requestedSpec.model,
  //   autoRequested: autoRequestedStream,
  // });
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
      {
        status: "error",
        error: "Daily request limit exceeded",
        code: "RATE_LIMIT",
      },
      429
    );
  }

  if (!checkRequestCap(plan, promptTokens)) {
    await logEvent(c.env, userId, "limit_exceeded", {
      reason: "per_request_cap",
      promptTokens,
    });
    return c.json(
      {
        status: "error",
        error: "Max tokens per request exceeded",
        code: "RATE_LIMIT",
      },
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
      {
        status: "error",
        error: "Daily token limit exceeded",
        code: "RATE_LIMIT",
      },
      429
    );
  }

  // Pre-flight resync check (still synchronous). Indexing is deferred until after SSE starts.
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
  }

  // We'll build indexingMetrics inside the stream once we start sending events
  let initialPages = pages || [];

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

  // Defer context retrieval & prompt build until after streaming starts (post-indexing)
  let fullPrompt = "";

  // console.log(
  //   "🤖 Final prompt for AI (streaming):",
  //   JSON.stringify({
  //     promptLength: fullPrompt.length,
  //     promptPreview: fullPrompt.substring(0, 300) + "...",
  //   })
  // );

  const started = Date.now();
  return honoStream(c, async (s) => {
    setSSEHeaders(c);
    let outChars = 0;
    let chunkCount = 0;
    let responseContent = "";
    let resolvedProvider = requestedSpec.provider;
    let resolvedModel = requestedSpec.model;
    let firstMetadataReceived = false;
    let streamError: any = null;
    let streamErrorPayload: any = null;
    let indexingMetrics = {
      pagesSubmitted: initialPages.length,
      pagesIndexed: 0,
      embeddingsSaved: 0,
      costOptimization: true,
      reasons: {} as Record<string, number>,
    };

    await s.write(formatSSE("threadId", { threadId: currentThreadId }));
    await s.write(formatSSE("format", { format: "markdown" }));

    // Perform deferred indexing with progress events
    if (initialPages.length > 0) {
      const candidates = initialPages.filter((p) => p.data && !p.embedded);
      if (candidates.length === 0) {
        indexingMetrics.reasons["all_embedded"] = candidates.length;
      } else {
        await s.write(
          formatSSE("indexing_start", {
            total: initialPages.length,
            toIndexPotential: candidates.length,
          })
        );
        const pagesToIndex = await filterPagesNeedingIndexing(
          c.env,
          initialPages
        );
        indexingMetrics.reasons = pagesToIndex.reduce((acc, p) => {
          acc[p.reason] = (acc[p.reason] || 0) + 1;
          return acc;
        }, {} as Record<string, number>);
        indexingMetrics.pagesIndexed = pagesToIndex.length;
        indexingMetrics.embeddingsSaved =
          candidates.length - pagesToIndex.length;
        for (const pageToIndex of pagesToIndex) {
          const page = initialPages.find((p) => p.url === pageToIndex.url);
          if (!page?.data) continue;
          await s.write(
            formatSSE("indexing_page", {
              url: page.url,
              status: "started",
              reason: pageToIndex.reason,
              length: page.data.length,
            })
          );
          const stubAnalysis = detectStubContent(page.data || "");
          if (stubAnalysis.isStub) {
            indexingMetrics.reasons["stub_blocked"] =
              (indexingMetrics.reasons["stub_blocked"] || 0) + 1;
            await s.write(
              formatSSE("indexing_page", {
                url: page.url,
                status: "blocked",
                signals: stubAnalysis.signals,
              })
            );
            continue;
          }
          const skipCheck = await shouldSkipIndexing(
            c.env,
            page.url,
            page.hash
          );
          if (
            skipCheck.skip &&
            pageToIndex.reason !== "replace_stub" &&
            pageToIndex.reason !== "upgrade_truncated"
          ) {
            await s.write(
              formatSSE("indexing_page", {
                url: page.url,
                status: "skipped",
                reason: skipCheck.reason,
                hash: page.hash,
              })
            );
            continue;
          }
          try {
            let processedContent = page.data;
            if (
              page.data.trim().startsWith("{") &&
              page.data.includes("textChunks")
            ) {
              try {
                const parsed = JSON.parse(page.data);
                if (parsed.textChunks && Array.isArray(parsed.textChunks)) {
                  processedContent = parsed.textChunks.join(" ");
                }
              } catch {}
            }
            await indexPage(c.env, {
              url: page.url,
              content: processedContent,
              hash: page.hash,
            });
            await s.write(
              formatSSE("indexing_page", {
                url: page.url,
                status: "done",
                reason: pageToIndex.reason,
              })
            );
          } catch (err) {
            await s.write(
              formatSSE("indexing_page", {
                url: page.url,
                status: "error",
                error: err instanceof Error ? err.message : "unknown",
              })
            );
          }
        }
        await s.write(formatSSE("indexing_complete", indexingMetrics));
      }
    }

    // Retrieval & prompt build now (post-indexing)
    const context = await retrieveContext(c.env, {
      userId,
      query,
      threadId: currentThreadId,
      pageUrls: initialPages.map((p) => p.url),
      maxPersonalMemories: 3,
      personalMemoryThreshold: 0.6,
    });
    const taskDetection = detectTask(query);
    let contextText = buildContextPrompt(context);
    if (
      (!context.pageChunks || context.pageChunks.length === 0) &&
      initialPages.some((p) => p.data && !p.embedded)
    ) {
      const supplement = initialPages
        .filter(
          (p) => typeof p.data === "string" && p.data.length > 0 && !p.embedded
        )
        .map(
          (p) =>
            `URL: ${p.url}\nCONTENT:\n${(p.data as string).substring(0, 4000)}`
        )
        .join("\n\n---\n\n");
      if (supplement.length > 0) {
        contextText += `\n\nRaw Page Fallback (unindexed yet):\n${supplement}`;
        await s.write(
          formatSSE("context_fallback", {
            injectedPages: initialPages.filter((p) => p.data && !p.embedded)
              .length,
          })
        );
      }
    }
    fullPrompt = buildPrompt({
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

    // threadId & format already sent earlier

    console.log("🤖 (stream) Starting generation", {
      requestedProvider: requestedSpec.provider,
      requestedModel: requestedSpec.model,
      rawModelParam: model,
      autoRequested: autoRequestedStream,
    });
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
        // Capture resolved model; keep provider if model string has no provider prefix
        if (metadata?.model) {
          const parsed = parseModelSpec(metadata.model);
          if (metadata.model.includes(":")) {
            resolvedProvider = parsed.provider;
          }
          resolvedModel = parsed.model;
        }
        if (!firstMetadataReceived) {
          firstMetadataReceived = true;
          console.log("📡 (stream) First metadata", {
            metadata,
            resolvedProvider,
            resolvedModel,
            autoRequested: autoRequestedStream,
          });
        }
        await s.write(formatSSE("metadata", metadata));
      },
      async (err) => {
        console.error("❌ (stream) Error during generation", err);
        streamError = err;
        let errorPayload: any = { message: "Unknown error", code: "unknown" };
        if (err && typeof err === "object") {
          if ((err as any).error && typeof (err as any).error === "object") {
            // OpenAI style
            errorPayload = {
              message: (err as any).error.message || "Upstream error",
              code:
                (err as any).error.code ||
                (err as any).error.type ||
                "upstream_error",
              details: (err as any).error,
            };
          } else if ((err as any).message) {
            errorPayload = {
              message: (err as any).message,
              code: (err as any).code || "upstream_error",
            };
          }
        } else if (typeof err === "string") {
          errorPayload = { message: err, code: "upstream_error" };
        }
        streamErrorPayload = errorPayload;
        await s.write(formatSSE("error", errorPayload));
      },
      model
    );

    const elapsed = Date.now() - started;
    const completionTokens = estimateTokens(responseContent);

    // If upstream error or empty response occurred, do not save assistant response, do not schedule memory extraction, do not bump usage.
    if (streamError) {
      try {
        await logEvent(c.env, userId, "query_stream_error", {
          provider: resolvedProvider,
          model: resolvedModel,
          requestedProvider: requestedSpec.provider,
          requestedModel: requestedSpec.model,
          rawModelParam: model,
          threadId: currentThreadId,
          error: streamErrorPayload || { message: String(streamError) },
        });
      } catch {}
      await s.write(formatSSE("done", { error: true }));
      return; // early exit after emitting error + done
    }

    if (!responseContent || responseContent.trim().length === 0) {
      await logEvent(c.env, userId, "empty_assistant_response", {
        provider: resolvedProvider,
        model: resolvedModel,
        threadId: currentThreadId,
      });
      await s.write(
        formatSSE("error", {
          code: "EMPTY_RESPONSE",
          message:
            "The model returned no content. Please try again or switch model.",
        })
      );
      await s.write(formatSSE("done", { error: true }));
      return;
    }

    // console.log("✅ Streaming response completed:", {
    //   responseLength: responseContent.length,
    //   responsePreview: responseContent.substring(0, 200) + "...",
    //   chunkCount,
    //   outChars,
    //   processingTime: elapsed,
    //   estimatedTokens: completionTokens,
    //   autoResolution: autoRequestedStream
    //     ? {
    //         requestedRaw: model,
    //         finalProvider: resolvedProvider,
    //         finalModel: resolvedModel,
    //       }
    //     : undefined,
    // });

    // Save assistant response
    await saveInteraction(c.env, {
      threadId: currentThreadId,
      role: "assistant",
      content: responseContent,
      tokensEst: completionTokens,
    });
    console.log("Response", responseContent);
    // Optional per-request debug override via header
    if (c.req.header("x-memory-debug") === "1") {
      (c.env as any).MEMORY_EXTRACTION_DEBUG = "1";
    }
    // Schedule inline personal memory extraction using execution context (stream path)
    try {
      const recentForExtraction = await getThreadHistory(
        c.env,
        currentThreadId,
        userId,
        12
      );
      c.executionCtx.waitUntil(
        extractInlinePersonalMemories(
          c.env,
          userId,
          currentThreadId,
          recentForExtraction
        )
      );
      // console.log("▶ scheduledInlineExtraction:queued", {
      //   userId,
      //   threadId: currentThreadId,
      //   interactionsForExtraction: recentForExtraction.length,
      //   mode: "stream",
      // });
    } catch (e) {
      console.warn("Inline memory extraction (stream) scheduling failed", e);
    }

    // Log usage and events
    await Promise.all([
      logUsage(
        c.env,
        userId,
        resolvedProvider,
        resolvedModel,
        promptTokens,
        completionTokens
      ),
      bumpTodayUsageKV(c.env, userId, {
        tokens: promptTokens + completionTokens,
        requests: 1,
      }),
      logEvent(c.env, userId, "query_stream", {
        provider: resolvedProvider,
        model: resolvedModel,
        requestedProvider: requestedSpec.provider,
        requestedModel: requestedSpec.model,
        rawModelParam: model,
        promptTokens,
        responseTokens: completionTokens,
        threadId: currentThreadId,
        chunkCount,
        elapsed,
        autoRequested: autoRequestedStream,
        indexing: indexingMetrics,
      }),
    ]);

    await s.write(
      formatSSE("done", {
        usage: { promptTokens, responseTokens: completionTokens },
        threadId: currentThreadId,
        format: "markdown",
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
    // Get thread info to determine mode
    const thread = await getThread(c.env, threadId, userId);
    if (!thread) {
      return c.json({ status: "error", error: "Thread not found" }, 404);
    }

    // Fetch data based on thread mode
    if (thread.mode === "agent") {
      // Fetch agent executions for agent mode threads
      const supabase = createClient(
        c.env.SUPABASE_URL,
        c.env.SUPABASE_SERVICE_ROLE_KEY,
        { auth: { persistSession: false } }
      );

      const { data: executions, error } = await supabase
        .from("agent_executions")
        .select("*")
        .eq("thread_id", threadId)
        .eq("user_id", userId)
        .order("started_at", { ascending: true });

      if (error) {
        throw new Error(`Failed to fetch agent executions: ${error.message}`);
      }

      return c.json({
        status: "success",
        thread: {
          id: thread.id,
          title: thread.title,
          mode: thread.mode,
          created_at: thread.created_at,
          last_active_at: thread.last_active_at,
        },
        executions: executions || [],
        interactions: [],
      });
    } else {
      // Fetch interactions for ask mode threads
      const interactions = await getThreadHistory(c.env, threadId, userId);

      const formattedMessages = interactions.map((interaction) => ({
        id: interaction.id,
        role: interaction.role,
        content: interaction.content,
        timestamp: interaction.created_at,
      }));

      return c.json({
        status: "success",
        thread: {
          id: thread.id,
          title: thread.title,
          mode: thread.mode,
          created_at: thread.created_at,
          last_active_at: thread.last_active_at,
        },
        executions: [],
        interactions: formattedMessages,
      });
    }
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
  const mode = c.req.query("mode") as "ask" | "agent" | undefined;
  const limitParam = c.req.query("limit");
  const limit = limitParam ? parseInt(limitParam, 10) : 100;

  try {
    const threads = await listActiveThreads(c.env, userId, limit, mode);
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
  console.log("📥 Manual page index request:", {
    url,
    dataLength: data.length,
    hash,
  });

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
  console.log("🗂 Built context prompt:", {
    contextText,
  });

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

/**
 * GET /api/memory/personal - List personal memories (optional category & limit)
 */
memory.get("/memory/personal", authJwt(), async (c) => {
  const userId = c.get("userId");
  const category = c.req.query("category");
  const limit = Math.min(parseInt(c.req.query("limit") || "30", 10) || 30, 100);
  const supabase = createClient(
    c.env.SUPABASE_URL,
    c.env.SUPABASE_SERVICE_ROLE_KEY,
    { auth: { persistSession: false } }
  );
  let query = supabase
    .from("personal_memory")
    .select("id, content, category, first_seen, last_seen")
    .eq("user_id", userId)
    .order("last_seen", { ascending: false })
    .limit(limit);
  if (category) query = query.eq("category", category);
  const { data, error } = await query;
  if (error) {
    return c.json({ status: "error", error: error.message }, 500);
  }
  return c.json({ status: "success", memories: data || [] });
});

/**
 * POST /api/memory/extract
 * Request: { text: string, model?: string }
 * Behavior: Runs focused extraction on user-provided freeform text to harvest durable personal memories.
 * Response: {
 *   status: "success",
 *   extracted: Array<{ content: string; category: string; confidence: number }> ,
 *   saved: number,
 *   usage?: { promptTokens: number; responseTokens: number }
 * }
 */
memory.post("/memory/extract", authJwt(), async (c) => {
  const userId = c.get("userId");
  const body = await c.req.json().catch(() => ({}));
  const { text, model } = body || {};
  if (!text || typeof text !== "string" || text.trim().length < 8) {
    return c.json(
      { status: "error", error: "text field (>=8 chars) required" },
      400
    );
  }

  const extractionModel =
    model || c.env.MEMORY_EXTRACTION_MODEL || "gemini-2.0-flash-lite";

  const prompt = `Extract durable first-person personal memories from ONLY this user text.\nReturn JSON array: [{"content":"string","category":"preference|fact|habit|note","confidence":0-1}]\nRules: no questions, no ephemeral states, no browsing/page/url mentions, only lasting preferences, habits, or facts. Text:\n${text.slice(
    0,
    4000
  )}\nJSON:`;

  let raw = "";
  try {
    const result = await generateText(c.env, prompt, extractionModel, {
      temperature: 0,
    });
    raw = result.text || "";
  } catch (e) {
    return c.json({ status: "error", error: "model_generation_failed" }, 500);
  }

  function normalizeJSON(raw: string) {
    let cleaned = raw.trim();
    cleaned = cleaned.replace(/^```(json)?/i, "").replace(/```$/i, "");
    cleaned = cleaned.replace(/,\s*(\]|\})/g, "$1");
    return cleaned;
  }
  let parsed: any[] = [];
  try {
    const cleaned = normalizeJSON(raw);
    const candidate = JSON.parse(cleaned);
    if (Array.isArray(candidate)) parsed = candidate;
  } catch {}

  const extracted = parsed
    .map((p) => ({
      content: String(p.content || "").trim(),
      category: ["preference", "fact", "habit", "note"].includes(p.category)
        ? p.category
        : "note",
      confidence: typeof p.confidence === "number" ? p.confidence : 0.5,
    }))
    .filter((p) => p.content.length >= 8 && p.confidence >= 0.6)
    .slice(0, 10);

  // Save memories with internal dedupe using savePersonalMemory (similar to inline extraction)
  let saved = 0;
  for (const mem of extracted) {
    try {
      await savePersonalMemory(c.env, userId, mem.content, mem.category);
      saved += 1;
    } catch (e) {
      // ignore individual failures
    }
  }

  await logEvent(c.env, userId, "memory_extract", {
    providedLength: text.length,
    extracted: extracted.length,
    saved,
    model: extractionModel,
  });

  return c.json({ status: "success", extracted, saved });
});
/**
 * DELETE /api/memory/personal/:id - Delete a personal memory
 */
memory.delete("/memory/personal/:id", authJwt(), async (c) => {
  const userId = c.get("userId");
  const id = c.req.param("id");
  const supabase = createClient(
    c.env.SUPABASE_URL,
    c.env.SUPABASE_SERVICE_ROLE_KEY,
    { auth: { persistSession: false } }
  );
  const { data: row, error: fetchErr } = await supabase
    .from("personal_memory")
    .select("id, user_id")
    .eq("id", id)
    .maybeSingle();
  if (fetchErr || !row || row.user_id !== userId) {
    return c.json({ status: "error", error: "Not found" }, 404);
  }
  const { error: delErr } = await supabase
    .from("personal_memory")
    .delete()
    .eq("id", id);
  if (delErr) {
    return c.json({ status: "error", error: delErr.message }, 500);
  }
  return c.json({ status: "success", deleted: id });
});

/**
 * POST /api/memory/personal - Create a new personal memory (enhanced for agent mode)
 */
memory.post("/memory/personal", authJwt(), async (c) => {
  const userId = c.get("userId");
  const body = await c.req.json().catch(() => ({}));

  const {
    content,
    memory_type,
    category,
    importance,
    tags,
    source,
    related_thread_id,
    related_url,
  } = body;

  if (!content || typeof content !== "string" || content.trim().length < 3) {
    return c.json(
      { status: "error", error: "content field (>=3 chars) required" },
      400
    );
  }

  try {
    const supabase = createClient(
      c.env.SUPABASE_URL,
      c.env.SUPABASE_SERVICE_ROLE_KEY,
      { auth: { persistSession: false } }
    );

    // Generate embedding
    const embeddingResponse = await generateEmbedding(c.env, content);

    // Insert memory
    const { data, error } = await supabase
      .from("personal_memory")
      .insert({
        user_id: userId,
        content: content.trim(),
        category: category || "note",
        memory_type: memory_type || "fact",
        embedding: JSON.stringify(embeddingResponse.embedding), // Store as JSON string
        importance: importance || 5,
        tags: tags || null,
        source: source || "user_input",
        related_thread_id: related_thread_id || null,
        related_url: related_url || null,
        first_seen: new Date().toISOString(),
        last_seen: new Date().toISOString(),
      })
      .select()
      .single();

    if (error) {
      throw error;
    }

    await logEvent(c.env, userId, "memory_created", {
      memory_type,
      category,
      importance,
    });

    return c.json({ status: "success", memory: data });
  } catch (error) {
    console.error("Error creating memory:", error);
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
 * PATCH /api/memory/personal/:id - Update a personal memory
 */
memory.patch("/memory/personal/:id", authJwt(), async (c) => {
  const userId = c.get("userId");
  const id = c.req.param("id");
  const body = await c.req.json().catch(() => ({}));

  const { content, category, importance, tags, confidence } = body;

  try {
    const supabase = createClient(
      c.env.SUPABASE_URL,
      c.env.SUPABASE_SERVICE_ROLE_KEY,
      { auth: { persistSession: false } }
    );

    // Verify ownership
    const { data: existing, error: fetchErr } = await supabase
      .from("personal_memory")
      .select("id, user_id")
      .eq("id", id)
      .single();

    if (fetchErr || !existing || existing.user_id !== userId) {
      return c.json({ status: "error", error: "Not found" }, 404);
    }

    // Build update object
    const updates: any = {
      updated_at: new Date().toISOString(),
    };

    if (content !== undefined) {
      updates.content = content;
      // Regenerate embedding if content changed
      const embeddingResponse = await generateEmbedding(c.env, content);
      updates.embedding = JSON.stringify(embeddingResponse.embedding); // Store as JSON string
    }
    if (category !== undefined) updates.category = category;
    if (importance !== undefined) updates.importance = importance;
    if (tags !== undefined) updates.tags = tags;
    if (confidence !== undefined) updates.confidence = confidence;

    const { data, error } = await supabase
      .from("personal_memory")
      .update(updates)
      .eq("id", id)
      .select()
      .single();

    if (error) {
      throw error;
    }

    await logEvent(c.env, userId, "memory_updated", {
      memory_id: id,
      fields_updated: Object.keys(updates),
    });

    return c.json({ status: "success", memory: data });
  } catch (error) {
    console.error("Error updating memory:", error);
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
 * POST /api/memory/search - Semantic search across memories
 */
memory.post("/memory/search", authJwt(), async (c) => {
  const userId = c.get("userId");
  const body = await c.req.json().catch(() => ({}));

  const { query, limit, threshold, categories, memory_types, min_importance } =
    body;

  if (!query || typeof query !== "string" || query.trim().length < 1) {
    return c.json({ status: "error", error: "query field required" }, 400);
  }

  try {
    const supabase = createClient(
      c.env.SUPABASE_URL,
      c.env.SUPABASE_SERVICE_ROLE_KEY,
      { auth: { persistSession: false } }
    );

    // Generate embedding for query
    const embeddingResponse = await generateEmbedding(c.env, query);

    // Use the database function for semantic search
    const { data, error } = await supabase.rpc(
      "get_relevant_memories_for_task",
      {
        p_user_id: userId,
        query_embedding: JSON.stringify(embeddingResponse.embedding), // Convert array to JSON string
        p_categories: categories || null,
        p_min_importance: min_importance || 1,
        similarity_threshold: threshold || 0.7,
        max_results: Math.min(limit || 10, 50),
      }
    );

    if (error) {
      throw error;
    }

    // Format results
    const results = (data || []).map((item: any) => ({
      memory: {
        id: item.memory_id,
        content: item.content,
        memory_type: item.memory_type,
        category: item.category,
        importance: item.importance,
        tags: item.tags,
        last_seen: item.last_seen,
      },
      similarity: item.similarity,
    }));

    await logEvent(c.env, userId, "memory_search", {
      query: query.substring(0, 100),
      results_count: results.length,
    });

    return c.json({ status: "success", results });
  } catch (error) {
    console.error("Error searching memories:", error);
    return c.json(
      {
        status: "error",
        error: error instanceof Error ? error.message : "Unknown error",
      },
      500
    );
  }
});
