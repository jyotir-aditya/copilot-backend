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

// ---------------------------------------------
// Thread title generation helpers
// ---------------------------------------------
function generateThreadTitleFromContent(raw: string): string {
  if (!raw) return "Conversation";
  // Use first line / sentence
  let text = raw.replace(/\s+/g, " ").trim();
  // Prefer first sentence boundary
  const sentenceMatch = text.match(/(.{10,160}?[\.\?\!])\s/);
  if (sentenceMatch) {
    text = sentenceMatch[1];
  } else {
    text = text.slice(0, 160);
  }
  // Remove leading filler words
  text = text.replace(/^((hey|hi|hello|ok|so|well|umm)[,\s]+)+/i, "");
  // Question shaping
  if (text.length > 0 && !/[\.\?\!]$/.test(text)) {
    // If it started like a question word, add ?
    if (/^(what|why|how|when|where|who|should|can|is|are|does)\b/i.test(text)) {
      text += "?";
    }
  }
  // Title case lite (keep short words lowercase)
  const lowerWords = new Set([
    "a",
    "an",
    "the",
    "and",
    "or",
    "but",
    "for",
    "nor",
    "on",
    "in",
    "with",
    "to",
    "of",
    "at",
    "by",
  ]);
  text = text
    .split(" ")
    .map((w, i) => {
      const lw = w.toLowerCase();
      if (i !== 0 && lowerWords.has(lw)) return lw;
      return w.charAt(0).toUpperCase() + w.slice(1);
    })
    .join(" ");
  // Truncate
  if (text.length > 80)
    text = text.slice(0, 77).replace(/[\s,;]+\S*$/, "") + "…";
  return text || "Conversation";
}

