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
  // KV namespace for daily usage tracking (configure in wrangler.jsonc)
  USAGE_KV?: KVNamespaceBinding;
  // Allow default binding name too (wrangler.jsonc binding: "KV")
  KV?: KVNamespaceBinding;
}
