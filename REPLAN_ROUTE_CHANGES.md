# Self-Healing Replan Route Implementation

## Summary

Separated self-healing replanning logic from the main `/api/agent/plan` route into a dedicated `/api/agent/replan` endpoint.

## Changes Made

### 1. New Files Created

#### `src/routes/replan.ts`

- **Endpoint**: `POST /api/agent/replan`
- **Purpose**: Handle self-healing replanning with pageContext
- **Features**:
  - Accepts errorHistory with failedSteps and consecutiveFailures
  - Receives pageContext with real interactive elements from captured page
  - Logs detailed replan metrics
  - Returns recovery plan with extended metadata

#### `src/services/replan.ts`

- **Function**: `generateRecoveryPlan()`
- **Features**:
  - Intelligent element matching with scoring algorithm
  - Analyzes task intent (play, search, click, etc.)
  - Scores elements by tag relevance and text content
  - Returns top 5 matched elements with recommendations
  - Generates 4+ step recovery plans with verification
  - Error-aware prompting with failed step context

### 2. Modified Files

#### `src/routes/agent.ts`

- Removed `pageContext` parameter from `/plan` endpoint
- Updated comments to indicate it's for initial planning only
- Directs self-healing requests to use `/replan` instead

#### `src/services/agent.ts`

- Removed `pageContext` from `generateAgentPlan()` function signature
- Removed all replanning mode sections from system prompt
- Simplified to focus on initial plan generation only
- Removed `analyzePageContextForTask()` calls (moved to replan.ts)

#### `src/schemas/agent.ts`

- Already clean - no pageContext fields present

#### `src/index.ts`

- Added replan route: `app.route("/api/agent/replan", replan)`

## Request/Response

### Replan Request

```json
POST /api/agent/replan
{
  "task": "play kun faya kun on spotify",
  "errorHistory": {
    "failedSteps": [
      {"stepNumber": 7, "tool": "click", "error": "Element not found"}
    ],
    "consecutiveFailures": 3,
    "totalFailures": 3
  },
  "browserContext": {
    "url": "https://open.spotify.com/search",
    "title": "Spotify"
  },
  "pageContext": {
    "interactiveElements": [
      {
        "tag": "a",
        "text": "Kun Faya Kun",
        "selector": "div.contentSpacing > a[href*='/track/']",
        "attributes": {"href": "/track/xyz"},
        "visible": true
      }
    ]
  }
}
```

### Replan Response

```json
{
  "success": true,
  "execution": { ... },
  "plan": {
    "steps": [
      {
        "step": 1,
        "action": "Click on 'Kun Faya Kun' using real selector",
        "tool": "click",
        "parameters": {
          "selector": "div.contentSpacing > a[href*='/track/']",
          "intent": "song link"
        }
      },
      {"step": 2, "tool": "wait", ...},
      {"step": 3, "tool": "verify_element_exists", ...},
      {"step": 4, "tool": "done", ...}
    ],
    "reasoning": "Recovery plan using real selectors",
    "userContextUsed": [...],
    "replanStrategy": "real_selectors_from_page",
    "confidenceLevel": 0.9,
    "usedPageContext": true
  }
}
```

## Element Matching Algorithm

The `matchElementsToTask()` function scores elements:

- Play button + "play" in text = +10 points
- Song link (a[href*="track"]) = +8 points
- Video link (a[href*="watch"]) = +8 points
- Search input/button = +7 points
- Text content match = +5 points per word

Returns sorted list with reasons for each match.

## Key Benefits

1. **Separation of Concerns**: Initial planning vs error recovery
2. **Real Selectors First**: Prioritizes captured page elements
3. **Error Awareness**: Knows what failed and why
4. **Complete Plans**: Always includes wait + verification + done steps
5. **Intelligent Matching**: Scores elements by task relevance
6. **No Schema Conflicts**: Dedicated schema for replan requests

## Frontend Integration

Frontend should:

1. Try initial plan from `/api/agent/plan`
2. Track consecutive failures
3. After 3 failures, capture page context
4. Call `/api/agent/replan` with errorHistory + pageContext
5. Execute recovery plan

## Testing

```bash
# Check compilation
npm run build

# Deploy
npm run deploy

# Test with curl
curl -X POST http://localhost:8787/api/agent/replan \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer YOUR_TOKEN" \
  -d '{ "task": "...", "errorHistory": {...}, "pageContext": {...} }'
```

## Next Steps

1. Update frontend to call `/api/agent/replan` for self-healing
2. Test end-to-end self-healing workflow
3. Monitor recovery success rate (target: >80%)
4. Optimize element matching scores if needed
