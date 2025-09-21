# Memory Architecture & Retrieval System

This document provides a deep technical overview of how memory is stored, extracted, summarized, retrieved, and injected into the model prompt. It expands beyond `README_MEMORY.md` with life‑cycle details, triggers, data flow, and optimization opportunities.

---

## 1. Memory Taxonomy

| Layer                    | Purpose                                         | Lifetime                                    | Retrieval Method                    | Stored In                         |
| ------------------------ | ----------------------------------------------- | ------------------------------------------- | ----------------------------------- | --------------------------------- |
| Interaction (raw turns)  | Short-term conversational continuity            | Recent (active thread only, older archived) | Direct query by thread + time       | `interactions`                    |
| Thread Summary           | Medium-term condensation of prior turns         | Accumulates per thread; multiple snapshots  | Vector similarity (embedding)       | `thread_summaries`                |
| Personal Memory          | Long-term personalization (facts, prefs)        | Persistent; deduped on similarity           | Vector similarity + category filter | `personal_memory`                 |
| Page Chunks (RAG)        | External contextual knowledge (recent browsing) | Until content hash changes or cleanup       | Vector similarity on chunks         | `page_chunks` + `pages`           |
| Page Summaries & Outline | Fast high-level semantic context                | Same as page; updated heuristically         | Direct include (no vector filter)   | `pages.summary` / `pages.outline` |

---

## 2. Storage Schema Overview

Refer to SQL migrations (`migrations/*.sql`). Key tables:

- `threads(id, user_id, title, last_active_at, archived_at)`
- `interactions(id, thread_id, role, content, tokens_est, archived)`
- `thread_summaries(id, thread_id, summary, embedding)`
- `personal_memory(id, user_id, content, category, embedding, last_seen)`
- `pages(id, url, hash, title, summary, outline)`
- `page_chunks(id, page_id, chunk_index, content, embedding)`

Vector columns use `vector(1536)` (OpenAI embedding size). Indexed via `ivfflat` with cosine ops for fast approximate similarity.

---

## 3. Ingestion & Extraction Pipelines

### 3.1 Interaction Ingestion

Flow:

1. User sends message → `saveInteraction()` inserts into `interactions`.
2. Trigger `update_thread_activity` updates `threads.last_active_at`.
3. Early-phase auto-title generation (first ~6 messages) rewrites placeholder titles from user content.
4. Periodic check for summarization threshold (>20 interactions) via `shouldSummarizeThread()`.

### 3.2 Thread Summarization

Current implementation exposes primitives but does not show an automated worker in this repo (assumed external or planned):

- Trigger condition: `(count(interactions) > 20)` (see `shouldSummarizeThread`). Token-based condition available in SQL function `find_threads_needing_summary()` (interaction or token threshold).
- Worker (future):
  1. Fetch candidate threads using `find_threads_needing_summary()`.
  2. Gather oldest N interactions (or all non-archived) and feed to LLM to produce a compressed summary.
  3. Store via `createThreadSummary()` (embedding generated for retrieval relevance).
  4. Optionally mark older interactions `archived = true` or soft-delete.

Usage in retrieval: When building query context, `retrieveContext()` fetches up to `maxThreadSummaries` (default 2) and applies cosine similarity filtering (>= similarityThreshold, default 0.55) against the query embedding.

### 3.3 Personal Memory Extraction (Phase 1 Implemented)

Phase 1 adds **post-response inline extraction** plus management endpoints. A previously experimental pre-retrieval heuristic (regex-based name capture) has been REMOVED to avoid false positives when users paste articles containing phrases like "my name is" from third-party text.

Implemented pieces:

