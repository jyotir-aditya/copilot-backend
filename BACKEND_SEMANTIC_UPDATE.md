# Backend Semantic Context Update

## Summary

Updated the `/api/agent/find-element` endpoint to use V2 semantic fields from the frontend, enabling better element matching with rich contextual information.

## Changes Made

### File: `src/routes/intelligentAgent.ts`

**Updated the LLM prompt** in the `/find-element` endpoint to utilize new semantic fields:

#### New Semantic Fields Used:

1. **`associatedLabel`** - Resolved label text (from aria-labelledby)

   - Helps identify form inputs: "Name", "Email", "Password", etc.
   - Critical for Google Forms and other form-heavy sites

2. **`nearbyText`** - Visual context around element

   - Provides additional hints from surrounding text
   - Helps disambiguate similar elements

3. **`validationHints`** - Validation rules

   - Shows required fields, pattern requirements, etc.
   - Helps understand input constraints

4. **`required`** - Whether field is required
   - Indicates mandatory form fields

#### Prompt Structure

**Before:**

```
1. [ID: 1] <input> "" {"type":"text","aria-label":""}
```

❌ LLM can't distinguish similar inputs

**After:**

```
1. [ID: 1] <INPUT>
   Label: "Name"
   Type: text (required)
   Context: Name | * | Required question
   Placeholder: "Enter your name"
```

✅ LLM can clearly see semantic meaning

#### Matching Rules Added

1. Use "Label" field to identify form inputs
2. Use "Context" field for nearby text hints
3. Match labels to user intent precisely for forms
4. Prefer specific aria-labels over generic text for buttons
5. Consider validation hints and required fields
6. Prioritize semantic meaning over raw attributes

## Benefits

### 1. Google Forms Support

- Can now distinguish between "Name" and "Email" inputs
- Understands form structure through labels
- Recognizes required fields

### 2. Better Button Matching

- Uses aria-labels and nearby text
- Distinguishes between similar-looking buttons
- Understands button context

### 3. Form Field Identification

- Matches labels to user intent ("fill name" → "Name" label)
- Understands validation requirements
- Recognizes field types and constraints

## Example Use Cases

### Google Forms - Name Input

**User Intent:** "fill name field"

**Before:**

```
INPUT (id: "1") - Text: "", Attributes: {"type":"text"}
```

**After:**

```
INPUT (id: "1")
   Label: "Name"
   Type: text (required)
   Context: Name | * | Required question
```

### Spotify - Play Button

**User Intent:** "click play button"

**Before:**

```
BUTTON (id: "5") - Text: "", Attributes: {"aria-label":"Play"}
```

**After:**

```
BUTTON (id: "5")
   Aria-label: "Play"
   Context: Play | Southpaw | Eminem
   Role: button
```

## Testing

The backend now:
✅ Receives semantic fields from frontend
✅ Includes them in LLM prompt
✅ Uses them for better matching
✅ Logs all semantic context for debugging

## Next Steps

Test with:

- Google Forms (various field types)
- Complex forms with multiple similar inputs
- Buttons with similar visual appearance
- Elements with rich nearby context
