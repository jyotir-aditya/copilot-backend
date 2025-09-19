import type { CloudflareBindings } from "../types";

export type EmbeddingProvider = "openai" | "voyage";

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
  } else {
    throw new Error(
      "No embedding provider configured. Set either VOYAGE_API_KEY or OPENAI_API_KEY"
    );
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

/**
 * Generate embeddings using the configured provider
 */
export async function generateEmbedding(
  env: CloudflareBindings,
  text: string
): Promise<EmbeddingResponse> {
  const provider = getEmbeddingProvider(env);

  console.log(`📡 Generating embedding using ${provider} provider`);

  switch (provider) {
    case "voyage":
      return generateVoyageEmbedding(env, text);
    case "openai":
      return generateOpenAIEmbedding(env, text);
    default:
      throw new Error(`Unsupported embedding provider: ${provider}`);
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

  switch (provider) {
    case "voyage":
      return generateVoyageEmbeddingsBatch(env, texts);
    case "openai":
      return generateOpenAIEmbeddingsBatch(env, texts);
    default:
      throw new Error(`Unsupported embedding provider: ${provider}`);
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
    throw new Error("Vectors must have the same length");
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