- Post-response hook (fire-and-forget) invokes `extractInlinePersonalMemories()` after the assistant message is stored.
- Uses low-cost model (`gemini-2.0-flash-lite` by default, override via `MEMORY_EXTRACTION_MODEL`).
- Builds compact prompt with last ≤6 user messages only (≤1500 chars) to control cost.
- Returns JSON array of candidate memories (max 5) with confidence.
- Filters: confidence ≥0.75, 12 ≤ length ≤180, no question mark, first-person anchor, excludes ephemeral temporal phrases unless habitual.
- Category inference heuristics (preference/fact/habit/note) if missing.
- Dedupe: content hash stored in KV (`mem:seen:<userId>:<hash>` 24h TTL) prevents re-processing identical phrasing.
- Daily cap: KV key `mem:cap:<userId>:<YYYY-MM-DD>` limited to configurable `MEMORY_DAILY_CAP` (default 40). Reinforced updates (similarity >0.9 via `savePersonalMemory`) only count if a new row is inserted.
- Stored with embeddings enabling similarity retrieval later.

Retrieval: `retrieveContext()` selects top relevant personal memories by similarity (≥0.7 default) and recency. Because extraction now occurs strictly after the first assistant reply, a user's name (e.g., "My name is Aditya.") becomes available starting with the second turn (or any subsequent thread) rather than mid-first response. This trades minor first-turn personalization for higher precision.

Planned (not yet in Phase 1): batch worker extraction, reinforcement scoring, user audit UI, delayed re-evaluation for long initial pasted content.

### 3.4 Page Indexing & Chunking

`indexPage()` handles:

1. Heuristic summary + outline extraction (no LLM call) — builds semantic overview.
2. Content hash generation (SHA-like) via `createContentHash()`; dedups by `(url, hash)`.
3. If page exists and has chunks: skip chunking; else chunk using `chunkAndEmbedContent()`:
   - Chunking strategy: size/overlap defined in embedding service (not shown here but typically ~800 tokens, 100 overlap)
   - Each chunk embedded and stored in `page_chunks`.
4. Outline + summary stored on first ingest or upgraded if missing.

Retrieval: Provided `pageUrls` are looked up; summaries are added verbatim; chunk subset selected by similarity (dynamic threshold derived from median similarity \* 0.9 or baseline 0.55) then top-K (default 6).

### 3.5 Page Re-Sync Protocol

Frontend supplies `pages[]` array with `hash` + `embedded` flags. Backend:

1. `checkMissingPages()` verifies presence of page record + at least one chunk.
2. Missing pages returned with `status: resync_required` signaling frontend to resend content for indexing.

### 3.6 Conversation Archival

When user archives a thread (soft via `archived_at`):

- If no `thread_summaries` exist, a heuristic summary is synthesized from last ~8 interactions (no LLM, simple concatenation).
- Future: Could generate refined summary asynchronously and prune interactions.

---

## 4. Retrieval & Prompt Assembly Flow

Sequence during `POST /api/query`:

1. Estimate tokens of user query.
2. Retrieve context via `retrieveContext()`:

- Embeds query → obtains interactions (recent), page summaries, filtered page chunks, relevant thread summaries, and personal memories (from prior turns only).

3. Build extended context string (`buildContextPrompt()` in `routes/memory.ts`): sections: Personal, Summaries, Recent Messages, Page Chunks.
4. Call `buildPrompt()` (see `PROMPT_BUILDER.md`) which adds meta instructions + task classification.
5. Model generates answer.
6. Assistant reply stored as an interaction.
7. Fire-and-forget post-response extraction runs (`extractInlinePersonalMemories()`), persisting any new memories for subsequent turns.

---

## 5. Data Flow Diagram (ASCII)

```
User Query
   ↓
[generateEmbedding(query)]
   ↓
 retrieveContext()
   ├─ interactions (recent N)
   ├─ page_summaries (by URL)
   ├─ page_chunks (vector filter → top K)
   ├─ thread_summaries (vector filter)
   └─ personal_memory (vector filter)
   ↓
 buildContextPrompt() (structured textual fusion)
   ↓
 buildPrompt() (system + task + context philosophy)
   ↓
    LLM
   ↓
 Store assistant interaction
     ↓
   Inline personal memory extraction (Phase 1) → savePersonalMemory()
     ↓
   (future) batch worker (summaries + advanced memory)
```

