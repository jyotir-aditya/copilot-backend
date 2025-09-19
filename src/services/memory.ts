import { createClient } from "@supabase/supabase-js";
import type {
  CloudflareBindings,
  RetrievalContext,
  Thread,
  Interaction,
  Page,
  PageChunk,
  ThreadSummary,
  PersonalMemory,
} from "../types";
import {
  generateEmbedding,
  createContentHash,
  chunkAndEmbedContent,
  cosineSimilarity,
} from "./embedding";

export interface CreateThreadOptions {
  userId: string;
  threadId: string; // Frontend-provided thread ID
  title?: string;
}

export interface SaveInteractionOptions {
  threadId: string;
  role: "user" | "assistant" | "system";
  content: string;
  tokensEst?: number;
}

export interface IndexPageOptions {
  url: string;
  content: string;
  hash?: string;
  title?: string;
}

export interface RetrievalOptions {
  userId: string;
  query: string;
  threadId?: string;
  pageUrls?: string[];
  maxInteractions?: number;
  maxPageChunks?: number;
  maxThreadSummaries?: number;
  maxPersonalMemories?: number;
  similarityThreshold?: number;
  personalMemoryThreshold?: number;
}

/**
 * Create a new conversation thread
 */
export async function createThread(
  env: CloudflareBindings,
  options: CreateThreadOptions
): Promise<Thread> {
  const supabase = createClient(
    env.SUPABASE_URL,
    env.SUPABASE_SERVICE_ROLE_KEY,
    {
      auth: { persistSession: false },
    }
  );

  const { data, error } = await supabase
    .from("threads")
    .insert({
      id: options.threadId, // Use frontend-provided ID
      user_id: options.userId,
      title: options.title || `Thread ${options.threadId}`,
    })
    .select()
    .single();

  if (error) {
    throw new Error(`Failed to create thread: ${error.message}`);
  }

  return data as Thread;
}

/**
 * Get or create a thread by ID
 */
export async function getOrCreateThread(
  env: CloudflareBindings,
  threadId: string,
  userId: string
): Promise<Thread> {
  const supabase = createClient(
    env.SUPABASE_URL,
    env.SUPABASE_SERVICE_ROLE_KEY,
    {
      auth: { persistSession: false },
    }
  );

  // Try to get existing thread
  const { data, error } = await supabase
    .from("threads")
    .select()
    .eq("id", threadId)
    .eq("user_id", userId)
    .single();

  if (!error && data) {
    return data as Thread;
  }

  // Thread doesn't exist, create it
  if (error?.code === "PGRST116") {
    return await createThread(env, {
      threadId,
      userId,
      title: `Thread ${threadId.split("_").slice(-1)[0]}`, // Use last part of thread ID
    });
  }

  throw new Error(`Failed to get thread: ${error?.message || "Unknown error"}`);
}

/**
 * Get thread by ID (returns null if not found)
 */
export async function getThread(
  env: CloudflareBindings,
  threadId: string,
  userId: string
): Promise<Thread | null> {
  const supabase = createClient(
    env.SUPABASE_URL,
    env.SUPABASE_SERVICE_ROLE_KEY,
    {
      auth: { persistSession: false },
    }
  );

  const { data, error } = await supabase
    .from("threads")
    .select()
    .eq("id", threadId)
    .eq("user_id", userId)
    .single();

  if (error) {
    if (error.code === "PGRST116") return null; // Not found
    throw new Error(`Failed to get thread: ${error.message}`);
  }

  return data as Thread;
}

/**
 * Save an interaction (message) to a thread
 */
export async function saveInteraction(
  env: CloudflareBindings,
  options: SaveInteractionOptions
): Promise<Interaction> {
  const supabase = createClient(
    env.SUPABASE_URL,
    env.SUPABASE_SERVICE_ROLE_KEY,
    {
      auth: { persistSession: false },
    }
  );

  const { data, error } = await supabase
    .from("interactions")
    .insert({
      thread_id: options.threadId,
      role: options.role,
      content: options.content,
      tokens_est: options.tokensEst,
    })
    .select()
    .single();

  if (error) {
    throw new Error(`Failed to save interaction: ${error.message}`);
  }

  return data as Interaction;
}

