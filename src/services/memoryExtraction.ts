import { generateText } from "./models";
import { savePersonalMemory } from "./memory";
import type { CloudflareBindings, Interaction } from "../types";
import { cosineSimilarity, generateEmbedding } from "./embedding";

interface ExtractionCandidate {
  content: string;
  category: "preference" | "fact" | "habit" | "note";
  confidence: number;
  _rejectionReason?: string; // internal debugging only
  originalRaw?: string; // raw content returned by model prior to any canonicalization
  sourceMatched?: boolean; // whether we found an explicit supporting user message
}

// Blocklist for trivial / meta preferences we do NOT want to store
const BLOCKLIST_GENERIC_PREFERENCES: RegExp[] = [
  /likes?\s+lists?\b/i,
  /likes?\s+to\s+count/i,
  /likes?\s+counting/i,
  /enjoys?\s+lists?/i,
  /enjoys?\s+counting/i,
  /prefers?\s+lists?/i,
  /likes?\s+lists?\s+of\s+animals/i,
  /likes?\s+making\s+lists?/i,
];

// Explicit preference phrase must appear in original user message to accept a preference memory
const EXPLICIT_PREFERENCE_REGEX =
  /\b(i\s+(?:really\s+)?(?:like|love|enjoy|prefer)|my\s+favorite|my\s+favourite)\b/i;

function isTrivialPreference(text: string): string | null {
  for (const rx of BLOCKLIST_GENERIC_PREFERENCES) {
    if (rx.test(text)) return `generic:${rx.source}`;
  }
  // very short generic like "I like lists" / "I like counting"
  if (/^i\s+like\s+(lists?|counting)\.?$/i.test(text.trim()))
    return "generic:low_specificity";
  return null;
}

// Canonicalization utilities
function canonicalizeName(content: string): {
  content: string;
  category?: ExtractionCandidate["category"];
  boosted?: boolean;
} | null {
  // Match variants: My name is X. / I'm X / I am X / This is X (less strict) – single or double token name
  const match = content
    .trim()
    .replace(/^[•\-]\s*/, "")
    .match(
      /\b(?:my name is|i am|i'm)\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)(?:[\.\!\s]|$)/i
    );
  if (!match) return null;
  const rawName = match[1].trim();
  // Basic guard against obviously non-names (all caps or contains digits)
  if (/\d/.test(rawName)) return null;
  const canonical = `The user's name is ${rawName}.`;
  return { content: canonical, category: "fact", boosted: true };
}

function canonicalizePreference(content: string): {
  content: string;
  category?: ExtractionCandidate["category"];
  boosted?: boolean;
} | null {
  // Detect explicit favorite food / like / love statements
  // Examples: "Paneer Butter Masala is my favorite food", "I love sushi", "My favorite food is pizza."
  const normalized = content.trim().replace(/^[•\-]\s*/, "");
  // Pattern 1: X is my favorite food
  let m = normalized.match(/^(.+?)\s+is\s+my\s+favorite\s+food\.?$/i);
  if (m) {
    const item = m[1].trim();
    if (item.length > 2 && item.length < 80) {
      return {
        content: `The user's favorite food is ${item}.`,
        category: "preference",
        boosted: true,
      };
    }
  }
  // Pattern 2: My favorite food is X
  m = normalized.match(/^my\s+favorite\s+food\s+is\s+(.+?)\.?$/i);
  if (m) {
    const item = m[1].trim();
    if (item.length > 2 && item.length < 80) {
      return {
        content: `The user's favorite food is ${item}.`,
        category: "preference",
        boosted: true,
      };
    }
  }
  // Pattern 3: I (really)? (like|love|enjoy) X
  m = normalized.match(/^i\s+(?:really\s+)?(?:like|love|enjoy)\s+(.+?)\.?$/i);
  if (m) {
    const item = m[1].trim();
    if (item.length > 2 && item.length < 80) {
      return {
        content: `The user likes ${item}.`,
        category: "preference",
        boosted: true,
      };
    }
  }
  return null;
}

// Simple hash (djb2) for dedupe keys
function hashContent(s: string): string {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = (h * 33) ^ s.charCodeAt(i);
  return (h >>> 0).toString(36);
}

function inferCategory(
  text: string,
  provided?: string
): ExtractionCandidate["category"] {
  if (provided && ["preference", "fact", "habit", "note"].includes(provided))
    return provided as any;
  const t = text.toLowerCase();
  if (/\b(prefer|like|love|enjoy|favourite|favorite)\b/.test(t))
    return "preference";
  if (
    /\b(work as|i am a|i'm a|i live|i reside|i study|i (?:am|was) born)\b/.test(
      t
    )
  )
    return "fact";
  if (/\b(usually|often|tend to|every (day|morning|night)|each day)\b/.test(t))
    return "habit";
  return "note";
}

function passesHeuristics(c: ExtractionCandidate): boolean {
  const txt = c.content.trim();
  if (txt.length < 12) {
    c._rejectionReason = "too_short";
    return false;
  }
  if (txt.length > 180) {
    c._rejectionReason = "too_long";
    return false;
  }
  if (/\?$/.test(txt)) {
    c._rejectionReason = "question";
    return false;
  }
  if (
    /\b(today|right now|currently|this week|later today)\b/i.test(txt) &&
    !/usually|often|tend to/.test(txt)
  ) {
    c._rejectionReason = "ephemeral";
    return false;
  }
  if (!/(\bi\b|\bmy\b|\bmine\b|\bwe\b)/i.test(txt)) {
    c._rejectionReason = "no_first_person";
    return false;
  }
  return true;
}

function normalizeJSON(raw: string): string {
  // Remove markdown fences/backticks and trailing commas
  let cleaned = raw.trim();
  cleaned = cleaned.replace(/^```(json)?/i, "").replace(/```$/i, "");
  cleaned = cleaned.replace(/,(\s*[\]\}])/g, "$1");
  return cleaned;
}