---

## 6. Trigger Points & Heuristics

| Trigger                           | Condition                                    | Action                       | Config/Source                                               |
| --------------------------------- | -------------------------------------------- | ---------------------------- | ----------------------------------------------------------- |
| Thread summarization              | >20 interactions OR token threshold (SQL fn) | Generate summary + embed     | `shouldSummarizeThread()`, `find_threads_needing_summary()` |
| Personal memory dedupe            | Similarity > 0.9 within category             | Update existing memory       | `savePersonalMemory()`                                      |
| Personal memory retrieval         | Similarity >= 0.7                            | Include in context (top N)   | `retrieveContext()`                                         |
| (Removed) pre-retrieval heuristic | (Removed)                                    | N/A                          | Removed to prevent false positives                          |
| Page chunk filter                 | similarity >= max(median\*0.9, 0.55)         | Keep top K (default 6)       | `retrieveContext()`                                         |
| Thread summary retrieval          | similarity >= 0.55                           | Include sorted by similarity | `retrieveContext()`                                         |
| Resync missing page               | Page hash missing or no chunks               | Request frontend resend      | `checkMissingPages()`                                       |

All thresholds are hard-coded presently; they can be centralized into a config object for tuning.

---

## 7. Optimization Opportunities

### 7.1 Retrieval Efficiency

- Replace per-page chunk similarity computation in JS with SQL vector search functions (`search_page_chunks`) to offload filtering and threshold pruning to the database.
- Add adaptive K: increase page chunk count for knowledge-heavy queries (detect via length or presence of knowledge trigger words).

### 7.2 Summarization Strategy

- Multi-level summaries: maintain rolling window summary (recent) + periodic deep summary (full thread) with different scopes.
- Use embeddings of segments to build hierarchical thread summary graph.

### 7.3 Personal Memory Extraction

- Implement an extraction pass after each assistant response:
  Prompt pattern: "Extract any durable user preference or self fact from: [last user + assistant exchange]. Output JSON list.".
- Maintain a cooldown to avoid repeated re-embedding identical memory candidates.
- Introduce decay scoring: older memories degrade unless reinforced (bumped via `last_seen`).

### 7.4 Page Indexing

- Token-aware chunker: prevent overlap drift and maintain semantic boundaries (e.g., heading-aware splitting).
- Inline near-duplicate detection within a page to drop redundant paragraphs.
- Automatic rehash if content drift detected (frontend detection or periodic HEAD/ETag check).

### 7.5 Prompt Optimization

- Attach lightweight structured metadata (JSON envelope) before natural language context for easier future parser-based reasoning.
- Add snippet IDs to page chunks and return referenced IDs for citation features.

### 7.6 Cost Control

- Cache embeddings for identical queries (short-term LRU) to reduce embedding calls for follow-up clarifications.
- Pre-embed canonical user preferences instead of re-extracting.

### 7.7 Cleanup / Retention

- Implement worker to:
  - Archive or prune interactions older than newest summary.
  - Merge highly similar personal memories (<0.12 distance) into a canonical phrasing.
  - Drop page chunks never retrieved within 30 days (add access counter field).

---

## 8. Proposed Future Workers

| Worker            | Responsibility                                         | Run Interval           |
| ----------------- | ------------------------------------------------------ | ---------------------- |
| Summarization     | Create thread summaries + archive old turns            | 5–15 min               |
| Memory Extraction | Scan new interactions for personal memories            | Near real-time / batch |
| Cleanup           | Prune stale pages, compress memories                   | Daily                  |
| Re-Embedding      | Recompute embeddings if provider/model version changes | Ad hoc / migration     |

---

## 9. Reliability & Failure Modes

