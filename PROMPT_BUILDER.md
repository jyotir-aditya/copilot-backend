# Prompt Builder Design

This document explains how the unified prompt assembly logic works in `src/services/models/index.ts` (`buildPrompt`). The goal is to:

1. Combine general model capabilities with user intent.
2. Treat retrieved / captured context (page excerpts, summaries, memories, conversation) as _optional signal_, not a hard constraint.
3. Preserve lightweight task classification heuristics to tailor answer style.
4. Provide a consistent, inspectable structure for debugging.

---

## High-Level Philosophy

The assistant should:

- Use its broad general knowledge as the primary source of reasoning.
- Use provided context only when it improves specificity, accuracy, personalization, or disambiguation.
- Avoid overfitting responses to small / noisy context windows.
- Be explicit about uncertainty or conflicts.

This prevents the classic failure mode of purely RAG-constrained answers that ignore obvious general knowledge or default to "I don't know" when context is thin.

---

## Prompt Sections (in order)

1. **SYSTEM**: A durable preamble describing core mandate, how to use context, and behavioral norms (accuracy, structure, handling ambiguity, safety).
2. **TASK_CLASSIFICATION**: One of: `summarize | question | advice | brainstorm | other`. Derived via heuristic detector in `src/services/taskDetection.ts`.
3. **RESPONSE_STYLE_GUIDANCE**: Style-level norms (direct answer first, integrate context naturally, ignore irrelevant context gracefully, optional key takeaway).
4. **SAFETY & INTEGRITY**: Lightweight guardrails (no hallucinated URLs/stats, mark speculation, avoid sensitive synthesis).
5. **CONTEXT.PAGE_SUMMARIES** (optional): Compact list of retrieved page summaries (`pageSummaries`). Each entry has URL, title, and truncated summary.
6. **CONTEXT.RAW** (optional): Raw composite context string (conversation history, memories, relevant chunks) pre‑assembled upstream. Truncated to a safety cap to limit token explosion.
7. **USER_MESSAGE**: The original user input.
8. **INSTRUCTIONS_EXECUTION_ORDER**: Deterministic micro-plan telling the model how to think stepwise (intent → task nuance → concise core answer → enrich → structure → refinement suggestion).

Each section is separated with a delimiter: `\n\n---\n\n`.

---

## Task Type Specific Supplements

Located in the `taskInstructions` map. Examples:

- **summarize**: Enforce faithful, sectioned output.
- **question**: Direct answer + elaboration; handle ambiguity.
- **advice**: Actionable, stepwise guidance + rationale.
- **brainstorm**: Diverse, grouped ideas + clarifying follow‑up question.
- **other**: Generic helpful response.

These remain intentionally concise so they _bias_ but do not overpower the system preamble.

---

## Extending the Prompt

To add a new task type:

1. Update the union in `DetectedTask` and logic in `detectTask()`.
2. Add a new entry in `taskInstructions` inside `buildPrompt`.
3. (Optional) Add retrieval / formatting logic for any new context dimension.

To augment context:

- Prepare upstream (e.g. combine additional memory strata) and insert into `context.page` or a new field.
- Mirror the formatting pattern established for summaries (`CONTEXT.<NAME>` block).

---

## Size & Truncation Strategy

- Page summaries truncated individually (currently 1000 chars each) to preserve diversity.
- Raw combined context truncated at 8k chars inside `buildPrompt` to cap worst-case token consumption.
- If you adopt a tokenizer-aware approach later, replace simple `slice()` with a token counter (e.g. tiktoken) while preserving the contract.

---

## Rationale for "General + Context" Hybrid

Pure RAG often fails when:

- The retrieval misses an obviously-known fact.
- The user asks a general question with incidental page context.
- Retrieved chunks contain noise or partial fragments.

By giving the model explicit permission to _not_ treat context as exhaustive truth, we keep robustness on open‑domain queries while still benefiting from personalization and grounding when relevant.

---

## Example (Question)

```
SYSTEM:
You are an AI copilot.
... (rest of system preamble)
---
TASK_CLASSIFICATION: question
Goal: answer the question directly...
---
RESPONSE_STYLE_GUIDANCE:
- Start with the direct answer...
---
CONTEXT.PAGE_SUMMARIES:
#1
URL: https://example.com/x
Title: Sample
Summary: ...
---
USER_MESSAGE:
How does X compare to Y for small teams?
```

Model then responds:

1. First sentence = direct comparative answer.
2. Followed by structured pros/cons.
3. Incorporates any contextual specifics if present.

---

## Debugging & Observability

When logging (`promptPreview` etc.), you can quickly verify:

- Task classification correctness.
- Presence/absence of context blocks.
- Total length trends.

If prompts become too large, confirm upstream context assembly (e.g. `buildContextPrompt`) is deduplicating properly.

---

## Future Improvements (Optional Roadmap)

- Token-aware truncation.
- Automatic citation mapping with snippet IDs.
- Confidence scoring: feed detector signals back into prompt.
- Adaptive style knobs (e.g. `verbosity`, `tone`).
- Safety classifier pre-check to toggle extra guardrails.

---

## Contract Summary

`buildPrompt(options: { message: string; context: ChatContext & { pageSummaries?: any[] }; taskType?: string }) => string`

- Pure function (no side effects beyond string formatting).
- Safe if `context.page` is very large (internal cap applied).
- Backwards compatible: existing callers require no change.

---

## Quick Customization Cheatsheet

| Need                     | Where to Change                                    |
| ------------------------ | -------------------------------------------------- |
| Add task type            | `taskDetection.ts` + `taskInstructions` map        |
| Change truncation limits | `slice(0, 8000)` or summary slice in `buildPrompt` |
| Add new context block    | Build a new const and push into return array       |
| Adjust tone              | Edit `systemPreamble`                              |

---

Feel free to iterate—this layout is intentionally transparent and malleable.
