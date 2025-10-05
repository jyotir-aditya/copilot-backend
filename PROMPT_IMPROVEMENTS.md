# LLM Element Selector Prompt Improvements

## Summary

Improved the `/api/agent/find-element` endpoint prompt to be more flexible, clearer, and effective at element matching across various scenarios.

## Key Improvements

### 1. **Less Rigid Structure**

**Before:** Listed rigid numbered rules that were repetitive and prescriptive
**After:** Organized by confidence levels (HIGH/MEDIUM/LOW) showing the LLM how to think about matching

### 2. **Confidence Guidance**

Added explicit guidance on when to use each confidence level:

- **HIGH**: Exact semantic matches (e.g., [SEARCH RESULT #1] for "first result")
- **MEDIUM**: Strong semantic hints but not exact (e.g., play button with song context)
- **LOW**: Best guess with weak signals

### 3. **Better Fuzzy Matching**

**New approach:**

- Explains that "play button" might show song name + artist instead of literal "Play"
- Handles partial matches (Label "Email" vs "Email address")
- Uses Context field for disambiguation

### 4. **Clearer Prioritization**

**Before:** Scattered rules across sections
**After:** Single clear DO/DON'T list:

- ✅ DO: [SEARCH RESULT #N], Labels, Aria, Context
- ❌ DON'T: Generic buttons, Metadata, Empty elements

### 5. **Practical Edge Cases**

Added real-world examples:

- Spotify play button showing artist/song name
- Google "first link" ignoring search box
- Form fields with slight label variations

### 6. **Removed Redundancy**

**Before:**

- Repeated search result instructions 4 times
- Explained forms in 2 separate sections
- Redundant "IMPORTANT" notes

**After:**

- Each concept explained once, clearly
- Organized by matching strategy, not element type
- Single JSON format instruction

## New Prompt Structure

```
USER INTENT: "..."
PAGE CONTEXT: "..."

AVAILABLE ELEMENTS:
[Rich semantic display with all V2 fields]

SELECTION STRATEGY:
1. Exact Intent Match (HIGH confidence)
2. Semantic Match (MEDIUM confidence)
3. Fuzzy/Fallback Match (LOW confidence)

PRIORITIZATION:
✅ DO match: ...
❌ DON'T match: ...

EDGE CASES:
- Real examples

Return JSON
```

## Benefits

### 1. More Flexible

- LLM can handle variations in user intent
- Better at fuzzy/partial matches
- Adapts to different page types

### 2. Clearer Decision Making

- Confidence levels guide the LLM's thought process
- Prioritization is explicit
- Edge cases show how to handle ambiguity

### 3. Better Error Handling

- Knows when to return "found": false
- Understands what NOT to match
- Can explain reasoning clearly

### 4. Maintainable

- Single source of truth for each concept
- Easy to add new edge cases
- No redundant rules to keep in sync

## Example Improvements

### Google Search - "Click first result"

**Before:**

```
Rules say: Match [SEARCH RESULT #1]
But also: Ignore "About this result"
And also: These are actual results
And also: NOT metadata buttons
(Redundant, confusing)
```

**After:**

```
Exact Intent Match (HIGH):
- "first result" → [SEARCH RESULT #1]

Prioritization:
- ✅ [SEARCH RESULT #N]
- ❌ Metadata ("About this result")

(Clear, single explanation)
```

### Spotify - "Click play button"

**Before:**

```
Rules say: Prefer specific aria-labels
(Doesn't explain that button might show song name)
```

**After:**

```
Semantic Match (MEDIUM):
- "play song" but element shows "Play: Southpaw by Eminem"
  (contains play + context)

Edge Case:
- "Play button" may show artist/song → Match if Context has play info

(Handles real-world UI)
```

### Forms - "Fill email"

**Before:**

```
Match label precisely
(Doesn't explain variations)
```

**After:**

```
Exact Intent Match (HIGH):
- "enter email" → Label/Type contains "email"

Edge Case:
- Label "Email" vs "Email address" (both valid)

(Handles label variations)
```

## Testing Checklist

Test with these scenarios to verify improvements:

- [ ] Google search: "click first result" → Should match [SEARCH RESULT #1]
- [ ] Google search: "click second result" → Should match [SEARCH RESULT #2]
- [ ] Spotify: "play southpaw" → Should match play button with song context
- [ ] Google Forms: "fill name" → Should match "Name" or "Full Name" label
- [ ] Google Forms: "enter email" → Should match "Email" or "Email address"
- [ ] Generic: "search for X" → Should match search box with appropriate confidence
- [ ] Edge: No good match → Should return "found": false with explanation

## Confidence Level Distribution

Expected distribution after improvements:

- **HIGH (70%)**: Exact semantic matches with strong signals
- **MEDIUM (25%)**: Good matches with minor ambiguity or context clues
- **LOW (5%)**: Fallback matches or weak signals

If you see too many LOW confidence matches, the frontend may need to send better candidates.
