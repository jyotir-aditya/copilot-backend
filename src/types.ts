// Shared types for Chat API
export interface ChatContext {
  selection?: string | null;
  page?: string | null;
  summary?: string | null;
  url: string;
  title: string;
}

export interface ChatUser {
  id: string;
  email: string;
  [key: string]: unknown;
}

export interface ChatRequest {
  message: string;
  context: ChatContext;
  user: ChatUser;
  timestamp: string;
  stream?: boolean;
}

export interface ChatResponse {
  message: string;
  success: boolean;
  metadata?: {
    model?: string;
    tokens?: number;
    processing_time?: number;
  };
}

// Streaming types
export interface StreamChunk {
  text: string;
}
export interface StreamMetadata {
  model?: string;
  tokens?: number;
  usage?: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
  };
}
export interface StreamDone {
  success: boolean;
  processing_time?: number;
}
export interface StreamError {
  error: string;
  code: string;
}

// Memory & RAG Types
export interface QueryPayload {
  query: string;
  threadId?: string;
  model?: string;
  pages?: PageReference[];
}

export interface PageReference {
  url: string;
  data?: string;
  hash?: string;
  embedded?: boolean;
}

export interface QueryResponse {
  status: "success" | "resync_required" | "error";
  response?: string;
  missingPages?: string[];
  error?: string;
  threadId?: string;
}

export interface ThreadHistoryResponse {
  messages: ThreadMessage[];
}

export interface ThreadMessage {
  id: string;
  type: "user" | "assistant" | "system";
  content: string;
  timestamp: string;
}

export interface IndexPagePayload {
  url: string;
  data: string;
  hash: string;
}

export interface IndexPageResponse {
  success: boolean;
  pageId?: string;
  error?: string;
}

// Database Entity Types
export interface Thread {
  id: string;
  user_id: string;
  title?: string;
  mode: "ask" | "agent";
  created_at: string;
  last_active_at: string;
  archived_at?: string | null;
}

export interface Interaction {
  id: string;
  thread_id: string;
  role: "user" | "assistant" | "system";
  content: string;
  tokens_est?: number;
  archived: boolean;
  created_at: string;
}

export interface Page {
  id: string;
  url: string;
  hash: string;
  title?: string;
  last_verified: string;
  created_at: string;
}

export interface PageChunk {
  id: string;
  page_id: string;
  chunk_index: number;
  content: string;
  start_offset?: number;
  end_offset?: number;
  xpath?: string;
  embedding: number[];
  created_at: string;
}

export interface ThreadSummary {
  id: string;
  thread_id: string;
  summary: string;
  embedding: number[];
  created_at: string;
}

export interface PersonalMemory {
  id: string;
  user_id: string;
  content: string;
  category: "preference" | "fact" | "habit" | "note";
  embedding: number[];
  first_seen: string;
  last_seen: string;
  // Enhanced fields for agent mode
  memory_type?:
    | "fact"
    | "preference"
    | "skill"
    | "code_snippet"
    | "travel_data"
    | "contact_info"
    | "website_preference";
  source?: string;
  confidence?: number;
  importance?: number;
  related_thread_id?: string;
  related_url?: string;
  tags?: string[];
  expires_at?: string;
  version?: number;
  replaced_by?: string;
  updated_at?: string;
}

// Agent Mode Types
export interface UserPreferences {
  id: string;
  user_id: string;
  full_name?: string;
  email?: string;
  phone?: string;
  address?: {
    street?: string;
    city?: string;
    state?: string;
    zip?: string;
    country?: string;
  };
  date_of_birth?: string;
  travel_preferences?: {
    preferred_airline?: string;
    seat_preference?: string;
    meal_preference?: string;
    frequent_destinations?: string[];
  };
  work_info?: {
    company?: string;
    position?: string;
    linkedin_url?: string;
  };
  coding_preferences?: {
    preferred_languages?: string[];
    code_style?: string;
    github_username?: string;
  };
  agent_preferences?: {
    auto_execute?: boolean;
    confirm_sensitive?: boolean;
    max_steps?: number;
  };
  website_preferences?: {
    [activity: string]: string; // e.g., { movies: "netflix.com", shopping: "amazon.com" }
  };
  created_at: string;
  updated_at: string;
}

