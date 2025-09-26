import { GoogleGenerativeAI } from "@google/generative-ai";
import type { CloudflareBindings } from "../types";

export type EmbeddingProvider = "openai" | "voyage" | "gemini";

export interface EmbeddingResponse {
  embedding: number[];
  tokens: number;
  provider: EmbeddingProvider;
}

export interface ChunkResult {
  content: string;
  startOffset: number;
  endOffset: number;
  index: number;
}

interface GenerateEmbeddingOptions {
  provider?: EmbeddingProvider;
  allowFallback?: boolean;
}

interface OpenAIEmbeddingResponse {
  data: Array<{
    embedding: number[];
    index: number;
  }>;
  usage: {
    prompt_tokens: number;
    total_tokens: number;
  };
}

interface VoyageEmbeddingResponse {
  data: Array<{
    embedding: number[];
    index: number;
  }>;
  usage: {
    total_tokens: number;
  };
}

/**
 * Determine which embedding provider to use based on available API keys
 */
function getEmbeddingProvider(env: CloudflareBindings): EmbeddingProvider {
  if (env.VOYAGE_API_KEY) {
    console.log("🚢 Using Voyage AI for embeddings - API key detected");
    console.log("Voyage API Key length:", env.VOYAGE_API_KEY.length);
    console.log(
      "Voyage API Key prefix:",
      env.VOYAGE_API_KEY.substring(0, 8) + "..."
    );
    return "voyage";
  } else if (env.OPENAI_API_KEY) {
    console.log("🤖 Using OpenAI for embeddings - API key detected");
    console.log("OpenAI API Key length:", env.OPENAI_API_KEY.length);
    console.log(
      "OpenAI API Key prefix:",
      env.OPENAI_API_KEY.substring(0, 8) + "..."
    );
    return "openai";
  } else if (env.GEMINI_API_KEY) {
    console.log("🌟 Using Gemini for embeddings - API key detected");
    console.log("Gemini API Key length:", env.GEMINI_API_KEY.length);
    console.log(
      "Gemini API Key prefix:",
      env.GEMINI_API_KEY.substring(0, 8) + "..."
    );
    return "gemini";
  } else {
    throw new Error(
      "No embedding provider configured. Set VOYAGE_API_KEY, OPENAI_API_KEY, or GEMINI_API_KEY"
    );
  }
}

function isProviderAvailable(
  env: CloudflareBindings,
  provider: EmbeddingProvider
): boolean {
  switch (provider) {
    case "voyage":
      return Boolean(env.VOYAGE_API_KEY);
    case "openai":
      return Boolean(env.OPENAI_API_KEY);
    case "gemini":
      return Boolean(env.GEMINI_API_KEY);
    default:
      return false;
  }
}

/**
 * Generate embeddings using Voyage AI
 */
async function generateVoyageEmbedding(
  env: CloudflareBindings,
  text: string
): Promise<EmbeddingResponse> {
  if (!env.VOYAGE_API_KEY) {
    throw new Error("VOYAGE_API_KEY is not configured");
  }

  console.log("🚢 Voyage AI embedding request:", {
    textLength: text.length,
    textPreview: text.substring(0, 100) + "...",
  });

  const response = await fetch("https://api.voyageai.com/v1/embeddings", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.VOYAGE_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: "voyage-large-2",
      input: text,
      input_type: "document",
    }),
  });

  if (!response.ok) {
    const error = await response.text();
    console.error("❌ Voyage AI API error:", response.status, error);
    throw new Error(`Voyage AI API error: ${response.status} - ${error}`);
  }

  const data = (await response.json()) as VoyageEmbeddingResponse;

  if (!data.data || !data.data[0] || !data.data[0].embedding) {
    throw new Error("Invalid embedding response from Voyage AI");
  }

  console.log("✅ Voyage AI embedding success:", {
    embeddingDimensions: data.data[0].embedding.length,
    tokensUsed: data.usage?.total_tokens || 0,
  });

  return {
    embedding: data.data[0].embedding,
    tokens: data.usage?.total_tokens || estimateTokens(text),
    provider: "voyage",
  };
}

/**
 * Generate embeddings using OpenAI's text-embedding-3-small model
 */
