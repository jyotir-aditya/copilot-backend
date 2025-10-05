# Frontend Integration Example for Agent Mode

## Quick Start

### 1. Set User Preferences

```typescript
// Set website preferences
async function setWebsitePreferences(preferences: {
  movies?: string;
  shopping?: string;
  coding?: string;
  [key: string]: string | undefined;
}) {
  const response = await fetch(
    "https://your-backend.com/api/agent/preferences",
    {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${getJWT()}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        website_preferences: preferences,
      }),
    }
  );

  const data = await response.json();
  return data.preferences;
}

// Example usage
await setWebsitePreferences({
  movies: "netflix.com",
  shopping: "amazon.com",
  coding: "github.com",
});
```

### 2. Create Memory with Website Preference

```typescript
async function saveWebsitePreference(activity: string, website: string) {
  const response = await fetch("https://your-backend.com/api/memory/personal", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${getJWT()}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      content: `I prefer ${website} for ${activity}`,
      memory_type: "website_preference",
      category: activity,
      importance: 8,
      tags: [activity, "website", "preference"],
      source: "user_input",
    }),
  });

  return response.json();
}

// Example usage
await saveWebsitePreference("movies", "netflix.com");
await saveWebsitePreference("shopping", "amazon.com");
```

### 3. Generate Agent Plan

```typescript
async function generatePlan(task: string) {
  const currentTab = await chrome.tabs.query({
    active: true,
    currentWindow: true,
  });
  const tab = currentTab[0];

  const response = await fetch("https://your-backend.com/api/agent/plan", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${getJWT()}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      task,
      threadId: getCurrentThreadId(),
      maxSteps: 15,
      browserContext: {
        url: tab.url || "",
        title: tab.title || "",
        tabId: tab.id,
      },
    }),
  });

  const data = await response.json();
  return data;
}

// Example usage
const result = await generatePlan("Help me watch a movie");
console.log("Plan:", result.plan);
console.log("Execution ID:", result.execution_id);
```

### 4. Execute Plan Steps

```typescript
async function executePlan(plan: AgentPlan, executionId: string) {
  const results = [];

  for (const step of plan.steps) {
    console.log(`Executing step ${step.step}: ${step.action}`);

    try {
      // Execute the step using your DOM tools
      let result;

      switch (step.tool) {
        case "navigate":
          result = await chrome.tabs.update({ url: step.parameters.url });
          break;

        case "type":
          result = await executeContentScript({
            tool: "type",
            selector: step.parameters.selector,
            text: step.parameters.text,
            clear: step.parameters.clear,
          });
          break;

        case "click":
          result = await executeContentScript({
            tool: "click",
            selector: step.parameters.selector,
          });
          break;

        // Add other tools...
      }

      results.push({
        step: step.step,
        result,
        durationMs: performance.now(),
      });
    } catch (error) {
      results.push({
        step: step.step,
        error: error.message,
      });

      // Update execution as failed
      await updateExecution(executionId, {
        status: "failed",
        steps_completed: results.length - 1,
        steps_failed: 1,
        execution_history: results,
        error_message: error.message,
      });

      throw error;
    }
  }

  // Update execution as completed
  await updateExecution(executionId, {
    status: "completed",
    steps_completed: results.length,
    steps_failed: 0,
    execution_history: results,
    completed_at: new Date().toISOString(),
    duration_ms: results.reduce((sum, r) => sum + (r.durationMs || 0), 0),
  });

  return results;
}
```

### 5. Update Execution Status

