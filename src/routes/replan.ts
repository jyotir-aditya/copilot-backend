import { Hono } from "hono";
import type { CloudflareBindings } from "../types";
import { authJwt, AuthedVariables } from "../middleware/auth_jwt";
import { z } from "zod";
import { generateRecoveryPlan } from "../services/replan";
import { logEvent } from "../services/logging";

export const replan = new Hono<{
  Bindings: CloudflareBindings;
  Variables: AuthedVariables;
}>();

// Schema for replan request
const ReplanRequestSchema = z.object({
  task: z.string().min(1),
  errorHistory: z.object({
    failedSteps: z.array(
      z.object({
        stepNumber: z.number(),
        tool: z.string(),
        parameters: z.any().optional(),
        error: z.string(),
      })
    ),
    consecutiveFailures: z.number(),
    totalFailures: z.number().optional(),
    lastError: z.string().optional(),
  }),
  browserContext: z.object({
    url: z.string(),
    title: z.string(),
    domain: z.string().optional(),
    path: z.string().optional(),
  }),
  pageContext: z.object({
    interactiveElements: z.array(
      z.object({
        tag: z.string(),
        text: z.string().optional(),
        selector: z.string(),
        attributes: z.record(z.any()).optional(),
        visible: z.boolean().optional(),
      })
    ),
    headings: z.array(z.any()).optional(),
    url: z.string().optional(),
    summary: z
      .object({
        totalElements: z.number().optional(),
        buttons: z.number().optional(),
        inputs: z.number().optional(),
        links: z.number().optional(),
      })
      .optional(),
  }),
  threadId: z.string().optional(),
  maxSteps: z.number().optional(),
  model: z.string().optional(),
  userProfile: z.record(z.any()).optional(),
  memories: z.array(z.any()).optional(),
});

/**
 * POST /api/agent/replan - Generate recovery plan with page context (self-healing)
 *
 * This endpoint is specifically designed for error recovery with real page selectors.
 * Unlike /plan, it prioritizes real selectors from pageContext and builds error-aware plans.
 */
replan.post("/", authJwt(), async (c) => {
  const userId = c.get("userId");
  const body = await c.req.json().catch(() => ({}));

  // Validate request
  const parseResult = ReplanRequestSchema.safeParse(body);
  if (!parseResult.success) {
    console.error(
      "❌ Replan validation failed:",
      JSON.stringify(parseResult.error.issues, null, 2)
    );
    return c.json(
      {
        success: false,
        error: "Invalid replan request format",
        details: parseResult.error.issues,
      },
      400
    );
  }

  const request = parseResult.data;

  try {
    console.log(`\n🔄 SELF-HEALING REPLAN REQUEST`);
    console.log(`   User: ${userId}`);
    console.log(`   Task: ${request.task}`);
    console.log(
      `   Consecutive Failures: ${request.errorHistory.consecutiveFailures}`
    );
    console.log(`   Failed Steps: ${request.errorHistory.failedSteps.length}`);
    console.log(
      `   Page Elements: ${request.pageContext.interactiveElements.length}`
    );
    console.log(`   URL: ${request.browserContext.url}`);

    // Log failed steps for debugging
    request.errorHistory.failedSteps.forEach((step, idx) => {
      console.log(`   ❌ Failed Step ${idx + 1}: ${step.tool} - ${step.error}`);
    });

    // Generate recovery plan with real selectors
    const result = await generateRecoveryPlan(c.env, userId, request);

    const planExt = result.plan as any; // Extended plan with recovery metadata

    // Log success
    await logEvent(c.env, userId, "self_healing_replan_generated", {
      execution_id: result.execution.id,
      task: request.task.substring(0, 100),
      consecutive_failures: request.errorHistory.consecutiveFailures,
      failed_steps_count: request.errorHistory.failedSteps.length,
      elements_provided: request.pageContext.interactiveElements.length,
      steps_count: result.plan.steps.length,
      strategy: planExt.replanStrategy || "real_selectors_from_page",
      confidence: planExt.confidenceLevel || 0.8,
    });

    console.log(
      `✅ Recovery plan generated: ${result.plan.steps.length} steps`
    );
    console.log(
      `   Strategy: ${planExt.replanStrategy || "real_selectors_from_page"}`
    );
    console.log(`   Confidence: ${planExt.confidenceLevel || 0.8}`);

    return c.json({
      success: true,
      execution: result.execution,
      plan: result.plan,
    });
  } catch (error: any) {
    console.error("❌ Error generating recovery plan:", error);
    return c.json(
      {
        success: false,
        error: "Failed to generate recovery plan",
        details: error.message || String(error),
      },
      500
    );
  }
});

export default replan;