async function generateOpenAIEmbedding(
  env: CloudflareBindings,
  text: string
): Promise<EmbeddingResponse> {
  if (!env.OPENAI_API_KEY) {
    throw new Error("OPENAI_API_KEY is not configured");
  }

  console.log("🤖 OpenAI embedding request:", {
    textLength: text.length,
    textPreview: text.substring(0, 100) + "...",
  });

  const response = await fetch("https://api.openai.com/v1/embeddings", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.OPENAI_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: "text-embedding-3-small",
      input: text,
      encoding_format: "float",
    }),
  });

  if (!response.ok) {
    const error = await response.text();
    console.error("❌ OpenAI API error:", response.status, error);
    throw new Error(`OpenAI API error: ${response.status} - ${error}`);
  }

  const data = (await response.json()) as OpenAIEmbeddingResponse;

  if (!data.data || !data.data[0] || !data.data[0].embedding) {
    throw new Error("Invalid embedding response from OpenAI");
  }

  console.log("✅ OpenAI embedding success:", {
    embeddingDimensions: data.data[0].embedding.length,
    tokensUsed: data.usage?.total_tokens || 0,
  });

  return {
    embedding: data.data[0].embedding,
    tokens: data.usage?.total_tokens || estimateTokens(text),
    provider: "openai",
  };
}

const DEFAULT_GEMINI_EMBED_MODEL = "text-embedding-004";

function resolveGeminiModelId(env: CloudflareBindings): string {
  const configured = (env as any).GEMINI_EMBEDDING_MODEL;
  if (typeof configured === "string" && configured.trim().length > 0) {
    return configured.trim();
  }
  return DEFAULT_GEMINI_EMBED_MODEL;
}

async function generateGeminiEmbedding(
  env: CloudflareBindings,
  text: string
): Promise<EmbeddingResponse> {
  if (!env.GEMINI_API_KEY) {
    throw new Error("GEMINI_API_KEY is not configured");
  }

  const modelId = resolveGeminiModelId(env);

  console.log("🌟 Gemini embedding request:", {
    model: modelId,
    textLength: text.length,
    textPreview: text.substring(0, 100) + "...",
  });

  try {
    const client = new GoogleGenerativeAI(env.GEMINI_API_KEY);
    const model = client.getGenerativeModel({ model: modelId });
    const response = await (model as any).embedContent({
      content: { parts: [{ text }] },
    });

    const embedding = response?.embedding?.values as number[] | undefined;
    if (!embedding || !Array.isArray(embedding)) {
      throw new Error("Invalid embedding response from Gemini");
    }

    console.log("✅ Gemini embedding success:", {
      embeddingDimensions: embedding.length,
    });

    return {
      embedding,
      tokens: estimateTokens(text),
      provider: "gemini",
    };
  } catch (error: any) {
    const message = error?.message || String(error);
    console.error("❌ Gemini embedding error:", message);
    throw new Error(`Gemini embedding error: ${message}`);
  }
}

async function generateGeminiEmbeddingsBatch(
  env: CloudflareBindings,
  texts: string[]
): Promise<EmbeddingResponse[]> {
  if (!env.GEMINI_API_KEY) {
    throw new Error("GEMINI_API_KEY is not configured");
  }

  if (texts.length === 0) {
    return [];
  }

  const modelId = resolveGeminiModelId(env);

  console.log("🌟 Gemini batch embedding request:", {
    model: modelId,
    textCount: texts.length,
  });

  try {
    const client = new GoogleGenerativeAI(env.GEMINI_API_KEY);
    const model = client.getGenerativeModel({ model: modelId });

    const embeddings = await Promise.all(
      texts.map(async (text, index) => {
        const response = await (model as any).embedContent({
          content: { parts: [{ text }] },
        });

        const embedding = response?.embedding?.values as number[] | undefined;
        if (!embedding || !Array.isArray(embedding)) {
          throw new Error(
            `Invalid embedding response from Gemini for index ${index}`
          );
        }

        return {
          embedding,
          tokens: estimateTokens(text),
          provider: "gemini" as EmbeddingProvider,
        };
      })
    );

    console.log("✅ Gemini batch embedding success:", {
      embeddingCount: embeddings.length,
    });

    return embeddings;
  } catch (error: any) {
    const message = error?.message || String(error);
    console.error("❌ Gemini batch embedding error:", message);
    throw new Error(`Gemini batch embedding error: ${message}`);
  }
}

/**
 * Generate embeddings using the configured provider
 */
export async function generateEmbedding(
  env: CloudflareBindings,
  text: string,
  options: GenerateEmbeddingOptions = {}
): Promise<EmbeddingResponse> {
  const preferredProvider = options.provider;
  const allowFallback = options.allowFallback ?? true;

  if (preferredProvider && !isProviderAvailable(env, preferredProvider)) {
    throw new Error(
      `${preferredProvider} embedding provider requested but not configured`
    );
  }

  const provider = preferredProvider ?? getEmbeddingProvider(env);

  console.log(`📡 Generating embedding using ${provider} provider`);
  try {
    switch (provider) {
      case "voyage":
        return await generateVoyageEmbedding(env, text);
      case "openai":
        return await generateOpenAIEmbedding(env, text);
      case "gemini":
        return await generateGeminiEmbedding(env, text);
      default:
        throw new Error(`Unsupported embedding provider: ${provider}`);
    }
  } catch (error) {
    if (
      allowFallback &&
      !preferredProvider &&
      provider === "voyage" &&
      env.GEMINI_API_KEY
    ) {
      console.warn(
        "⚠️ Voyage embedding failed, attempting Gemini fallback",
        error instanceof Error ? error.message : error
      );
      return generateGeminiEmbedding(env, text);
    }
    throw error;
  }
}