export interface AgentStep {
  step: number;
  action: string;
  reasoning: string;
  tool?: string;
  parameters?: Record<string, any>;
  requiresConfirmation?: boolean;
}

export interface AgentPlan {
  steps: AgentStep[];
  reasoning: string;
  estimatedDuration?: number;
  requiresConfirmation?: boolean;
  userContextUsed: string[]; // Which memories/preferences were used
}

export interface BrowserContext {
  url: string;
  title: string;
  tabId?: number;
  pageType?: string;
}

export interface AgentExecution {
  id: string;
  user_id: string;
  thread_id?: string;
  task: string;
  plan: AgentPlan;
  status: "planning" | "executing" | "completed" | "failed" | "cancelled";
  browser_context?: BrowserContext;
  thread_context?: {
    messages_count?: number;
    pages_count?: number;
    selections_count?: number;
  };
  user_context?: {
    memories_used?: string[];
    preferences_used?: string[];
  };
  steps_completed: number;
  steps_failed: number;
  execution_history?: Array<{
    step: number;
    result?: any;
    durationMs?: number;
    error?: string;
  }>;
  error_message?: string;
  started_at: string;
  completed_at?: string;
  duration_ms?: number;
  llm_model?: string;
  llm_tokens_used?: number;
  llm_cost?: number;
  created_at: string;
}

export interface AgentPlanRequest {
  task: string;
  threadId?: string;
  maxSteps?: number;
  browserContext?: BrowserContext;
}

export interface AgentPlanResponse {
  success: boolean;
  execution_id: string;
  plan: AgentPlan;
  error?: string;
}

export interface RetrievalContext {
  interactions: Interaction[];
  pageChunks: (PageChunk & { page: Page })[];
  threadSummaries: ThreadSummary[];
  personalMemories: PersonalMemory[];
}

// Environment bindings for Cloudflare Workers / Wrangler
export type KVNamespaceBinding = {
  get(key: string): Promise<string | null>;
  put(
    key: string,
    value: string,
    options?: { expirationTtl?: number; expiration?: number }
  ): Promise<void>;
  delete(key: string): Promise<void>;
};

export interface CloudflareBindings {
  SUPABASE_URL: string;
  SUPABASE_ANON_KEY: string;
  SUPABASE_SERVICE_ROLE_KEY: string;
  // Optional; needed only if Supabase issues HS256 tokens for your project
  SUPABASE_JWT_SECRET?: string;
  GEMINI_API_KEY: string;
  OPENAI_API_KEY: string;
  VOYAGE_API_KEY?: string;
  // Memory extraction configuration (optional)
  MEMORY_DAILY_CAP?: string; // numeric string, default 40
  MEMORY_EXTRACTION_MODEL?: string; // overrides default low-cost model
  MEMORY_EXTRACTION_DEBUG?: string; // when set truthy enables verbose logging
  // KV namespace for daily usage tracking (configure in wrangler.jsonc)
  USAGE_KV?: KVNamespaceBinding;
  // Allow default binding name too (wrangler.jsonc binding: "KV")
  KV?: KVNamespaceBinding;
  // Maintenance worker feature flags (all optional)
  DISABLE_CLEANUP?: string; // "1" to skip page/chunk cleanup
  DISABLE_SUMMARIES?: string; // "1" to skip thread summarization
  DISABLE_PURGE?: string; // "1" to skip purging archived threads
  MAINT_BATCH_SIZE?: string; // numeric string controlling summarization batch size
  MAINTENANCE_DEV_TOKEN?: string; // secret for manual /internal/maintenance/run trigger (dev only)
}