async function updateThreadTitleIfNeeded(
  env: CloudflareBindings,
  threadId: string,
  userContent: string
) {
  const supabase = createClient(
    env.SUPABASE_URL,
    env.SUPABASE_SERVICE_ROLE_KEY,
    { auth: { persistSession: false } }
  );
  // Fetch thread + interaction count
  const { data: thread } = await supabase
    .from("threads")
    .select("id, title")
    .eq("id", threadId)
    .maybeSingle();
  if (!thread) return;
  const placeholderPattern = /^(Thread\s|thread_|Untitled|Conversation)/i;
  if (!placeholderPattern.test(thread.title || "")) return; // Already meaningful
  // Count interactions (exclude this one? we can allow <=2 to still rename)
  const { count } = await supabase
    .from("interactions")
    .select("id", { count: "exact", head: true })
    .eq("thread_id", threadId);
  if ((count || 0) > 6) return; // Too late to rename silently
  const newTitle = generateThreadTitleFromContent(userContent);
  if (!newTitle || newTitle === thread.title) return;
  await supabase
    .from("threads")
    .update({ title: newTitle, last_active_at: new Date().toISOString() })
    .eq("id", threadId);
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

// =============================
// Thread lifecycle / archival API
// =============================
export async function listActiveThreads(
  env: CloudflareBindings,
  userId: string,
  limit: number = 50,
  mode?: "ask" | "agent"
): Promise<Thread[]> {
  const supabase = createClient(
    env.SUPABASE_URL,
    env.SUPABASE_SERVICE_ROLE_KEY,
    { auth: { persistSession: false } }
  );

  let query = supabase
    .from("threads")
    .select("*")
    .eq("user_id", userId)
    .is("archived_at", null);

  // Filter by mode if specified
  if (mode) {
    query = query.eq("mode", mode);
  }

  const { data, error } = await query
    .order("last_active_at", { ascending: false })
    .limit(limit);

  if (error) throw new Error(`Failed to list threads: ${error.message}`);
  return (data || []) as Thread[];
}

export async function archiveThread(
  env: CloudflareBindings,
  threadId: string,
  userId: string
): Promise<{ status: string; threadId: string; already: boolean }> {
  const supabase = createClient(
    env.SUPABASE_URL,
    env.SUPABASE_SERVICE_ROLE_KEY,
    { auth: { persistSession: false } }
  );
  const { data: thread, error } = await supabase
    .from("threads")
    .select("*")
    .eq("id", threadId)
    .eq("user_id", userId)
    .single();
  if (error || !thread) throw new Error("Thread not found");
  if (thread.archived_at) {
    return { status: "archived", threadId, already: true };
  }

  // If no summaries exist, create a lightweight summary from recent interactions
  const { count: existingSummaryCount } = await supabase
    .from("thread_summaries")
    .select("id", { count: "exact", head: true })
    .eq("thread_id", threadId);
  if (!existingSummaryCount || existingSummaryCount === 0) {
    const { data: recentInteractions } = await supabase
      .from("interactions")
      .select("role, content")
      .eq("thread_id", threadId)
      .eq("archived", false)
      .order("created_at", { ascending: true })
      .limit(12);
    if (recentInteractions && recentInteractions.length > 0) {
      const summarySnippet = recentInteractions
        .slice(-8)
        .map((i: any) => `${i.role}: ${i.content.slice(0, 140)}`)
        .join("\n");
      try {
        await supabase.from("thread_summaries").insert({
          thread_id: threadId,
          summary: `Archive summary (heuristic)\n${summarySnippet}`,
        });
      } catch (e) {
        console.warn("Failed to insert archive summary", e);
      }
    }
  }

  const { error: updErr } = await supabase
    .from("threads")
    .update({ archived_at: new Date().toISOString() })
    .eq("id", threadId)
    .eq("user_id", userId);
  if (updErr) throw new Error(`Failed to archive thread: ${updErr.message}`);
  return { status: "archived", threadId, already: false };
}

export async function restoreThread(
  env: CloudflareBindings,
  threadId: string,
  userId: string
): Promise<{ status: string; threadId: string; restored: boolean }> {
  const supabase = createClient(
    env.SUPABASE_URL,
    env.SUPABASE_SERVICE_ROLE_KEY,
    { auth: { persistSession: false } }
  );
  const { data: thread, error } = await supabase
    .from("threads")
    .select("*")
    .eq("id", threadId)
    .eq("user_id", userId)
    .single();
  if (error || !thread) throw new Error("Thread not found");
  if (!thread.archived_at)
    return { status: "active", threadId, restored: false };
  const { error: updErr } = await supabase
    .from("threads")
    .update({ archived_at: null })
    .eq("id", threadId)
    .eq("user_id", userId);
  if (updErr) throw new Error(`Failed to restore thread: ${updErr.message}`);
  return { status: "active", threadId, restored: true };
}

export async function purgeArchivedThreads(
  env: CloudflareBindings,
  retentionDays: number = 30
): Promise<{ purged: number; retentionDays: number }> {
  const supabase = createClient(
    env.SUPABASE_URL,
    env.SUPABASE_SERVICE_ROLE_KEY,
    { auth: { persistSession: false } }
  );
  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - retentionDays);
  const cutoffIso = cutoff.toISOString();
  const { data: oldThreads, error } = await supabase
    .from("threads")
    .select("id")
    .lt("archived_at", cutoffIso)
    .not("archived_at", "is", null);
  if (error)
    throw new Error(`Failed to find archived threads: ${error.message}`);
  if (!oldThreads || oldThreads.length === 0)
    return { purged: 0, retentionDays };
  const ids = oldThreads.map((t: any) => t.id);
  const { error: delErr } = await supabase
    .from("threads")
    .delete()
    .in("id", ids);
  if (delErr)
    throw new Error(`Failed to purge archived threads: ${delErr.message}`);
  return { purged: ids.length, retentionDays };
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
  userId: string,
  title?: string,
  mode: "ask" | "agent" = "ask"
): Promise<Thread> {
  const supabase = createClient(
    env.SUPABASE_URL,
    env.SUPABASE_SERVICE_ROLE_KEY,
    { auth: { persistSession: false } }
  );
  const { data, error } = await supabase
    .from("threads")
    .select("*")
    .eq("id", threadId)
    .eq("user_id", userId)
    .maybeSingle();
  if (data) {
    if (data.archived_at) {
      throw new Error("Thread is archived. Restore before using.");
    }
    return data as Thread;
  }
  if (error && error.code !== "PGRST116") {
    throw new Error(`Failed to get thread: ${error.message}`);
  }

  // Generate a meaningful title if not provided
  const threadTitle = title || `Thread ${threadId.split("_").slice(-1)[0]}`;

  const { data: created, error: createErr } = await supabase
    .from("threads")
    .insert({
      id: threadId,
      user_id: userId,
      title: threadTitle,
      mode: mode,
    })
    .select()
    .single();
  if (createErr)
    throw new Error(`Failed to create thread: ${createErr.message}`);
  return created as Thread;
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
    { auth: { persistSession: false } }
  );
  const { data, error } = await supabase
    .from("threads")
    .select("*")
    .eq("id", threadId)
    .eq("user_id", userId)
    .is("archived_at", null)
    .maybeSingle();
  if (error) {
    if (error.code === "PGRST116") return null;
    throw new Error(`Failed to get thread: ${error.message}`);
  }
  return (data || null) as Thread | null;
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

  // Always bump last_active_at
  try {
    await supabase
      .from("threads")
      .update({ last_active_at: new Date().toISOString() })
      .eq("id", options.threadId);
  } catch (e) {
    console.warn("Failed to update last_active_at", e);
  }

  // Attempt auto-title generation on early user messages
  if (options.role === "user") {
    updateThreadTitleIfNeeded(env, options.threadId, options.content).catch(
      (e) => console.warn("Auto title generation failed", e)
    );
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
    { auth: { persistSession: false } }
  );
  const { data: thread, error: tErr } = await supabase
    .from("threads")
    .select("id, archived_at")
    .eq("id", threadId)
    .eq("user_id", userId)
    .single();
  if (tErr || !thread) throw new Error("Thread not found");
  if (thread.archived_at) throw new Error("Thread is archived");
  const { data, error } = await supabase
    .from("interactions")
    .select("*")
    .eq("thread_id", threadId)
    .eq("archived", false)
    .order("created_at", { ascending: false })
    .limit(limit);
  if (error) throw new Error(`Failed to get thread history: ${error.message}`);
  return (data as Interaction[]).reverse();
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
 * Check if page content is current based on hash (cost optimization)
 */