/**
 * Generate embeddings for multiple texts in batch using Voyage AI
 */
async function generateVoyageEmbeddingsBatch(
  env: CloudflareBindings,
  texts: string[]
): Promise<EmbeddingResponse[]> {
  if (!env.VOYAGE_API_KEY) {
    throw new Error("VOYAGE_API_KEY is not configured");
  }

  if (texts.length === 0) return [];

  // Voyage AI allows batch requests
  const batchSize = Math.min(texts.length, 128); // Conservative batch size
  const results: EmbeddingResponse[] = [];

  for (let i = 0; i < texts.length; i += batchSize) {
    const batch = texts.slice(i, i + batchSize);

    console.log(`🚢 Voyage AI batch embedding request: ${batch.length} texts`);

    const response = await fetch("https://api.voyageai.com/v1/embeddings", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.VOYAGE_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "voyage-large-2",
        input: batch,
        input_type: "document",
      }),
    });

    if (!response.ok) {
      const error = await response.text();
      console.error("❌ Voyage AI batch API error:", response.status, error);
      throw new Error(`Voyage AI API error: ${response.status} - ${error}`);
    }

    const data = (await response.json()) as VoyageEmbeddingResponse;

    if (!data.data || !Array.isArray(data.data)) {
      throw new Error("Invalid batch embedding response from Voyage AI");
    }

    const batchResults = data.data.map((item, index) => ({
      embedding: item.embedding,
      tokens: Math.ceil((data.usage?.total_tokens || 0) / batch.length),
      provider: "voyage" as EmbeddingProvider,
    }));

    console.log(
      `✅ Voyage AI batch success: ${batchResults.length} embeddings`
    );
    results.push(...batchResults);
  }

  return results;
}

/**
 * Generate embeddings for multiple texts in batch using OpenAI
 */
async function generateOpenAIEmbeddingsBatch(
  env: CloudflareBindings,
  texts: string[]
): Promise<EmbeddingResponse[]> {
  if (!env.OPENAI_API_KEY) {
    throw new Error("OPENAI_API_KEY is not configured");
  }

  if (texts.length === 0) return [];

  // OpenAI allows up to 2048 inputs per batch for text-embedding-3-small
  const batchSize = Math.min(texts.length, 100); // Conservative batch size
  const results: EmbeddingResponse[] = [];

  for (let i = 0; i < texts.length; i += batchSize) {
    const batch = texts.slice(i, i + batchSize);

    console.log(`🤖 OpenAI batch embedding request: ${batch.length} texts`);

    const response = await fetch("https://api.openai.com/v1/embeddings", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.OPENAI_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "text-embedding-3-small",
        input: batch,
        encoding_format: "float",
      }),
    });

    if (!response.ok) {
      const error = await response.text();
      console.error("❌ OpenAI batch API error:", response.status, error);
      throw new Error(`OpenAI API error: ${response.status} - ${error}`);
    }

    const data = (await response.json()) as OpenAIEmbeddingResponse;

    if (!data.data || !Array.isArray(data.data)) {
      throw new Error("Invalid batch embedding response from OpenAI");
    }

    const batchResults = data.data.map((item, index) => ({
      embedding: item.embedding,
      tokens: Math.ceil((data.usage?.total_tokens || 0) / batch.length),
      provider: "openai" as EmbeddingProvider,
    }));

    console.log(`✅ OpenAI batch success: ${batchResults.length} embeddings`);
    results.push(...batchResults);
  }

  return results;
}

/**
 * Generate embeddings for multiple texts in batch using the configured provider
 */
export async function generateEmbeddingsBatch(
  env: CloudflareBindings,
  texts: string[]
): Promise<EmbeddingResponse[]> {
  if (texts.length === 0) return [];

  const provider = getEmbeddingProvider(env);

  console.log(
    `📡 Generating batch embeddings using ${provider} provider for ${texts.length} texts`
  );
  try {
    switch (provider) {
      case "voyage":
        return await generateVoyageEmbeddingsBatch(env, texts);
      case "openai":
        return await generateOpenAIEmbeddingsBatch(env, texts);
      case "gemini":
        return await generateGeminiEmbeddingsBatch(env, texts);
      default:
        throw new Error(`Unsupported embedding provider: ${provider}`);
    }
  } catch (error) {
    if (provider === "voyage" && env.GEMINI_API_KEY) {
      console.warn(
        "⚠️ Voyage batch embedding failed, attempting Gemini fallback",
        error instanceof Error ? error.message : error
      );
      return generateGeminiEmbeddingsBatch(env, texts);
    }
    throw error;
  }
}

