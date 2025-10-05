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

function hasCandidateContent(
  candidates: ExtractionCandidate[],
  content: string
): boolean {
  const normalized = content.trim().toLowerCase();
  if (!normalized) return false;
  return candidates.some(
    (item) => item.content.trim().toLowerCase() === normalized
  );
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
const NAME_STOPWORDS = new Set(
  [
    "also",
    "too",
    "either",
    "learning",
    "studying",
    "coding",
    "programming",
    "javascript",
    "typescript",
    "python",
    "java",
    "golang",
    "rust",
    "swift",
    "kotlin",
    "php",
    "html",
    "css",
    "engineer",
    "developer",
    "student",
    "teacher",
    "working",
    "living",
    "reading",
    "watching",
    "listening",
    "giving",
    "sharing",
    "telling",
    "talking",
    "speaking",
    "writing",
    "typing",
    "feeling",
    "thinking",
    "current",
    "present",
    "website",
    "page",
    "url",
    "site",
  ].map((w) => w.toLowerCase())
);

const NAME_BAD_SUFFIXES = [
  "tion",
  "ment",
  "ness",
  "ship",
  "ware",
  "script",
  "site",
  "page",
  "code",
  "http",
  "https",
  "com",
  "org",
  "net",
  "edu",
  "bot",
  "app",
  "dev",
  "json",
  "sql",
  "pdf",
];

function escapeRegExp(input: string): string {
  return input.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function sanitizeNameCandidate(raw: string): string | null {
  const cleaned = raw.trim().replace(/[.!?]+$/g, "");
  if (!cleaned) return null;
  const parts = cleaned.split(/\s+/);
  if (parts.length === 0 || parts.length > 3) return null;

  const normalizedParts: string[] = [];
  for (const part of parts) {
    const trimmed = part.replace(/^[•\-]/, "");
    if (!trimmed) return null;
    if (/[^A-Za-z'’-]/.test(trimmed)) return null;

    const lower = trimmed.toLowerCase();
    if (NAME_STOPWORDS.has(lower)) return null;
    if (NAME_BAD_SUFFIXES.some((suffix) => lower.endsWith(suffix))) return null;
    if (lower.length < 2) return null;

    const normalized = trimmed
      .toLowerCase()
      .replace(
        /(^|['’\-])([a-z])/g,
        (_match, prefix: string, letter: string) =>
          `${prefix}${letter.toUpperCase()}`
      );

    normalizedParts.push(normalized);
  }

  return normalizedParts.join(" ");
}

function hasSupportingNameStatement(
  name: string,
  messages?: string[]
): boolean {
  if (!messages || messages.length === 0) return false;
  const escaped = escapeRegExp(name);
  const directPatterns = [
    new RegExp(`\\bmy name is\\s+${escaped}(?:[\\s,.!?]|$)`, "i"),
    new RegExp(`\\bcall me\\s+${escaped}(?:[\\s,.!?]|$)`, "i"),
    new RegExp(`\\b(i go by|people call me)\\s+${escaped}(?:[\\s,.!?]|$)`, "i"),
  ];
  const iamPattern = new RegExp(
    `\\b(i am|i'm)\\s+${escaped}(?:[\\s,.!?]|$)`,
    "i"
  );

  for (const raw of messages) {
    if (!raw) continue;
    const msg = raw.trim();
    if (!msg) continue;
    for (const pattern of directPatterns) {
      if (pattern.test(msg)) return true;
    }
    if (iamPattern.test(msg)) return true;
  }

  return false;
}

function canonicalizeName(
  content: string,
  messages?: string[]
): {
  content: string;
  category?: ExtractionCandidate["category"];
  boosted?: boolean;
} | null {
  const normalized = content.trim().replace(/^[•\-]\s*/, "");

  // Skip questions entirely - they should never be name extractions
  if (/\?/.test(normalized)) return null;

  // Skip if contains interrogative words that indicate questions
  if (/\b(what|where|when|why|how|which|who)\b/i.test(normalized)) return null;

  // Enhanced patterns for name detection - more flexible but still safe
  const patterns = [
    /\b(?:my name is|i am|i'm|call me)\s+([A-Za-z][A-Za-z'’\-]*(?:\s+[A-Za-z][A-Za-z'’\-]*){0,2})(?:[\.\!\s]|$)/i,
    /\buser'?s?\s+name\s+is\s+([A-Za-z][A-Za-z'’\-]*(?:\s+[A-Za-z][A-Za-z'’\-]*){0,2})/i,
    /\b(?:i go by|people call me|everyone calls me)\s+([A-Za-z][A-Za-z'’\-]*(?:\s+[A-Za-z][A-Za-z'’\-]*)?)/i,
  ];

  let match = null;
  for (const pattern of patterns) {
    match = normalized.match(pattern);
    if (match) break;
  }

  if (!match) return null;
  const rawName = match[1].trim();

  const sanitized = sanitizeNameCandidate(rawName);
  if (!sanitized) return null;

  const contextMessages = Array.from(
    new Set((messages || []).map((m) => m.trim()).filter(Boolean))
  );

  if (!hasSupportingNameStatement(sanitized, contextMessages)) return null;

  // Enhanced validation for actual names
  // Reject if contains digits, common prepositions, question words, or locations
  if (/\d/.test(rawName)) return null;
  if (
    /\b(on|in|at|from|to|with|by|for|of|about|over|under|through|during|before|after|which|what|where|when|why|how|page|url|website|site|going|coming|looking|searching)\b/i.test(
      rawName
    )
  )
    return null;

  // Name should be reasonable length (2-30 chars) and contain at least one letter
  if (
    sanitized.length < 2 ||
    sanitized.length > 40 ||
    !/[a-zA-Z]/.test(sanitized)
  )
    return null;

  // Additional check: ensure the context makes sense as a name declaration
  // Skip if the full sentence structure suggests a question or location reference
  if (
    /\b(am|are|is)\s+(on|in|at|from|to|with|going|coming|looking|searching)\b/i.test(
      normalized
    )
  )
    return null;

  const canonical = `The user's name is ${sanitized}.`;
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

// Memory cue detection
const MEMORY_CUE_REGEX =
  /\b(remember(?:\s+(?:this|that|it))?|keep(?:\s+this)?\s+in\s+mind|note\s+(?:this|that)?|note\s+to\s+self|don't\s+forget|save\s+(?:this|it)|store\s+(?:this|it))\b/i;

const MEMORY_CUE_REMOVAL_REGEX =
  /\b(?:please\s+)?(?:remember(?:\s+(?:to|this|that|it))?|keep(?:\s+this)?\s+in\s+mind|note\s+(?:this|that)?|note\s+to\s+self|don't\s+forget|save\s+(?:this|it)|store\s+(?:this|it))\b/gi;

const MEMORY_SIGNAL_REGEX =
  /\b(i\s+am|i'm|my\s+name\s+is|call\s+me|i\s+(?:really\s+)?(?:like|love|enjoy|prefer)|favorite|favourite|i\s+usually|i\s+always|i\s+plan\s+to|i'm\s+planning|planning\s+to|i\s+work|i\s+live|i\s+study|i\s+have|i\s+want\s+to|i\s+need\s+to)\b/i;

const FIRST_PERSON_REGEX =
  /\b(i|i'm|i’ve|i'd|i’ll|my|mine|me|we|we're|our|ours)\b/i;

const META_MEMORY_REGEX =
  /\b(?:giving|sharing|telling|talking|speaking|writing|typing|explaining)\b[^.]*\babout\s+my\s*self\b/i;

const ABOUT_ME_LEAD_REGEX =
  /^(?:this|here|it's|it is)\s+(?:is\s+)?(?:about|regarding)\s+(?:me|myself)\b/i;

const DIRECTIVE_ONLY_REGEX =
  /\b(?:save|store|remember|keep)\b[^.]{0,40}\b(?:this|that|it)\b/i;

const THIRD_PERSON_TO_FIRST_PERSON = [
  { pattern: /^(?:he|she)\s+is\b/i, replacement: "I am" },
  { pattern: /^(?:he|she)\s+was\b/i, replacement: "I was" },
  { pattern: /^(?:he|she)\s+has\b/i, replacement: "I have" },
  { pattern: /^(?:he|she)\s+will\b/i, replacement: "I will" },
  { pattern: /^(?:he|she)\s+can\b/i, replacement: "I can" },
  { pattern: /^(?:he|she)\s+does\b/i, replacement: "I do" },
  { pattern: /^(?:he|she)\s+likes\b/i, replacement: "I like" },
  { pattern: /^(?:he|she)\s+loves\b/i, replacement: "I love" },
  { pattern: /^(?:he|she)\s+enjoys\b/i, replacement: "I enjoy" },
  { pattern: /^(?:he|she)\s+supports\b/i, replacement: "I support" },
  { pattern: /^(?:he|she)\s+plans\b/i, replacement: "I plan" },
  { pattern: /^(?:he|she)\s+is\s+planning\b/i, replacement: "I am planning" },
  { pattern: /^(?:he|she)\s+works\b/i, replacement: "I work" },
  { pattern: /^(?:he|she)\s+runs\b/i, replacement: "I run" },
  { pattern: /^(?:he|she)\s+builds\b/i, replacement: "I build" },
  { pattern: /^(?:he|she)\s+is\s+building\b/i, replacement: "I am building" },
];

const GENERAL_FIRST_PERSON_REWRITES: Array<{
  pattern: RegExp;
  replacement: string;
}> = [
  { pattern: /^i\s+am\s+using\b/i, replacement: "The user is using" },
  { pattern: /^i'm\s+using\b/i, replacement: "The user is using" },
  { pattern: /^i\s+am\s+working\b/i, replacement: "The user is working" },
  { pattern: /^i'm\s+working\b/i, replacement: "The user is working" },
  { pattern: /^i\s+am\s+learning\b/i, replacement: "The user is learning" },
  { pattern: /^i'm\s+learning\b/i, replacement: "The user is learning" },
  { pattern: /^i\s+am\s+based\b/i, replacement: "The user is based" },
  { pattern: /^i'm\s+based\b/i, replacement: "The user is based" },
  { pattern: /^i\s+am\s+from\b/i, replacement: "The user is from" },
  { pattern: /^i'm\s+from\b/i, replacement: "The user is from" },
  { pattern: /^i\s+am\s+in\b/i, replacement: "The user is in" },
  { pattern: /^i'm\s+in\b/i, replacement: "The user is in" },
  { pattern: /^i\s+am\s+part\s+of\b/i, replacement: "The user is part of" },
  { pattern: /^i\s+use\b/i, replacement: "The user uses" },
  { pattern: /^i\s+build\b/i, replacement: "The user builds" },
  { pattern: /^i\s+run\b/i, replacement: "The user runs" },
  { pattern: /^i\s+work\b/i, replacement: "The user works" },
  { pattern: /^i\s+study\b/i, replacement: "The user studies" },
  { pattern: /^i\s+live\b/i, replacement: "The user lives" },
  { pattern: /^i\s+reside\b/i, replacement: "The user resides" },
  { pattern: /^i\s+grew\s+up\b/i, replacement: "The user grew up" },
  { pattern: /^i\s+have\b/i, replacement: "The user has" },
  { pattern: /^i\s+own\b/i, replacement: "The user owns" },
  { pattern: /^i\s+prefer\b/i, replacement: "The user prefers" },
  { pattern: /^i\s+plan\b/i, replacement: "The user plans" },
  { pattern: /^i\s+am\s+planning\b/i, replacement: "The user is planning" },
  { pattern: /^i\s+love\b/i, replacement: "The user loves" },
  { pattern: /^i\s+enjoy\b/i, replacement: "The user enjoys" },
  { pattern: /^i\s+need\b/i, replacement: "The user needs" },
  { pattern: /^i\s+want\b/i, replacement: "The user wants" },
  {
    pattern: /^i\s+currently\s+use\b/i,
    replacement: "The user currently uses",
  },
  {
    pattern: /^i\s+currently\s+work\b/i,
    replacement: "The user currently works",
  },
  {
    pattern: /^i\s+currently\s+live\b/i,
    replacement: "The user currently lives",
  },
  { pattern: /^i’m\s+using\b/i, replacement: "The user is using" },
  { pattern: /^i’m\s+based\b/i, replacement: "The user is based" },
  { pattern: /^i’m\s+from\b/i, replacement: "The user is from" },
  { pattern: /^i’m\s+in\b/i, replacement: "The user is in" },
  { pattern: /^i’m\s+working\b/i, replacement: "The user is working" },
  { pattern: /^i’m\s+learning\b/i, replacement: "The user is learning" },
  { pattern: /^i’m\s+planning\b/i, replacement: "The user is planning" },
  { pattern: /^i’m\s+studying\b/i, replacement: "The user is studying" },
  { pattern: /^i’m\s+living\b/i, replacement: "The user is living" },
  { pattern: /^i’m\s+using\b/i, replacement: "The user is using" },
  { pattern: /^i\s+am\b/i, replacement: "The user is" },
  { pattern: /^i'm\b/i, replacement: "The user is" },
  { pattern: /^i’m\b/i, replacement: "The user is" },
];

const POSSESSIVE_FIRST_PERSON_REWRITES: Array<{
  pattern: RegExp;
  replacement: string;
}> = [
  { pattern: /^my\s+/i, replacement: "The user's " },
  { pattern: /^mine\b/i, replacement: "The user's" },
];

const TECH_MAPPINGS: Array<{ pattern: RegExp; replacement: string }> = [
  { pattern: /\bnext\s?js\b/gi, replacement: "Next.js" },
  { pattern: /\breact\b/gi, replacement: "React" },
  { pattern: /\bnode\.?js\b/gi, replacement: "Node.js" },
  { pattern: /\btypescript\b/gi, replacement: "TypeScript" },
  { pattern: /\bjavascript\b/gi, replacement: "JavaScript" },
  { pattern: /\bpython\b/gi, replacement: "Python" },
  { pattern: /\bgolang\b/gi, replacement: "Go" },
];

function shouldProcessMessageForHeuristics(message: string): boolean {
  return MEMORY_CUE_REGEX.test(message) || MEMORY_SIGNAL_REGEX.test(message);
}

function stripMemoryCuePhrases(message: string): string {
  return message
    .replace(MEMORY_CUE_REMOVAL_REGEX, " ")
    .replace(/\b(?:please|kindly)\b/gi, " ")
    .replace(/\b(?:thanks|thank you)\b/gi, " ")
    .replace(/\bmy\s+self\b/gi, "myself")
    .replace(/\s+/g, " ")
    .trim();
}

function splitOnConnectors(segment: string): string[] {
  const outputs: string[] = [];
  let lastIndex = 0;
  const regex = /\s+(and|but|also|plus|&)\s+/gi;
  let match: RegExpExecArray | null;

  while ((match = regex.exec(segment))) {
    const right = segment.slice(match.index + match[0].length);
    if (FIRST_PERSON_REGEX.test(right)) {
      const left = segment.slice(lastIndex, match.index).trim();
      if (left) outputs.push(left);
      lastIndex = match.index + match[0].length;
    }
  }

  const tail = segment.slice(lastIndex).trim();
  if (outputs.length === 0) return [segment.trim()];
  if (tail) outputs.push(tail);
  return outputs;
}

function splitClausesForMemory(message: string): string[] {
  const primary = message
    .split(/[.!?]+/)
    .map((seg) => seg.trim())
    .filter(Boolean);

  const clauses: string[] = [];
  for (const part of primary) {
    const subSegments = part.split(/[;,]\s+/);
    for (const sub of subSegments) {
      const pieces = splitOnConnectors(sub);
      for (const piece of pieces) {
        const trimmed = piece.trim();
        if (trimmed) clauses.push(trimmed);
      }
    }
  }
  return clauses;
}

function extractSelfNames(messages: string[]): string[] {
  const names = new Set<string>();
  const basePatterns = [
    /\bmy name is\s+([A-Za-z][A-Za-z'’\-]*(?:\s+[A-Za-z][A-Za-z'’\-]*){0,2})/gi,
    /\bi am\s+([A-Za-z][A-Za-z'’\-]*(?:\s+[A-Za-z][A-Za-z'’\-]*){0,2})/gi,
    /\bi'm\s+([A-Za-z][A-Za-z'’\-]*(?:\s+[A-Za-z][A-Za-z'’\-]*){0,2})/gi,
    /\bcall me\s+([A-Za-z][A-Za-z'’\-]*(?:\s+[A-Za-z][A-Za-z'’\-]*){0,2})/gi,
    /\bthis is\s+([A-Za-z][A-Za-z'’\-]*(?:\s+[A-Za-z][A-Za-z'’\-]*){0,2})/gi,
  ];

  for (const raw of messages) {
    if (!raw) continue;
    for (const pattern of basePatterns) {
      pattern.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = pattern.exec(raw))) {
        const candidate = sanitizeNameCandidate(match[1]);
        if (candidate) names.add(candidate);
      }
    }

    if (/(?:about\s+myself|about\s+me|this\s+is\s+about\s+me)/i.test(raw)) {
      const namePattern =
        /([A-Z][A-Za-z'’\-]*(?:\s+[A-Z][A-Za-z'’\-]*){0,2})\s+is\b/g;
      let match: RegExpExecArray | null;
      while ((match = namePattern.exec(raw))) {
        const candidate = sanitizeNameCandidate(match[1]);
        if (candidate) names.add(candidate);
      }
    }
  }

  return Array.from(names).slice(0, 5);
}

type NormalizeClauseContext = {
  sourceMessage: string;
  selfNames: string[];
  hasCue: boolean;
};

function normalizeTechnologyTerms(text: string): string {
  let updated = text;
  for (const mapping of TECH_MAPPINGS) {
    updated = updated.replace(mapping.pattern, mapping.replacement);
  }
  updated = updated.replace(
    /\b(using|build(?:ing)?|built|work(?:ing)?|works|run(?:ning)?|running)\s+next\b(?!\s+(?:week|month|year|time|day))/gi,
    (match) => match.replace(/next/gi, "Next.js")
  );
  return updated;
}

function finalizeSentence(text: string): string {
  let output = text.trim().replace(/\s+/g, " ");
  if (!output) return "";
  output = output.replace(
    /^the user/i,
    (match) => match.charAt(0).toUpperCase() + match.slice(1)
  );
  output = output.replace(/^user\b/i, "The user");
  if (!/[.!?]$/.test(output)) {
    output += ".";
  }
  if (/^[a-z]/.test(output)) {
    output = output.charAt(0).toUpperCase() + output.slice(1);
  }
  return output;
}

function canonicalizeGeneralStatement(
  content: string,
  category: ExtractionCandidate["category"]
): {
  content: string;
  category?: ExtractionCandidate["category"];
  boosted?: boolean;
} | null {
  const normalized = content.trim().replace(/^[•\-]\s*/, "");
  if (!normalized) return null;
  if (/\?/.test(normalized)) return null;

  const startsFirstPerson =
    /^i\b/i.test(normalized) ||
    /^i'm\b/i.test(normalized) ||
    /^i’m\b/i.test(normalized);
  const startsPossessive =
    /^my\b/i.test(normalized) || /^mine\b/i.test(normalized);
  if (!startsFirstPerson && !startsPossessive) return null;

  let rewritten = normalized;

  for (const rewrite of GENERAL_FIRST_PERSON_REWRITES) {
    if (rewrite.pattern.test(rewritten)) {
      rewritten = rewritten.replace(rewrite.pattern, rewrite.replacement);
      break;
    }
  }

  for (const rewrite of POSSESSIVE_FIRST_PERSON_REWRITES) {
    if (rewrite.pattern.test(rewritten)) {
      rewritten = rewritten.replace(rewrite.pattern, rewrite.replacement);
      break;
    }
  }

  if (!/^the user\b/i.test(rewritten)) {
    if (startsFirstPerson) {
      rewritten = rewritten.replace(/^i\s+/i, "The user ");
    } else if (startsPossessive) {
      rewritten = `The user's ${rewritten.replace(/^my\s+/i, "")}`;
    }
  }

  rewritten = normalizeTechnologyTerms(rewritten);
  rewritten = rewritten.replace(/\s+/g, " ").trim();

  if (!/^the user\b/i.test(rewritten)) {
    return null;
  }

  const sentence = finalizeSentence(rewritten);
  if (!sentence) return null;

  const canonicalCategory = category === "note" ? "fact" : category;

  return { content: sentence, category: canonicalCategory, boosted: true };
}

function sanitizeLocation(raw: string): string | null {
  let cleaned = raw
    .replace(/[,.;!?]+$/g, "")
    .replace(
      /\b(currently|right now|today|tonight|this\s+(?:week|month|year))\b.*$/i,
      ""
    )
    .trim();

  if (!cleaned) return null;
  if (cleaned.length < 2 || cleaned.length > 80) return null;
  if (!/[A-Za-z]/.test(cleaned)) return null;
  cleaned = cleaned.replace(/\s+/g, " ");
  return cleaned;
}

function canonicalizeLocation(content: string): {
  content: string;
  category?: ExtractionCandidate["category"];
  boosted?: boolean;
} | null {
  const normalized = content.trim().replace(/^[•\-]\s*/, "");
  if (!normalized) return null;

  const patterns: Array<{
    regex: RegExp;
    formatter: (loc: string) => string;
  }> = [
    {
      regex: /\bi\s*(?:am|['’]m)?\s*from\s+([^.,!?]+)/i,
      formatter: (loc) => `The user is from ${loc}.`,
    },
    {
      regex: /\bi\s*(?:am|['’]m)?\s*based\s+(?:in|out\s+of)\s+([^.,!?]+)/i,
      formatter: (loc) => `The user is based in ${loc}.`,
    },
    {
      regex: /\bi\s*(?:am|['’]m)?\s*living\s+in\s+([^.,!?]+)/i,
      formatter: (loc) => `The user is living in ${loc}.`,
    },
    {
      regex: /\bi\s*live\s+in\s+([^.,!?]+)/i,
      formatter: (loc) => `The user lives in ${loc}.`,
    },
    {
      regex: /\bi\s*grew\s+up\s+in\s+([^.,!?]+)/i,
      formatter: (loc) => `The user grew up in ${loc}.`,
    },
    {
      regex: /\bi\s*(?:am|['’]m)?\s*in\s+([^.,!?]+)/i,
      formatter: (loc) => `The user is in ${loc}.`,
    },
  ];

  for (const { regex, formatter } of patterns) {
    const match = normalized.match(regex);
    if (match) {
      const sanitized = sanitizeLocation(match[1]);
      if (sanitized) {
        const sentence = finalizeSentence(formatter(sanitized));
        return {
          content: sentence,
          category: "fact",
          boosted: true,
        };
      }
    }
  }

  // Handle trailing "from LOCATION" when combined with name statements ("I am Aditya from India")
  const fromLoose = normalized.match(/\bfrom\s+([^.,!?]+)/i);
  if (fromLoose && /\bi\s/.test(normalized)) {
    const sanitized = sanitizeLocation(fromLoose[1]);
    if (sanitized) {
      return {
        content: finalizeSentence(`The user is from ${sanitized}`),
        category: "fact",
        boosted: true,
      };
    }
  }

  return null;
}

function isMetaMemoryStatement(text: string): boolean {
  const normalized = text.toLowerCase();
  if (META_MEMORY_REGEX.test(normalized)) return true;
  if (ABOUT_ME_LEAD_REGEX.test(normalized)) return true;
  if (
    /^i am (?:just\s+)?(?:sharing|giving|telling|talking|speaking)\b.*\babout myself\b/.test(
      normalized
    )
  )
    return true;
  if (
    /^i'm (?:just\s+)?(?:sharing|giving|telling|talking|speaking)\b.*\babout myself\b/.test(
      normalized
    )
  )
    return true;
  if (
    /^this is (?:just\s+)?(?:about|regarding)\s+(?:me|myself)\b/.test(
      normalized
    )
  )
    return true;
  return false;
}

function maybeConvertNamedSelfReference(
  text: string,
  context: NormalizeClauseContext
): string {
  const leadingNameMatch = text.match(
    /^[A-Za-z][A-Za-z'’\-]*(?:\s+[A-Za-z][A-Za-z'’\-]*){0,2}\b/
  );
  if (!leadingNameMatch) return text;
  const sanitized = sanitizeNameCandidate(leadingNameMatch[0]);
  if (!sanitized) return text;

  const selfFocus =
    context.selfNames.some(
      (n) => n.toLowerCase() === sanitized.toLowerCase()
    ) ||
    /(?:about\s+myself|about\s+me|this\s+is\s+about\s+me)/i.test(
      context.sourceMessage
    );

  if (!selfFocus) return text;

  const escaped = escapeRegExp(leadingNameMatch[0]);
  const replacements = [
    { pattern: new RegExp(`^${escaped}\s+is\b`, "i"), replacement: "I am" },
    { pattern: new RegExp(`^${escaped}\s+was\b`, "i"), replacement: "I was" },
    { pattern: new RegExp(`^${escaped}\s+has\b`, "i"), replacement: "I have" },
    { pattern: new RegExp(`^${escaped}\s+will\b`, "i"), replacement: "I will" },
    { pattern: new RegExp(`^${escaped}\s+had\b`, "i"), replacement: "I had" },
    { pattern: new RegExp(`^${escaped}\s+can\b`, "i"), replacement: "I can" },
    { pattern: new RegExp(`^${escaped}\s+runs\b`, "i"), replacement: "I run" },
    { pattern: new RegExp(`^${escaped}\s+owns\b`, "i"), replacement: "I own" },
    {
      pattern: new RegExp(`^${escaped}\s+builds\b`, "i"),
      replacement: "I build",
    },
    {
      pattern: new RegExp(`^${escaped}\s+is\s+building\b`, "i"),
      replacement: "I am building",
    },
    {
      pattern: new RegExp(`^${escaped}\s+is\s+using\b`, "i"),
      replacement: "I am using",
    },
    { pattern: new RegExp(`^${escaped}\s+uses\b`, "i"), replacement: "I use" },
    {
      pattern: new RegExp(`^${escaped}\s+supports\b`, "i"),
      replacement: "I support",
    },
  ];

  for (const { pattern, replacement } of replacements) {
    if (pattern.test(text)) {
      return text.replace(pattern, replacement);
    }
  }

  return text.replace(new RegExp(`^${escaped}\b`, "i"), "I");
}

function convertThirdPersonToFirstPerson(
  text: string,
  context: NormalizeClauseContext
): string {
  const firstPersonContext =
    FIRST_PERSON_REGEX.test(context.sourceMessage) ||
    /(?:about\s+myself|about\s+me)/i.test(context.sourceMessage);

  if (!firstPersonContext) return text;

  for (const { pattern, replacement } of THIRD_PERSON_TO_FIRST_PERSON) {
    if (pattern.test(text)) {
      return text.replace(pattern, replacement);
    }
  }

  return text;
}

function normalizeClauseForMemory(
  clause: string,
  context: NormalizeClauseContext
): string | null {
  let text = clause.trim();
  if (!text) return null;
  text = text.replace(/^[•\-]\s*/, "");
  if (!text) return null;

  text = text.replace(/\bmy\s+self\b/gi, "myself");

  if (isMetaMemoryStatement(text)) return null;

  text = maybeConvertNamedSelfReference(text, context);
  text = convertThirdPersonToFirstPerson(text, context);

  if (!FIRST_PERSON_REGEX.test(text)) {
    const lower = text.toLowerCase();
    if (isMetaMemoryStatement(lower)) return null;
    if (DIRECTIVE_ONLY_REGEX.test(lower)) return null;
    if (
      /^(planning|plan|planning on|aiming|hoping|trying|looking|going|starting|working on|preparing|saving up|want|need|intend)\b/.test(
        lower
      )
    ) {
      if (
        /^(planning|planning on|aiming|hoping|trying|looking|going|starting|working on|preparing|saving up)/.test(
          lower
        )
      ) {
        text = `I am ${text}`;
      } else {
        text = `I ${text}`;
      }
    } else if (/^the user\b/i.test(text)) {
      text = text.replace(/^the user\b/i, "I");
    } else {
      return null;
    }
  }

  if (isMetaMemoryStatement(text)) return null;
  if (DIRECTIVE_ONLY_REGEX.test(text.toLowerCase())) return null;

  text = text.replace(/\s+/g, " ").trim();

  if (!/[.!?]$/.test(text)) text += ".";
  if (text.length < 8) return null;

  if (
    /\babout\s+myself\b/i.test(text) &&
    !/\b(?:work|live|study|build|create|love|like|prefer|enjoy|plan|aspire|aim|want|need|have|own|support|run|manage|start)\b/i.test(
      text
    )
  ) {
    return null;
  }

  return text.charAt(0).toUpperCase() + text.slice(1);
}

function deriveHeuristicCandidates(
  messages: string[],
  limit: number,
  existingContents: Set<string>
): ExtractionCandidate[] {
  const results: ExtractionCandidate[] = [];
  if (limit <= 0) return results;

  const seen = new Set<string>([...existingContents]);
  const selfNames = extractSelfNames(messages);
  const reversed = messages.slice().reverse();

  for (const message of reversed) {
    if (results.length >= limit) break;
    if (!shouldProcessMessageForHeuristics(message)) continue;

    const cleaned = stripMemoryCuePhrases(message);
    if (!cleaned) continue;

    const clauses = splitClausesForMemory(cleaned);
    if (clauses.length === 0) continue;

    const hasCue = MEMORY_CUE_REGEX.test(message);

    for (const clause of clauses) {
      if (results.length >= limit) break;
      const normalized = normalizeClauseForMemory(clause, {
        sourceMessage: message,
        selfNames,
        hasCue,
      });
      if (!normalized) continue;

      const candidate: ExtractionCandidate = {
        content: normalized,
        category: inferCategory(normalized),
        confidence: hasCue ? 0.88 : 0.82,
        originalRaw: clause.trim(),
        sourceMatched: hasCue,
      };

      if (!passesHeuristics(candidate)) continue;

      const canonName = canonicalizeName(candidate.content, messages);
      if (canonName) {
        candidate.content = canonName.content;
        candidate.category = canonName.category || candidate.category;
        if (canonName.boosted) {
          candidate.confidence = Math.max(candidate.confidence, 0.95);
        }
      } else {
        const canonPref = canonicalizePreference(candidate.content);
        if (canonPref) {
          candidate.content = canonPref.content;
          candidate.category = canonPref.category || candidate.category;
          if (canonPref.boosted) {
            candidate.confidence = Math.max(candidate.confidence, 0.9);
          }
        }
      }

      const key = candidate.content.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      results.push(candidate);
    }
  }

  return results;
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

  // Enhanced question detection - reject anything that looks like a question
  if (/\?$/.test(txt) || /\b(what|where|when|why|how|which|who)\b/i.test(txt)) {
    c._rejectionReason = "question_or_interrogative";
    return false;
  }

  // Reject fragments that don't make sense as memories
  if (
    /\b(on which|in which|at which|from which|to which|page url|website url)\b/i.test(
      txt
    )
  ) {
    c._rejectionReason = "incomplete_phrase";
    return false;
  }

  if (/\bname\s+is\s+(also|too|either)\b/i.test(txt)) {
    c._rejectionReason = "invalid_name_fragment";
    return false;
  }

  if (/(?:\balso|\btoo|\beither)[\s,]*\.?$/i.test(txt)) {
    c._rejectionReason = "trailing_connector";
    return false;
  }

  // Enhanced nonsensical extraction detection
  if (
    /\b(name is (on|in|at|from|to|with|which|what|where|going|coming|looking))\b/i.test(
      txt
    )
  ) {
    c._rejectionReason = "nonsensical_extraction";
    return false;
  }

  // Reject obviously malformed or incomplete sentences
  if (
    /\b(am on|is on|are on)\s+(which|what|where|how|page|url|site)\b/i.test(txt)
  ) {
    c._rejectionReason = "malformed_sentence";
    return false;
  }

  // Enhanced ephemeral content detection
  if (
    /\b(today|right now|currently|this week|later today|page url|website|site)\b/i.test(
      txt
    ) &&
    !/usually|often|tend to/.test(txt)
  ) {
    c._rejectionReason = "ephemeral";
    return false;
  }

  // Must contain first-person references to be a personal memory
  if (!/(\bi\b|\bmy\b|\bmine\b|\bwe\b)/i.test(txt)) {
    c._rejectionReason = "no_first_person";
    return false;
  }

  // Reject if it's clearly a question disguised as a statement
  if (/\b(which (page|url|site|website))\b/i.test(txt)) {
    c._rejectionReason = "disguised_question";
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

  const prompt = `Extract durable, explicit personal memories from ONLY the USER messages below.
Return JSON array: [{"content":"string","category":"preference|fact|habit|note","confidence":0-1}]

CRITICAL RULES - READ CAREFULLY:
1. ONLY extract explicit first-person statements about the user's personal information
2. NEVER extract questions, interrogatives, or anything ending with "?"
3. NEVER extract incomplete phrases like "name is on which", "am on which", "is on page"
4. NEVER extract temporary states like "I am on page X" or "I am looking at website Y"
5. NEVER extract location queries like "which page", "which url", "which site"
6. If a single message contains multiple distinct facts or preferences, output each as its own JSON entry
7. Treat phrases like "remember", "keep in mind", or "save this" as strong hints the user wants that information stored (still follow durability rules)

EXTRACT ONLY:
- Personal facts: "My name is John", "I live in Seattle", "I work as a teacher"
- Preferences: "I love pizza", "My favorite color is blue" 
- Habits: "I exercise every morning", "I usually drink coffee"
- Stable personal information that would be true tomorrow

DO NOT EXTRACT:
- Questions: "What is my name?", "Where am I?", "I am on which page?"
- Commands: "Show me...", "Tell me..."
- Temporary browsing states: "I am on this page", "I am viewing this site"
- Meta behaviors: "I like lists", "I like counting"
- Incomplete fragments: "name is on", "am on which"
- Anything containing "which", "what", "where", "how", "page url", "website"

VALIDATION: Each extracted memory should make complete sense as a standalone statement about the user's lasting personal information.

USER_MESSAGES:
${concatenated}

JSON:`;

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
    const originalContent = cand.content;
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
    const nameContext = cand.originalRaw
      ? [...recentUserMessages, cand.originalRaw]
      : recentUserMessages;
    const canonName = canonicalizeName(cand.content, nameContext);
    const canonPref = !canonName ? canonicalizePreference(cand.content) : null;
    const canonGeneral =
      !canonName && !canonPref
        ? canonicalizeGeneralStatement(cand.content, cand.category)
        : null;
    if (canonName) {
      cand.content = canonName.content;
      cand.category = canonName.category || cand.category;
      if (canonName.boosted) cand.confidence = Math.max(cand.confidence, 0.95);
    } else if (canonPref) {
      cand.content = canonPref.content;
      cand.category = canonPref.category || cand.category;
      if (canonPref.boosted) cand.confidence = Math.max(cand.confidence, 0.9);
    } else if (canonGeneral) {
      cand.content = canonGeneral.content;
      cand.category = canonGeneral.category || cand.category;
      if (canonGeneral.boosted) {
        cand.confidence = Math.max(cand.confidence, 0.9);
      }
    }
    filtered.push(cand);

    if (filtered.length < 5) {
      const locationSources = [
        cand.originalRaw,
        originalContent,
        cand.content,
      ].filter((src): src is string => typeof src === "string");
      for (const source of locationSources) {
        const canonLoc = canonicalizeLocation(source);
        if (canonLoc && !hasCandidateContent(filtered, canonLoc.content)) {
          filtered.push({
            content: canonLoc.content,
            category: canonLoc.category || "fact",
            confidence: canonLoc.boosted
              ? Math.max(cand.confidence, 0.9)
              : Math.max(cand.confidence, 0.85),
          });
          if (filtered.length >= 5) break;
        }
      }
    }
    if (filtered.length >= 5) break;
  }

  if (filtered.length < 5) {
    const existing = new Set<string>(
      filtered.map((item) => item.content.toLowerCase())
    );
    const heuristicAdds = deriveHeuristicCandidates(
      recentUserMessages,
      5 - filtered.length,
      existing
    );
    for (const extra of heuristicAdds) {
      if (filtered.length >= 5) break;
      const canonName = canonicalizeName(extra.content, recentUserMessages);
      const canonPref = !canonName
        ? canonicalizePreference(extra.content)
        : null;
      const canonGeneral =
        !canonName && !canonPref
          ? canonicalizeGeneralStatement(extra.content, extra.category)
          : null;
      const canonLocation = !canonName
        ? canonicalizeLocation(extra.content)
        : null;
      if (canonName) {
        extra.content = canonName.content;
        extra.category = canonName.category || extra.category;
      } else if (canonPref) {
        extra.content = canonPref.content;
        extra.category = canonPref.category || extra.category;
      } else if (canonGeneral) {
        extra.content = canonGeneral.content;
        extra.category = canonGeneral.category || extra.category;
      } else if (canonLocation) {
        extra.content = canonLocation.content;
        extra.category = canonLocation.category || extra.category;
      }
      filtered.push(extra);
      existing.add(extra.content.toLowerCase());
    }
  }

  // Fallback heuristic: if no candidates, detect explicit name or preference statements
  if (filtered.length === 0) {
    const reversed = recentUserMessages.slice().reverse();
    for (const msg of reversed) {
      const cn = canonicalizeName(msg, recentUserMessages);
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
      const cg = canonicalizeGeneralStatement(msg, "fact");
      if (cg) {
        filtered.push({
          content: cg.content,
          category: cg.category || "fact",
          confidence: cg.boosted ? 0.9 : 0.85,
        });
        break;
      }
      const cl = canonicalizeLocation(msg);
      if (cl) {
        filtered.push({
          content: cl.content,
          category: cl.category || "fact",
          confidence: cl.boosted ? 0.9 : 0.85,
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
      // Infer memory_type based on content and category
      let memoryType:
        | "fact"
        | "preference"
        | "skill"
        | "code_snippet"
        | "website_preference"
        | undefined;
      const contentLower = cand.content.toLowerCase();

      if (cand.category === "preference") {
        // Check if it's a website/app preference
        if (
          /\b(website|site|app|platform|service|tool)\b/i.test(contentLower) ||
          /\b(netflix|amazon|youtube|google|github|stackoverflow|reddit)\b/i.test(
            contentLower
          ) ||
          /\bprefer .+ for\b/i.test(contentLower)
        ) {
          memoryType = "website_preference";
        } else {
          memoryType = "preference";
        }
      } else if (cand.category === "fact") {
        if (
          /\b(code|programming|develop|build|function|class|API)\b/i.test(
            contentLower
          )
        ) {
          memoryType = "code_snippet";
        } else if (
          /\b(know|expert|skilled|experienced)\b/i.test(contentLower)
        ) {
          memoryType = "skill";
        } else {
          memoryType = "fact";
        }
      }

      // Infer importance based on confidence and category
      const importance = Math.max(
        5,
        Math.min(10, Math.round((cand.confidence || 0.8) * 10))
      );

      // Extract tags from content (simple keyword extraction)
      const tags: string[] = [];
      const techKeywords = [
        "javascript",
        "typescript",
        "python",
        "react",
        "nextjs",
        "nodejs",
        "java",
        "golang",
      ];
      const preferenceKeywords = [
        "movies",
        "shopping",
        "music",
        "food",
        "sports",
        "travel",
        "gaming",
      ];
      const allKeywords = [...techKeywords, ...preferenceKeywords];

      for (const keyword of allKeywords) {
        if (new RegExp(`\\b${keyword}\\b`, "i").test(contentLower)) {
          tags.push(keyword.toLowerCase());
        }
      }

      // Detect website mentions and extract URLs
      let relatedUrl: string | undefined;
      const urlMatch = contentLower.match(
        /\b(netflix|amazon|youtube|google|github|stackoverflow|reddit|twitter|linkedin)\b/i
      );
      if (urlMatch) {
        const domain = urlMatch[0].toLowerCase();
        relatedUrl = `https://${domain}.com`;
        if (!tags.includes(domain)) tags.push(domain);
      }

      await savePersonalMemory(env, userId, cand.content, cand.category, {
        memory_type: memoryType,
        source: cand.sourceMatched ? "user_input" : "conversation",
        importance,
        tags: tags.length > 0 ? tags : undefined,
        related_thread_id: threadId,
        related_url: relatedUrl,
        confidence: cand.confidence || 0.8,
      });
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
