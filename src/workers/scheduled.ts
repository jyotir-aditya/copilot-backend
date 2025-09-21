import type { CloudflareBindings } from "../types";
import { runMaintenanceWorkers } from "../services/workers";

// Minimal ScheduledEvent type definition (avoids needing @cloudflare/workers-types dev dep here)
interface ScheduledEvent {
  type: string;
  scheduledTime: number;
  noRetry(): void;
  waitUntil(promise: Promise<any>): void;
}

// Phase 1 scheduled handler: lightweight heartbeat + future hook points
export async function handleScheduled(
  event: ScheduledEvent,
  env: CloudflareBindings
) {
  const started = Date.now();
  const runId = Math.random().toString(36).slice(2, 10);
  const flags = {
    disableCleanup: env.DISABLE_CLEANUP === "1",
    disableSummaries: env.DISABLE_SUMMARIES === "1",
    disablePurge: env.DISABLE_PURGE === "1",
  };
  console.log("⏰ maintenance.start", {
    runId,
    ts: new Date().toISOString(),
    cronTime: event.scheduledTime,
    flags,
  });
  try {
    // Delegate to orchestrator (will internally respect flags in later enhancement)
    await runMaintenanceWorkers(env);
  } catch (e) {
    console.error("maintenance.error", { runId, error: (e as any)?.message });
  } finally {
    console.log("✅ maintenance.done", { runId, ms: Date.now() - started });
  }
}
