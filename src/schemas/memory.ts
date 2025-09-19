import { z } from "zod";

// Page schema for indexing
export const PageSchema = z.object({
  url: z.string().url(),
  data: z.string().optional(),
  embedded: z.boolean().optional().default(false),
  hash: z.string().optional(),
});

// Query payload schema
export const QueryPayloadSchema = z.object({
  query: z.string().min(1),
  threadId: z.string().optional(),
  model: z.string().optional(),
  pages: z.array(PageSchema).optional(),
});

// Index page payload schema
export const IndexPagePayloadSchema = z.object({
  url: z.string().url(),
  data: z.string().min(1),
  hash: z.string().optional(),
});

// Personal memory schema
export const PersonalMemorySchema = z.object({
  content: z.string().min(1),
  category: z.string().optional(),
  importance: z.number().min(1).max(10).optional().default(5),
  metadata: z.record(z.unknown()).optional(),
});

// Retrieval configuration schema
export const RetrievalConfigSchema = z.object({
  maxPageChunks: z.number().min(1).max(20).optional().default(10),
  maxInteractions: z.number().min(1).max(50).optional().default(10),
  maxPersonalMemories: z.number().min(1).max(20).optional().default(5),
  similarityThreshold: z.number().min(0).max(1).optional().default(0.7),
});

// Thread history response schema
export const ThreadHistoryRequestSchema = z.object({
  threadId: z.string(),
});

export const ThreadHistoryResponseSchema = z.object({
  status: z.literal("success"),
  threadId: z.string(),
  interactions: z.array(
    z.object({
      id: z.string(),
      role: z.enum(["user", "assistant"]),
      content: z.string(),
      timestamp: z.string(),
    })
  ),
});

// Resync response schema
export const ResyncResponseSchema = z.object({
  status: z.enum(["success", "resync_required"]),
  message: z.string(),
  missingPages: z.array(
    z.object({
      url: z.string(),
      hash: z.string(),
    })
  ),
  totalChecked: z.number(),
  threadId: z.string().optional(),
});

// Query response schema
export const QueryResponseSchema = z.object({
  status: z.enum(["success", "error", "resync_required"]),
  response: z.string().optional(),
  threadId: z.string().optional(),
  usage: z
    .object({
      promptTokens: z.number(),
      responseTokens: z.number(),
    })
    .optional(),
  error: z.string().optional(),
  missingPages: z
    .array(
      z.object({
        url: z.string(),
        hash: z.string(),
      })
    )
    .optional(),
  totalChecked: z.number().optional(),
});

// Type exports
export type PageInput = z.infer<typeof PageSchema>;
export type QueryPayloadInput = z.infer<typeof QueryPayloadSchema>;
export type IndexPagePayloadInput = z.infer<typeof IndexPagePayloadSchema>;
export type PersonalMemoryInput = z.infer<typeof PersonalMemorySchema>;
export type RetrievalConfigInput = z.infer<typeof RetrievalConfigSchema>;
export type ThreadHistoryResponse = z.infer<typeof ThreadHistoryResponseSchema>;
export type ResyncResponse = z.infer<typeof ResyncResponseSchema>;
export type QueryResponse = z.infer<typeof QueryResponseSchema>;
