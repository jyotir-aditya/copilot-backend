import type { CloudflareBindings } from "../../../types";
import { ProviderAdapter } from "../base";

// Simple SSE line parser
async function* sseIterator(response: Response) {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let lines = buffer.split(/\n/);
    buffer = lines.pop() || "";
    for (const line of lines) {
      if (line.startsWith("data: ")) {
        const data = line.slice(6).trim();
        if (data === "[DONE]") return;
        yield data;
      }
    }
  }
  if (buffer.length > 0) {
    // ignore trailing partial
  }
}

export const openAIAdapter: ProviderAdapter = {
  name: "openai",
  supportsStreaming: true,
  async generate(env, model, prompt) {
    if (!env.OPENAI_API_KEY) throw new Error("OpenAI API key not configured");
    const start = Date.now();
    const resp = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.OPENAI_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: model || "gpt-4o-mini",
        messages: [{ role: "user", content: prompt }],
        temperature: 0.7,
      }),
    });
    if (!resp.ok) {
      const err = await resp.text();
      throw new Error(`OpenAI request failed: ${resp.status} ${err}`);
    }
    console.log(`Using OpenAI model: ${model}`);
    const json: any = await resp.json();
    const text = json.choices?.[0]?.message?.content || "";
    return { text, processing_time: Date.now() - start, model };
  },
  async stream(env, model, prompt, onChunk, onMetadata, onError) {
    if (!env.OPENAI_API_KEY) {
      await onError("OpenAI API key not configured");
      return { processing_time: 0 };
    }
    const start = Date.now();
    try {
      const resp = await fetch("https://api.openai.com/v1/chat/completions", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${env.OPENAI_API_KEY}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: model || "gpt-4o-mini",
          messages: [{ role: "user", content: prompt }],
          temperature: 0.7,
          stream: true,
        }),
      });
      if (!resp.ok || !resp.body) {
        const err = await resp.text();
        throw new Error(`OpenAI streaming failed: ${resp.status} ${err}`);
      }
      let tokens = 0;
      for await (const data of sseIterator(resp)) {
        try {
          const parsed = JSON.parse(data);
          const delta = parsed.choices?.[0]?.delta?.content;
          if (delta) {
            tokens += 1;
            await onChunk(delta);
          }
        } catch (_) {
          // ignore malformed chunk
        }
      }
      await onMetadata({ model, tokens });
      return { processing_time: Date.now() - start };
    } catch (e: any) {
      await onError(e.message || "Streaming failed");
      return { processing_time: Date.now() - start };
    }
  },
  async listModels(env) {
    if (!env.OPENAI_API_KEY) return ["gpt-4o-mini"]; // minimal fallback list
    // Could call OpenAI models endpoint; keeping static for performance.
    return ["gpt-4o-mini", "gpt-4o", "gpt-4.1-mini", "gpt-4.1"];
  },
};
