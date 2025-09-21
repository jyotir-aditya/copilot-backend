import { createClient } from "@supabase/supabase-js";
import type { CloudflareBindings } from "../types";
import { generateEmbedding } from "./embedding";
import {
  createThreadSummary,
  savePersonalMemory,
  purgeArchivedThreads,
} from "./memory";
import { generateText } from "./models";

export interface SummarizationJob {
  threadId: string;
  userId: string;
  interactionIds: string[];
}

export interface PersonalMemoryExtractionJob {
  userId: string;
  content: string;
  source: "interaction" | "summary";
}

/**
 * Simple wrapper for Gemini text generation
 */
async function callGemini(
  env: CloudflareBindings,
  prompt: string
): Promise<string> {
  const result = await generateText(env, prompt);
  return result.text;
}

/**
 * Summarize a thread and extract personal memories
 */
export async function summarizeThread(
  env: CloudflareBindings,
  job: SummarizationJob
): Promise<void> {
  const supabase = createClient(
    env.SUPABASE_URL,
    env.SUPABASE_SERVICE_ROLE_KEY,
    {
      auth: { persistSession: false },
    }
  );

  try {
    // Get interactions to summarize
    const { data: interactions, error } = await supabase
      .from("interactions")
      .select("*")
      .in("id", job.interactionIds)
      .order("created_at", { ascending: true });

    if (error || !interactions || interactions.length === 0) {
      throw new Error(`Failed to get interactions: ${error?.message}`);
    }

    // Build summarization prompt
    const conversationText = interactions
      .map((i) => `${i.role}: ${i.content}`)
      .join("\n");

    const summaryPrompt = `You are a concise summarizer. Input: a chronological list of user/assistant messages in a conversation. Produce:
1) A 2-3 sentence summary of the topic and decisions.
2) 3 bullet points of actionable items (if any).
3) Candidate personal facts extracted (short, e.g., "user works at ACME", "prefers concise answers") with confidence score.
Return JSON: { "summary": "...", "actions": ["..."], "facts": [{"fact":"...", "confidence":0.93, "category":"preference|fact|habit|note"}] }

Conversation:
${conversationText}`;

    // Call LLM for summarization
    const response = await callGemini(env, summaryPrompt);

    let summaryData;
    try {
      summaryData = JSON.parse(response);
    } catch (e) {
      // Fallback to simple summary if JSON parsing fails
      summaryData = {
        summary: response.slice(0, 500),
        actions: [],
        facts: [],
      };
    }

    // Create thread summary
    await createThreadSummary(env, job.threadId, summaryData.summary);

    // Extract and save personal memories
    if (summaryData.facts && Array.isArray(summaryData.facts)) {
      for (const fact of summaryData.facts) {
        if (fact.confidence >= 0.8 && fact.fact && fact.category) {
          try {
            await savePersonalMemory(env, job.userId, fact.fact, fact.category);
          } catch (error) {
            console.warn(`Failed to save personal memory: ${fact.fact}`, error);
          }
        }
      }
    }

    // Mark interactions as archived (or delete them)
    // For safety, we'll keep them but mark as archived
    await supabase
      .from("interactions")
      .update({ archived: true })
      .in("id", job.interactionIds);

    console.log(
      `Successfully summarized thread ${job.threadId} with ${interactions.length} interactions`
    );
  } catch (error) {
    console.error(`Failed to summarize thread ${job.threadId}:`, error);
    throw error;
  }
}

/**
 * Extract personal memories from content
 */
export async function extractPersonalMemories(
  env: CloudflareBindings,
  job: PersonalMemoryExtractionJob
): Promise<void> {
  try {
    const extractionPrompt = `You are an extractor. Given this conversation or summary, extract potential personal facts about the user that might be useful later (work, projects, preferences, skills). For each fact output:
- "fact": short sentence,
- "category": one of ["preference","fact","habit","note"],
- "confidence": 0.0-1.0

Only output facts that are likely stable and useful (avoid ephemeral things like "I like cats" unless repeated).
Return JSON array: [{"fact":"...", "category":"preference", "confidence":0.95}, ...]

Content:
${job.content}`;

    const response = await callGemini(env, extractionPrompt);

    let facts;
    try {
      facts = JSON.parse(response);
    } catch (e) {
      console.warn("Failed to parse personal memory extraction response");
      return;
    }

    if (!Array.isArray(facts)) return;

    // Save high-confidence facts automatically
    for (const fact of facts) {
      if (fact.confidence >= 0.9 && fact.fact && fact.category) {
        try {
          await savePersonalMemory(env, job.userId, fact.fact, fact.category);
        } catch (error) {
          console.warn(`Failed to save extracted memory: ${fact.fact}`, error);
        }
      }
    }

    console.log(
      `Extracted ${
        facts.filter((f) => f.confidence >= 0.9).length
      } personal memories from ${job.source}`
    );
  } catch (error) {
    console.error("Failed to extract personal memories:", error);
    throw error;
  }
}