```typescript
async function updateExecution(
  executionId: string,
  updates: {
    status: string;
    steps_completed?: number;
    steps_failed?: number;
    execution_history?: any[];
    error_message?: string;
    completed_at?: string;
    duration_ms?: number;
  }
) {
  const response = await fetch(
    `https://your-backend.com/api/agent/execution/${executionId}`,
    {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${getJWT()}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(updates),
    }
  );

  return response.json();
}
```

## Complete Example: "Help me watch a movie"

```typescript
async function handleAgentTask(task: string) {
  try {
    // 1. Generate plan
    console.log("🤖 Generating plan for:", task);
    const { plan, execution_id } = await generatePlan(task);

    console.log("📋 Plan generated with", plan.steps.length, "steps");
    console.log("Context used:", plan.userContextUsed);

    // 2. Show plan to user for confirmation if needed
    if (plan.requiresConfirmation) {
      const confirmed = await showConfirmationDialog(plan);
      if (!confirmed) {
        await updateExecution(execution_id, { status: "cancelled" });
        return;
      }
    }

    // 3. Execute plan
    console.log("▶️ Executing plan...");
    await updateExecution(execution_id, { status: "executing" });

    const results = await executePlan(plan, execution_id);

    console.log("✅ Execution completed successfully");
    return results;
  } catch (error) {
    console.error("❌ Execution failed:", error);
    throw error;
  }
}

// Usage
await handleAgentTask("Help me watch a movie");
// Output: Navigates to netflix.com (user's preferred movie site)
```

## Memory Search Example

```typescript
async function findRelevantMemories(query: string) {
  const response = await fetch("https://your-backend.com/api/memory/search", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${getJWT()}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      query,
      limit: 10,
      threshold: 0.7,
      min_importance: 5,
    }),
  });

  const data = await response.json();
  return data.results;
}

// Example usage
const memories = await findRelevantMemories("Where do I watch movies?");
console.log(memories);
// [{ memory: { content: "I prefer Netflix for movies", ... }, similarity: 0.92 }]
```

## UI Components

### Agent Panel Component (React)

```tsx
import React, { useState } from "react";

export function AgentPanel() {
  const [task, setTask] = useState("");
  const [plan, setPlan] = useState(null);
  const [executing, setExecuting] = useState(false);

  const handleGeneratePlan = async () => {
    const result = await generatePlan(task);
    setPlan(result.plan);
  };

  const handleExecute = async () => {
    setExecuting(true);
    try {
      await executePlan(plan, plan.execution_id);
      alert("Task completed!");
    } catch (error) {
      alert("Task failed: " + error.message);
    } finally {
      setExecuting(false);
    }
  };

  return (
    <div className="agent-panel">
      <h2>🤖 Agent Mode</h2>

      <textarea
        value={task}
        onChange={(e) => setTask(e.target.value)}
        placeholder="What would you like me to do? (e.g., 'Help me watch a movie')"
        rows={3}
      />

      <button onClick={handleGeneratePlan} disabled={!task}>
        Generate Plan
      </button>

      {plan && (
        <div className="plan-preview">
          <h3>Plan ({plan.steps.length} steps)</h3>
          <p>{plan.reasoning}</p>

          <ul>
            {plan.steps.map((step) => (
              <li key={step.step}>
                <strong>Step {step.step}:</strong> {step.action}
                <br />
                <small>{step.reasoning}</small>
              </li>
            ))}
          </ul>

          <div className="context-used">
            <strong>Using your info:</strong> {plan.userContextUsed.join(", ")}
          </div>

          <button onClick={handleExecute} disabled={executing}>
            {executing ? "Executing..." : "Execute Plan"}
          </button>
        </div>
      )}
    </div>
  );
}
```

### Preferences Settings Component

```tsx
import React, { useState, useEffect } from "react";