export async function isPageContentCurrent(
  env: CloudflareBindings,
  url: string,
  newHash: string
): Promise<boolean> {
  const supabase = createClient(
    env.SUPABASE_URL,
    env.SUPABASE_SERVICE_ROLE_KEY,
    { auth: { persistSession: false } }
  );

  const { data } = await supabase
    .from("pages")
    .select("hash")
    .eq("url", url)
    .single();

  // If page exists and hash matches, content is current
  return !!(data && data.hash === newHash);
}

/**
 * Quick check if indexing should be completely skipped
 */
export async function shouldSkipIndexing(
  env: CloudflareBindings,
  url: string,
  hash?: string
): Promise<{ skip: boolean; reason: string }> {
  if (!hash) {
    return { skip: false, reason: "no_hash_provided" };
  }

  const isCurrent = await isPageContentCurrent(env, url, hash);

  if (isCurrent) {
    return { skip: true, reason: "content_unchanged" };
  }

  return { skip: false, reason: "content_changed_or_new" };
}

/**
 * Heuristic detection of stub / placeholder content that should not be embedded.
 */
export function detectStubContent(raw: string): {
  isStub: boolean;
  signals: string[];
} {
  const signals: string[] = [];
  const lowered = raw.toLowerCase();
  const trimmed = raw.trim();

  // Core hard indicators
  if (trimmed.length === 0) signals.push("empty");
  if (trimmed.length < 40) signals.push("very_short"); // tighten short threshold

  const stubPhrases = [
    "stub: original page content unavailable",
    "force re-index",
    "content unavailable",
    "placeholder",
    "temporary stub",
  ];
  for (const phrase of stubPhrases) {
    if (lowered.includes(phrase)) signals.push(`phrase:${phrase}`);
  }

  // Low character variety ONLY meaningful for very short blobs; real articles (even bilingual) get variety naturally
  if (trimmed.length > 0 && trimmed.length < 160) {
    const uniqueChars = new Set(trimmed.split(""));
    if (uniqueChars.size / Math.max(1, trimmed.length) < 0.12) {
      signals.push("low_char_variety");
    }
  }

  // Determine stub: must have at least one strong signal (empty/very_short/phrase) – low_char_variety alone is insufficient
  const strongSignals = signals.filter(
    (s) => ["empty", "very_short"].includes(s) || s.startsWith("phrase:")
  );
  const isStub = strongSignals.length > 0; // drop pure low_char_variety classification
  return { isStub, signals };
}