/**
 * Cleanup old pages and chunks based on TTL
 */
export async function cleanupOldPages(
  env: CloudflareBindings,
  ttlDays: number = 30
): Promise<void> {
  const supabase = createClient(
    env.SUPABASE_URL,
    env.SUPABASE_SERVICE_ROLE_KEY,
    {
      auth: { persistSession: false },
    }
  );

  try {
    const cutoffDate = new Date();
    cutoffDate.setDate(cutoffDate.getDate() - ttlDays);
    const cutoffIso = cutoffDate.toISOString();

    // Find old pages
    const { data: oldPages, error: pagesError } = await supabase
      .from("pages")
      .select("id, url")
      .lt("last_verified", cutoffIso);

    if (pagesError) {
      throw new Error(`Failed to find old pages: ${pagesError.message}`);
    }

    if (!oldPages || oldPages.length === 0) {
      console.log("No old pages to cleanup");
      return;
    }

    const pageIds = oldPages.map((p) => p.id);

    // Delete page chunks first (due to foreign key constraint)
    const { error: chunksError } = await supabase
      .from("page_chunks")
      .delete()
      .in("page_id", pageIds);

    if (chunksError) {
      throw new Error(`Failed to delete page chunks: ${chunksError.message}`);
    }

    // Delete pages
    const { error: deleteError } = await supabase
      .from("pages")
      .delete()
      .in("id", pageIds);

    if (deleteError) {
      throw new Error(`Failed to delete pages: ${deleteError.message}`);
    }

    console.log(`Cleaned up ${oldPages.length} old pages and their chunks`);
  } catch (error) {
    console.error("Failed to cleanup old pages:", error);
    throw error;
  }
}

/**
 * Compact personal memory by removing duplicates and outdated entries
 */
export async function compactPersonalMemory(
  env: CloudflareBindings,
  userId: string
): Promise<void> {
  const supabase = createClient(
    env.SUPABASE_URL,
    env.SUPABASE_SERVICE_ROLE_KEY,
    {
      auth: { persistSession: false },
    }
  );

  try {
    // Get all personal memories for user
    const { data: memories, error } = await supabase
      .from("personal_memory")
      .select("*")
      .eq("user_id", userId)
      .order("last_seen", { ascending: false });

    if (error) {
      throw new Error(`Failed to get personal memories: ${error.message}`);
    }

    if (!memories || memories.length <= 10) {
      return; // No need to compact if few memories
    }

    // Group by category and find duplicates/outdated
    const memoryGroups = memories.reduce((groups, memory) => {
      const category = memory.category || "note";
      if (!groups[category]) groups[category] = [];
      groups[category].push(memory);
      return groups;
    }, {} as Record<string, typeof memories>);

    const toDelete: string[] = [];

    // For each category, keep only the most recent and unique memories
    for (const [category, categoryMemories] of Object.entries(memoryGroups)) {
      const typedMemories = categoryMemories as typeof memories;
      if (typedMemories.length <= 5) continue;

      // Sort by last_seen descending (most recent first)
      const sorted = typedMemories.sort(
        (a: any, b: any) =>
          new Date(b.last_seen).getTime() - new Date(a.last_seen).getTime()
      );

      // Keep top 5, mark rest for deletion
      const toKeep = sorted.slice(0, 5);
      const toRemove = sorted.slice(5);

      toDelete.push(...toRemove.map((m: any) => m.id));
    }

    if (toDelete.length > 0) {
      const { error: deleteError } = await supabase
        .from("personal_memory")
        .delete()
        .in("id", toDelete);

      if (deleteError) {
        throw new Error(
          `Failed to delete old memories: ${deleteError.message}`
        );
      }

      console.log(
        `Compacted personal memory for user ${userId}: removed ${toDelete.length} old entries`
      );
    }
  } catch (error) {
    console.error(
      `Failed to compact personal memory for user ${userId}:`,
      error
    );
    throw error;
  }
}

