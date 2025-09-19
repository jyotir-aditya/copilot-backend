export type DetectedTask =
  | "summarize"
  | "question"
  | "advice"
  | "brainstorm"
  | "other";

export interface TaskDetectionResult {
  task: DetectedTask;
  confidence: number; // 0-1
  signals: string[];
}

const SUMMARIZE_KEYWORDS = [
  "summarize",
  "summary",
  "tl;dr",
  "short version",
  "condense",
  "explain this page",
  "explain this article",
];

const ADVICE_KEYWORDS = [
  "should I",
  "what should I",
  "how do I improve",
  "recommend",
  "suggest",
  "how can I",
  "tips",
  "advice",
];

const BRAINSTORM_KEYWORDS = [
  "ideas for",
  "brainstorm",
  "give me ideas",
  "list of ideas",
  "creative ways",
];

export function detectTask(message: string): TaskDetectionResult {
  const lower = message.toLowerCase();
  const signals: string[] = [];

  // Summarization detection
  if (SUMMARIZE_KEYWORDS.some((k) => lower.includes(k))) {
    signals.push("summarize_keyword");
    return { task: "summarize", confidence: 0.9, signals };
  }

  // Brainstorm
  if (BRAINSTORM_KEYWORDS.some((k) => lower.includes(k))) {
    signals.push("brainstorm_keyword");
    return { task: "brainstorm", confidence: 0.8, signals };
  }

  // Advice style question
  if (ADVICE_KEYWORDS.some((k) => lower.includes(k))) {
    signals.push("advice_keyword");
    return { task: "advice", confidence: 0.75, signals };
  }

  // Generic question heuristic
  if (/[?]$/.test(lower) || /^(what|how|why|when|where|who)\b/.test(lower)) {
    signals.push("question_form");
    return { task: "question", confidence: 0.6, signals };
  }

  return { task: "other", confidence: 0.4, signals };
}