/**
 * Fetch minimal page info + a sample chunk to decide if stored content looks like a stub.
 */
export async function detectStubPage(
  env: CloudflareBindings,
  url: string
): Promise<{ isStub: boolean; reason?: string; chunkId?: string }> {
  const supabase = createClient(
    env.SUPABASE_URL,
    env.SUPABASE_SERVICE_ROLE_KEY,
    { auth: { persistSession: false } }
  );
  // Get one chunk for that URL
  const { data: chunk, error } = await supabase
    .from("page_chunks")
    .select("id, content")
    .eq("url", url)
    .limit(1)
    .single();
  if (error || !chunk) return { isStub: false };
  const analysis = detectStubContent(chunk.content || "");
  if (analysis.isStub) {
    return {
      isStub: true,
      reason: analysis.signals.join(","),
      chunkId: chunk.id,
    };
  }
  return { isStub: false };
}

/**
 * Batch check which pages need indexing (cost optimization)
 */
export async function filterPagesNeedingIndexing(
  env: CloudflareBindings,
  pages: Array<{ url: string; hash?: string; embedded: boolean; data?: string }>
): Promise<Array<{ url: string; reason: string }>> {
  const supabase = createClient(
    env.SUPABASE_URL,
    env.SUPABASE_SERVICE_ROLE_KEY,
    { auth: { persistSession: false } }
  );

  const pagesToCheck = pages.filter((p) => p.data && !p.embedded && p.hash);

  if (pagesToCheck.length === 0) {
    return pages
      .filter((p) => p.data && !p.embedded)
      .map((p) => ({ url: p.url, reason: "no_hash_check" }));
  }

  // Batch check existing hashes + lengths & a sample chunk for stub detection
  const { data: existingPages } = await supabase
    .from("pages")
    .select("url, hash, id")
    .in(
      "url",
      pagesToCheck.map((p) => p.url)
    );

  // Preload one chunk per page for heuristics
  let existingChunks: { url: string; content: string }[] = [];
  if (existingPages && existingPages.length > 0) {
    const { data: chunkSamples } = await supabase
      .from("page_chunks")
      .select("url, content")
      .in(
        "url",
        existingPages.map((p) => p.url)
      )
      .limit(existingPages.length * 2); // light sample
    existingChunks = chunkSamples || [];
  }

  const existingMap = new Map(existingPages?.map((p) => [p.url, p.hash]) || []);
  const chunkSampleMap = new Map<string, string>();
  for (const ch of existingChunks) {
    if (!chunkSampleMap.has(ch.url))
      chunkSampleMap.set(ch.url, ch.content || "");
  }

  const needsIndexing = pages.filter((page) => {
    if (!page.data || page.embedded) return false;

    if (!page.hash) return true; // No hash = needs indexing

    const existingHash = existingMap.get(page.url);
    if (!existingHash) return true; // brand new
    if (existingHash !== page.hash) return true; // content changed hash

    // Hash matches — add heuristics to detect stub upgrade scenario
    const sample = chunkSampleMap.get(page.url) || "";
    const stubCheck = detectStubContent(sample);
    if (stubCheck.isStub) return true; // force reindex to replace stub

    // If provided data is substantially longer than stored sample (possible previously truncated/stub)
    if (
      page.data &&
      sample &&
      page.data.length > sample.length * 2 &&
      sample.length < 1200
    ) {
      return true; // upgrade truncated content
    }
    return false; // skip indexing
  });

  return needsIndexing.map((p) => {
    const existingHash = existingMap.get(p.url);
    let reason = "new_page";

    if (existingHash && existingHash !== p.hash) {
      reason = "content_changed";
    } else if (!p.hash) {
      reason = "no_hash_provided";
    } else {
      // Additional reasons for forced reindex
      const sample = chunkSampleMap.get(p.url) || "";
      const stubCheck = detectStubContent(sample);
      if (stubCheck.isStub) reason = "replace_stub";
      else if (
        p.data &&
        sample &&
        p.data.length > sample.length * 2 &&
        sample.length < 1200
      )
        reason = "upgrade_truncated";
    }

    return { url: p.url, reason };
  });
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
 * Save personal memory fact (enhanced for agent mode)
 */
export async function savePersonalMemory(
  env: CloudflareBindings,
  userId: string,
  content: string,
  category: "preference" | "fact" | "habit" | "note",
  options?: {
    memory_type?:
      | "fact"
      | "preference"
      | "skill"
      | "code_snippet"
      | "travel_data"
      | "contact_info"
      | "website_preference";
    source?: string;
    importance?: number;
    tags?: string[];
    related_thread_id?: string;
    related_url?: string;
    confidence?: number;
  }
): Promise<PersonalMemory> {
  const supabase = createClient(
    env.SUPABASE_URL,
    env.SUPABASE_SERVICE_ROLE_KEY,
    {
      auth: { persistSession: false },
    }
  );

  // Generate embedding for the memory
  const { embedding, provider } = await generateEmbedding(env, content);
  const embeddingLength = embedding.length;

  // Check for similar existing memories
  const { data: existing } = await supabase
    .from("personal_memory")
    .select("*")
    .eq("user_id", userId)
    .eq("category", category);

  if (existing) {
    // Find similar memory (>0.9 similarity)
    for (const memory of existing) {
      let existingEmbedding: number[] | undefined;
      try {
        const parsed = JSON.parse(memory.embedding as string);
        if (Array.isArray(parsed)) {
          existingEmbedding = parsed as number[];
        }
      } catch (error) {
        console.warn("Failed to parse existing personal memory embedding", {
          memoryId: memory.id,
          error,
        });
      }

      if (!existingEmbedding) {
        continue;
      }

      if (provider && existingEmbedding.length !== embeddingLength) {
        try {
          const { embedding: migratedEmbedding } = await generateEmbedding(
            env,
            memory.content,
            { provider, allowFallback: false }
          );
          existingEmbedding = migratedEmbedding;
          await supabase
            .from("personal_memory")
            .update({ embedding: JSON.stringify(migratedEmbedding) })
            .eq("id", memory.id);
        } catch (migrationError) {
          console.warn("Failed to migrate personal memory embedding", {
            memoryId: memory.id,
            originalLength: existingEmbedding.length,
            targetLength: embeddingLength,
            provider,
            error:
              migrationError instanceof Error
                ? migrationError.message
                : migrationError,
          });
        }
      }

      if (existingEmbedding.length !== embeddingLength) {
        console.warn("Skipping similarity due to dimension mismatch", {
          memoryId: memory.id,
          storedLength: existingEmbedding.length,
          targetLength: embeddingLength,
        });
        continue;
      }

      const similarity = cosineSimilarity(embedding, existingEmbedding);
      if (similarity > 0.9) {
        // Update existing memory with new columns if provided
        const updateData: any = {
          content,
          last_seen: new Date().toISOString(),
          embedding: JSON.stringify(embedding),
        };

        // Update agent mode fields if provided
        if (options?.memory_type) updateData.memory_type = options.memory_type;
        if (options?.importance !== undefined)
          updateData.importance = options.importance;
        if (options?.tags) updateData.tags = options.tags;
        if (options?.confidence !== undefined)
          updateData.confidence = options.confidence;
        if (options?.related_thread_id)
          updateData.related_thread_id = options.related_thread_id;
        if (options?.related_url) updateData.related_url = options.related_url;

        const { data: updated, error } = await supabase
          .from("personal_memory")
          .update(updateData)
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

  // Create new memory with agent mode columns
  const insertData: any = {
    user_id: userId,
    content,
    category,
    embedding: JSON.stringify(embedding),
    // Agent mode enhancements
    memory_type: options?.memory_type || "fact",
    source: options?.source || "conversation",
    importance: options?.importance || 5,
    confidence: options?.confidence || 0.8,
    tags: options?.tags || null,
    related_thread_id: options?.related_thread_id || null,
    related_url: options?.related_url || null,
  };

  const { data, error } = await supabase
    .from("personal_memory")
    .insert(insertData)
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