/**
 * Worker coordinator that can be called periodically
 */
export async function runMaintenanceWorkers(
  env: CloudflareBindings
): Promise<void> {
  try {
    console.log("Starting maintenance workers...");
    const disableCleanup = env.DISABLE_CLEANUP === "1";
    const disableSummaries = env.DISABLE_SUMMARIES === "1";
    const disablePurge = env.DISABLE_PURGE === "1";
    const batchSize = Math.max(
      1,
      Math.min(parseInt(env.MAINT_BATCH_SIZE || "5", 10) || 5, 10)
    );

    if (disableCleanup) {
      console.log("⏭️  maintenance.skip_cleanup (DISABLE_CLEANUP=1)");
    } else {
      const t0 = Date.now();
      try {
        await cleanupOldPages(env, 14);
        console.log("🧹 maintenance.cleanup_done", { ms: Date.now() - t0 });
      } catch (e) {
        console.error("maintenance.cleanup_error", {
          error: (e as any)?.message,
        });
      }
    }

    // Find threads that need summarization
    const supabase = createClient(
      env.SUPABASE_URL,
      env.SUPABASE_SERVICE_ROLE_KEY,
      {
        auth: { persistSession: false },
      }
    );

    if (disableSummaries) {
      console.log("⏭️  maintenance.skip_summaries (DISABLE_SUMMARIES=1)");
    } else {
      const t1 = Date.now();
      const { data: threadsNeedingSummary } = await supabase.rpc(
        "find_threads_needing_summary",
        {
          interaction_threshold: 20,
          token_threshold: 4000,
        }
      );
      if (threadsNeedingSummary && threadsNeedingSummary.length > 0) {
        console.log("🧠 maintenance.summaries_found", {
          count: threadsNeedingSummary.length,
          batchSize,
        });
        for (
          let i = 0;
          i < Math.min(threadsNeedingSummary.length, batchSize);
          i++
        ) {
          const thread = threadsNeedingSummary[i];
          const sStart = Date.now();
          try {
            await summarizeThread(env, {
              threadId: thread.thread_id,
              userId: thread.user_id,
              interactionIds: thread.interaction_ids,
            });
            console.log("📝 maintenance.thread_summarized", {
              threadId: thread.thread_id,
              ms: Date.now() - sStart,
            });
          } catch (error) {
            console.error("maintenance.thread_summary_error", {
              threadId: thread.thread_id,
              error: (error as any)?.message,
            });
          }
        }
      } else {
        console.log("🧠 maintenance.no_threads_for_summary");
      }
      console.log("🧠 maintenance.summaries_phase_complete", {
        ms: Date.now() - t1,
      });
    }

    // Purge archived threads past retention window (30 days)
    if (disablePurge) {
      console.log("⏭️  maintenance.skip_purge (DISABLE_PURGE=1)");
    } else {
      const t2 = Date.now();
      try {
        const purgeResult = await purgeArchivedThreads(env, 30);
        console.log("🗑️  maintenance.purge_result", purgeResult);
      } catch (e) {
        console.error("maintenance.purge_error", {
          error: (e as any)?.message,
        });
      } finally {
        console.log("🗑️  maintenance.purge_phase_complete", {
          ms: Date.now() - t2,
        });
      }
    }

    console.log("✅ maintenance.all_done");
  } catch (error) {
    console.error("Maintenance workers failed:", error);
    throw error;
  }
}

/**
 * Check thread for summarization triggers
 */
export async function checkThreadForSummarization(
  env: CloudflareBindings,
  threadId: string
): Promise<boolean> {
  const supabase = createClient(
    env.SUPABASE_URL,
    env.SUPABASE_SERVICE_ROLE_KEY,
    {
      auth: { persistSession: false },
    }
  );

  try {
    // Count interactions and estimate tokens
    const { data: interactions } = await supabase
      .from("interactions")
      .select("content, tokens_est")
      .eq("thread_id", threadId)
      .is("archived_at", null); // Only count non-archived

    if (!interactions) return false;

    const interactionCount = interactions.length;
    const totalTokens = interactions.reduce(
      (sum, i) => sum + (i.tokens_est || 0),
      0
    );

    return interactionCount > 20 || totalTokens > 4000;
  } catch (error) {
    console.error(
      `Failed to check thread ${threadId} for summarization:`,
      error
    );
    return false;
  }
}
