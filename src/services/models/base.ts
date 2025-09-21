import type { CloudflareBindings } from "../../types";

export interface GenerationResult {
  text: string;
  processing_time: number;
  model: string;
}

export interface StreamResultMeta {
  model?: string;
  tokens?: number;
  usage?: any;
}

export interface ProviderAdapter {
  name: string;
  supportsStreaming: boolean;
  generate(
    env: CloudflareBindings,
    model: string,
    prompt: string,
    options?: Record<string, any>
  ): Promise<GenerationResult>;
  stream(
    env: CloudflareBindings,
    model: string,
    prompt: string,
    onChunk: (text: string) => Promise<void>,
    onMetadata: (meta: StreamResultMeta) => Promise<void>,
    onError: (err: string) => Promise<void>,
    options?: Record<string, any>
  ): Promise<{ processing_time: number }>;
  listModels?(env: CloudflareBindings): Promise<string[]>;
}

export interface ParsedModelSpec {
  provider: string;
  model: string;
}

export function parseModelSpec(raw?: string): ParsedModelSpec {
  if (!raw || raw.trim() === "") {
    return { provider: "gemini", model: "gemini-2.0-flash-lite" };
  }
  const parts = raw.split(":");
  if (parts.length === 1) return { provider: "gemini", model: parts[0] };
  return { provider: parts[0].toLowerCase(), model: parts.slice(1).join(":") };
}

const registry: Record<string, ProviderAdapter> = {};

export function registerProvider(adapter: ProviderAdapter) {
  registry[adapter.name] = adapter;
}

export function getProvider(name: string): ProviderAdapter | undefined {
  return registry[name];
}

export function listProviders(): string[] {
  return Object.keys(registry);
}

export function resolveProvider(spec?: string): {
  adapter: ProviderAdapter;
  model: string;
} {
  let { provider, model } = parseModelSpec(spec);
  // Temporary 'auto' heuristic: route to cheapest fast model (Gemini flash-lite)
  if (provider === "auto") {
    provider = "gemini";
    if (!model || model === "auto") {
      model = "gemini-2.0-flash-lite";
    }
  }
  const adapter = getProvider(provider);
  if (!adapter) throw new Error(`Unknown provider: ${provider}`);
  return { adapter, model };
}
