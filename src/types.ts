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
export interface CloudflareBindings {
  SUPABASE_URL: string;
  SUPABASE_ANON_KEY: string;
  GEMINI_API_KEY: string;
}