async function parseExtractionJSON(
  raw: string
): Promise<ExtractionCandidate[]> {
  const cleaned = normalizeJSON(raw);
  try {
    const parsed = JSON.parse(cleaned);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map((p) => ({
        content: String(p.content || "").trim(),
        category: inferCategory(String(p.content || ""), p.category),
        confidence: typeof p.confidence === "number" ? p.confidence : 0.5,
        originalRaw: String(p.content || "").trim(),
      }))
      .filter((c) => c.content);
  } catch (e) {
    return [];
  }
}

export async function extractInlinePersonalMemories(
  env: CloudflareBindings,
  userId: string,
  threadId: string,
  interactions: Interaction[],
  modelOverride?: string
) {
  const debug = !!env.MEMORY_EXTRACTION_DEBUG;

  console.log("▶ inlineMemoryExtraction:start", {
    userId,
    threadId,
    interactionsCount: interactions?.length || 0,
  });

  if (!env.GEMINI_API_KEY) {
    console.log("🔕 inlineMemoryExtraction:disabled_missing_api_key", {
      userId,
    });
    return;
  }

  // Get daily cap
  const cap = parseInt(env.MEMORY_DAILY_CAP || "40", 10) || 40;
  const todayKey = new Date().toISOString().slice(0, 10); // YYYY-MM-DD
  const kv = env.USAGE_KV || env.KV;
  let used = 0;
  if (kv) {
    const existing = await kv.get(`mem:cap:${userId}:${todayKey}`);
    used = existing ? parseInt(existing, 10) || 0 : 0;
    if (used >= cap) {
      console.log("🛑 inlineMemoryExtraction:cap_reached", {
        userId,
        used,
        cap,
      });
      return;
    }
  }

  // Focus on last few user messages only
  const recentUserMessages = interactions
    .filter((i) => i.role === "user")
    .slice(-6)
    .map((i) => i.content.trim())
    .filter(Boolean);
  if (recentUserMessages.length === 0) {
    console.log("ℹ️ inlineMemoryExtraction:no_user_messages", {
      userId,
      threadId,
    });
    return;
  }

  const concatenated = recentUserMessages.join("\n").slice(0, 1500);

  const prompt = `Extract durable, explicit personal memories from ONLY the USER messages below.\nReturn JSON array: [{"content":"string","category":"preference|fact|habit|note","confidence":0-1}]\nSTRICT RULES:\n- ONLY include explicit first-person statements (e.g. 'I like X', 'My favorite food is Y', 'I live in Z').\n- DO NOT infer meta-preferences from request style (e.g. asking for many lists, counts, enumerations).\n- DO NOT store generic behaviors like 'The user likes lists', 'The user likes counting', 'The user likes lists of animals'.\n- Exclude questions, commands, speculative or ephemeral states (today, right now).\n- Max 5 items. Keep each under 160 chars.\n\nUSER_MESSAGES:\n${concatenated}\n\nJSON:`;

  const model =
    modelOverride || env.MEMORY_EXTRACTION_MODEL || "gemini-2.0-flash-lite";

  let response: string = "";
  try {
    const result = await generateText(env, prompt, model, { temperature: 0 });
    response = result.text || "";
  } catch (e) {
    console.warn("inlineMemoryExtraction:model_error", e);
    return;
  }

  if (!response.trim()) {
    console.log("ℹ️ inlineMemoryExtraction:empty_model_response", {
      userId,
      threadId,
    });
  }
  const parsed = await parseExtractionJSON(response);
  const filtered: ExtractionCandidate[] = [];
  for (const cand of parsed) {
    // Confidence filter
    if (cand.confidence < 0.75) {
      cand._rejectionReason = "low_confidence";
      if (debug) console.log("mem.reject", cand);
      continue;
    }
    if (!passesHeuristics(cand)) {
      if (debug) console.log("mem.reject", cand);
      continue;
    }
    // Preference-specific gating
    if (cand.category === "preference") {
      // Block trivial / meta preferences
      const trivial = isTrivialPreference(cand.content);
      if (trivial) {
        cand._rejectionReason = trivial;
        if (debug) console.log("mem.reject", cand);
        continue;
      }
      // Ensure explicit source phrase exists in recent user messages
      const sourceHit = recentUserMessages.some((m) =>
        EXPLICIT_PREFERENCE_REGEX.test(m)
      );
      if (!sourceHit) {
        cand._rejectionReason = "no_explicit_preference_source";
        if (debug) console.log("mem.reject", cand);
        continue;
      } else {
        cand.sourceMatched = true;
      }
    }
    // Canonicalization (names, food prefs)
    const canonName = canonicalizeName(cand.content);
    const canonPref = !canonName ? canonicalizePreference(cand.content) : null;
    if (canonName) {
      cand.content = canonName.content;
      cand.category = canonName.category || cand.category;
      if (canonName.boosted) cand.confidence = Math.max(cand.confidence, 0.95);
    } else if (canonPref) {
      cand.content = canonPref.content;
      cand.category = canonPref.category || cand.category;
      if (canonPref.boosted) cand.confidence = Math.max(cand.confidence, 0.9);
    }
    filtered.push(cand);
    if (filtered.length >= 5) break;
  }

  // Fallback heuristic: if no candidates, detect explicit name or preference statements
  if (filtered.length === 0) {
    const reversed = recentUserMessages.slice().reverse();
    for (const msg of reversed) {
      const cn = canonicalizeName(msg);
      if (cn) {
        filtered.push({
          content: cn.content,
          category: cn.category || "fact",
          confidence: cn.boosted ? 0.95 : 0.85,
        });
        break;
      }
      const cp = canonicalizePreference(msg);
      if (cp) {
        filtered.push({
          content: cp.content,
          category: cp.category || "preference",
          confidence: cp.boosted ? 0.9 : 0.85,
        });
        break;
      }
    }
  }

  if (filtered.length === 0) {
    console.log("ℹ️ inlineMemoryExtraction:no_candidates_after_filters", {
      userId,
      threadId,
      parsedCount: parsed.length,
      modelChars: response.length,
    });
    return;
  }
  const candidates = filtered;
  if (debug) {
    console.log("🔍 inlineMemoryExtraction:candidates", {
      userId,
      threadId,
      count: candidates.length,
      candidates,
      recentSample: recentUserMessages.slice(-2),
    });
  }

  // Fetch existing recent personal memories for similarity (best effort)
  // We'll pull via direct REST (simplified approach); reuse retrieveContext would be overkill.
  // For now skip DB roundtrip; rely on savePersonalMemory internal similarity merge.

  let saved = 0;
  for (const cand of candidates) {
    if (kv && used + saved >= cap) break;
    const hash = hashContent(cand.content.toLowerCase());
    if (kv) {
      const seen = await kv.get(`mem:seen:${userId}:${hash}`);
      if (seen) continue; // already processed identical
    }
    try {
      await savePersonalMemory(env, userId, cand.content, cand.category);
      saved += 1;
      if (kv) {
        await kv.put(`mem:seen:${userId}:${hash}`, "1", {
          expirationTtl: 60 * 60 * 24,
        });
      }
    } catch (e) {
      console.warn("Failed to save personal memory", e);
    }
  }

  if (saved > 0 && kv) {
    await kv.put(`mem:cap:${userId}:${todayKey}`, String(used + saved), {
      expirationTtl: 60 * 60 * 26,
    });
    console.log("💾 inlineMemoryExtraction:saved", {
      userId,
      added: saved,
      totalToday: used + saved,
      threadId,
    });
  } else if (debug) {
    console.log("ℹ️ inlineMemoryExtraction:saved_none", {
      userId,
      threadId,
      attempted: candidates.length,
    });
  }

  console.log("⏹ inlineMemoryExtraction:end", { userId, threadId });
}