export function PreferencesSettings() {
  const [preferences, setPreferences] = useState({
    full_name: "",
    email: "",
    website_preferences: {
      movies: "",
      shopping: "",
      coding: "",
    },
  });

  useEffect(() => {
    loadPreferences();
  }, []);

  const loadPreferences = async () => {
    const response = await fetch(
      "https://your-backend.com/api/agent/preferences",
      {
        headers: { Authorization: `Bearer ${getJWT()}` },
      }
    );
    const data = await response.json();
    if (data.preferences) {
      setPreferences(data.preferences);
    }
  };

  const handleSave = async () => {
    await fetch("https://your-backend.com/api/agent/preferences", {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${getJWT()}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(preferences),
    });
    alert("Preferences saved!");
  };

  return (
    <div className="preferences-settings">
      <h2>⚙️ Agent Preferences</h2>

      <section>
        <h3>Personal Info</h3>
        <input
          type="text"
          placeholder="Full Name"
          value={preferences.full_name}
          onChange={(e) =>
            setPreferences({ ...preferences, full_name: e.target.value })
          }
        />
        <input
          type="email"
          placeholder="Email"
          value={preferences.email}
          onChange={(e) =>
            setPreferences({ ...preferences, email: e.target.value })
          }
        />
      </section>

      <section>
        <h3>Website Preferences</h3>
        <p>Tell the agent which sites you prefer for different activities:</p>

        <label>
          Movies/Streaming:
          <input
            type="text"
            placeholder="netflix.com"
            value={preferences.website_preferences?.movies || ""}
            onChange={(e) =>
              setPreferences({
                ...preferences,
                website_preferences: {
                  ...preferences.website_preferences,
                  movies: e.target.value,
                },
              })
            }
          />
        </label>

        <label>
          Shopping:
          <input
            type="text"
            placeholder="amazon.com"
            value={preferences.website_preferences?.shopping || ""}
            onChange={(e) =>
              setPreferences({
                ...preferences,
                website_preferences: {
                  ...preferences.website_preferences,
                  shopping: e.target.value,
                },
              })
            }
          />
        </label>

        <label>
          Coding/GitHub:
          <input
            type="text"
            placeholder="github.com"
            value={preferences.website_preferences?.coding || ""}
            onChange={(e) =>
              setPreferences({
                ...preferences,
                website_preferences: {
                  ...preferences.website_preferences,
                  coding: e.target.value,
                },
              })
            }
          />
        </label>
      </section>

      <button onClick={handleSave}>Save Preferences</button>
    </div>
  );
}
```

## Analytics Dashboard

```typescript
async function getAgentAnalytics(daysBack: number = 30) {
  const response = await fetch(
    `https://your-backend.com/api/agent/analytics?days_back=${daysBack}`,
    {
      headers: { Authorization: `Bearer ${getJWT()}` },
    }
  );

  const data = await response.json();
  return data;
}

// Display analytics
const analytics = await getAgentAnalytics(30);
console.log(`Success Rate: ${analytics.analytics.success_rate}%`);
console.log(`Avg Duration: ${analytics.analytics.avg_duration_ms}ms`);
console.log(`Total Cost: $${analytics.analytics.total_cost}`);
console.log("Most Used Memories:", analytics.most_used_memories);
```

## Best Practices

1. **Always capture browser context** when generating plans
2. **Show confirmation UI** for plans that modify data or make purchases
3. **Update execution status** after each step for accurate analytics
4. **Handle errors gracefully** and update execution with error details
5. **Store website preferences** as both preferences and memories for redundancy
6. **Use semantic search** to find relevant memories before task execution
7. **Monitor analytics** to understand agent performance

## Troubleshooting

### Plans are generic (not personalized)

- Ensure user has set preferences or created memories
- Check that `userContextUsed` in plan response is not empty
- Verify memory search is working (test `/api/memory/search`)

### Agent can't find preferred websites

- Add website preferences in settings
- Create explicit memories with `memory_type: 'website_preference'`
- Use high importance (8-10) for critical preferences

### Execution tracking not working

- Ensure `execution_id` from plan response is used in updates
- Verify PATCH requests include correct Authorization header
- Check execution status in analytics endpoint

## Next Steps

1. Implement the UI components in your extension
2. Add preference onboarding flow for new users
3. Create shortcut commands for common agent tasks
4. Add visual feedback during plan execution
5. Implement plan history viewer
6. Add memory management interface