/**
 * Get thread history (recent interactions)
 */
export async function getThreadHistory(
  env: CloudflareBindings,
  threadId: string,
  userId: string,
  limit: number = 20
): Promise<Interaction[]> {
  const supabase = createClient(
    env.SUPABASE_URL,
    env.SUPABASE_SERVICE_ROLE_KEY,
    {
      auth: { persistSession: false },
    }
  );

  // Get or create thread (this ensures thread exists)
  const thread = await getOrCreateThread(env, threadId, userId);

  const { data, error } = await supabase
    .from("interactions")
    .select()
    .eq("thread_id", threadId)
    .eq("archived", false) // Only get non-archived interactions
    .order("created_at", { ascending: false })
    .limit(limit);

  if (error) {
    throw new Error(`Failed to get thread history: ${error.message}`);
  }

  return (data as Interaction[]).reverse(); // Return in chronological order
}

/**
 * Index a page and its chunks
 */
export async function indexPage(
  env: CloudflareBindings,
  options: IndexPageOptions
): Promise<{ pageId: string; chunksCount: number }> {
  console.log("🔍 Starting page indexing:", {
    url: options.url,
    contentLength: options.content.length,
    hasHash: !!options.hash,
    hasTitle: !!options.title,
  });

  const supabase = createClient(
    env.SUPABASE_URL,
    env.SUPABASE_SERVICE_ROLE_KEY,
    {
      auth: { persistSession: false },
    }
  );

  // --- Heuristic summary + outline generation (before hash check so we can reuse) ---
  const generateHeuristicSummaryAndOutline = (raw: string) => {
    // Normalize whitespace
    const text = raw.replace(/\s+/g, " ").trim();
    // Attempt to split by headings or paragraphs
    const headingRegex = /(^|\n+)(#+|\*\*|\d+\.|[A-Z][A-Za-z0-9 \t]{3,40}:)/g;
    const lines = raw
      .split(/\n+/)
      .map((l) => l.trim())
      .filter(Boolean);
    const outline: any[] = [];
    let current: any = null;
    for (const line of lines) {
      const isHeading =
        /^(#{1,6} |[A-Z][A-Za-z0-9 \t]{3,60}$|\d+\. )/.test(line) &&
        line.length < 120;
      if (isHeading) {
        if (current) outline.push(current);
        current = {
          level: line.match(/^#{1,6}/)?.[0]?.length || 2,
          heading: line.replace(/^#{1,6}\s*/, ""),
          bullet_points: [],
        };
      } else if (current) {
        if (
          current.bullet_points.length < 6 &&
          line.length > 25 &&
          line.length < 280
        ) {
          current.bullet_points.push(line);
        }
      }
    }
    if (current) outline.push(current);

    // Fallback if no outline
    const condensed = outline.length === 0 ? lines.slice(0, 6) : [];

    // Summary: take first ~900 chars then compress sentences
    const snippet = text.slice(0, 1200);
    const sentences = snippet.split(/(?<=[.!?])\s+/).slice(0, 6);
    const summary = sentences.join(" ").slice(0, 800);

    return {
      summary,
      outline:
        outline.length > 0
          ? outline
          : condensed.map((l) => ({
              level: 2,
              heading: l.slice(0, 60),
              bullet_points: [],
            })),
    };
  };

  const { summary: heuristicSummary, outline: heuristicOutline } =
    generateHeuristicSummaryAndOutline(options.content);

  const hash = options.hash || (await createContentHash(options.content));

  console.log("🔑 Content hash:", hash);

  // Check if page already exists with this hash
  const { data: existingPage } = await supabase
    .from("pages")
    .select("id, summary")
    .eq("url", options.url)
    .eq("hash", hash)
    .single();

  if (existingPage) {
    console.log("✅ Page already exists, updating timestamp:", existingPage.id);
    await supabase
      .from("pages")
      .update({ last_verified: new Date().toISOString() })
      .eq("id", existingPage.id);

    // If page has no summary, attempt to add one (idempotent upgrade path)
    if (!existingPage.summary) {
      await supabase
        .from("pages")
        .update({ summary: heuristicSummary, outline: heuristicOutline })
        .eq("id", existingPage.id);
    }

    const { count } = await supabase
      .from("page_chunks")
      .select("*", { count: "exact", head: true })
      .eq("page_id", existingPage.id);

    console.log("📊 Existing chunks count:", count);

    if (!count || count === 0) {
      console.log("🔄 Page exists but has no chunks, creating chunks now...");
      const currentPageId = existingPage.id;
      console.log(
        "🔄 Starting content chunking and embedding for existing page..."
      );
      const chunks = await chunkAndEmbedContent(env, options.content);
      if (chunks.length === 0) {
        console.warn("⚠️  No chunks generated for existing page");
        return { pageId: currentPageId, chunksCount: 0 };
      }
      console.log(
        "💾 Inserting chunks into database for existing page:",
        chunks.length
      );
      const chunkInserts = chunks.map((chunk) => ({
        page_id: currentPageId,
        chunk_index: chunk.index,
        content: chunk.content,
        start_offset: chunk.startOffset,
        end_offset: chunk.endOffset,
        embedding: JSON.stringify(chunk.embedding),
      }));
      const { error: chunkError } = await supabase
        .from("page_chunks")
        .insert(chunkInserts);
      if (chunkError) {
        console.error(
          "❌ Failed to insert chunks for existing page:",
          chunkError
        );
        throw new Error(`Failed to insert chunks: ${chunkError.message}`);
      }
      console.log("✅ Successfully created chunks for existing page");
      return { pageId: currentPageId, chunksCount: chunks.length };
    } else {
      console.log("✅ Page has existing chunks, skipping chunk creation");
      return { pageId: existingPage.id, chunksCount: count };
    }
  }

  console.log("🆕 Creating new page record");
  const { data: page, error: pageError } = await supabase
    .from("pages")
    .insert({
      url: options.url,
      hash,
      title: options.title,
      summary: heuristicSummary,
      outline: heuristicOutline,
    })
    .select()
    .single();

  if (pageError) {
    console.error("❌ Failed to create page:", pageError);
    throw new Error(`Failed to create page: ${pageError.message}`);
  }

  console.log("✅ Page created with ID:", page.id);
  console.log("🔄 Starting content chunking and embedding...");
  const chunks = await chunkAndEmbedContent(env, options.content);
  if (chunks.length === 0) {
    console.warn("⚠️  No chunks generated, returning early");
    return { pageId: page.id, chunksCount: 0 };
  }
  console.log("💾 Inserting chunks into database:", chunks.length);
  const chunkInserts = chunks.map((chunk) => ({
    page_id: page.id,
    chunk_index: chunk.index,
    content: chunk.content,
    start_offset: chunk.startOffset,
    end_offset: chunk.endOffset,
    embedding: JSON.stringify(chunk.embedding),
  }));
  const { error: chunksError } = await supabase
    .from("page_chunks")
    .insert(chunkInserts);
  if (chunksError) {
    console.error("❌ Failed to insert chunks:", chunksError);
    throw new Error(`Failed to insert page chunks: ${chunksError.message}`);
  }
  console.log("✅ Page indexing completed successfully:", {
    pageId: page.id,
    chunksCount: chunks.length,
    url: options.url,
  });
  return { pageId: page.id, chunksCount: chunks.length };
}

/**
 * Check which pages are missing embeddings (enhanced for resync protocol)
 */
export async function checkMissingPages(
  env: CloudflareBindings,
  pageReferences: Array<{ url: string; hash?: string; embedded?: boolean }>
): Promise<{ missingPages: string[]; totalChecked: number }> {
  const supabase = createClient(
    env.SUPABASE_URL,
    env.SUPABASE_SERVICE_ROLE_KEY,
    {
      auth: { persistSession: false },
    }
  );

  const missingPages: string[] = [];
  let totalChecked = 0;

  for (const ref of pageReferences) {
    totalChecked++;

    // If no hash provided or explicitly marked as not embedded, it's missing
    if (!ref.hash || ref.embedded === false) {
      missingPages.push(ref.url);
      continue;
    }

    // Check if page exists with this exact hash
    const { data, error } = await supabase
      .from("pages")
      .select("id, last_verified")
      .eq("url", ref.url)
      .eq("hash", ref.hash)
      .single();

    if (error || !data) {
      missingPages.push(ref.url);
      continue;
    }

    // Optional: Check if page chunks exist (verify complete indexing)
    const { count } = await supabase
      .from("page_chunks")
      .select("id", { count: "exact", head: true })
      .eq("page_id", data.id);

    if (!count || count === 0) {
      missingPages.push(ref.url);
    }
  }

  return { missingPages, totalChecked };
}

/**
 * Retrieve context for a query using vector similarity search
 */
export async function retrieveContext(
  env: CloudflareBindings,
  options: RetrievalOptions
): Promise<RetrievalContext & { pageSummaries?: any[] }> {
  const supabase = createClient(
    env.SUPABASE_URL,
    env.SUPABASE_SERVICE_ROLE_KEY,
    {
      auth: { persistSession: false },
    }
  );

  const { embedding: queryEmbedding } = await generateEmbedding(
    env,
    options.query
  );

  const interactions: Interaction[] = [];
  if (options.threadId) {
    try {
      const threadHistory = await getThreadHistory(
        env,
        options.threadId,
        options.userId,
        options.maxInteractions || 4
      );
      interactions.push(...threadHistory);
    } catch (error) {
      console.warn("Failed to get thread history:", error);
    }
  }

  // Page summaries + limited chunks
  const pageChunks: (PageChunk & { page: Page })[] = [];
  const pageSummaries: any[] = [];
  if (options.pageUrls && options.pageUrls.length > 0) {
    const { data: pagesData } = await supabase
      .from("pages")
      .select("id, url, title, summary, outline")
      .in("url", options.pageUrls);
    if (pagesData) {
      for (const p of pagesData) {
        if (p.summary) {
          pageSummaries.push({
            url: p.url,
            title: p.title,
            summary: p.summary,
            outline: p.outline,
          });
        }
      }
      console.log("🧩 Page summaries fetched:", {
        totalPages: pagesData.length,
        withSummary: pageSummaries.length,
      });
    }

    const { data: chunks } = await supabase
      .from("page_chunks")
      .select(`*, page:pages(id, url, title)`) // no need to pull summary again
      .in("page.url", options.pageUrls)
      .limit(30);

    if (chunks) {
      const scored = chunks.map((chunk) => ({
        ...chunk,
        similarity: cosineSimilarity(
          queryEmbedding,
          JSON.parse(chunk.embedding as string)
        ),
      }));
      const sims = scored.map((s) => s.similarity).sort((a, b) => a - b);
      const median = sims[Math.floor(sims.length / 2)] || 0;
      const dynamicThreshold = Math.max(
        median * 0.9,
        options.similarityThreshold || 0.55
      );
      const filtered = scored
        .filter((s) => s.similarity >= dynamicThreshold)
        .sort((a, b) => b.similarity - a.similarity)
        .slice(0, options.maxPageChunks || 6);
      console.log("🔎 Chunk pruning:", {
        fetched: scored.length,
        medianSimilarity: median.toFixed(4),
        dynamicThreshold: dynamicThreshold.toFixed(4),
        kept: filtered.length,
        maxAllowed: options.maxPageChunks || 6,
      });
      pageChunks.push(...filtered);
    }
  }

  // Thread summaries (unchanged)
  const threadSummaries: ThreadSummary[] = [];
  if (options.threadId && (options.maxThreadSummaries || 0) > 0) {
    const { data: summaries } = await supabase
      .from("thread_summaries")
      .select("*")
      .eq("thread_id", options.threadId)
      .order("created_at", { ascending: false })
      .limit(options.maxThreadSummaries || 2);
    if (summaries) {
      const scored = summaries.map((summary) => ({
        ...summary,
        similarity: cosineSimilarity(
          queryEmbedding,
          JSON.parse(summary.embedding as string)
        ),
      }));
      const relevantSummaries = scored
        .filter((s) => s.similarity >= (options.similarityThreshold || 0.55))
        .sort((a, b) => b.similarity - a.similarity);
      threadSummaries.push(...relevantSummaries);
    }
  }

  // Personal memories (unchanged)
  const personalMemories: PersonalMemory[] = [];
  if ((options.maxPersonalMemories || 0) > 0) {
    const { data: memories } = await supabase
      .from("personal_memory")
      .select("*")
      .eq("user_id", options.userId)
      .order("last_seen", { ascending: false })
      .limit(30);
    if (memories) {
      const scored = memories.map((memory) => ({
        ...memory,
        similarity: cosineSimilarity(
          queryEmbedding,
          JSON.parse(memory.embedding as string)
        ),
      }));
      const relevantMemories = scored
        .filter((m) => m.similarity >= (options.personalMemoryThreshold || 0.7))
        .sort((a, b) => b.similarity - a.similarity)
        .slice(0, options.maxPersonalMemories || 3);
      personalMemories.push(...relevantMemories);
    }
  }

  return {
    interactions,
    pageChunks,
    threadSummaries,
    personalMemories,
    pageSummaries,
  };
}

/**
 * Save personal memory fact
 */
export async function savePersonalMemory(
  env: CloudflareBindings,
  userId: string,
  content: string,
  category: "preference" | "fact" | "habit" | "note"
): Promise<PersonalMemory> {
  const supabase = createClient(
    env.SUPABASE_URL,
    env.SUPABASE_SERVICE_ROLE_KEY,
    {
      auth: { persistSession: false },
    }
  );

  // Generate embedding for the memory
  const { embedding } = await generateEmbedding(env, content);

  // Check for similar existing memories
  const { data: existing } = await supabase
    .from("personal_memory")
    .select("*")
    .eq("user_id", userId)
    .eq("category", category);

  if (existing) {
    // Find similar memory (>0.9 similarity)
    for (const memory of existing) {
      const similarity = cosineSimilarity(
        embedding,
        JSON.parse(memory.embedding as string)
      );
      if (similarity > 0.9) {
        // Update existing memory
        const { data: updated, error } = await supabase
          .from("personal_memory")
          .update({
            content,
            last_seen: new Date().toISOString(),
            embedding: JSON.stringify(embedding),
          })
          .eq("id", memory.id)
          .select()
          .single();

        if (error) {
          throw new Error(`Failed to update personal memory: ${error.message}`);
        }
        return updated as PersonalMemory;
      }
    }
  }

  // Create new memory
  const { data, error } = await supabase
    .from("personal_memory")
    .insert({
      user_id: userId,
      content,
      category,
      embedding: JSON.stringify(embedding),
    })
    .select()
    .single();

  if (error) {
    throw new Error(`Failed to save personal memory: ${error.message}`);
  }

  return data as PersonalMemory;
}

/**
 * Check if thread needs summarization
 */
export async function shouldSummarizeThread(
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

  const { count } = await supabase
    .from("interactions")
    .select("*", { count: "exact", head: true })
    .eq("thread_id", threadId);

  return (count || 0) > 20; // Threshold from prompt
}

/**
 * Create thread summary and archive old interactions
 */
export async function createThreadSummary(
  env: CloudflareBindings,
  threadId: string,
  summary: string
): Promise<ThreadSummary> {
  const supabase = createClient(
    env.SUPABASE_URL,
    env.SUPABASE_SERVICE_ROLE_KEY,
    {
      auth: { persistSession: false },
    }
  );

  const { embedding } = await generateEmbedding(env, summary);

  const { data, error } = await supabase
    .from("thread_summaries")
    .insert({
      thread_id: threadId,
      summary,
      embedding: JSON.stringify(embedding),
    })
    .select()
    .single();

  if (error) {
    throw new Error(`Failed to create thread summary: ${error.message}`);
  }

  return data as ThreadSummary;
}