/**
 * Chunk text into smaller pieces for embedding
 * Uses a sliding window approach with overlap to maintain context
 */
export function chunkText(
  text: string,
  chunkSize: number = 800,
  overlap: number = 100,
  minChunkSize: number = 200
): ChunkResult[] {
  if (!text || text.trim().length === 0) {
    return [];
  }

  const chunks: ChunkResult[] = [];
  const words = text.split(/\s+/);

  if (words.length === 0) return chunks;

  // Estimate words per chunk (rough: 1 token ≈ 0.75 words)
  const wordsPerChunk = Math.floor(chunkSize * 0.75);
  const overlapWords = Math.floor(overlap * 0.75);
  const minWords = Math.floor(minChunkSize * 0.75);

  let startIdx = 0;
  let chunkIndex = 0;

  while (startIdx < words.length) {
    const endIdx = Math.min(startIdx + wordsPerChunk, words.length);
    const chunkWords = words.slice(startIdx, endIdx);

    // Skip chunks that are too small (unless it's the last chunk)
    if (chunkWords.length < minWords && endIdx < words.length) {
      startIdx = Math.max(startIdx + 1, endIdx - overlapWords);
      continue;
    }

    const content = chunkWords.join(" ");
    const startOffset = words.slice(0, startIdx).join(" ").length;
    const endOffset = startOffset + content.length;

    chunks.push({
      content,
      startOffset: startIdx === 0 ? 0 : startOffset + 1, // +1 for space
      endOffset,
      index: chunkIndex++,
    });

    // Break if we've processed all words
    if (endIdx >= words.length) break;

    // Move start position with overlap
    startIdx = Math.max(startIdx + 1, endIdx - overlapWords);
  }

  return chunks;
}

/**
 * Simple token estimation (rough: 4 characters per token)
 */
export function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

/**
 * Calculate cosine similarity between two embedding vectors
 */
export function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length !== b.length) {
    console.warn("Embedding dimension mismatch", {
      vectorALength: a.length,
      vectorBLength: b.length,
    });
    return 0;
  }

  let dotProduct = 0;
  let normA = 0;
  let normB = 0;

  for (let i = 0; i < a.length; i++) {
    dotProduct += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }

  normA = Math.sqrt(normA);
  normB = Math.sqrt(normB);

  if (normA === 0 || normB === 0) {
    return 0;
  }

  return dotProduct / (normA * normB);
}

/**
 * Normalize text content before chunking/embedding
 */
export function normalizeText(text: string): string {
  return text
    .replace(/\s+/g, " ") // Replace multiple whitespace with single space
    .replace(/\n+/g, "\n") // Replace multiple newlines with single newline
    .trim();
}

/**
 * Create a hash of text content for deduplication
 */
export async function createContentHash(content: string): Promise<string> {
  const normalized = normalizeText(content);
  const encoder = new TextEncoder();
  const data = encoder.encode(normalized);
  const hashBuffer = await crypto.subtle.digest("SHA-256", data);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Chunk and embed page content
 */
export async function chunkAndEmbedContent(
  env: CloudflareBindings,
  content: string,
  chunkSize: number = 800,
  overlap: number = 100
): Promise<Array<ChunkResult & { embedding: number[] }>> {
  console.log("✂️  Starting content chunking:", {
    originalLength: content.length,
    chunkSize,
    overlap,
  });

  const normalizedContent = normalizeText(content);
  console.log("🔧 Normalized content length:", normalizedContent.length);

  const chunks = chunkText(normalizedContent, chunkSize, overlap);
  console.log("📝 Created chunks:", {
    chunkCount: chunks.length,
    avgChunkLength:
      chunks.length > 0
        ? Math.round(
            chunks.reduce((sum, c) => sum + c.content.length, 0) / chunks.length
          )
        : 0,
    firstChunkPreview: chunks[0]?.content.substring(0, 100) + "...",
  });

  if (chunks.length === 0) {
    console.warn("⚠️  No chunks created from content");
    return [];
  }

  console.log("🚀 Generating embeddings for chunks...");
  const embeddings = await generateEmbeddingsBatch(
    env,
    chunks.map((chunk) => chunk.content)
  );

  console.log("✅ Embeddings generated:", {
    embeddingCount: embeddings.length,
    provider: embeddings[0]?.provider || "unknown",
    embeddingDimensions: embeddings[0]?.embedding?.length || 0,
  });

  return chunks.map((chunk, index) => ({
    ...chunk,
    embedding: embeddings[index]?.embedding || [],
  }));
}