| Risk                             | Current Handling                            | Mitigation Ideas                                                     |
| -------------------------------- | ------------------------------------------- | -------------------------------------------------------------------- |
| Missing page chunks              | Resync response instructs frontend          | Batch audit + queue re-index jobs                                    |
| Oversized context                | Hard truncation in prompt builder           | Token-aware budgeting + dynamic weighting                            |
| Redundant personal facts         | Similarity >0.9 merge only                  | Add semantic canonicalization, fuzzy merge threshold ladder          |
| No summarization worker deployed | Summaries stay empty → growing interactions | Add fallback heuristic (already for archive) + implement worker soon |
| Vector drift after model change  | Old embeddings degrade                      | Version embeddings + re-embed batch                                  |

---

## 10. Integration Points

| Function                                  | Role                                                  |
| ----------------------------------------- | ----------------------------------------------------- |
| `saveInteraction`                         | Persist raw message + update thread activity          |
| `retrieveContext`                         | Unified multi-source retrieval (vectors + direct)     |
| `buildContextPrompt` (`routes/memory.ts`) | Human-readable fusion before system prompt            |
| `buildPrompt`                             | Final assembly (see `PROMPT_BUILDER.md`)              |
| `savePersonalMemory`                      | Idempotent/merge write path for user long-term memory |
| `createThreadSummary`                     | Inserts summary + embedding                           |
| `indexPage`                               | Ingest external content (summary + chunk embedding)   |
| `checkMissingPages`                       | Resync detection                                      |
| `shouldSummarizeThread`                   | Simple trigger heuristic                              |

---

## 11. Upgrade Roadmap (Phased)

### Phase 1 (Low Effort)

- Centralize thresholds in config file.
- Add worker skeleton for summarization & memory extraction.
- Introduce snippet IDs and simple citation formatting.

### Phase 2 (Medium)

- Switch retrieval to DB-side functions (`search_*`) for all vector filtering.
- Add rolling + deep summary tiers.
- Token-aware context budgeting (allocate budget across memory types).

### Phase 3 (Advanced)

- Adaptive memory retention scoring.
- Hierarchical semantic graph for long threads.
- Relevance feedback loop (user upvote/downvote adjusts memory salience).
- Multi-embedding model ensemble for robustness.

---

## 12. Quick Reference Thresholds (Current Defaults)

- Summarize after >20 interactions.
- Page/summary similarity min: 0.55 (dynamic for chunks: median\*0.9 floor 0.55).
- Personal memory similarity retrieval: 0.7.
- Personal memory merge threshold: 0.9.
- Page chunk top-K: 6.
- Thread summaries top-K: 2.
- Personal memories top-K: 3 (caller can vary).

---

## 13. Implementation Contracts

### Retrieval Contract

Input: `{ userId, query, threadId?, pageUrls? }`
Output subset in `RetrievalContext`:

```
{
  interactions: Interaction[]            // recent chronological
  pageChunks: (PageChunk & { page })[]    // relevance filtered
  threadSummaries: ThreadSummary[]        // relevance filtered
  personalMemories: PersonalMemory[]      // relevance filtered
  pageSummaries: { url, title, summary, outline? }[]
}
```

All arrays may be empty; calling code must degrade gracefully.

### Personal Memory Merge Rules

1. Embed new candidate.
2. Scan existing same-category rows.
3. If similarity >0.9 → update existing row (overwrite content & embedding, bump `last_seen`).
4. Else insert new row.

---

## 14. Open Questions

- Should we store a provenance field for personal memories (interaction IDs)?
- Introduce a memory redaction mechanism (user deletes → add to denylist)?
- Track retrieval hits to drive chunk retention policy?

---

## 15. Related Docs

- `README_MEMORY.md` – high-level feature overview.
- `PROMPT_BUILDER.md` – prompt assembly philosophy.
- `src/services/memory.ts` – core implementation.
- `migrations/` – schema and SQL functions.

---

## 16. Summary

This architecture balances _recency_, _compression_, _personalization_, and _external context_. It is intentionally modular: each layer (personal, thread, page) can evolve independently. The next optimization wave should target: (1) structured workers, (2) token-aware budgeting, (3) automated extraction loops.

> With this reference, teams can plan enhancements confidently without reverse-engineering runtime flow.
